/**
 * A-B-Sy FABER Consulting — Cloudflare Worker API, Edge i18n HTMLRewriter & Static Asset Router
 * Handles:
 *  - Multi-language edge URL routing (/fr/*, /sw/*, /de/*, /it/*, default EN at /*) + HTMLRewriter SSR
 *  - Onboarding attempt tracking (partial & completed)
 *  - Automatic client account creation & profile updates (with preferred_lang persistence)
 *  - Dual-email verification (Corporate email + Gmail for Google Docs / Calendar / Meet) via Resend in user's language
 *  - Client Portal & Admin Console authentication (PBKDF2 password + 6-digit email OTP + HttpOnly sessions)
 */

import {
  SUPPORTED_LANGS,
  LANG_LABELS,
  OG_LOCALES,
  PRIVACY_COURTESY,
  normalizeLang,
  parseLocalizedPathname,
  localizePath,
  detectPageKeyFromPath,
  resolveRequestLang,
  apiMsg,
  getEmailCopy
} from "./worker-i18n.js";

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

// Isolate-level cache for static i18n JSON dictionaries fetched from env.ASSETS
const WORKER_DICT_CACHE = new Map();

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      const lang = resolveRequestLang(request);
      try {
        return await handleApi(request, url, env, ctx, lang);
      } catch (err) {
        console.error(JSON.stringify({ event: "api_error", path: url.pathname, error: String(err?.message || err) }));
        return json({ ok: false, error: apiMsg(lang, "internalError") }, 500);
      }
    }

    if (env.ASSETS) {
      return handleLocalizedAssetRequest(request, url, env);
    }

    return new Response("Not found", { status: 404 });
  }
};

// ============================================================================
// MULTI-LANGUAGE EDGE ROUTER & STREAMING HTMLREWRITER
// ============================================================================
const DIRECTORY_CANONICAL_PATHS = new Set([
  "/privacy",
  "/onboarding",
  "/onboarding/account",
  "/onboarding/admin"
]);

async function handleLocalizedAssetRequest(request, url, env) {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return env.ASSETS.fetch(request);
  }

  const { hasPrefix, lang, canonicalPath } = parseLocalizedPathname(url.pathname);

  // Redirect /en and /en/* to canonical default English paths
  if (hasPrefix && lang === "en") {
    const target = `${url.origin}${canonicalPath}${url.search}`;
    return Response.redirect(target, 301);
  }

  // Canonicalize missing trailing slash on language roots (/fr -> /fr/) and directory pages (/fr/privacy -> /fr/privacy/)
  if (hasPrefix && url.pathname === `/${lang}`) {
    return Response.redirect(`${url.origin}/${lang}/${url.search}`, 301);
  }
  if (DIRECTORY_CANONICAL_PATHS.has(canonicalPath)) {
    const withSlash = localizePath(`${canonicalPath}/`, lang);
    return Response.redirect(`${url.origin}${withSlash}${url.search}`, 301);
  }

  const pageKey = detectPageKeyFromPath(canonicalPath);

  // Non-HTML or unknown paths
  if (!pageKey) {
    if (hasPrefix) {
      // Serve localized 404 page for unknown localized URLs (e.g. /fr/unknown)
      return serveRewrittenPage(request, url, env, {
        lang,
        pageKey: "notfound",
        canonicalPath: "/404.html",
        assetPath: "/404.html",
        statusOverride: 404
      });
    }
    return env.ASSETS.fetch(request);
  }

  return serveRewrittenPage(request, url, env, {
    lang,
    pageKey,
    canonicalPath: canonicalPath.endsWith("/index.html")
      ? canonicalPath.slice(0, -"index.html".length)
      : canonicalPath,
    assetPath: canonicalPath
  });
}

async function loadWorkerDict(env, origin, pageKey, lang) {
  if (lang === "en") return null;
  const cacheKey = `${pageKey}.${lang}`;
  if (WORKER_DICT_CACHE.has(cacheKey)) {
    return WORKER_DICT_CACHE.get(cacheKey);
  }
  try {
    const assetReq = new Request(`${origin}/i18n/${pageKey}.${lang}.json`, { method: "GET" });
    const res = await env.ASSETS.fetch(assetReq);
    if (!res.ok) return null;
    const parsed = await res.json();
    WORKER_DICT_CACHE.set(cacheKey, parsed);
    return parsed;
  } catch (err) {
    console.warn(JSON.stringify({ event: "i18n_dict_load_failed", cacheKey, error: String(err?.message || err) }));
    return null;
  }
}

function isLocalizableInternalHref(href) {
  if (!href || !href.startsWith("/") || href.startsWith("//")) return false;
  if (href.startsWith("/api/") || href.startsWith("/i18n/")) return false;
  const pathOnly = href.split(/[?#]/)[0];
  if (/\.[a-z0-9]{2,5}$/i.test(pathOnly) && !/\.html$/i.test(pathOnly)) return false;
  return true;
}

const NAMED_HTML_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  middot: "·",
  rarr: "→",
  larr: "←",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  euro: "€",
  eacute: "é",
  Eacute: "É",
  auml: "ä",
  ouml: "ö",
  uuml: "ü",
  Auml: "Ä",
  Ouml: "Ö",
  Uuml: "Ü",
  szlig: "ß",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  ge: "≥",
  le: "≤",
  times: "×",
  sect: "§"
};

function decodeHtmlEntities(str) {
  if (!str || !str.includes("&")) return str;
  return str.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, ent) => {
    if (ent[0] === "#") {
      const code = ent[1] === "x" || ent[1] === "X" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, ent) ? NAMED_HTML_ENTITIES[ent] : full;
  });
}

function translateFromDict(rawText, dict) {
  if (!dict || !dict.t) return { matched: false, value: rawText };
  const decoded = decodeHtmlEntities(rawText);
  const norm = decoded.replace(/\s+/g, " ").trim();
  if (!norm) return { matched: false, value: rawText };
  const hit = Object.prototype.hasOwnProperty.call(dict.t, norm) ? dict.t[norm] : null;
  if (!hit) return { matched: false, value: rawText };
  const lead = decoded.match(/^\s*/)[0];
  const trail = decoded.match(/\s*$/)[0];
  return { matched: true, value: lead + hit + trail };
}

function buildHreflangTags(siteUrl, canonicalPath) {
  const base = String(siteUrl || "").replace(/\/$/, "");
  const cleanCanonical = canonicalPath.startsWith("/") ? canonicalPath : "/" + canonicalPath;
  const tags = SUPPORTED_LANGS.map((code) => {
    const href = `${base}${localizePath(cleanCanonical, code)}`;
    return `<link rel="alternate" hreflang="${code}" href="${escapeHtml(href)}" />`;
  });
  tags.push(`<link rel="alternate" hreflang="x-default" href="${escapeHtml(`${base}${cleanCanonical}`)}" />`);
  return tags.join("\n  ");
}

