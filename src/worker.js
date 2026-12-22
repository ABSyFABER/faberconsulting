/**
 * A-B-Sy FABER Consulting — Cloudflare Worker API & Static Asset Router
 * Handles:
 *  - Onboarding attempt tracking (partial & completed)
 *  - Automatic client account creation & profile updates
 *  - Dual-email verification (Corporate email + Gmail for Google Docs / Calendar / Meet) via Resend
 *  - Client Portal & Admin Console authentication (PBKDF2 password + 6-digit email OTP + HttpOnly sessions)
 */

const CLIENT_COOKIE = "faber_client_session";
const ADMIN_COOKIE = "faber_admin_session";
const CLIENT_SESSION_TTL_SEC = 60 * 60 * 24 * 14; // 14 days
const ADMIN_SESSION_TTL_SEC = 60 * 60 * 24 * 7; // 7 days
const VERIFY_TOKEN_TTL_MS = 1000 * 60 * 60 * 24; // 24 hours
const LOGIN_CODE_TTL_MS = 1000 * 60 * 15; // 15 minutes
const VALID_ADMIN_STATUSES = new Set([
  "in_progress",
  "submitted",
  "verified",
  "under_review",
  "approved",
  "declined"
]);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, url, env, ctx);
      } catch (err) {
        console.error(JSON.stringify({ event: "api_error", path: url.pathname, error: String(err?.message || err) }));
        return json({ ok: false, error: "An internal server error occurred. Please try again." }, 500);
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not found", { status: 404 });
  }
};

// ============================================================================
// API ROUTER
// ============================================================================
async function handleApi(request, url, env, ctx) {
  const { pathname } = url;
  const method = request.method.toUpperCase();

  if (method === "GET" && pathname === "/api/health") {
    return json({ ok: true, service: "faberconsulting-onboarding" });
  }

  // Onboarding attempt autosave (captures partial/abandoned tries)
  if (method === "POST" && pathname === "/api/onboarding/attempt") {
    return handleOnboardingAttempt(request, env);
  }

  // Full onboarding submission + automatic account creation + dual email verification
  if (method === "POST" && pathname === "/api/onboarding/submit") {
    return handleOnboardingSubmit(request, env, ctx);
  }

  // Email verification via link (GET) or 6-digit code (POST)
  if (method === "GET" && pathname === "/api/verify-email") {
    return handleVerifyEmailLink(url, env);
  }
  if (method === "POST" && pathname === "/api/verify-code") {
    return handleVerifyEmailCode(request, env);
  }
  if (method === "POST" && pathname === "/api/account/resend-verification") {
    return handleResendVerification(request, env, ctx);
  }

  // Client Account Auth & Profile
  if (method === "POST" && pathname === "/api/auth/login") {
    return handleClientPasswordLogin(request, env);
  }
  if (method === "POST" && pathname === "/api/auth/request-code") {
    return handleClientRequestCode(request, env, ctx);
  }
  if (method === "POST" && pathname === "/api/auth/verify-code") {
    return handleClientVerifyLoginCode(request, env);
  }
  if (method === "POST" && pathname === "/api/auth/logout") {
    return handleLogout(request, env, CLIENT_COOKIE);
  }
  if (method === "GET" && pathname === "/api/account/me") {
    return handleGetMyAccount(request, env);
  }
  if (method === "PUT" && pathname === "/api/account/profile") {
    return handleUpdateMyProfile(request, env, ctx);
  }

  // Admin Console Auth & Endpoints
  if (method === "POST" && pathname === "/api/admin/login") {
    return handleAdminPasswordLogin(request, env);
  }
  if (method === "POST" && pathname === "/api/admin/request-code") {
    return handleAdminRequestCode(request, env, ctx);
  }
  if (method === "POST" && pathname === "/api/admin/verify-code") {
    return handleAdminVerifyCode(request, env);
  }
  if (method === "POST" && pathname === "/api/admin/logout") {
    return handleLogout(request, env, ADMIN_COOKIE);
  }
  if (method === "GET" && pathname === "/api/admin/me") {
    const admin = await requireAdminSession(request, env);
    if (!admin) return json({ ok: false, authenticated: false }, 401);
    return json({ ok: true, authenticated: true, email: admin.email });
  }
  if (method === "GET" && pathname === "/api/admin/overview") {
    return handleAdminOverview(request, env);
  }
  if (method === "PATCH" && pathname.startsWith("/api/admin/accounts/")) {
    const accountId = decodeURIComponent(pathname.slice("/api/admin/accounts/".length));
    return handleAdminUpdateAccount(request, env, accountId);
  }

  return json({ ok: false, error: "Endpoint not found." }, 404);
}

// ============================================================================
// ONBOARDING ATTEMPT AUTOSAVE ("TRIED TO ONBOARD")
// ============================================================================
async function handleOnboardingAttempt(request, env) {
  const body = await readJson(request);
  if (!body || typeof body !== "object") {
    return json({ ok: false, error: "Invalid request body." }, 400);
  }

  const sessionKey = cleanStr(body.sessionKey, 120);
  if (!sessionKey) {
    return json({ ok: false, error: "Missing sessionKey." }, 400);
  }

  const now = new Date().toISOString();
  const stepReached = Math.min(6, Math.max(1, Number(body.stepReached) || 1));
  const corporateEmail = normalizeEmail(body.corporateEmail || body.email || "");
  const gmailEmail = normalizeEmail(body.gmailEmail || "");
  const fullName = cleanStr(body.fullName, 160);
  const role = cleanStr(body.role, 80);
  const phone = cleanStr(body.phone, 60);
  const company = cleanStr(body.company, 180);
  const country = cleanStr(body.country, 120);
  const persona = cleanStr(body.persona, 120);
  const challenge = cleanStr(body.challenge, 180);
  const recommendedTier = cleanStr(body.recommendedTier, 180);
  const tierPrice = cleanStr(body.tierPrice, 80);
  const urgent = body.urgent === "Yes" || body.urgent === true ? "Yes" : "No";
  const hasContactInfo = Boolean(fullName || corporateEmail || gmailEmail || phone || company);
  const nextStatus = hasContactInfo ? "partial" : "started";
  const ipCountry = cleanStr(request.cf?.country || "", 12);
  const userAgent = cleanStr(request.headers.get("User-Agent") || "", 240);
  const payloadJson = safeJsonStringify(body.payload || body, 12000);

  const existing = await env.DB.prepare(
    "SELECT id, step_reached, status FROM onboarding_attempts WHERE session_key = ?"
  ).bind(sessionKey).first();

  if (existing) {
    const keepStatus = existing.status === "submitted" || existing.status === "verified" ? existing.status : nextStatus;
    const maxStep = Math.max(existing.step_reached || 1, stepReached);
    await env.DB.prepare(
      `UPDATE onboarding_attempts
       SET step_reached = ?, status = ?, persona = COALESCE(NULLIF(?, ''), persona),
           challenge = COALESCE(NULLIF(?, ''), challenge),
           recommended_tier = COALESCE(NULLIF(?, ''), recommended_tier),
           tier_price = COALESCE(NULLIF(?, ''), tier_price),
           urgent = ?,
           full_name = COALESCE(NULLIF(?, ''), full_name),
           role = COALESCE(NULLIF(?, ''), role),
           corporate_email = COALESCE(NULLIF(?, ''), corporate_email),
           gmail_email = COALESCE(NULLIF(?, ''), gmail_email),
           phone = COALESCE(NULLIF(?, ''), phone),
           company = COALESCE(NULLIF(?, ''), company),
           country = COALESCE(NULLIF(?, ''), country),
           payload_json = ?, ip_country = COALESCE(NULLIF(?, ''), ip_country),
           updated_at = ?
       WHERE id = ?`
    ).bind(
      maxStep, keepStatus, persona, challenge, recommendedTier, tierPrice, urgent,
      fullName, role, corporateEmail, gmailEmail, phone, company, country,
      payloadJson, ipCountry, now, existing.id
    ).run();
    return json({ ok: true, attemptId: existing.id, status: keepStatus });
  }

  const attemptId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO onboarding_attempts (
      id, session_key, step_reached, status, persona, challenge, recommended_tier, tier_price, urgent,
      full_name, role, corporate_email, gmail_email, phone, company, country,
      payload_json, ip_country, user_agent, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    attemptId, sessionKey, stepReached, nextStatus, persona, challenge, recommendedTier, tierPrice, urgent,
    fullName, role, corporateEmail, gmailEmail, phone, company, country,
    payloadJson, ipCountry, userAgent, now, now
  ).run();

  return json({ ok: true, attemptId, status: nextStatus });
}

// ============================================================================
// ONBOARDING SUBMISSION + AUTOMATIC ACCOUNT CREATION + DUAL EMAIL VERIFICATION
// ============================================================================
async function handleOnboardingSubmit(request, env, ctx) {
  const body = await readJson(request);
  if (!body || typeof body !== "object") {
    return json({ ok: false, error: "Invalid request payload." }, 400);
  }

  // Honeypot spam trap
  if (cleanStr(body.website, 100) !== "") {
    return json({ ok: true, spamFiltered: true });
  }

  const fullName = cleanStr(body.fullName, 160);
  const role = cleanStr(body.role, 80);
  const corporateEmail = normalizeEmail(body.corporateEmail || body.email || "");
  const gmailEmail = normalizeEmail(body.gmailEmail || "");
  const phone = cleanStr(body.phone, 60);
  const company = cleanStr(body.company, 180);
  const country = cleanStr(body.country, 120);
  const pep = cleanStr(body.pep, 120);
  const gdprConsent = cleanStr(body.gdprConsent, 120);
  const accountPassword = typeof body.accountPassword === "string" ? body.accountPassword : "";

  if (!fullName || !role || !isValidEmail(corporateEmail) || !phone || !company || !country || !pep || !gdprConsent) {
    return json({ ok: false, error: "Please complete all required onboarding and GDPR fields." }, 400);
  }

  if (gmailEmail && !isValidEmail(gmailEmail)) {
    return json({ ok: false, error: "Please enter a valid Gmail address or leave it blank." }, 400);
  }

  if (accountPassword && accountPassword.length < 8) {
    return json({ ok: false, error: "Account password must be at least 8 characters long." }, 400);
  }

  const now = new Date().toISOString();
  const sessionKey = cleanStr(body.sessionKey, 120) || crypto.randomUUID();
  const ipCountry = cleanStr(request.cf?.country || "", 12);
  const userAgent = cleanStr(request.headers.get("User-Agent") || "", 240);

  const fields = extractAccountFields(body, now);
  const currentClient = await getClientSession(request, env);
  const existing = await env.DB.prepare(
    "SELECT * FROM accounts WHERE corporate_email = ?"
  ).bind(corporateEmail).first();

  let accountId;
  let isNewAccount = false;
  let corporateNeedsVerify = true;
  let gmailNeedsVerify = Boolean(gmailEmail && gmailEmail !== corporateEmail);

  // Protect verified existing accounts from unauthenticated overwrites
  if (existing && existing.corporate_email_verified === 1 && (!currentClient || currentClient.account_id !== existing.id)) {
    // Still log this onboarding attempt so admin sees they tried to submit again
    await upsertSubmittedAttempt(env, {
      sessionKey,
      accountId: existing.id,
      fields,
      corporateEmail,
      gmailEmail,
      status: "submitted",
      payloadJson: safeJsonStringify(body, 12000),
      ipCountry,
      userAgent,
      now
    });

    return json({
      ok: false,
      code: "ACCOUNT_EXISTS",
      error: "An account with this corporate email is already registered and verified. Please sign in to your Client Account to update your information or submit changes."
    }, 409);
  }

  const passwordHash = accountPassword ? await hashPassword(accountPassword) : (existing?.password_hash || "");

  if (existing) {
    accountId = existing.id;
    const gmailChanged = gmailEmail !== (existing.gmail_email || "");
    corporateNeedsVerify = existing.corporate_email_verified !== 1;
    gmailNeedsVerify = Boolean(gmailEmail && gmailEmail !== corporateEmail && (gmailChanged || existing.gmail_email_verified !== 1));

    await env.DB.prepare(
      `UPDATE accounts SET
        gmail_email = ?,
        gmail_email_verified = CASE WHEN ? THEN 0 ELSE gmail_email_verified END,
        gmail_email_verified_at = CASE WHEN ? THEN NULL ELSE gmail_email_verified_at END,
        password_hash = CASE WHEN ? != '' THEN ? ELSE password_hash END,
        full_name = ?, role = ?, phone = ?, company = ?, country = ?, pep = ?,
        persona = ?, persona_key = ?, challenge = ?, recommended_tier = ?, tier_price = ?, urgent = ?,
        transaction_stage = ?, approx_volume = ?, sanctions_declaration = ?, funds_declaration = ?,
        production_site_region = ?, licences_held = ?, annual_production = ?,
        oecd_armed_groups = ?, oecd_child_labour = ?, oecd_forced_labour = ?, oecd_bribery = ?, oecd_smuggling = ?,
        industry_sector = ?, project_country = ?, request_nature = ?,
        entity_jurisdiction = ?, compliance_officer = ?, compliance_email = ?,
        gdpr_consent = ?, newsletter_opt_in = ?, newsletter_opt_in_at = ?, updated_at = ?
      WHERE id = ?`
    ).bind(
      gmailEmail,
      gmailChanged ? 1 : 0,
      gmailChanged ? 1 : 0,
      passwordHash, passwordHash,
      fields.fullName, fields.role, fields.phone, fields.company, fields.country, fields.pep,
      fields.persona, fields.personaKey, fields.challenge, fields.recommendedTier, fields.tierPrice, fields.urgent,
      fields.transactionStage, fields.approxVolume, fields.sanctionsDeclaration, fields.fundsDeclaration,
      fields.productionSiteRegion, fields.licencesHeld, fields.annualProduction,
      fields.oecdArmedGroups, fields.oecdChildLabour, fields.oecdForcedLabour, fields.oecdBribery, fields.oecdSmuggling,
      fields.industrySector, fields.projectCountry, fields.requestNature,
      fields.entityJurisdiction, fields.complianceOfficer, fields.complianceEmail,
      fields.gdprConsent, fields.newsletterOptIn ? 1 : 0, fields.newsletterOptIn ? now : existing.newsletter_opt_in_at, now, accountId
    ).run();
  } else {
    isNewAccount = true;
    accountId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO accounts (
        id, corporate_email, gmail_email, corporate_email_verified, gmail_email_verified, password_hash,
        full_name, role, phone, company, country, pep,
        persona, persona_key, challenge, recommended_tier, tier_price, urgent,
        transaction_stage, approx_volume, sanctions_declaration, funds_declaration,
        production_site_region, licences_held, annual_production,
        oecd_armed_groups, oecd_child_labour, oecd_forced_labour, oecd_bribery, oecd_smuggling,
        industry_sector, project_country, request_nature,
        entity_jurisdiction, compliance_officer, compliance_email,
        gdpr_consent, newsletter_opt_in, newsletter_opt_in_at, status, source, created_at, updated_at, last_login_at
      ) VALUES (
        ?, ?, ?, 0, 0, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, 'submitted', ?, ?, ?, ?
      )`
    ).bind(
      accountId, corporateEmail, gmailEmail, passwordHash,
      fields.fullName, fields.role, fields.phone, fields.company, fields.country, fields.pep,
      fields.persona, fields.personaKey, fields.challenge, fields.recommendedTier, fields.tierPrice, fields.urgent,
      fields.transactionStage, fields.approxVolume, fields.sanctionsDeclaration, fields.fundsDeclaration,
      fields.productionSiteRegion, fields.licencesHeld, fields.annualProduction,
      fields.oecdArmedGroups, fields.oecdChildLabour, fields.oecdForcedLabour, fields.oecdBribery, fields.oecdSmuggling,
      fields.industrySector, fields.projectCountry, fields.requestNature,
      fields.entityJurisdiction, fields.complianceOfficer, fields.complianceEmail,
      fields.gdprConsent, fields.newsletterOptIn ? 1 : 0, fields.newsletterOptIn ? now : null, fields.source, now, now, now
    ).run();
  }

  // Upsert onboarding attempt linked to account
  await upsertSubmittedAttempt(env, {
    sessionKey,
    accountId,
    fields,
    corporateEmail,
    gmailEmail,
    status: corporateNeedsVerify ? "submitted" : "verified",
    payloadJson: safeJsonStringify(body, 12000),
    ipCountry,
    userAgent,
    now
  });

  // Automatically sign the client into their newly created/updated account
  const sessionCookie = await createSessionCookie(env, {
    sessionType: "client",
    accountId,
    email: corporateEmail,
    cookieName: CLIENT_COOKIE,
    ttlSec: CLIENT_SESSION_TTL_SEC
  });

  // Send verification emails via Resend
  const verificationSent = { corporate: false, gmail: false };
  if (corporateNeedsVerify) {
    verificationSent.corporate = await issueAndSendVerificationEmail(env, {
      accountId,
      email: corporateEmail,
      emailType: "corporate",
      fullName: fields.fullName
    });
  }
  if (gmailNeedsVerify) {
    verificationSent.gmail = await issueAndSendVerificationEmail(env, {
      accountId,
      email: gmailEmail,
      emailType: "gmail",
      fullName: fields.fullName
    });
  }

  // Send complete admin notification dossier in background via ctx.waitUntil
  const budgetConscious = body.budgetConscious === "Yes" || body.budgetConscious === true ? "Yes" : "No";
  const extraPassports = body.extraPassports === "Yes" || body.extraPassports === true ? "Yes" : "No";
  ctx.waitUntil(
    sendAdminNewOnboardingEmail(env, {
      accountId,
      isNewAccount,
      corporateEmail,
      gmailEmail,
      corporateNeedsVerify,
      ipCountry,
      budgetConscious,
      extraPassports,
      fields
    })
      .then((ok) => {
        console.log(JSON.stringify({ event: "admin_notify_result", ok, accountId, persona: fields.personaKey }));
      })
      .catch((err) => {
        console.error(JSON.stringify({ event: "admin_notify_failed", error: String(err?.message || err) }));
      })
  );

  const savedAccount = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(accountId).first();

  return json(
    {
      ok: true,
      isNewAccount,
      account: sanitizeAccount(savedAccount),
      verificationSent
    },
    200,
    { "Set-Cookie": sessionCookie }
  );
}

// ============================================================================
// EMAIL VERIFICATION (LINK + 6-DIGIT CODE + RESEND)
// ============================================================================
async function handleVerifyEmailLink(url, env) {
  const rawToken = cleanStr(url.searchParams.get("token"), 200);
  const siteUrl = env.SITE_URL || url.origin;

  if (!rawToken) {
    return Response.redirect(`${siteUrl}/onboarding/account/?verifyError=missing`, 302);
  }

  const tokenHash = await sha256Hex(rawToken);
  const row = await env.DB.prepare(
    "SELECT * FROM verification_tokens WHERE token_hash = ? AND email_type IN ('corporate', 'gmail')"
  ).bind(tokenHash).first();

  if (!row || row.used_at || new Date(row.expires_at).getTime() < Date.now()) {
    return Response.redirect(`${siteUrl}/onboarding/account/?verifyError=expired`, 302);
  }

  await completeEmailVerification(env, row);

  const headers = new Headers({
    Location: `${siteUrl}/onboarding/account/?verified=${encodeURIComponent(row.email_type)}`
  });

  if (row.account_id) {
    const account = await env.DB.prepare("SELECT corporate_email FROM accounts WHERE id = ?").bind(row.account_id).first();
    if (account) {
      const cookie = await createSessionCookie(env, {
        sessionType: "client",
        accountId: row.account_id,
        email: account.corporate_email,
        cookieName: CLIENT_COOKIE,
        ttlSec: CLIENT_SESSION_TTL_SEC
      });
      headers.set("Set-Cookie", cookie);
    }
  }

  return new Response(null, { status: 302, headers });
}

async function handleVerifyEmailCode(request, env) {
  const body = await readJson(request);
  const code = cleanStr(body?.code, 12).replace(/\s+/g, "");
  const emailType = body?.emailType === "gmail" ? "gmail" : "corporate";
  const client = await getClientSession(request, env);
  let targetEmail = normalizeEmail(body?.email || "");

  if (!targetEmail && client) {
    const acc = await env.DB.prepare("SELECT corporate_email, gmail_email FROM accounts WHERE id = ?").bind(client.account_id).first();
    if (acc) {
      targetEmail = emailType === "gmail" ? acc.gmail_email : acc.corporate_email;
    }
  }

  if (!targetEmail || !/^\d{6}$/.test(code)) {
    return json({ ok: false, error: "Please enter the valid 6-digit verification code." }, 400);
  }

  const codeHash = await sha256Hex(code);
  const row = await env.DB.prepare(
    `SELECT * FROM verification_tokens
     WHERE email = ? AND email_type = ? AND used_at IS NULL
     ORDER BY created_at DESC LIMIT 1`
  ).bind(targetEmail, emailType).first();

  if (!row || new Date(row.expires_at).getTime() < Date.now() || !(await timingSafeEqualStr(row.code_hash, codeHash))) {
    return json({ ok: false, error: "Invalid or expired verification code. Please check your inbox or request a new code." }, 400);
  }

  await completeEmailVerification(env, row);
  const account = row.account_id
    ? await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(row.account_id).first()
    : null;

  return json({
    ok: true,
    verifiedType: emailType,
    account: account ? sanitizeAccount(account) : null
  });
}

async function handleResendVerification(request, env) {
  const body = await readJson(request);
  const emailType = body?.emailType === "gmail" ? "gmail" : "corporate";
  const client = await getClientSession(request, env);
  if (!client) {
    return json({ ok: false, error: "Please sign in to resend verification emails." }, 401);
  }

  const account = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(client.account_id).first();
  if (!account) {
    return json({ ok: false, error: "Account not found." }, 404);
  }

  const targetEmail = emailType === "gmail" ? account.gmail_email : account.corporate_email;
  if (!targetEmail) {
    return json({ ok: false, error: "No email address is saved for that field yet." }, 400);
  }

  if ((emailType === "corporate" && account.corporate_email_verified === 1) ||
      (emailType === "gmail" && account.gmail_email_verified === 1)) {
    return json({ ok: true, alreadyVerified: true });
  }

  // Throttle resends to once per 30 seconds per email+type
  const recent = await env.DB.prepare(
    `SELECT created_at FROM verification_tokens
     WHERE email = ? AND email_type = ?
     ORDER BY created_at DESC LIMIT 1`
  ).bind(targetEmail, emailType).first();

  if (recent && Date.now() - new Date(recent.created_at).getTime() < 30000) {
    return json({ ok: false, error: "A verification email was just sent. Please wait 30 seconds before requesting another." }, 429);
  }

  const sent = await issueAndSendVerificationEmail(env, {
    accountId: account.id,
    email: targetEmail,
    emailType,
    fullName: account.full_name
  });

  if (!sent) {
    return json({ ok: false, error: "Could not send verification email right now. Please try again shortly." }, 502);
  }

  return json({ ok: true, email: targetEmail, emailType });
}

async function completeEmailVerification(env, tokenRow) {
  const now = new Date().toISOString();
  await env.DB.prepare("UPDATE verification_tokens SET used_at = ? WHERE id = ?").bind(now, tokenRow.id).run();

  if (!tokenRow.account_id) return;

  if (tokenRow.email_type === "corporate") {
    await env.DB.prepare(
      `UPDATE accounts
       SET corporate_email_verified = 1,
           corporate_email_verified_at = ?,
           status = CASE WHEN status IN ('in_progress', 'submitted') THEN 'verified' ELSE status END,
           updated_at = ?
       WHERE id = ? AND corporate_email = ?`
    ).bind(now, now, tokenRow.account_id, tokenRow.email).run();

    await env.DB.prepare(
      `UPDATE onboarding_attempts
       SET status = 'verified', updated_at = ?
       WHERE account_id = ? AND status = 'submitted'`
    ).bind(now, tokenRow.account_id).run();
  } else if (tokenRow.email_type === "gmail") {
    await env.DB.prepare(
      `UPDATE accounts
       SET gmail_email_verified = 1,
           gmail_email_verified_at = ?,
           updated_at = ?
       WHERE id = ? AND gmail_email = ?`
    ).bind(now, now, tokenRow.account_id, tokenRow.email).run();
  }
}

// ============================================================================
// CLIENT PORTAL AUTH & SELF-SERVICE PROFILE
// ============================================================================
async function handleClientPasswordLogin(request, env) {
  const body = await readJson(request);
  const email = normalizeEmail(body?.email || "");
  const password = typeof body?.password === "string" ? body.password : "";

  if (!isValidEmail(email) || !password) {
    return json({ ok: false, error: "Please enter both your email address and password." }, 400);
  }

  const account = await env.DB.prepare(
    "SELECT * FROM accounts WHERE corporate_email = ? OR gmail_email = ? LIMIT 1"
  ).bind(email, email).first();

  if (!account || !account.password_hash || !(await verifyPassword(password, account.password_hash))) {
    return json({ ok: false, error: "Invalid email or password. If you didn't set a password during onboarding, use the 6-digit email sign-in code below." }, 401);
  }

  const now = new Date().toISOString();
  await env.DB.prepare("UPDATE accounts SET last_login_at = ? WHERE id = ?").bind(now, account.id).run();

  const cookie = await createSessionCookie(env, {
    sessionType: "client",
    accountId: account.id,
    email: account.corporate_email,
    cookieName: CLIENT_COOKIE,
    ttlSec: CLIENT_SESSION_TTL_SEC
  });

  return json({ ok: true, account: sanitizeAccount(account) }, 200, { "Set-Cookie": cookie });
}

async function handleClientRequestCode(request, env, ctx) {
  const body = await readJson(request);
  const email = normalizeEmail(body?.email || "");
  if (!isValidEmail(email)) {
    return json({ ok: false, error: "Please enter a valid email address." }, 400);
  }

  const account = await env.DB.prepare(
    "SELECT id, full_name, corporate_email, gmail_email FROM accounts WHERE corporate_email = ? OR gmail_email = ? LIMIT 1"
  ).bind(email, email).first();

  if (account) {
    const code = generateSixDigitCode();
    const token = generateRandomToken();
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + LOGIN_CODE_TTL_MS).toISOString();

    await env.DB.prepare(
      `INSERT INTO verification_tokens (id, account_id, email, email_type, token_hash, code_hash, expires_at, created_at)
       VALUES (?, ?, ?, 'client_login', ?, ?, ?, ?)`
    ).bind(crypto.randomUUID(), account.id, email, await sha256Hex(token), await sha256Hex(code), expiresAt, now).run();

    ctx.waitUntil(
      sendEmail(env, {
        to: email,
        subject: `Your Sign-In Code (${code}) — A-B-Sy FABER Consulting`,
        html: renderBrandedEmail({
          eyebrow: "CLIENT PORTAL SIGN-IN",
          title: "Your One-Time Sign-In Code",
          greeting: `Dear ${account.full_name || "Client"},`,
          bodyHtml: `
            <p>Use the 6-digit verification code below to sign in to your A-B-Sy FABER Consulting onboarding account and review or update your information:</p>
            <div style="margin:24px 0;padding:18px;text-align:center;background:#0D1526;border:1px solid rgba(229,184,91,0.45);border-radius:8px;">
              <span style="font-size:30px;font-weight:700;letter-spacing:8px;color:#E5B85B;font-family:Georgia,serif;">${code}</span>
            </div>
            <p style="font-size:13px;color:#CBD5E1;">This code expires in 15 minutes. If you did not request this code, you may safely ignore this message.</p>
          `
        })
      }).catch((err) => {
        console.error(JSON.stringify({ event: "client_code_send_failed", error: String(err?.message || err) }));
      })
    );
  }

  // Generic success response to prevent account enumeration
  return json({
    ok: true,
    message: "If an account exists for that email address, a 6-digit sign-in code has been sent."
  });
}

async function handleClientVerifyLoginCode(request, env) {
  const body = await readJson(request);
  const email = normalizeEmail(body?.email || "");
  const code = cleanStr(body?.code, 12).replace(/\s+/g, "");

  if (!isValidEmail(email) || !/^\d{6}$/.test(code)) {
    return json({ ok: false, error: "Please enter your email address and the 6-digit code." }, 400);
  }

  const row = await env.DB.prepare(
    `SELECT * FROM verification_tokens
     WHERE email = ? AND email_type = 'client_login' AND used_at IS NULL
     ORDER BY created_at DESC LIMIT 1`
  ).bind(email).first();

  const codeHash = await sha256Hex(code);
  if (!row || new Date(row.expires_at).getTime() < Date.now() || !(await timingSafeEqualStr(row.code_hash, codeHash))) {
    return json({ ok: false, error: "Invalid or expired sign-in code." }, 401);
  }

  const now = new Date().toISOString();
  await env.DB.prepare("UPDATE verification_tokens SET used_at = ? WHERE id = ?").bind(now, row.id).run();

  const account = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(row.account_id).first();
  if (!account) {
    return json({ ok: false, error: "Account not found." }, 404);
  }

  // Completing an email login code also confirms ownership of that specific email address!
  if (email === account.corporate_email && account.corporate_email_verified !== 1) {
    await env.DB.prepare(
      `UPDATE accounts
       SET corporate_email_verified = 1, corporate_email_verified_at = ?,
           status = CASE WHEN status IN ('in_progress', 'submitted') THEN 'verified' ELSE status END,
           last_login_at = ?, updated_at = ?
       WHERE id = ?`
    ).bind(now, now, now, account.id).run();
    await env.DB.prepare("UPDATE onboarding_attempts SET status = 'verified', updated_at = ? WHERE account_id = ? AND status = 'submitted'").bind(now, account.id).run();
  } else if (email === account.gmail_email && account.gmail_email_verified !== 1) {
    await env.DB.prepare(
      "UPDATE accounts SET gmail_email_verified = 1, gmail_email_verified_at = ?, last_login_at = ?, updated_at = ? WHERE id = ?"
    ).bind(now, now, now, account.id).run();
  } else {
    await env.DB.prepare("UPDATE accounts SET last_login_at = ? WHERE id = ?").bind(now, account.id).run();
  }

  const refreshed = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(account.id).first();
  const cookie = await createSessionCookie(env, {
    sessionType: "client",
    accountId: refreshed.id,
    email: refreshed.corporate_email,
    cookieName: CLIENT_COOKIE,
    ttlSec: CLIENT_SESSION_TTL_SEC
  });

  return json({ ok: true, account: sanitizeAccount(refreshed) }, 200, { "Set-Cookie": cookie });
}

async function handleGetMyAccount(request, env) {
  const client = await getClientSession(request, env);
  if (!client) {
    return json({ ok: false, authenticated: false }, 401);
  }

  const account = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(client.account_id).first();
  if (!account) {
    return json({ ok: false, authenticated: false }, 401);
  }

  return json({ ok: true, authenticated: true, account: sanitizeAccount(account) });
}

async function handleUpdateMyProfile(request, env, ctx) {
  const client = await getClientSession(request, env);
  if (!client) {
    return json({ ok: false, error: "Please sign in to update your account." }, 401);
  }

  const existing = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(client.account_id).first();
  if (!existing) {
    return json({ ok: false, error: "Account not found." }, 404);
  }

  const body = await readJson(request);
  if (!body || typeof body !== "object") {
    return json({ ok: false, error: "Invalid request payload." }, 400);
  }

  const fullName = cleanStr(body.fullName, 160);
  const role = cleanStr(body.role, 80);
  const corporateEmail = normalizeEmail(body.corporateEmail || existing.corporate_email);
  const gmailEmail = normalizeEmail(body.gmailEmail ?? existing.gmail_email ?? "");
  const phone = cleanStr(body.phone, 60);
  const company = cleanStr(body.company, 180);
  const country = cleanStr(body.country, 120);
  const pep = cleanStr(body.pep ?? existing.pep, 120);
  const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
  const hasNewsletterField = typeof body.newsletterOptIn === "boolean";
  const nextNewsletterOptIn = hasNewsletterField ? (body.newsletterOptIn ? 1 : 0) : (existing.newsletter_opt_in ? 1 : 0);

  if (!fullName || !role || !isValidEmail(corporateEmail) || !phone || !company || !country) {
    return json({ ok: false, error: "Full name, role, valid corporate email, phone, company, and country are required." }, 400);
  }

  if (gmailEmail && !isValidEmail(gmailEmail)) {
    return json({ ok: false, error: "Please enter a valid Gmail address or leave it blank." }, 400);
  }

  if (newPassword && newPassword.length < 8) {
    return json({ ok: false, error: "New password must be at least 8 characters long." }, 400);
  }

  const corporateChanged = corporateEmail !== existing.corporate_email;
  const gmailChanged = gmailEmail !== (existing.gmail_email || "");

  if (corporateChanged) {
    const conflict = await env.DB.prepare(
      "SELECT id FROM accounts WHERE corporate_email = ? AND id != ?"
    ).bind(corporateEmail, existing.id).first();
    if (conflict) {
      return json({ ok: false, error: "Another account is already registered with that corporate email address." }, 409);
    }
  }

  const now = new Date().toISOString();
  const nextPasswordHash = newPassword ? await hashPassword(newPassword) : existing.password_hash;

  await env.DB.prepare(
    `UPDATE accounts SET
      corporate_email = ?,
      corporate_email_verified = CASE WHEN ? THEN 0 ELSE corporate_email_verified END,
      corporate_email_verified_at = CASE WHEN ? THEN NULL ELSE corporate_email_verified_at END,
      gmail_email = ?,
      gmail_email_verified = CASE WHEN ? THEN 0 ELSE gmail_email_verified END,
      gmail_email_verified_at = CASE WHEN ? THEN NULL ELSE gmail_email_verified_at END,
      password_hash = ?,
      full_name = ?, role = ?, phone = ?, company = ?, country = ?, pep = ?,
      transaction_stage = ?, approx_volume = ?,
      production_site_region = ?, licences_held = ?, annual_production = ?,
      oecd_armed_groups = ?, oecd_child_labour = ?, oecd_forced_labour = ?, oecd_bribery = ?, oecd_smuggling = ?,
      industry_sector = ?, project_country = ?, request_nature = ?,
      entity_jurisdiction = ?, compliance_officer = ?, compliance_email = ?,
      newsletter_opt_in = ?, newsletter_opt_in_at = ?,
      updated_at = ?
    WHERE id = ?`
  ).bind(
    corporateEmail,
    corporateChanged ? 1 : 0, corporateChanged ? 1 : 0,
    gmailEmail,
    gmailChanged ? 1 : 0, gmailChanged ? 1 : 0,
    nextPasswordHash,
    fullName, role, phone, company, country, pep,
    cleanStr(body.transactionStage ?? existing.transaction_stage, 120),
    cleanStr(body.approxVolume ?? existing.approx_volume, 80),
    cleanStr(body.productionSiteRegion ?? existing.production_site_region, 180),
    cleanStr(body.licencesHeld ?? existing.licences_held, 240),
    cleanStr(body.annualProduction ?? existing.annual_production, 120),
    cleanStr(body.oecdArmedGroups ?? existing.oecd_armed_groups, 16),
    cleanStr(body.oecdChildLabour ?? existing.oecd_child_labour, 16),
    cleanStr(body.oecdForcedLabour ?? existing.oecd_forced_labour, 16),
    cleanStr(body.oecdBribery ?? existing.oecd_bribery, 16),
    cleanStr(body.oecdSmuggling ?? existing.oecd_smuggling, 16),
    cleanStr(body.industrySector ?? existing.industry_sector, 180),
    cleanStr(body.projectCountry ?? existing.project_country, 120),
    cleanStr(body.requestNature ?? existing.request_nature, 120),
    cleanStr(body.entityJurisdiction ?? existing.entity_jurisdiction, 200),
    cleanStr(body.complianceOfficer ?? existing.compliance_officer, 160),
    normalizeEmail(body.complianceEmail ?? existing.compliance_email ?? ""),
    nextNewsletterOptIn,
    nextNewsletterOptIn ? (existing.newsletter_opt_in_at || now) : null,
    now, existing.id
  ).run();

  // Keep linked onboarding_attempts up to date for admin visibility
  await env.DB.prepare(
    `UPDATE onboarding_attempts
     SET full_name = ?, role = ?, corporate_email = ?, gmail_email = ?, phone = ?, company = ?, country = ?, updated_at = ?
     WHERE account_id = ?`
  ).bind(fullName, role, corporateEmail, gmailEmail, phone, company, country, now, existing.id).run();

  const verificationSent = { corporate: false, gmail: false };
  if (corporateChanged) {
    verificationSent.corporate = await issueAndSendVerificationEmail(env, {
      accountId: existing.id,
      email: corporateEmail,
      emailType: "corporate",
      fullName
    });
  }
  if (gmailChanged && gmailEmail && gmailEmail !== corporateEmail) {
    verificationSent.gmail = await issueAndSendVerificationEmail(env, {
      accountId: existing.id,
      email: gmailEmail,
      emailType: "gmail",
      fullName
    });
  }

  const updated = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(existing.id).first();
  return json({ ok: true, account: sanitizeAccount(updated), verificationSent });
}

// ============================================================================
// ADMIN AUTH & CONSOLE ENDPOINTS
// ============================================================================
function getAllowedAdminEmails(env) {
  return String(env.ADMIN_EMAILS || "gold@absyfaberconsulting.de,info@absyfaberconsulting.de")
    .split(",")
    .map((e) => normalizeEmail(e))
    .filter(Boolean);
}

async function handleAdminPasswordLogin(request, env) {
  const body = await readJson(request);
  const password = typeof body?.password === "string" ? body.password : "";
  const configuredPassword = String(env.ADMIN_PASSWORD || "");

  if (!configuredPassword) {
    return json({ ok: false, error: "Admin password login is not configured yet. Please use the 6-digit Admin Email Code login." }, 503);
  }

  const [providedDigest, expectedDigest] = await Promise.all([
    sha256Hex(password),
    sha256Hex(configuredPassword)
  ]);

  if (!password || !(await timingSafeEqualStr(providedDigest, expectedDigest))) {
    return json({ ok: false, error: "Invalid admin password." }, 401);
  }

  const adminEmail = getAllowedAdminEmails(env)[0] || "gold@absyfaberconsulting.de";
  const cookie = await createSessionCookie(env, {
    sessionType: "admin",
    accountId: null,
    email: adminEmail,
    cookieName: ADMIN_COOKIE,
    ttlSec: ADMIN_SESSION_TTL_SEC
  });

  return json({ ok: true, email: adminEmail }, 200, { "Set-Cookie": cookie });
}

async function handleAdminRequestCode(request, env, ctx) {
  const body = await readJson(request);
  const allowed = getAllowedAdminEmails(env);
  const requestedEmail = normalizeEmail(body?.email || allowed[0] || "");

  if (!allowed.includes(requestedEmail)) {
    return json({ ok: false, error: "That email address is not authorized for Admin Console access." }, 403);
  }

  const code = generateSixDigitCode();
  const token = generateRandomToken();
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + LOGIN_CODE_TTL_MS).toISOString();

  await env.DB.prepare(
    `INSERT INTO verification_tokens (id, account_id, email, email_type, token_hash, code_hash, expires_at, created_at)
     VALUES (?, NULL, ?, 'admin_login', ?, ?, ?, ?)`
  ).bind(crypto.randomUUID(), requestedEmail, await sha256Hex(token), await sha256Hex(code), expiresAt, now).run();

  const sent = await sendEmail(env, {
    to: requestedEmail,
    subject: `Admin Login Code (${code}) — A-B-Sy FABER Consulting`,
    html: renderBrandedEmail({
      eyebrow: "ADMIN CONSOLE ACCESS",
      title: "Your Admin Login Code",
      greeting: "A-B-Sy FABER Consulting Admin Desk,",
      bodyHtml: `
        <p>Enter the 6-digit code below to sign in to the Onboarding Admin Console:</p>
        <div style="margin:24px 0;padding:18px;text-align:center;background:#0D1526;border:1px solid rgba(229,184,91,0.45);border-radius:8px;">
          <span style="font-size:30px;font-weight:700;letter-spacing:8px;color:#E5B85B;font-family:Georgia,serif;">${code}</span>
        </div>
        <p style="font-size:13px;color:#CBD5E1;">This code expires in 15 minutes.</p>
      `
    })
  });

  if (!sent) {
    return json({ ok: false, error: "Unable to send the admin login code right now." }, 502);
  }

  return json({ ok: true, message: `A 6-digit Admin Login Code has been sent to ${requestedEmail}.` });
}

async function handleAdminVerifyCode(request, env) {
  const body = await readJson(request);
  const allowed = getAllowedAdminEmails(env);
  const email = normalizeEmail(body?.email || allowed[0] || "");
  const code = cleanStr(body?.code, 12).replace(/\s+/g, "");

  if (!allowed.includes(email) || !/^\d{6}$/.test(code)) {
    return json({ ok: false, error: "Please enter an authorized admin email and 6-digit code." }, 400);
  }

  const row = await env.DB.prepare(
    `SELECT * FROM verification_tokens
     WHERE email = ? AND email_type = 'admin_login' AND used_at IS NULL
     ORDER BY created_at DESC LIMIT 1`
  ).bind(email).first();

  const codeHash = await sha256Hex(code);
  if (!row || new Date(row.expires_at).getTime() < Date.now() || !(await timingSafeEqualStr(row.code_hash, codeHash))) {
    return json({ ok: false, error: "Invalid or expired admin login code." }, 401);
  }

  await env.DB.prepare("UPDATE verification_tokens SET used_at = ? WHERE id = ?").bind(new Date().toISOString(), row.id).run();

  const cookie = await createSessionCookie(env, {
    sessionType: "admin",
    accountId: null,
    email,
    cookieName: ADMIN_COOKIE,
    ttlSec: ADMIN_SESSION_TTL_SEC
  });

  return json({ ok: true, email }, 200, { "Set-Cookie": cookie });
}

async function handleAdminOverview(request, env) {
  const admin = await requireAdminSession(request, env);
  if (!admin) {
    return json({ ok: false, error: "Admin authentication required." }, 401);
  }

  const [accountsRes, attemptsRes] = await Promise.all([
    env.DB.prepare("SELECT * FROM accounts ORDER BY updated_at DESC LIMIT 500").all(),
    env.DB.prepare("SELECT * FROM onboarding_attempts ORDER BY updated_at DESC LIMIT 500").all()
  ]);

  const accounts = (accountsRes.results || []).map(sanitizeAccount);
  const attempts = attemptsRes.results || [];

  const stats = {
    totalAccounts: accounts.length,
    verifiedCorporate: accounts.filter((a) => a.corporateEmailVerified).length,
    verifiedGmail: accounts.filter((a) => a.gmailEmailVerified).length,
    awaitingVerification: accounts.filter((a) => !a.corporateEmailVerified).length,
    totalAttempts: attempts.length,
    partialAttempts: attempts.filter((a) => a.status === "started" || a.status === "partial").length,
    newsletterSubscribers: accounts.filter((a) => a.newsletterOptIn).length
  };

  return json({
    ok: true,
    adminEmail: admin.email,
    stats,
    accounts,
    attempts
  });
}

async function handleAdminUpdateAccount(request, env, accountId) {
  const admin = await requireAdminSession(request, env);
  if (!admin) {
    return json({ ok: false, error: "Admin authentication required." }, 401);
  }

  const body = await readJson(request);
  const existing = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(accountId).first();
  if (!existing) {
    return json({ ok: false, error: "Account not found." }, 404);
  }

  const status = cleanStr(body?.status ?? existing.status, 40);
  if (!VALID_ADMIN_STATUSES.has(status)) {
    return json({ ok: false, error: "Invalid status value." }, 400);
  }

  const adminNotes = cleanStr(body?.adminNotes ?? existing.admin_notes, 4000);
  const now = new Date().toISOString();

  await env.DB.prepare(
    "UPDATE accounts SET status = ?, admin_notes = ?, updated_at = ? WHERE id = ?"
  ).bind(status, adminNotes, now, accountId).run();

  const updated = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(accountId).first();
  return json({ ok: true, account: sanitizeAccount(updated) });
}

// ============================================================================
// EMAIL HELPERS (RESEND)
// ============================================================================
async function issueAndSendVerificationEmail(env, { accountId, email, emailType, fullName }) {
  const rawToken = generateRandomToken();
  const code = generateSixDigitCode();
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + VERIFY_TOKEN_TTL_MS).toISOString();

  await env.DB.prepare(
    `INSERT INTO verification_tokens (id, account_id, email, email_type, token_hash, code_hash, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    crypto.randomUUID(),
    accountId,
    email,
    emailType,
    await sha256Hex(rawToken),
    await sha256Hex(code),
    expiresAt,
    now
  ).run();

  const siteUrl = env.SITE_URL || "https://faberconsulting.buildandprotect.workers.dev";
  const verifyLink = `${siteUrl}/api/verify-email?token=${encodeURIComponent(rawToken)}`;
  const isGmail = emailType === "gmail";

  const subject = isGmail
    ? `Verify Your Gmail Address (${code}) — A-B-Sy FABER Consulting`
    : `Verify Your Corporate Email (${code}) — A-B-Sy FABER Consulting`;

  const explanation = isGmail
    ? `<p>You provided this Gmail address for Google Workspace collaboration with A-B-Sy FABER Consulting — we use your Gmail address for <strong>sharing Google Docs, scheduling calls, and calling directly using Google Meet</strong>.</p>`
    : `<p>Your A-B-Sy FABER Consulting client onboarding account has been automatically created. Please verify your corporate email address so our advisory desk can activate your file and communicate with you securely.</p>`;

  return sendEmail(env, {
    to: email,
    subject,
    html: renderBrandedEmail({
      eyebrow: isGmail ? "GMAIL COLLABORATION VERIFICATION" : "CORPORATE EMAIL VERIFICATION",
      title: isGmail ? "Verify Your Gmail Address" : "Verify Your Corporate Email Address",
      greeting: `Dear ${fullName || "Client"},`,
      bodyHtml: `
        ${explanation}
        <p style="margin:24px 0;">
          <a href="${verifyLink}" style="display:inline-block;padding:13px 26px;background:#E5B85B;color:#0B1220;font-weight:700;text-decoration:none;border-radius:6px;font-size:15px;">
            Verify ${isGmail ? "Gmail" : "Corporate Email"} Address →
          </a>
        </p>
        <p style="font-size:14px;color:#CBD5E1;">Or enter this 6-digit verification code on the onboarding page or inside your Client Account:</p>
        <div style="margin:18px 0;padding:16px;text-align:center;background:#0D1526;border:1px solid rgba(229,184,91,0.45);border-radius:8px;">
          <span style="font-size:28px;font-weight:700;letter-spacing:8px;color:#E5B85B;font-family:Georgia,serif;">${code}</span>
        </div>
        <p style="font-size:13px;color:#CBD5E1;">You can sign in anytime at <a href="${siteUrl}/onboarding/account/" style="color:#E5B85B;">${siteUrl}/onboarding/account/</a> to update your contact details, Gmail address, or compliance profile.</p>
      `
    })
  });
}

function renderEmailTableRows(rows) {
  const filtered = rows.filter(([, val]) => val !== null && val !== undefined && String(val).trim() !== "");
  return filtered
    .map(([label, val, opts = {}], idx) => {
      const border = idx < filtered.length - 1 ? "border-bottom:1px solid rgba(255,255,255,0.08);" : "";
      const color = opts.highlight ? "#E5B85B" : (opts.warn ? "#FCA5A5" : "#FAF8F4");
      const weight = opts.bold ? "font-weight:600;" : "";
      const valHtml = opts.rawHtml ? String(val) : escapeHtml(val);
      return `<tr><td style="padding:8px 12px 8px 0;color:#94A3B8;vertical-align:top;width:38%;${border}">${escapeHtml(label)}</td><td style="padding:8px 0;color:${color};${weight}vertical-align:top;${border}">${valHtml}</td></tr>`;
    })
    .join("");
}

async function sendAdminNewOnboardingEmail(env, {
  isNewAccount,
  corporateEmail,
  gmailEmail,
  corporateNeedsVerify,
  ipCountry,
  budgetConscious,
  extraPassports,
  fields
}) {
  const to = env.NOTIFICATION_EMAIL_TO || "onboarding@absyfaberconsulting.de";
  const siteUrl = env.SITE_URL || "https://faberconsulting.buildandprotect.workers.dev";
  const isMandate = fields.personaKey === "mandate" || fields.personaKey === "intermediary";
  const isBuyerType = fields.personaKey === "buyer" || fields.personaKey === "family_office";
  const isProducer = fields.personaKey === "producer";
  const isIndustrial = fields.personaKey === "industrial";
  const isInstitutional = fields.personaKey === "institutional";

  const phoneDigits = String(fields.phone || "").replace(/[^\d]/g, "");
  const phoneHtml = phoneDigits
    ? `${escapeHtml(fields.phone)} &nbsp;<a href="https://wa.me/${phoneDigits}" style="color:#E5B85B;text-decoration:underline;font-size:12px;">Open WhatsApp →</a>`
    : escapeHtml(fields.phone);

  const requestRows = [
    ["Profile / Persona", fields.persona || "Not specified", { bold: true }],
    ["Selected Service", `${fields.recommendedTier || "Not specified"}${fields.tierPrice ? ` (${fields.tierPrice})` : ""}`, { highlight: true, bold: true }],
    ["What They Are Looking For", fields.challenge || "Direct catalog selection", { bold: true }],
    ["Priority / Urgent (24–48 h)", fields.urgent === "Yes" ? "YES — Urgent Priority Requested" : "No", { highlight: fields.urgent === "Yes", bold: fields.urgent === "Yes" }],
    ["Budget-Conscious Screening", budgetConscious === "Yes" ? "Yes" : ""],
    ["Extra Passport Checks Needed", extraPassports === "Yes" ? "Yes" : ""],
    ["Submission Source", fields.source]
  ];

  const identityRows = [
    ["Full Name & Role", `${fields.fullName} (${fields.role})`, { bold: true }],
    ["Company / Entity", fields.company],
    ["Country / Jurisdiction", fields.country],
    ["Corporate Email", `<a href="mailto:${escapeHtml(corporateEmail)}" style="color:#E5B85B;text-decoration:underline;">${escapeHtml(corporateEmail)}</a>`, { rawHtml: true }],
    ["Gmail (Docs / Calendar / Meet)", gmailEmail ? escapeHtml(gmailEmail) : "Not provided yet", { rawHtml: true }],
    ["Phone / WhatsApp", phoneHtml, { rawHtml: true }],
    ["PEP Self-Declaration", fields.pep, { warn: /politically exposed/i.test(fields.pep || "") }],
    ["Origin Country (IP)", ipCountry || ""]
  ];

  let profileSectionTitle = "";
  let profileRows = [];

  if (isMandate) {
    profileSectionTitle = "Mandate &amp; Facilitator Details";
    profileRows = [
      ["Current Advisory Focus", fields.transactionStage],
      ["Mandate / Introduction Scope", fields.requestNature],
      ["Target Market(s) / Corridor", fields.projectCountry],
      ["Sanctions Compliance", fields.sanctionsDeclaration],
      ["Lawful Fee Origin & AML/OECD", fields.fundsDeclaration]
    ];
  } else if (isBuyerType) {
    profileSectionTitle = "Buyer / Investor Transaction Profile";
    profileRows = [
      ["Intended Transaction Stage", fields.transactionStage],
      ["Approximate Transaction Interest", fields.approxVolume],
      ["Sanctions Compliance", fields.sanctionsDeclaration],
      ["Lawful Origin of Funds", fields.fundsDeclaration]
    ];
  } else if (isProducer) {
    profileSectionTitle = "Producer &amp; OECD Annex II Disclosures";
    const oecdItems = [
      ["OECD — Armed Groups / Security", fields.oecdArmedGroups],
      ["OECD — Child Labour Risk", fields.oecdChildLabour],
      ["OECD — Forced Labour Risk", fields.oecdForcedLabour],
      ["OECD — Bribery / Tax Irregularities", fields.oecdBribery],
      ["OECD — Uncertified Routes / Smuggling", fields.oecdSmuggling]
    ].map(([label, val]) => [label, val, { warn: val === "Yes", bold: val === "Yes" }]);

    profileRows = [
      ["Production Site / Region", fields.productionSiteRegion],
      ["Rough Annual Production", fields.annualProduction],
      ["Licences / Permits Held", fields.licencesHeld],
      ...oecdItems
    ];
  } else if (isIndustrial) {
    profileSectionTitle = "Industrial Project Details";
    profileRows = [
      ["Industry Sector", fields.industrySector],
      ["Project Country", fields.projectCountry],
      ["Nature of Request", fields.requestNature]
    ];
  } else if (isInstitutional) {
    profileSectionTitle = "Institutional Governance &amp; Compliance Desk";
    profileRows = [
      ["Legal Entity & Jurisdiction", fields.entityJurisdiction],
      ["Compliance Officer", fields.complianceOfficer],
      ["Compliance Officer Email", fields.complianceEmail],
      ["Engagement Reason", fields.requestNature]
    ];
  }

  const profileTableHtml = profileRows.some(([, v]) => v)
    ? `
      <div style="margin:22px 0 8px;font-size:11px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:#E5B85B;">${profileSectionTitle}</div>
      <table style="width:100%;border-collapse:collapse;margin:0 0 18px;font-size:14px;">
        ${renderEmailTableRows(profileRows)}
      </table>
    `
    : "";

  const statusRows = [
    ["Email Verification", corporateNeedsVerify ? "Pending (verification link & 6-digit code sent)" : "Already verified"],
    ["Newsletter (Partnerships & Offers)", fields.newsletterOptIn ? "Opted In" : "Not subscribed", { highlight: fields.newsletterOptIn }],
    ["GDPR Consent", fields.gdprConsent]
  ];

  const urgentPrefix = fields.urgent === "Yes" ? "[URGENT] " : "";

  return sendEmail(env, {
    to,
    replyTo: corporateEmail,
    subject: `${urgentPrefix}[Onboarding ${isNewAccount ? "New Client" : "Updated"}] ${fields.fullName} — ${fields.company} (${fields.recommendedTier})`,
    html: renderBrandedEmail({
      eyebrow: "ADMIN NOTIFICATION · COMPLETED CLIENT ONBOARDING",
      title: isNewAccount ? "New Client Completed Onboarding" : "Client Updated Onboarding Dossier",
      greeting: "A-B-Sy FABER Consulting Advisory Desk,",
      bodyHtml: `
        <p>A client has completed onboarding. Here is the full summary of what they are looking for, who they are, and their compliance disclosures:</p>

        <div style="margin:18px 0;padding:16px 18px;background:#0D1526;border:1px solid rgba(229,184,91,0.45);border-radius:8px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:#E5B85B;margin-bottom:8px;">What They Are Looking For</div>
          <table style="width:100%;border-collapse:collapse;font-size:14px;">
            ${renderEmailTableRows(requestRows)}
          </table>
        </div>

        <div style="margin:22px 0 8px;font-size:11px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:#E5B85B;">Who They Are</div>
        <table style="width:100%;border-collapse:collapse;margin:0 0 18px;font-size:14px;">
          ${renderEmailTableRows(identityRows)}
        </table>

        ${profileTableHtml}

        <div style="margin:22px 0 8px;font-size:11px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:#E5B85B;">Account &amp; Consent Status</div>
        <table style="width:100%;border-collapse:collapse;margin:0 0 22px;font-size:14px;">
          ${renderEmailTableRows(statusRows)}
        </table>

        <p style="margin:20px 0 0;">
          <a href="${siteUrl}/onboarding/admin/" style="display:inline-block;padding:12px 20px;background:#E5B85B;color:#0B1220;font-weight:700;text-decoration:none;border-radius:6px;font-size:14px;margin-right:8px;">
            Open Admin Console →
          </a>
          <a href="mailto:${escapeHtml(corporateEmail)}?subject=${encodeURIComponent(`Re: ${fields.recommendedTier} — A-B-Sy FABER Consulting`)}" style="display:inline-block;padding:11px 18px;background:transparent;color:#F7EEDB;border:1px solid rgba(229,184,91,0.55);font-weight:600;text-decoration:none;border-radius:6px;font-size:14px;">
            Reply to Client
          </a>
        </p>
      `
    })
  });
}

async function sendEmail(env, { to, replyTo, subject, html }) {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn(JSON.stringify({ event: "resend_missing_key", to, subject }));
    return false;
  }

  const toList = Array.isArray(to)
    ? to.map((e) => String(e).trim()).filter(Boolean)
    : String(to || "")
        .split(",")
        .map((e) => e.trim())
        .filter(Boolean);

  if (toList.length === 0) {
    console.warn(JSON.stringify({ event: "resend_missing_recipient", subject }));
    return false;
  }

  const from = env.NOTIFICATION_EMAIL_FROM || "A-B-Sy FABER Consulting <notifications@absyfaberconsulting.de>";
  const payload = { from, to: toList, subject, html };
  if (replyTo && isValidEmail(replyTo)) {
    payload.reply_to = replyTo;
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    console.error(JSON.stringify({ event: "resend_error", status: res.status, to: toList, body: errText.slice(0, 300) }));
    return false;
  }
  return true;
}