async function serveRewrittenPage(request, url, env, { lang, pageKey, canonicalPath, assetPath, statusOverride }) {
  const assetUrl = new URL(assetPath, url.origin);
  const assetReq = new Request(assetUrl.toString(), {
    method: "GET",
    headers: { Accept: "text/html,application/xhtml+xml" }
  });

  const [htmlRes, dict] = await Promise.all([
    env.ASSETS.fetch(assetReq),
    loadWorkerDict(env, url.origin, pageKey, lang)
  ]);

  if (!htmlRes.ok && statusOverride !== 404) {
    return htmlRes;
  }

  const siteUrl = (env.SITE_URL || url.origin).replace(/\/$/, "");
  const localizedFullUrl = `${siteUrl}${localizePath(canonicalPath, lang)}`;
  const isIndexablePage = pageKey === "home" || pageKey === "onboarding" || pageKey === "privacy";
  const hasDict = Boolean(lang !== "en" && dict && dict.t);
  const metaTitle = dict?.meta?.title || "";
  const metaDesc = dict?.meta?.description || "";
  const ogLocale = dict?.meta?.ogLocale || OG_LOCALES[lang] || "en_US";

  // Streaming skip tracker for non-translatable subtrees
  let skipDepth = 0;
  let textBuf = "";
  let bufferedMultiChunk = false;
  let titleBuf = "";
  let originalEnTitle = "";
  let originalEnDesc = "";

  const skipHandler = {
    element(el) {
      skipDepth++;
      el.onEndTag(() => {
        if (skipDepth > 0) skipDepth--;
      });
    }
  };

  let rewriter = new HTMLRewriter()
    .on("html", {
      element(el) {
        el.setAttribute("lang", lang);
        el.setAttribute("data-i18n-lang", lang);
        el.setAttribute("data-i18n-page", pageKey);
        el.setAttribute("data-i18n-ssr", hasDict ? "1" : "0");
      }
    })
    .on("head", {
      element(el) {
        if (isIndexablePage) {
          el.append(`\n  ${buildHreflangTags(siteUrl, canonicalPath)}\n`, { html: true });
        }
      }
    })
    .on("title", {
      element(el) {
        el.onEndTag((endTag) => {
          if (hasDict && originalEnTitle) {
            endTag.after(`\n  <meta name="i18n-en-title" content="${escapeHtml(originalEnTitle)}" />`, { html: true });
          }
        });
      },
      text(chunk) {
        titleBuf += chunk.text;
        if (!hasDict || !metaTitle) return;
        if (!chunk.lastInTextNode) {
          chunk.remove();
        } else {
          originalEnTitle = decodeHtmlEntities(titleBuf).replace(/\s+/g, " ").trim();
          titleBuf = "";
          chunk.replace(metaTitle, { html: false });
        }
      }
    })
    .on('meta[name="description"]', {
      element(el) {
        const cur = el.getAttribute("content") || "";
        if (cur) originalEnDesc = cur;
        if (hasDict && metaDesc) {
          if (cur) el.setAttribute("data-en", cur);
          el.setAttribute("content", metaDesc);
        }
      }
    })
    .on('meta[property="og:title"], meta[name="twitter:title"]', {
      element(el) {
        if (hasDict && metaTitle) el.setAttribute("content", metaTitle);
      }
    })
    .on('meta[property="og:description"], meta[name="twitter:description"]', {
      element(el) {
        if (hasDict && metaDesc) el.setAttribute("content", metaDesc);
      }
    })
    .on('meta[property="og:locale"]', {
      element(el) {
        el.setAttribute("content", ogLocale);
      }
    })
    .on('meta[property="og:url"]', {
      element(el) {
        if (isIndexablePage) el.setAttribute("content", localizedFullUrl);
      }
    })
    .on('link[rel="canonical"]', {
      element(el) {
        if (isIndexablePage) el.setAttribute("href", localizedFullUrl);
      }
    });

  if (hasDict) {
    rewriter = rewriter
      .on("script, style, svg, noscript, code, pre, textarea, [translate='no'], [data-i18n-ignore]", skipHandler)
      .on("a[href]", {
        element(el) {
          if (el.hasAttribute("data-i18n-raw-href") || el.hasAttribute("data-faber-lang")) return;
          const href = el.getAttribute("href") || "";
          if (!isLocalizableInternalHref(href)) return;
          const hashIdx = href.indexOf("#");
          const hash = hashIdx >= 0 ? href.slice(hashIdx) : "";
          const beforeHash = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
          const qIdx = beforeHash.indexOf("?");
          const query = qIdx >= 0 ? beforeHash.slice(qIdx) : "";
          const pathPart = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;
          const parsed = parseLocalizedPathname(pathPart);
          el.setAttribute("href", localizePath(parsed.canonicalPath, lang) + query + hash);
        }
      })
      .on("body *", {
        element(el) {
          if (skipDepth > 0) return;
          for (const attr of ["placeholder", "title", "aria-label", "alt"]) {
            const val = el.getAttribute(attr);
            if (!val) continue;
            const norm = decodeHtmlEntities(val).replace(/\s+/g, " ").trim();
            if (norm && Object.prototype.hasOwnProperty.call(dict.t, norm)) {
              el.setAttribute(attr, dict.t[norm]);
            }
          }
        }
      })
      .on("body", {
        text(chunk) {
          if (skipDepth > 0) return;
          textBuf += chunk.text;
          if (!chunk.lastInTextNode) {
            bufferedMultiChunk = true;
            chunk.remove();
            return;
          }
          const full = textBuf;
          const wasMulti = bufferedMultiChunk;
          textBuf = "";
          bufferedMultiChunk = false;
          const res = translateFromDict(full, dict);
          if (res.matched) {
            chunk.replace(res.value, { html: false });
          } else if (wasMulti) {
            // Re-emit original raw HTML untouched so entities like &amp; or &copy; are never double-escaped
            chunk.replace(full, { html: true });
          }
        }
      });

    // Privacy Policy courtesy translation notice banner (shown for FR, SW, IT)
    if (pageKey === "privacy" && PRIVACY_COURTESY[lang]) {
      const info = PRIVACY_COURTESY[lang];
      rewriter = rewriter
        .on("#privacy-courtesy-banner", {
          element(el) {
            el.setAttribute("style", "display:block;");
            el.setAttribute("aria-hidden", "false");
          }
        })
        .on("[data-courtesy-badge]", {
          element(el) {
            el.setInnerContent(info.badge, { html: false });
          }
        })
        .on("[data-courtesy-text]", {
          element(el) {
            el.setInnerContent(info.text, { html: false });
          }
        })
        .on("[data-courtesy-en]", {
          element(el) {
            el.setAttribute("href", "/privacy/");
            el.setInnerContent(info.enLink, { html: false });
          }
        })
        .on("[data-courtesy-de]", {
          element(el) {
            el.setAttribute("href", "/de/privacy/");
            el.setInnerContent(info.deLink, { html: false });
          }
        });
    }
  }

  const transformed = rewriter.transform(htmlRes);
  const headers = new Headers(transformed.headers);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Content-Language", lang);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "SAMEORIGIN");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set("Cache-Control", pageKey === "account" || pageKey === "admin" ? "private, no-store" : "public, max-age=0, must-revalidate");

  if (pageKey === "account" || pageKey === "admin" || pageKey === "notfound") {
    headers.set("X-Robots-Tag", "noindex, nofollow");
  }

  return new Response(request.method === "HEAD" ? null : transformed.body, {
    status: statusOverride || htmlRes.status,
    headers
  });
}

// ============================================================================
// API ROUTER
// ============================================================================
async function handleApi(request, url, env, ctx, lang) {
  const { pathname } = url;
  const method = request.method.toUpperCase();

  if (method === "GET" && pathname === "/api/health") {
    return json({ ok: true, service: "faberconsulting-onboarding", languages: SUPPORTED_LANGS });
  }

  // Onboarding attempt autosave (captures partial/abandoned tries)
  if (method === "POST" && pathname === "/api/onboarding/attempt") {
    return handleOnboardingAttempt(request, env, lang);
  }

  // Full onboarding submission + automatic account creation + dual email verification
  if (method === "POST" && pathname === "/api/onboarding/submit") {
    return handleOnboardingSubmit(request, env, ctx, lang);
  }

  // Email verification via link (GET) or 6-digit code (POST)
  if (method === "GET" && pathname === "/api/verify-email") {
    return handleVerifyEmailLink(request, url, env);
  }
  if (method === "POST" && pathname === "/api/verify-code") {
    return handleVerifyEmailCode(request, env, lang);
  }
  if (method === "POST" && pathname === "/api/account/resend-verification") {
    return handleResendVerification(request, env, lang);
  }

  // Client Account Auth & Profile
  if (method === "POST" && pathname === "/api/auth/login") {
    return handleClientPasswordLogin(request, env, lang);
  }
  if (method === "POST" && pathname === "/api/auth/request-code") {
    return handleClientRequestCode(request, env, ctx, lang);
  }
  if (method === "POST" && pathname === "/api/auth/verify-code") {
    return handleClientVerifyLoginCode(request, env, lang);
  }
  if (method === "POST" && pathname === "/api/auth/logout") {
    return handleLogout(request, env, CLIENT_COOKIE);
  }
  if (method === "GET" && pathname === "/api/account/me") {
    return handleGetMyAccount(request, env);
  }
  if (method === "PUT" && pathname === "/api/account/profile") {
    return handleUpdateMyProfile(request, env, ctx, lang);
  }
  if (method === "PUT" && pathname === "/api/account/newsletter") {
    return handleUpdateNewsletterPreference(request, env, ctx, lang);
  }

  // Admin Console Auth & Endpoints
  if (method === "POST" && pathname === "/api/admin/login") {
    return handleAdminPasswordLogin(request, env, lang);
  }
  if (method === "POST" && pathname === "/api/admin/request-code") {
    return handleAdminRequestCode(request, env, ctx, lang);
  }
  if (method === "POST" && pathname === "/api/admin/verify-code") {
    return handleAdminVerifyCode(request, env, lang);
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
    return handleAdminOverview(request, env, lang);
  }
  if (method === "PATCH" && pathname.startsWith("/api/admin/accounts/")) {
    const accountId = decodeURIComponent(pathname.slice("/api/admin/accounts/".length));
    return handleAdminUpdateAccount(request, env, accountId, lang);
  }
  if (method === "POST" && pathname === "/api/admin/sync-newsletter-contacts") {
    return handleAdminSyncNewsletterContacts(request, env, lang);
  }
  if (method === "GET" && pathname === "/api/sync/newsletter-contacts") {
    return handleGetNewsletterContactsFeed(request, env, lang);
  }

  return json({ ok: false, error: apiMsg(lang, "endpointNotFound") }, 404);
}

// Safely persist preferred_lang without failing if migration 0003 hasn't been applied yet
async function persistAccountPreferredLang(env, accountId, lang) {
  const code = normalizeLang(lang) || "en";
  try {
    await env.DB.prepare("UPDATE accounts SET preferred_lang = ? WHERE id = ?").bind(code, accountId).run();
  } catch (err) {
    console.warn(JSON.stringify({ event: "preferred_lang_update_skipped", error: String(err?.message || err) }));
  }
}

// Safely persist newsletter_email_type without failing if migration 0004 hasn't been applied yet
async function persistAccountNewsletterEmailType(env, accountId, emailType) {
  const type = emailType === "gmail" ? "gmail" : "corporate";
  try {
    await env.DB.prepare("UPDATE accounts SET newsletter_email_type = ? WHERE id = ?").bind(type, accountId).run();
  } catch (err) {
    console.warn(JSON.stringify({ event: "newsletter_email_type_update_skipped", error: String(err?.message || err) }));
  }
}

function resolveNewsletterDelivery(row) {
  const wantsGmail = row?.newsletter_email_type === "gmail" && Boolean(row?.gmail_email);
  return {
    emailType: wantsGmail ? "gmail" : "corporate",
    email: wantsGmail ? row.gmail_email : (row?.corporate_email || "")
  };
}