function renderBrandedEmail({ eyebrow, title, greeting, bodyHtml }) {
  return `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:24px 12px;background-color:#0B1220;color:#FAF8F4;font-family:Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;line-height:1.6;">
  <div style="max-width:600px;margin:0 auto;background:#131D31;border:1px solid rgba(229,184,91,0.35);border-radius:12px;overflow:hidden;">
    <div style="padding:22px 28px;background:#0B1220;border-bottom:1px solid rgba(229,184,91,0.30);">
      <div style="font-family:Georgia,'Playfair Display',serif;font-size:19px;font-weight:700;color:#F7EEDB;letter-spacing:0.04em;">A-B-Sy FABER Consulting</div>
      <div style="font-size:11px;letter-spacing:0.18em;text-transform:uppercase;color:#E5B85B;margin-top:4px;">Advisory &amp; Due Diligence · #buildandprotect</div>
    </div>
    <div style="padding:28px;">
      <div style="font-size:11px;font-weight:700;letter-spacing:0.16em;text-transform:uppercase;color:#E5B85B;margin-bottom:8px;">${escapeHtml(eyebrow)}</div>
      <h1 style="margin:0 0 16px;font-family:Georgia,'Playfair Display',serif;font-size:24px;line-height:1.25;color:#FAF8F4;">${escapeHtml(title)}</h1>
      <p style="margin:0 0 14px;color:#FAF8F4;">${escapeHtml(greeting)}</p>
      <div style="color:#FAF8F4;font-size:15px;">${bodyHtml}</div>
    </div>
    <div style="padding:18px 28px;background:#0D1526;border-top:1px solid rgba(255,255,255,0.08);font-size:12px;color:#94A3B8;">
      A-B-Sy FABER Consulting · Friedhofstraße 13, 63263 Neu-Isenburg, Germany · gold@absyfaberconsulting.de · +49 1521 8486040
    </div>
  </div>
</body>
</html>`;
}

// ============================================================================
// SESSION & CRYPTO UTILITIES (WEB CRYPTO — ZERO EXTERNAL DEPS)
// ============================================================================
async function createSessionCookie(env, { sessionType, accountId, email, cookieName, ttlSec }) {
  const rawToken = generateRandomToken();
  const tokenHash = await sha256Hex(rawToken);
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + ttlSec * 1000).toISOString();

  await env.DB.prepare(
    `INSERT INTO sessions (id, token_hash, session_type, account_id, email, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(crypto.randomUUID(), tokenHash, sessionType, accountId, email, expiresAt, now).run();

  return `${cookieName}=${rawToken}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${ttlSec}`;
}

async function getSession(request, env, cookieName, expectedType) {
  const rawToken = parseCookie(request.headers.get("Cookie"), cookieName);
  if (!rawToken) return null;

  const tokenHash = await sha256Hex(rawToken);
  const row = await env.DB.prepare(
    "SELECT * FROM sessions WHERE token_hash = ? AND session_type = ?"
  ).bind(tokenHash, expectedType).first();

  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(row.id).run();
    return null;
  }
  return row;
}

async function getClientSession(request, env) {
  return getSession(request, env, CLIENT_COOKIE, "client");
}

async function requireAdminSession(request, env) {
  return getSession(request, env, ADMIN_COOKIE, "admin");
}

async function handleLogout(request, env, cookieName) {
  const rawToken = parseCookie(request.headers.get("Cookie"), cookieName);
  if (rawToken) {
    const tokenHash = await sha256Hex(rawToken);
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
  }
  return json(
    { ok: true },
    200,
    { "Set-Cookie": `${cookieName}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` }
  );
}

function generateRandomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function generateSixDigitCode() {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return String(100000 + (bytes[0] % 900000));
}

async function sha256Hex(input) {
  const data = new TextEncoder().encode(String(input));
  const hash = await crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(hash));
}

async function hashPassword(password) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    key,
    256
  );
  return `pbkdf2_sha256:100000:${bytesToHex(salt)}:${bytesToHex(new Uint8Array(bits))}`;
}

async function verifyPassword(password, storedHash) {
  const parts = String(storedHash || "").split(":");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Number(parts[1]);
  const salt = hexToBytes(parts[2]);
  const expectedHex = parts[3];
  if (!iterations || !salt || !expectedHex) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256
  );
  const actualHex = bytesToHex(new Uint8Array(bits));
  return timingSafeEqualStr(actualHex, expectedHex);
}

async function timingSafeEqualStr(a, b) {
  const aBytes = new TextEncoder().encode(String(a || ""));
  const bBytes = new TextEncoder().encode(String(b || ""));
  if (aBytes.length !== bBytes.length) return false;
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(aBytes, bBytes);
  }
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) diff |= aBytes[i] ^ bBytes[i];
  return diff === 0;
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
  if (!hex || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

// ============================================================================
// DATA HELPERS
// ============================================================================
async function upsertSubmittedAttempt(env, { sessionKey, accountId, fields, corporateEmail, gmailEmail, status, payloadJson, ipCountry, userAgent, now }) {
  const existing = await env.DB.prepare(
    "SELECT id FROM onboarding_attempts WHERE session_key = ?"
  ).bind(sessionKey).first();

  if (existing) {
    await env.DB.prepare(
      `UPDATE onboarding_attempts
       SET account_id = ?, step_reached = 6, status = ?,
           persona = ?, challenge = ?, recommended_tier = ?, tier_price = ?, urgent = ?,
           full_name = ?, role = ?, corporate_email = ?, gmail_email = ?, phone = ?, company = ?, country = ?,
           payload_json = ?, ip_country = COALESCE(NULLIF(?, ''), ip_country), updated_at = ?
       WHERE id = ?`
    ).bind(
      accountId, status,
      fields.persona, fields.challenge, fields.recommendedTier, fields.tierPrice, fields.urgent,
      fields.fullName, fields.role, corporateEmail, gmailEmail, fields.phone, fields.company, fields.country,
      payloadJson, ipCountry, now, existing.id
    ).run();
    return;
  }

  await env.DB.prepare(
    `INSERT INTO onboarding_attempts (
      id, session_key, account_id, step_reached, status,
      persona, challenge, recommended_tier, tier_price, urgent,
      full_name, role, corporate_email, gmail_email, phone, company, country,
      payload_json, ip_country, user_agent, created_at, updated_at
    ) VALUES (?, ?, ?, 6, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    crypto.randomUUID(), sessionKey, accountId, status,
    fields.persona, fields.challenge, fields.recommendedTier, fields.tierPrice, fields.urgent,
    fields.fullName, fields.role, corporateEmail, gmailEmail, fields.phone, fields.company, fields.country,
    payloadJson, ipCountry, userAgent, now, now
  ).run();
}