// ============================================================================
// ONBOARDING ATTEMPT AUTOSAVE ("TRIED TO ONBOARD")
// ============================================================================
async function handleOnboardingAttempt(request, env, fallbackLang) {
  const body = await readJson(request);
  const lang = resolveRequestLang(request, body, fallbackLang);
  if (!body || typeof body !== "object") {
    return json({ ok: false, error: apiMsg(lang, "invalidBody") }, 400);
  }

  const sessionKey = cleanStr(body.sessionKey, 120);
  if (!sessionKey) {
    return json({ ok: false, error: apiMsg(lang, "missingSessionKey") }, 400);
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
  const payloadJson = safeJsonStringify({ ...(body.payload || body), preferredLang: lang }, 12000);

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
async function handleOnboardingSubmit(request, env, ctx, fallbackLang) {
  const body = await readJson(request);
  const lang = resolveRequestLang(request, body, fallbackLang);
  if (!body || typeof body !== "object") {
    return json({ ok: false, error: apiMsg(lang, "invalidPayload") }, 400);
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
    return json({ ok: false, error: apiMsg(lang, "requiredOnboardingFields") }, 400);
  }

  if (gmailEmail && !isValidEmail(gmailEmail)) {
    return json({ ok: false, error: apiMsg(lang, "invalidGmail") }, 400);
  }

  if (accountPassword && accountPassword.length < 8) {
    return json({ ok: false, error: apiMsg(lang, "passwordTooShort") }, 400);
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
    await upsertSubmittedAttempt(env, {
      sessionKey,
      accountId: existing.id,
      fields,
      corporateEmail,
      gmailEmail,
      status: "submitted",
      payloadJson: safeJsonStringify({ ...body, preferredLang: lang }, 12000),
      ipCountry,
      userAgent,
      now
    });

    return json({
      ok: false,
      code: "ACCOUNT_EXISTS",
      error: apiMsg(lang, "accountExists")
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
      fields.gdprConsent, fields.newsletterOptIn ? 1 : 0, fields.newsletterOptIn ? (existing.newsletter_opt_in_at || now) : null, now, accountId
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

  await persistAccountPreferredLang(env, accountId, lang);

  // Upsert onboarding attempt linked to account
  await upsertSubmittedAttempt(env, {
    sessionKey,
    accountId,
    fields,
    corporateEmail,
    gmailEmail,
    status: corporateNeedsVerify ? "submitted" : "verified",
    payloadJson: safeJsonStringify({ ...body, preferredLang: lang }, 12000),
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

  // Send verification emails via Resend in the client's chosen language
  const verificationSent = { corporate: false, gmail: false };
  if (corporateNeedsVerify) {
    verificationSent.corporate = await issueAndSendVerificationEmail(env, {
      accountId,
      email: corporateEmail,
      emailType: "corporate",
      fullName: fields.fullName,
      lang
    });
  }
  if (gmailNeedsVerify) {
    verificationSent.gmail = await issueAndSendVerificationEmail(env, {
      accountId,
      email: gmailEmail,
      emailType: "gmail",
      fullName: fields.fullName,
      lang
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
      preferredLang: lang,
      fields
    })
      .then((ok) => {
        console.log(JSON.stringify({ event: "admin_notify_result", ok, accountId, persona: fields.personaKey, lang }));
      })
      .catch((err) => {
        console.error(JSON.stringify({ event: "admin_notify_failed", error: String(err?.message || err) }));
      })
  );

  const savedAccount = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(accountId).first();
  const sanitizedSaved = sanitizeAccount(savedAccount);

  if (sanitizedSaved?.newsletterOptIn) {
    ctx.waitUntil(pushNewsletterContactsToGoogleSync(env, [sanitizedSaved], "upsert"));
  }

  return json(
    {
      ok: true,
      isNewAccount,
      account: sanitizedSaved,
      verificationSent
    },
    200,
    { "Set-Cookie": sessionCookie }
  );
}

// ============================================================================
// EMAIL VERIFICATION (LINK + 6-DIGIT CODE + RESEND)
// ============================================================================
async function handleVerifyEmailLink(request, url, env) {
  const rawToken = cleanStr(url.searchParams.get("token"), 200);
  const siteUrl = (env.SITE_URL || url.origin).replace(/\/$/, "");
  let targetLang = normalizeLang(url.searchParams.get("lang")) || resolveRequestLang(request);

  if (!rawToken) {
    const errDest = `${siteUrl}${localizePath("/onboarding/account/", targetLang)}?verifyError=missing`;
    return Response.redirect(errDest, 302);
  }

  const tokenHash = await sha256Hex(rawToken);
  const row = await env.DB.prepare(
    "SELECT * FROM verification_tokens WHERE token_hash = ? AND email_type IN ('corporate', 'gmail')"
  ).bind(tokenHash).first();

  if (!row || row.used_at || new Date(row.expires_at).getTime() < Date.now()) {
    const expDest = `${siteUrl}${localizePath("/onboarding/account/", targetLang)}?verifyError=expired`;
    return Response.redirect(expDest, 302);
  }

  await completeEmailVerification(env, row);

  let sessionCookie = "";
  if (row.account_id) {
    const account = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(row.account_id).first();
    if (account) {
      if (!normalizeLang(url.searchParams.get("lang")) && account.preferred_lang) {
        targetLang = normalizeLang(account.preferred_lang) || targetLang;
      }
      sessionCookie = await createSessionCookie(env, {
        sessionType: "client",
        accountId: row.account_id,
        email: account.corporate_email,
        cookieName: CLIENT_COOKIE,
        ttlSec: CLIENT_SESSION_TTL_SEC
      });
    }
  }

  const headers = new Headers({
    Location: `${siteUrl}${localizePath("/onboarding/account/", targetLang)}?verified=${encodeURIComponent(row.email_type)}`
  });
  if (sessionCookie) {
    headers.set("Set-Cookie", sessionCookie);
  }

  return new Response(null, { status: 302, headers });
}

async function handleVerifyEmailCode(request, env, fallbackLang) {
  const body = await readJson(request);
  const lang = resolveRequestLang(request, body, fallbackLang);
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
    return json({ ok: false, error: apiMsg(lang, "invalidVerifyCode") }, 400);
  }

  const codeHash = await sha256Hex(code);
  const row = await env.DB.prepare(
    `SELECT * FROM verification_tokens
     WHERE email = ? AND email_type = ? AND used_at IS NULL
     ORDER BY created_at DESC LIMIT 1`
  ).bind(targetEmail, emailType).first();

  if (!row || new Date(row.expires_at).getTime() < Date.now() || !(await timingSafeEqualStr(row.code_hash, codeHash))) {
    return json({ ok: false, error: apiMsg(lang, "expiredVerifyCode") }, 400);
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

async function handleResendVerification(request, env, fallbackLang) {
  const body = await readJson(request);
  const client = await getClientSession(request, env);
  const reqLang = resolveRequestLang(request, body, fallbackLang);
  const emailType = body?.emailType === "gmail" ? "gmail" : "corporate";
  if (!client) {
    return json({ ok: false, error: apiMsg(reqLang, "signInToResend") }, 401);
  }

  const account = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(client.account_id).first();
  if (!account) {
    return json({ ok: false, error: apiMsg(reqLang, "accountNotFound") }, 404);
  }

  const lang = resolveRequestLang(request, body, account.preferred_lang || fallbackLang);
  const targetEmail = emailType === "gmail" ? account.gmail_email : account.corporate_email;
  if (!targetEmail) {
    return json({ ok: false, error: apiMsg(lang, "noEmailSaved") }, 400);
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
    return json({ ok: false, error: apiMsg(lang, "verifyThrottle") }, 429);
  }

  const sent = await issueAndSendVerificationEmail(env, {
    accountId: account.id,
    email: targetEmail,
    emailType,
    fullName: account.full_name,
    lang
  });

  if (!sent) {
    return json({ ok: false, error: apiMsg(lang, "verifySendFailed") }, 502);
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
async function handleClientPasswordLogin(request, env, fallbackLang) {
  const body = await readJson(request);
  const lang = resolveRequestLang(request, body, fallbackLang);
  const email = normalizeEmail(body?.email || "");
  const password = typeof body?.password === "string" ? body.password : "";

  if (!isValidEmail(email) || !password) {
    return json({ ok: false, error: apiMsg(lang, "enterEmailAndPassword") }, 400);
  }

  const account = await env.DB.prepare(
    "SELECT * FROM accounts WHERE corporate_email = ? OR gmail_email = ? LIMIT 1"
  ).bind(email, email).first();

  if (!account || !account.password_hash || !(await verifyPassword(password, account.password_hash))) {
    return json({ ok: false, error: apiMsg(lang, "invalidCredentials") }, 401);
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

async function handleClientRequestCode(request, env, ctx, fallbackLang) {
  const body = await readJson(request);
  const reqLang = resolveRequestLang(request, body, fallbackLang);
  const email = normalizeEmail(body?.email || "");
  if (!isValidEmail(email)) {
    return json({ ok: false, error: apiMsg(reqLang, "enterValidEmail") }, 400);
  }

  const account = await env.DB.prepare(
    "SELECT * FROM accounts WHERE corporate_email = ? OR gmail_email = ? LIMIT 1"
  ).bind(email, email).first();

  if (account) {
    const emailLang = resolveRequestLang(request, body, account.preferred_lang || fallbackLang);
    const { copy } = getEmailCopy(emailLang);
    const code = generateSixDigitCode();
    const token = generateRandomToken();
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + LOGIN_CODE_TTL_MS).toISOString();

    await env.DB.prepare(
      `INSERT INTO verification_tokens (id, account_id, email, email_type, token_hash, code_hash, expires_at, created_at)
       VALUES (?, ?, ?, 'client_login', ?, ?, ?, ?)`
    ).bind(crypto.randomUUID(), account.id, email, await sha256Hex(token), await sha256Hex(code), expiresAt, now).run();

    const greetingName = account.full_name || copy.defaultClientName;

    ctx.waitUntil(
      sendEmail(env, {
        to: email,
        subject: copy.clientLogin.subject.replace("{code}", code),
        html: renderBrandedEmail({
          lang: emailLang,
          eyebrow: copy.clientLogin.eyebrow,
          title: copy.clientLogin.title,
          greeting: copy.greetingPrefix.replace("{name}", greetingName),
          bodyHtml: `
            <p>${escapeHtml(copy.clientLogin.intro)}</p>
            <div style="margin:24px 0;padding:18px;text-align:center;background:#0D1526;border:1px solid rgba(229,184,91,0.45);border-radius:8px;">
              <span style="font-size:30px;font-weight:700;letter-spacing:8px;color:#E5B85B;font-family:Georgia,serif;">${code}</span>
            </div>
            <p style="font-size:13px;color:#CBD5E1;">${escapeHtml(copy.clientLogin.expiry)}</p>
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
    message: apiMsg(reqLang, "loginCodeGenericSent")
  });
}

async function handleClientVerifyLoginCode(request, env, fallbackLang) {
  const body = await readJson(request);
  const lang = resolveRequestLang(request, body, fallbackLang);
  const email = normalizeEmail(body?.email || "");
  const code = cleanStr(body?.code, 12).replace(/\s+/g, "");

  if (!isValidEmail(email) || !/^\d{6}$/.test(code)) {
    return json({ ok: false, error: apiMsg(lang, "enterEmailAndCode") }, 400);
  }

  const row = await env.DB.prepare(
    `SELECT * FROM verification_tokens
     WHERE email = ? AND email_type = 'client_login' AND used_at IS NULL
     ORDER BY created_at DESC LIMIT 1`
  ).bind(email).first();

  const codeHash = await sha256Hex(code);
  if (!row || new Date(row.expires_at).getTime() < Date.now() || !(await timingSafeEqualStr(row.code_hash, codeHash))) {
    return json({ ok: false, error: apiMsg(lang, "invalidLoginCode") }, 401);
  }

  const now = new Date().toISOString();
  await env.DB.prepare("UPDATE verification_tokens SET used_at = ? WHERE id = ?").bind(now, row.id).run();

  const account = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(row.account_id).first();
  if (!account) {
    return json({ ok: false, error: apiMsg(lang, "accountNotFound") }, 404);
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

async function handleUpdateMyProfile(request, env, ctx, fallbackLang) {
  const client = await getClientSession(request, env);
  const body = await readJson(request);
  const reqLang = resolveRequestLang(request, body, fallbackLang);

  if (!client) {
    return json({ ok: false, error: apiMsg(reqLang, "signInToUpdate") }, 401);
  }

  const existing = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(client.account_id).first();
  if (!existing) {
    return json({ ok: false, error: apiMsg(reqLang, "accountNotFound") }, 404);
  }

  const lang = resolveRequestLang(request, body, existing.preferred_lang || fallbackLang);
  if (!body || typeof body !== "object") {
    return json({ ok: false, error: apiMsg(lang, "invalidPayload") }, 400);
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
    return json({ ok: false, error: apiMsg(lang, "requiredProfileFields") }, 400);
  }

  if (gmailEmail && !isValidEmail(gmailEmail)) {
    return json({ ok: false, error: apiMsg(lang, "invalidGmail") }, 400);
  }

  if (newPassword && newPassword.length < 8) {
    return json({ ok: false, error: apiMsg(lang, "newPasswordTooShort") }, 400);
  }

  const corporateChanged = corporateEmail !== existing.corporate_email;
  const gmailChanged = gmailEmail !== (existing.gmail_email || "");

  if (corporateChanged) {
    const conflict = await env.DB.prepare(
      "SELECT id FROM accounts WHERE corporate_email = ? AND id != ?"
    ).bind(corporateEmail, existing.id).first();
    if (conflict) {
      return json({ ok: false, error: apiMsg(lang, "corporateEmailConflict") }, 409);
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

  await persistAccountPreferredLang(env, existing.id, lang);

  // Sync newsletter delivery address preference if Gmail was removed or explicitly updated
  const requestedNlType = body.newsletterEmailType === "gmail"
    ? "gmail"
    : (body.newsletterEmailType === "corporate" ? "corporate" : (existing.newsletter_email_type === "gmail" ? "gmail" : "corporate"));
  const finalNlType = requestedNlType === "gmail" && gmailEmail ? "gmail" : "corporate";
  if (finalNlType !== (existing.newsletter_email_type || "corporate") || typeof body.newsletterEmailType === "string") {
    await persistAccountNewsletterEmailType(env, existing.id, finalNlType);
  }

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
      fullName,
      lang
    });
  }
  if (gmailChanged && gmailEmail && gmailEmail !== corporateEmail) {
    verificationSent.gmail = await issueAndSendVerificationEmail(env, {
      accountId: existing.id,
      email: gmailEmail,
      emailType: "gmail",
      fullName,
      lang
    });
  }

  const updated = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(existing.id).first();
  const sanitizedUpdated = sanitizeAccount(updated);
  if (sanitizedUpdated?.newsletterOptIn) {
    ctx.waitUntil(pushNewsletterContactsToGoogleSync(env, [sanitizedUpdated], "upsert"));
  }
  return json({ ok: true, account: sanitizedUpdated, verificationSent });
}

async function handleUpdateNewsletterPreference(request, env, ctx, fallbackLang) {
  const client = await getClientSession(request, env);
  const body = await readJson(request);
  const reqLang = resolveRequestLang(request, body, fallbackLang);

  if (!client) {
    return json({ ok: false, error: apiMsg(reqLang, "signInToUpdate") }, 401);
  }

  const existing = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(client.account_id).first();
  if (!existing) {
    return json({ ok: false, error: apiMsg(reqLang, "accountNotFound") }, 404);
  }

  const lang = resolveRequestLang(request, body, existing.preferred_lang || fallbackLang);
  if (!body || typeof body !== "object" || typeof body.newsletterOptIn !== "boolean") {
    return json({ ok: false, error: apiMsg(lang, "invalidPayload") }, 400);
  }

  const wasOptedIn = existing.newsletter_opt_in === 1;
  const nextOptIn = body.newsletterOptIn ? 1 : 0;
  const prevDelivery = resolveNewsletterDelivery(existing);

  let nextEmailType = prevDelivery.emailType;
  if (body.newsletterEmailType === "gmail") {
    if (!existing.gmail_email) {
      if (nextOptIn === 1) {
        return json({ ok: false, error: apiMsg(lang, "noGmailForNewsletter") }, 400);
      }
      nextEmailType = "corporate";
    } else {
      nextEmailType = "gmail";
    }
  } else if (body.newsletterEmailType === "corporate") {
    nextEmailType = "corporate";
  }

  const now = new Date().toISOString();
  const nextOptInAt = nextOptIn === 1
    ? (wasOptedIn ? (existing.newsletter_opt_in_at || now) : now)
    : null;

  await env.DB.prepare(
    `UPDATE accounts
     SET newsletter_opt_in = ?, newsletter_opt_in_at = ?, updated_at = ?
     WHERE id = ?`
  ).bind(nextOptIn, nextOptInAt, now, existing.id).run();

  await persistAccountNewsletterEmailType(env, existing.id, nextEmailType);
  await persistAccountPreferredLang(env, existing.id, lang);

  const deliveryEmail = nextEmailType === "gmail" && existing.gmail_email
    ? existing.gmail_email
    : existing.corporate_email;

  let confirmationEmailSent = false;
  const shouldSendConfirmation = nextOptIn === 1 && (!wasOptedIn || prevDelivery.email !== deliveryEmail);
  if (shouldSendConfirmation && isValidEmail(deliveryEmail)) {
    try {
      confirmationEmailSent = await sendNewsletterConfirmationEmail(env, {
        email: deliveryEmail,
        fullName: existing.full_name,
        lang
      });
    } catch (err) {
      console.error(JSON.stringify({ event: "newsletter_confirm_send_failed", accountId: existing.id, error: String(err?.message || err) }));
      confirmationEmailSent = false;
    }
  }

  const updated = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(existing.id).first();
  const sanitizedUpdated = sanitizeAccount(updated);

  // Push opt-in / delivery change / opt-out to Google Contacts & Cleanup Sheet in background
  ctx.waitUntil(pushNewsletterContactsToGoogleSync(env, [sanitizedUpdated], "upsert"));

  return json({
    ok: true,
    account: sanitizedUpdated,
    confirmationEmailSent,
    deliveryEmail
  });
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

async function handleAdminPasswordLogin(request, env, fallbackLang) {
  const body = await readJson(request);
  const lang = resolveRequestLang(request, body, fallbackLang);
  const password = typeof body?.password === "string" ? body.password : "";
  const configuredPassword = String(env.ADMIN_PASSWORD || "");

  if (!configuredPassword) {
    return json({ ok: false, error: apiMsg(lang, "adminPasswordNotConfigured") }, 503);
  }

  const [providedDigest, expectedDigest] = await Promise.all([
    sha256Hex(password),
    sha256Hex(configuredPassword)
  ]);

  if (!password || !(await timingSafeEqualStr(providedDigest, expectedDigest))) {
    return json({ ok: false, error: apiMsg(lang, "invalidAdminPassword") }, 401);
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

async function handleAdminRequestCode(request, env, ctx, fallbackLang) {
  const body = await readJson(request);
  const lang = resolveRequestLang(request, body, fallbackLang);
  const allowed = getAllowedAdminEmails(env);
  const requestedEmail = normalizeEmail(body?.email || allowed[0] || "");

  if (!allowed.includes(requestedEmail)) {
    return json({ ok: false, error: apiMsg(lang, "adminUnauthorizedEmail") }, 403);
  }

  const { copy } = getEmailCopy(lang);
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
    subject: copy.adminLogin.subject.replace("{code}", code),
    html: renderBrandedEmail({
      lang,
      eyebrow: copy.adminLogin.eyebrow,
      title: copy.adminLogin.title,
      greeting: copy.adminLogin.greeting,
      bodyHtml: `
        <p>${escapeHtml(copy.adminLogin.intro)}</p>
        <div style="margin:24px 0;padding:18px;text-align:center;background:#0D1526;border:1px solid rgba(229,184,91,0.45);border-radius:8px;">
          <span style="font-size:30px;font-weight:700;letter-spacing:8px;color:#E5B85B;font-family:Georgia,serif;">${code}</span>
        </div>
        <p style="font-size:13px;color:#CBD5E1;">${escapeHtml(copy.adminLogin.expiry)}</p>
      `
    })
  });

  if (!sent) {
    return json({ ok: false, error: apiMsg(lang, "adminCodeSendFailed") }, 502);
  }

  return json({ ok: true, message: apiMsg(lang, "adminCodeSent", { email: requestedEmail }) });
}

async function handleAdminVerifyCode(request, env, fallbackLang) {
  const body = await readJson(request);
  const lang = resolveRequestLang(request, body, fallbackLang);
  const allowed = getAllowedAdminEmails(env);
  const email = normalizeEmail(body?.email || allowed[0] || "");
  const code = cleanStr(body?.code, 12).replace(/\s+/g, "");

  if (!allowed.includes(email) || !/^\d{6}$/.test(code)) {
    return json({ ok: false, error: apiMsg(lang, "adminEnterEmailCode") }, 400);
  }

  const row = await env.DB.prepare(
    `SELECT * FROM verification_tokens
     WHERE email = ? AND email_type = 'admin_login' AND used_at IS NULL
     ORDER BY created_at DESC LIMIT 1`
  ).bind(email).first();

  const codeHash = await sha256Hex(code);
  if (!row || new Date(row.expires_at).getTime() < Date.now() || !(await timingSafeEqualStr(row.code_hash, codeHash))) {
    return json({ ok: false, error: apiMsg(lang, "invalidAdminCode") }, 401);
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

async function handleAdminOverview(request, env, fallbackLang) {
  const admin = await requireAdminSession(request, env);
  if (!admin) {
    return json({ ok: false, error: apiMsg(fallbackLang, "adminAuthRequired") }, 401);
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

async function handleAdminUpdateAccount(request, env, accountId, fallbackLang) {
  const admin = await requireAdminSession(request, env);
  const body = await readJson(request);
  const lang = resolveRequestLang(request, body, fallbackLang);
  if (!admin) {
    return json({ ok: false, error: apiMsg(lang, "adminAuthRequired") }, 401);
  }

  const existing = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(accountId).first();
  if (!existing) {
    return json({ ok: false, error: apiMsg(lang, "accountNotFound") }, 404);
  }

  const status = cleanStr(body?.status ?? existing.status, 40);
  if (!VALID_ADMIN_STATUSES.has(status)) {
    return json({ ok: false, error: apiMsg(lang, "invalidStatus") }, 400);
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
// GOOGLE CONTACTS & CLEANUP SHEET NEWSLETTER SYNC
// ============================================================================
const NEWSLETTER_CONTACT_NOTE = "Send me A-B-Sy newsletter";

function buildContactGivenName(fullName, country) {
  const name = cleanStr(fullName, 160);
  const ctry = cleanStr(country, 120);
  if (!name) return ctry;
  if (!ctry) return name;
  const lowerName = name.toLowerCase();
  const lowerCtry = ctry.toLowerCase();
  if (lowerName === lowerCtry || lowerName.endsWith(" " + lowerCtry)) {
    return name;
  }
  return `${name} ${ctry}`;
}

function resolveContactRoleLabel(personaKey, role) {
  const r = String(role || "").trim().toLowerCase();
  const p = String(personaKey || "").trim().toLowerCase();
  if (r === "buyer") return "Gold Buyer";
  if (r === "mandate" || r === "facilitator" || r === "seller representative") {
    return "Gold Facilitator";
  }
  if (p === "mandate" || p === "intermediary" || p === "producer") {
    return "Gold Facilitator";
  }
  return "Gold Buyer";
}

function formatNewsletterContactRecord(sanitizedAccount) {
  const workEmail = normalizeEmail(sanitizedAccount.corporateEmail || "");
  const gmailEmail = normalizeEmail(sanitizedAccount.gmailEmail || "");
  const emails = [];

  if (workEmail && workEmail !== gmailEmail) {
    emails.push({ value: workEmail, type: "Work" });
  }
  if (gmailEmail) {
    emails.push({ value: gmailEmail, type: "Gmail" });
  }

  return {
    accountId: sanitizedAccount.id,
    action: sanitizedAccount.newsletterOptIn ? "opt_in" : "opt_out",
    newsletterOptIn: Boolean(sanitizedAccount.newsletterOptIn),
    newsletterOptInAt: sanitizedAccount.newsletterOptInAt || null,
    newsletterEmailType: sanitizedAccount.newsletterEmailType || "corporate",
    newsletterEmail: sanitizedAccount.newsletterEmail || workEmail,
    givenName: buildContactGivenName(sanitizedAccount.fullName, sanitizedAccount.country),
    familyName: resolveContactRoleLabel(sanitizedAccount.personaKey, sanitizedAccount.role),
    workEmail,
    gmailEmail,
    emails,
    phone: cleanStr(sanitizedAccount.phone, 60),
    company: cleanStr(sanitizedAccount.company, 180),
    country: cleanStr(sanitizedAccount.country, 120),
    role: cleanStr(sanitizedAccount.role, 80),
    persona: cleanStr(sanitizedAccount.persona, 120),
    note: sanitizedAccount.newsletterOptIn ? NEWSLETTER_CONTACT_NOTE : "",
    updatedAt: sanitizedAccount.updatedAt || new Date().toISOString()
  };
}

async function pushNewsletterContactsToGoogleSync(env, sanitizedAccounts, mode = "upsert") {
  const webhookUrl = cleanStr(env.CONTACTS_SYNC_WEBHOOK_URL, 1000);
  if (!webhookUrl) {
    return { ok: false, skipped: true, reason: "CONTACTS_SYNC_WEBHOOK_URL is not configured." };
  }

  const contacts = (sanitizedAccounts || []).filter(Boolean).map(formatNewsletterContactRecord);
  if (contacts.length === 0) {
    return { ok: true, skipped: true, count: 0 };
  }

  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      redirect: "follow",
      body: JSON.stringify({
        secret: String(env.CONTACTS_SYNC_SECRET || ""),
        mode,
        contacts
      })
    });

    const rawText = await res.text().catch(() => "");
    let parsed = null;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }

    const ok = res.ok && (!parsed || parsed.ok !== false);
    console.log(JSON.stringify({
      event: "contacts_sync_result",
      ok,
      status: res.status,
      mode,
      count: contacts.length
    }));
    return {
      ok,
      status: res.status,
      count: contacts.length,
      result: parsed || rawText.slice(0, 300)
    };
  } catch (err) {
    console.error(JSON.stringify({
      event: "contacts_sync_failed",
      mode,
      count: contacts.length,
      error: String(err?.message || err)
    }));
    return { ok: false, count: contacts.length, error: String(err?.message || err) };
  }
}

async function isAuthorizedSyncRequest(request, env) {
  const configuredSecret = String(env.CONTACTS_SYNC_SECRET || "").trim();
  const headerSecret = String(request.headers.get("X-Sync-Secret") || "").trim();
  const authHeader = String(request.headers.get("Authorization") || "").trim();
  const bearerSecret = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";
  const provided = headerSecret || bearerSecret;

  if (configuredSecret && provided) {
    const [a, b] = await Promise.all([sha256Hex(provided), sha256Hex(configuredSecret)]);
    if (await timingSafeEqualStr(a, b)) return true;
  }

  const admin = await requireAdminSession(request, env);
  return Boolean(admin);
}

async function handleGetNewsletterContactsFeed(request, env, fallbackLang) {
  const authorized = await isAuthorizedSyncRequest(request, env);
  if (!authorized) {
    return json({ ok: false, error: apiMsg(fallbackLang, "adminAuthRequired") }, 401);
  }

  const res = await env.DB.prepare(
    "SELECT * FROM accounts WHERE newsletter_opt_in = 1 ORDER BY updated_at DESC LIMIT 1000"
  ).all();

  const contacts = (res.results || [])
    .map(sanitizeAccount)
    .map(formatNewsletterContactRecord);

  return json({
    ok: true,
    count: contacts.length,
    contacts
  });
}

async function handleAdminSyncNewsletterContacts(request, env, fallbackLang) {
  const admin = await requireAdminSession(request, env);
  if (!admin) {
    return json({ ok: false, error: apiMsg(fallbackLang, "adminAuthRequired") }, 401);
  }

  if (!cleanStr(env.CONTACTS_SYNC_WEBHOOK_URL, 1000)) {
    return json({
      ok: false,
      error: "CONTACTS_SYNC_WEBHOOK_URL secret is not configured on the Worker yet."
    }, 503);
  }

  const res = await env.DB.prepare(
    "SELECT * FROM accounts WHERE newsletter_opt_in = 1 ORDER BY updated_at DESC LIMIT 1000"
  ).all();

  const accounts = (res.results || []).map(sanitizeAccount);
  if (accounts.length === 0) {
    return json({ ok: true, count: 0, message: "No opted-in newsletter subscribers to sync yet." });
  }

  const syncResult = await pushNewsletterContactsToGoogleSync(env, accounts, "batch_upsert");
  if (!syncResult.ok) {
    return json({
      ok: false,
      count: accounts.length,
      error: syncResult.error || `Google Contacts sync webhook returned HTTP ${syncResult.status || 502}.`,
      details: syncResult.result
    }, 502);
  }

  return json({
    ok: true,
    count: accounts.length,
    syncResult: syncResult.result
  });
}

// ============================================================================
// EMAIL HELPERS (RESEND — LOCALIZED IN USER'S CHOSEN LANGUAGE)
// ============================================================================
async function issueAndSendVerificationEmail(env, { accountId, email, emailType, fullName, lang = "en" }) {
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

  const { lang: resolvedLang, copy } = getEmailCopy(lang);
  const siteUrl = (env.SITE_URL || "https://faberconsulting.buildandprotect.workers.dev").replace(/\/$/, "");
  const verifyLink = `${siteUrl}/api/verify-email?token=${encodeURIComponent(rawToken)}&lang=${encodeURIComponent(resolvedLang)}`;
  const accountUrl = `${siteUrl}${localizePath("/onboarding/account/", resolvedLang)}`;
  const isGmail = emailType === "gmail";
  const tpl = isGmail ? copy.verifyGmail : copy.verifyCorporate;
  const greetingName = fullName || copy.defaultClientName;
  const portalLinkHtml = `<a href="${accountUrl}" style="color:#E5B85B;">${escapeHtml(accountUrl)}</a>`;

  return sendEmail(env, {
    to: email,
    subject: tpl.subject.replace("{code}", code),
    html: renderBrandedEmail({
      lang: resolvedLang,
      eyebrow: tpl.eyebrow,
      title: tpl.title,
      greeting: copy.greetingPrefix.replace("{name}", greetingName),
      bodyHtml: `
        <p>${tpl.explanation}</p>
        <p style="margin:24px 0;">
          <a href="${verifyLink}" style="display:inline-block;padding:13px 26px;background:#E5B85B;color:#0B1220;font-weight:700;text-decoration:none;border-radius:6px;font-size:15px;">
            ${escapeHtml(tpl.cta)}
          </a>
        </p>
        <p style="font-size:14px;color:#CBD5E1;">${escapeHtml(tpl.codePrompt)}</p>
        <div style="margin:18px 0;padding:16px;text-align:center;background:#0D1526;border:1px solid rgba(229,184,91,0.45);border-radius:8px;">
          <span style="font-size:28px;font-weight:700;letter-spacing:8px;color:#E5B85B;font-family:Georgia,serif;">${code}</span>
        </div>
        <p style="font-size:13px;color:#CBD5E1;">${tpl.portalNote.replace("{link}", portalLinkHtml)}</p>
      `
    })
  });
}

async function sendNewsletterConfirmationEmail(env, { email, fullName, lang = "en" }) {
  const { lang: resolvedLang, copy } = getEmailCopy(lang);
  const siteUrl = (env.SITE_URL || "https://faberconsulting.buildandprotect.workers.dev").replace(/\/$/, "");
  const accountUrl = `${siteUrl}${localizePath("/onboarding/account/", resolvedLang)}#panel-newsletter`;
  const tpl = copy.newsletterConfirmed;
  const greetingName = fullName || copy.defaultClientName;

  return sendEmail(env, {
    to: email,
    subject: tpl.subject,
    html: renderBrandedEmail({
      lang: resolvedLang,
      eyebrow: tpl.eyebrow,
      title: tpl.title,
      greeting: copy.greetingPrefix.replace("{name}", greetingName),
      bodyHtml: `
        <p>${tpl.intro}</p>
        <div style="margin:20px 0;padding:14px 18px;background:#0D1526;border:1px solid rgba(229,184,91,0.45);border-radius:8px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:#E5B85B;margin-bottom:4px;">${escapeHtml(tpl.deliveryLabel)}</div>
          <div style="font-size:15px;font-weight:600;color:#FAF8F4;word-break:break-all;">${escapeHtml(email)}</div>
        </div>
        <p style="font-size:13px;color:#CBD5E1;">${escapeHtml(tpl.gdprNote)}</p>
        <p style="margin:22px 0 0;">
          <a href="${accountUrl}" style="display:inline-block;padding:12px 22px;background:#E5B85B;color:#0B1220;font-weight:700;text-decoration:none;border-radius:6px;font-size:14px;">
            ${escapeHtml(tpl.cta)}
          </a>
        </p>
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
  preferredLang = "en",
  fields
}) {
  const to = env.NOTIFICATION_EMAIL_TO || "onboarding@absyfaberconsulting.de";
  const siteUrl = (env.SITE_URL || "https://faberconsulting.buildandprotect.workers.dev").replace(/\/$/, "");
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
    ["Preferred Language", LANG_LABELS[normalizeLang(preferredLang) || "en"] || "English (en)", { highlight: true }],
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
      lang: "en",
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

function renderBrandedEmail({ lang = "en", eyebrow, title, greeting, bodyHtml }) {
  const { lang: code, copy } = getEmailCopy(lang);
  return `<!DOCTYPE html>
<html lang="${code}">
<body style="margin:0;padding:24px 12px;background-color:#0B1220;color:#FAF8F4;font-family:Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;line-height:1.6;">
  <div style="max-width:600px;margin:0 auto;background:#131D31;border:1px solid rgba(229,184,91,0.35);border-radius:12px;overflow:hidden;">
    <div style="padding:22px 28px;background:#0B1220;border-bottom:1px solid rgba(229,184,91,0.30);">
      <div style="font-family:Georgia,'Playfair Display',serif;font-size:19px;font-weight:700;color:#F7EEDB;letter-spacing:0.04em;">A-B-Sy FABER Consulting</div>
      <div style="font-size:11px;letter-spacing:0.18em;text-transform:uppercase;color:#E5B85B;margin-top:4px;">${escapeHtml(copy.brandSub)}</div>
    </div>
    <div style="padding:28px;">
      <div style="font-size:11px;font-weight:700;letter-spacing:0.16em;text-transform:uppercase;color:#E5B85B;margin-bottom:8px;">${escapeHtml(eyebrow)}</div>
      <h1 style="margin:0 0 16px;font-family:Georgia,'Playfair Display',serif;font-size:24px;line-height:1.25;color:#FAF8F4;">${escapeHtml(title)}</h1>
      <p style="margin:0 0 14px;color:#FAF8F4;">${escapeHtml(greeting)}</p>
      <div style="color:#FAF8F4;font-size:15px;">${bodyHtml}</div>
    </div>
    <div style="padding:18px 28px;background:#0D1526;border-top:1px solid rgba(255,255,255,0.08);font-size:12px;color:#94A3B8;">
      ${escapeHtml(copy.footerLine)}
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
    preferredLang: normalizeLang(row.preferred_lang) || "en",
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
    newsletterEmailType: resolveNewsletterDelivery(row).emailType,
    newsletterEmail: resolveNewsletterDelivery(row).email,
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