function extractAccountFields(body, now) {
  return {
    fullName: cleanStr(body.fullName, 160),
    role: cleanStr(body.role, 80),
    phone: cleanStr(body.phone, 60),
    company: cleanStr(body.company, 180),
    country: cleanStr(body.country, 120),
    pep: cleanStr(body.pep, 120),
    persona: cleanStr(body.persona, 120),
    personaKey: cleanStr(body.personaKey, 40),
    challenge: cleanStr(body.challenge, 320),
    recommendedTier: cleanStr(body.recommendedTier, 180),
    tierPrice: cleanStr(body.tierPrice, 80),
    urgent: body.urgent === "Yes" || body.urgent === true ? "Yes" : "No",
    transactionStage: cleanStr(body.transactionStage, 120),
    approxVolume: cleanStr(body.approxVolume, 80),
    sanctionsDeclaration: cleanStr(body.sanctionsDeclaration, 40),
    fundsDeclaration: cleanStr(body.fundsDeclaration, 40),
    productionSiteRegion: cleanStr(body.productionSiteRegion, 180),
    licencesHeld: cleanStr(body.licencesHeld, 240),
    annualProduction: cleanStr(body.annualProduction, 120),
    oecdArmedGroups: cleanStr(body.oecdArmedGroups, 16),
    oecdChildLabour: cleanStr(body.oecdChildLabour, 16),
    oecdForcedLabour: cleanStr(body.oecdForcedLabour, 16),
    oecdBribery: cleanStr(body.oecdBribery, 16),
    oecdSmuggling: cleanStr(body.oecdSmuggling, 16),
    industrySector: cleanStr(body.industrySector, 180),
    projectCountry: cleanStr(body.projectCountry, 120),
    requestNature: cleanStr(body.requestNature, 120),
    entityJurisdiction: cleanStr(body.entityJurisdiction, 200),
    complianceOfficer: cleanStr(body.complianceOfficer, 160),
    complianceEmail: normalizeEmail(body.complianceEmail || ""),
    gdprConsent: cleanStr(body.gdprConsent, 120) || `Consented (${now})`,
    newsletterOptIn: Boolean(body.newsletterOptIn),
    source: cleanStr(body.source, 120) || "Website Recommender"
  };
}

function sanitizeAccount(row) {
  if (!row) return null;
  return {
    id: row.id,
    corporateEmail: row.corporate_email,
    gmailEmail: row.gmail_email || "",
    corporateEmailVerified: row.corporate_email_verified === 1,
    corporateEmailVerifiedAt: row.corporate_email_verified_at || null,
    gmailEmailVerified: row.gmail_email_verified === 1,
    gmailEmailVerifiedAt: row.gmail_email_verified_at || null,
    hasPassword: Boolean(row.password_hash),
    fullName: row.full_name,
    role: row.role,
    phone: row.phone,
    company: row.company,
    country: row.country,
    pep: row.pep,
    persona: row.persona,
    personaKey: row.persona_key,
    challenge: row.challenge,
    recommendedTier: row.recommended_tier,
    tierPrice: row.tier_price,
    urgent: row.urgent,
    transactionStage: row.transaction_stage,
    approxVolume: row.approx_volume,
    sanctionsDeclaration: row.sanctions_declaration,
    fundsDeclaration: row.funds_declaration,
    productionSiteRegion: row.production_site_region,
    licencesHeld: row.licences_held,
    annualProduction: row.annual_production,
    oecdArmedGroups: row.oecd_armed_groups,
    oecdChildLabour: row.oecd_child_labour,
    oecdForcedLabour: row.oecd_forced_labour,
    oecdBribery: row.oecd_bribery,
    oecdSmuggling: row.oecd_smuggling,
    industrySector: row.industry_sector,
    projectCountry: row.project_country,
    requestNature: row.request_nature,
    entityJurisdiction: row.entity_jurisdiction,
    complianceOfficer: row.compliance_officer,
    complianceEmail: row.compliance_email,
    gdprConsent: row.gdpr_consent,
    newsletterOptIn: row.newsletter_opt_in === 1,
    newsletterOptInAt: row.newsletter_opt_in_at || null,
    status: row.status,
    adminNotes: row.admin_notes || "",
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastLoginAt: row.last_login_at
  };
}

function parseCookie(cookieHeader, name) {
  if (!cookieHeader) return "";
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return "";
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function cleanStr(val, maxLen) {
  if (val === null || val === undefined) return "";
  return String(val).trim().slice(0, maxLen);
}

function normalizeEmail(val) {
  return cleanStr(val, 254).toLowerCase();
}

function isValidEmail(val) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(val || "").trim());
}

function safeJsonStringify(obj, maxLen) {
  try {
    const str = JSON.stringify(obj);
    return str.length > maxLen ? str.slice(0, maxLen) : str;
  } catch {
    return "{}";
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
      ...extraHeaders
    }
  });
}
