/**
 * ============================================================================
 * A-B-Sy FABER Consulting — Newsletter -> Google Sheet & Google Contacts Sync
 * ============================================================================
 *
 * Add this file as a NEW script (e.g., "NewsletterSync.gs") inside your
 * "Contacts Cleanup" Google Sheet Apps Script project so it works alongside
 * your existing cleanup script without replacing any existing functions.
 *
 * WHAT THIS SCRIPT DOES:
 * 1. Receives real-time HTTPS POST pushes (`doPost`) from the Cloudflare Worker
 *    whenever a client opts into (or updates / opts out of) the newsletter.
 * 2. Can also pull ALL opted-in subscribers on demand or on a schedule from
 *    `GET /api/sync/newsletter-contacts` via `syncAllNewsletterSubscribersFromWorker()`.
 * 3. Creates or updates the contact DIRECTLY in Google Contacts (People API):
 *      - First name (`givenName`)  : "<First Name> <Last Name> <Country>"
 *      - Last name (`familyName`)  : "Gold Buyer" or "Gold Facilitator"
 *      - Email #1 (description)    : Corporate email with label "Work"
 *      - Email #2 (description)    : Gmail address with label "Gmail" (if provided)
 *      - Notes (`biographies`)     : "Send me A-B-Sy newsletter" (appended cleanly
 *                                    without overwriting existing contact notes)
 * 4. Keeps your "Contacts Cleanup" spreadsheet updated automatically:
 *      - Upserts structured tracking rows in the "Newsletter Opt-Ins" tab
 *      - Upserts the synced contact into the "Contacts" tab (9-column schema)
 *      - Appends an audit entry to the "Log" tab
 *
 * ONE-TIME SETUP (3 MINUTES):
 * 1. Open your "Contacts Cleanup" Google Sheet:
 *    https://docs.google.com/spreadsheets/d/1JGTY9DS9bsrAfsdMh5TQubf-Pc6ti0uB9jfHETCM9mg/edit
 * 2. Click Extensions -> Apps Script -> "+" -> Script -> name it "NewsletterSync".
 * 3. Paste this entire file and press Ctrl+S / Cmd+S.
 * 4. Confirm the Google People API service is enabled:
 *    Left sidebar -> Services (+) -> "People API" (Identifier: People).
 * 5. In Apps Script -> Project Settings (gear icon) -> Script Properties, add:
 *      - CONTACTS_SYNC_SECRET : a strong random secret string (same value you set on the Worker)
 *      - WORKER_BASE_URL      : https://faberconsulting.buildandprotect.workers.dev
 * 6. Run `setupNewsletterSyncMenuTrigger` once (accept the Google Contacts & Sheet permissions)
 *    to add the "Newsletter Sync" menu to the spreadsheet without colliding with your existing onOpen().
 * 7. Click Deploy -> New deployment -> Web app:
 *      - Execute as : Me
 *      - Who has access : Anyone
 *    Copy the Web App URL (ending in /exec).
 * 8. Save both secrets on your Cloudflare Worker:
 *      wrangler secret put CONTACTS_SYNC_WEBHOOK_URL   (paste the /exec URL)
 *      wrangler secret put CONTACTS_SYNC_SECRET        (paste the same secret from step 5)
 * ============================================================================
 */

const NL_CONFIG = {
  SPREADSHEET_ID: "1JGTY9DS9bsrAfsdMh5TQubf-Pc6ti0uB9jfHETCM9mg",
  CONTACTS_TAB: "Contacts",
  LOG_TAB: "Log",
  OPTIN_TAB: "Newsletter Opt-Ins",
  DEFAULT_WORKER_URL: "https://faberconsulting.buildandprotect.workers.dev",
  NEWSLETTER_NOTE: "Send me A-B-Sy newsletter",
  PERSON_FIELDS: "names,emailAddresses,phoneNumbers,organizations,biographies,metadata"
};

const NL_OPTIN_HEADERS = [
  "Synced At",
  "Account ID",
  "Contact Resource Name",
  "Given Name (Name + Country)",
  "Family Name (Role)",
  "Work Email (Work)",
  "Gmail Address (Gmail)",
  "Preferred Delivery",
  "Phone",
  "Company",
  "Notes",
  "Newsletter Status",
  "Sync Result"
];

/**
 * Run this ONCE from the Apps Script editor to install a menu trigger
 * that coexists safely with your existing spreadsheet `onOpen()`.
 */
function setupNewsletterSyncMenuTrigger() {
  const ss = getCleanupSpreadsheet_();
  const existing = ScriptApp.getProjectTriggers();
  for (let i = 0; i < existing.length; i++) {
    if (existing[i].getHandlerFunction() === "addNewsletterSyncMenu") {
      ScriptApp.deleteTrigger(existing[i]);
    }
  }
  ScriptApp.newTrigger("addNewsletterSyncMenu")
    .forSpreadsheet(ss)
    .onOpen()
    .create();

  addNewsletterSyncMenu();
}

/**
 * Adds the "Newsletter Sync" menu to the spreadsheet UI.
 */
function addNewsletterSyncMenu() {
  try {
    SpreadsheetApp.getUi()
      .createMenu("Newsletter Sync")
      .addItem("Sync All Newsletter Subscribers Now", "syncAllNewsletterSubscribersFromWorker")
      .addItem("Test Worker & Contacts Permissions", "testNewsletterSyncSetup")
      .addToUi();
  } catch (err) {
    Logger.log("Menu skipped (non-UI context): " + err);
  }
}

/**
 * Webhook entry point called by the Cloudflare Worker when a user opts in,
 * switches delivery email, updates their profile, or unsubscribes.
 */
function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return nlJsonResponse_({ ok: false, error: "Empty request body." });
    }

    const payload = JSON.parse(e.postData.contents);
    const expectedSecret = getSyncSecret_();
    if (expectedSecret && String(payload.secret || "") !== expectedSecret) {
      return nlJsonResponse_({ ok: false, error: "Unauthorized sync secret." });
    }

    const contacts = Array.isArray(payload.contacts)
      ? payload.contacts
      : (payload.contact ? [payload.contact] : []);

    if (!contacts.length) {
      return nlJsonResponse_({ ok: true, processed: 0, results: [] });
    }

    lock.waitLock(25000);
    const summary = processNewsletterContactsBatch_(contacts, payload.mode || "upsert");
    return nlJsonResponse_(summary);
  } catch (err) {
    return nlJsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    if (lock.hasLock()) {
      lock.releaseLock();
    }
  }
}

/**
 * Pulls ALL opted-in newsletter subscribers from the Cloudflare Worker API
 * and syncs every one of them directly to Google Contacts + the Cleanup Sheet.
 * Can be run manually from the "Newsletter Sync" menu or attached to an hourly trigger.
 */
function syncAllNewsletterSubscribersFromWorker() {
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const props = PropertiesService.getScriptProperties();
    const baseUrl = String(props.getProperty("WORKER_BASE_URL") || NL_CONFIG.DEFAULT_WORKER_URL).replace(/\/$/, "");
    const secret = getSyncSecret_();
    if (!secret) {
      throw new Error("Missing CONTACTS_SYNC_SECRET in Apps Script Project Settings -> Script Properties.");
    }

    const res = UrlFetchApp.fetch(baseUrl + "/api/sync/newsletter-contacts", {
      method: "get",
      headers: { "X-Sync-Secret": secret },
      muteHttpExceptions: true
    });

    const code = res.getResponseCode();
    const bodyText = res.getContentText();
    if (code < 200 || code >= 300) {
      throw new Error("Worker feed returned HTTP " + code + ": " + bodyText.slice(0, 300));
    }

    const data = JSON.parse(bodyText);
    const contacts = Array.isArray(data.contacts) ? data.contacts : [];
    const summary = processNewsletterContactsBatch_(contacts, "pull_all");

    try {
      SpreadsheetApp.getUi().alert(
        "Newsletter Sync Complete",
        "Processed: " + summary.processed +
        "\nCreated in Google Contacts: " + summary.created +
        "\nUpdated in Google Contacts: " + summary.updated +
        "\nErrors: " + summary.errors,
        SpreadsheetApp.getUi().ButtonSet.OK
      );
    } catch (_) {
      Logger.log(JSON.stringify(summary));
    }

    return summary;
  } finally {
    if (lock.hasLock()) {
      lock.releaseLock();
    }
  }
}

/**
 * Quick diagnostic check for People API access and Worker connectivity.
 */
function testNewsletterSyncSetup() {
  const props = PropertiesService.getScriptProperties();
  const baseUrl = String(props.getProperty("WORKER_BASE_URL") || NL_CONFIG.DEFAULT_WORKER_URL).replace(/\/$/, "");
  const secret = getSyncSecret_();

  const checks = [];
  checks.push("People API enabled: " + (typeof People !== "undefined" && Boolean(People.People) ? "YES" : "NO (enable People API under Services)"));
  checks.push("CONTACTS_SYNC_SECRET set: " + (secret ? "YES" : "NO"));

  if (secret) {
    const res = UrlFetchApp.fetch(baseUrl + "/api/sync/newsletter-contacts", {
      method: "get",
      headers: { "X-Sync-Secret": secret },
      muteHttpExceptions: true
    });
    checks.push("Worker feed HTTP status: " + res.getResponseCode());
  }

  const msg = checks.join("\n");
  try {
    SpreadsheetApp.getUi().alert("Newsletter Sync Diagnostics", msg, SpreadsheetApp.getUi().ButtonSet.OK);
  } catch (_) {
    Logger.log(msg);
  }
}

// ============================================================================
// CORE BATCH PROCESSOR (GOOGLE CONTACTS + SHEET)
// ============================================================================

function processNewsletterContactsBatch_(contacts, mode) {
  const ss = getCleanupSpreadsheet_();
  const optInSheet = ensureOptInSheet_(ss);
  const contactsSheet = ss.getSheetByName(NL_CONFIG.CONTACTS_TAB);
  const logSheet = ss.getSheetByName(NL_CONFIG.LOG_TAB);

  const summary = {
    ok: true,
    mode: mode,
    processed: 0,
    created: 0,
    updated: 0,
    skipped: 0,
    errors: 0,
    results: []
  };

  for (let i = 0; i < contacts.length; i++) {
    const record = normalizeIncomingContact_(contacts[i]);
    if (!record.workEmail && !record.gmailEmail) {
      summary.skipped++;
      continue;
    }

    try {
      const contactSync = upsertGoogleContact_(record, ss, optInSheet, contactsSheet);
      summary.processed++;
      if (contactSync.action === "created") summary.created++;
      else if (contactSync.action === "updated") summary.updated++;
      else summary.skipped++;

      upsertOptInSheetRow_(optInSheet, record, contactSync);
      if (contactsSheet && contactSync.person) {
        upsertContactsTabRow_(contactsSheet, contactSync.person);
      }
      appendSyncLog_(logSheet, record, contactSync);

      summary.results.push({
        accountId: record.accountId,
        action: contactSync.action,
        resourceName: contactSync.resourceName || ""
      });
    } catch (err) {
      summary.errors++;
      const errMsg = String(err && err.message ? err.message : err);
      upsertOptInSheetRow_(optInSheet, record, {
        action: "error",
        resourceName: "",
        error: errMsg
      });
      appendSyncLog_(logSheet, record, { action: "error", error: errMsg });
      summary.results.push({
        accountId: record.accountId,
        action: "error",
        error: errMsg
      });
    }
  }

  return summary;
}

/**
 * Creates or updates the contact directly in Google Contacts via People API.
 */
function upsertGoogleContact_(record, ss, optInSheet, contactsSheet) {
  if (typeof People === "undefined" || !People.People) {
    throw new Error("Google People API Advanced Service is not enabled in this Apps Script project.");
  }

  const existing = findExistingGoogleContact_(record, optInSheet, contactsSheet);

  // If user opted out and no Google Contact exists yet, don't create a new contact
  if (!existing && !record.newsletterOptIn) {
    return { action: "skipped_opt_out", resourceName: "", person: null };
  }

  const mergedEmails = buildMergedEmailAddresses_(existing ? existing.emailAddresses : [], record);
  const mergedPhones = buildMergedPhoneNumbers_(existing ? existing.phoneNumbers : [], record.phone);
  const mergedNotes = buildMergedNotes_(existing ? existing.biographies : [], record.newsletterOptIn);
  const mergedOrgs = buildMergedOrganizations_(existing ? existing.organizations : [], record.company);

  const names = [{
    givenName: record.givenName,
    familyName: record.familyName
  }];

  if (!existing) {
    const newPerson = {
      names: names,
      emailAddresses: mergedEmails,
      biographies: mergedNotes ? [{ value: mergedNotes, contentType: "TEXT_PLAIN" }] : []
    };
    if (mergedPhones.length) newPerson.phoneNumbers = mergedPhones;
    if (mergedOrgs.length) newPerson.organizations = mergedOrgs;

    const created = People.People.createContact(newPerson, {
      personFields: NL_CONFIG.PERSON_FIELDS
    });

    return {
      action: "created",
      resourceName: created.resourceName || "",
      person: created
    };
  }

  // Update existing Google Contact with fresh etag while preserving unrelated fields
  const updateBody = {
    etag: existing.etag,
    names: names,
    emailAddresses: mergedEmails,
    biographies: [{ value: mergedNotes, contentType: "TEXT_PLAIN" }]
  };
  const updateMask = ["names", "emailAddresses", "biographies"];

  if (mergedPhones.length) {
    updateBody.phoneNumbers = mergedPhones;
    updateMask.push("phoneNumbers");
  }
  if (mergedOrgs.length) {
    updateBody.organizations = mergedOrgs;
    updateMask.push("organizations");
  }

  const updated = People.People.updateContact(updateBody, existing.resourceName, {
    updatePersonFields: updateMask.join(","),
    personFields: NL_CONFIG.PERSON_FIELDS
  });

  return {
    action: "updated",
    resourceName: updated.resourceName || existing.resourceName,
    person: updated
  };
}

/**
 * Finds an existing Google Contact by saved resourceName (from Newsletter Opt-Ins or Contacts tab)
 * or by exact email search via Google People API.
 */
function findExistingGoogleContact_(record, optInSheet, contactsSheet) {
  // 1. Check saved resourceName in Newsletter Opt-Ins tab by accountId
  const savedResource = lookupResourceNameInOptInSheet_(optInSheet, record.accountId);
  if (savedResource) {
    const person = safeGetPerson_(savedResource);
    if (person) return person;
  }

  // 2. Search Google Contacts directly by corporate email and Gmail
  const searchEmails = [];
  if (record.workEmail) searchEmails.push(record.workEmail.toLowerCase());
  if (record.gmailEmail && searchEmails.indexOf(record.gmailEmail.toLowerCase()) === -1) {
    searchEmails.push(record.gmailEmail.toLowerCase());
  }

  for (let i = 0; i < searchEmails.length; i++) {
    const targetEmail = searchEmails[i];
    try {
      const resp = People.People.searchContacts({
        query: targetEmail,
        readMask: NL_CONFIG.PERSON_FIELDS,
        pageSize: 10
      });
      const results = (resp && resp.results) || [];
      for (let j = 0; j < results.length; j++) {
        const candidate = results[j] && results[j].person;
        if (!candidate || !candidate.resourceName) continue;
        const emails = candidate.emailAddresses || [];
        const exactMatch = emails.some(function (em) {
          return String(em.value || "").trim().toLowerCase() === targetEmail;
        });
        if (exactMatch) {
          // Fetch full fresh contact so etag is guaranteed current
          return safeGetPerson_(candidate.resourceName) || candidate;
        }
      }
    } catch (err) {
      Logger.log("searchContacts warning for " + targetEmail + ": " + err);
    }
  }

  // 3. Fallback: scan Contacts tab email column for matching email -> fetch by resourceName
  if (contactsSheet && contactsSheet.getLastRow() > 1) {
    const values = contactsSheet.getRange(2, 1, contactsSheet.getLastRow() - 1, 6).getValues();
    for (let r = 0; r < values.length; r++) {
      const resName = String(values[r][0] || "").trim();
      const emailCell = String(values[r][5] || "").toLowerCase();
      if (!resName || !emailCell) continue;
      for (let k = 0; k < searchEmails.length; k++) {
        if (emailCell.indexOf(searchEmails[k]) !== -1) {
          const person = safeGetPerson_(resName);
          if (person) return person;
        }
      }
    }
  }

  return null;
}

function safeGetPerson_(resourceName) {
  if (!resourceName) return null;
  try {
    return People.People.get(resourceName, { personFields: NL_CONFIG.PERSON_FIELDS });
  } catch (_) {
    return null;
  }
}

// ============================================================================
// FIELD MERGING HELPERS (EXACT USER SPECIFICATION)
// ============================================================================

function normalizeIncomingContact_(raw) {
  const c = raw || {};
  const workEmail = String(c.workEmail || c.corporateEmail || "").trim().toLowerCase();
  const gmailEmail = String(c.gmailEmail || "").trim().toLowerCase();
  const fullName = String(c.fullName || "").trim();
  const country = String(c.country || "").trim();
  let givenName = String(c.givenName || "").trim();
  if (!givenName) {
    givenName = [fullName, country].filter(Boolean).join(" ").trim();
  }
  const familyName = String(c.familyName || "").trim() === "Gold Facilitator"
    ? "Gold Facilitator"
    : "Gold Buyer";

  return {
    accountId: String(c.accountId || "").trim(),
    newsletterOptIn: Boolean(c.newsletterOptIn),
    newsletterOptInAt: String(c.newsletterOptInAt || "").trim(),
    newsletterEmailType: String(c.newsletterEmailType || "corporate").trim(),
    newsletterEmail: String(c.newsletterEmail || workEmail || gmailEmail).trim().toLowerCase(),
    givenName: givenName,
    familyName: familyName,
    workEmail: workEmail,
    gmailEmail: gmailEmail,
    phone: String(c.phone || "").trim(),
    company: String(c.company || "").trim(),
    country: country,
    note: Boolean(c.newsletterOptIn) ? NL_CONFIG.NEWSLETTER_NOTE : ""
  };
}

/**
 * Ensures:
 * - Corporate email is stored with description/type "Work"
 * - Gmail address (if submitted) is stored in a separate email field with description/type "Gmail"
 * - Existing unrelated email addresses on the contact are preserved
 */
function buildMergedEmailAddresses_(existingEmails, record) {
  const out = [];
  const byLower = {};

  function upsertEmail(val, typeLabel) {
    const clean = String(val || "").trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(byLower, key)) {
      if (typeLabel) out[byLower[key]].type = typeLabel;
      return;
    }
    byLower[key] = out.length;
    const entry = { value: clean };
    if (typeLabel) entry.type = typeLabel;
    out.push(entry);
  }

  // Keep existing emails first
  const prev = Array.isArray(existingEmails) ? existingEmails : [];
  for (let i = 0; i < prev.length; i++) {
    if (prev[i] && prev[i].value) {
      upsertEmail(prev[i].value, prev[i].type || "");
    }
  }

  // Push Corporate Email with description "Work"
  if (record.workEmail && record.workEmail !== record.gmailEmail) {
    upsertEmail(record.workEmail, "Work");
  }

  // Push Gmail Address with description "Gmail"
  if (record.gmailEmail) {
    upsertEmail(record.gmailEmail, "Gmail");
  }

  return out;
}

function buildMergedPhoneNumbers_(existingPhones, newPhone) {
  const out = [];
  const seenDigits = {};
  const prev = Array.isArray(existingPhones) ? existingPhones : [];

  for (let i = 0; i < prev.length; i++) {
    if (prev[i] && prev[i].value) {
      const val = String(prev[i].value).trim();
      const digits = val.replace(/[^\d]/g, "");
      if (digits) seenDigits[digits] = true;
      const entry = { value: val };
      if (prev[i].type) entry.type = prev[i].type;
      out.push(entry);
    }
  }

  const cleanPhone = String(newPhone || "").trim();
  if (cleanPhone) {
    const newDigits = cleanPhone.replace(/[^\d]/g, "");
    if (!newDigits || !seenDigits[newDigits]) {
      out.push({ value: cleanPhone, type: "mobile" });
    }
  }

  return out;
}

function buildMergedOrganizations_(existingOrgs, company) {
  const prev = Array.isArray(existingOrgs) ? existingOrgs : [];
  const cleanPrev = prev
    .filter(function (o) { return o && (o.name || o.title); })
    .map(function (o) {
      const obj = {};
      if (o.name) obj.name = o.name;
      if (o.title) obj.title = o.title;
      return obj;
    });

  if (cleanPrev.length > 0) return cleanPrev;
  const cleanCompany = String(company || "").trim();
  return cleanCompany ? [{ name: cleanCompany }] : [];
}

/**
 * Ensures "Send me A-B-Sy newsletter" is present in notes when opted in
 * (without erasing existing notes) and removes only that line on opt-out.
 */
function buildMergedNotes_(existingBios, newsletterOptIn) {
  let current = "";
  if (Array.isArray(existingBios) && existingBios.length > 0 && existingBios[0] && existingBios[0].value) {
    current = String(existingBios[0].value);
  }

  const target = NL_CONFIG.NEWSLETTER_NOTE;
  const lines = current
    .split(/\r?\n/)
    .map(function (l) { return l.trim(); })
    .filter(Boolean);

  const withoutMarker = lines.filter(function (l) {
    return l.toLowerCase() !== target.toLowerCase();
  });

  if (newsletterOptIn) {
    withoutMarker.push(target);
  }

  return withoutMarker.join("\n");
}

// ============================================================================
// GOOGLE SHEET SYNC HELPERS ("Newsletter Opt-Ins", "Contacts", "Log")
// ============================================================================

function getCleanupSpreadsheet_() {
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) return active;
  return SpreadsheetApp.openById(NL_CONFIG.SPREADSHEET_ID);
}

function ensureOptInSheet_(ss) {
  let sheet = ss.getSheetByName(NL_CONFIG.OPTIN_TAB);
  if (!sheet) {
    sheet = ss.insertSheet(NL_CONFIG.OPTIN_TAB);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(NL_OPTIN_HEADERS);
    sheet.setFrozenRows(1);
    const headerRange = sheet.getRange(1, 1, 1, NL_OPTIN_HEADERS.length);
    headerRange.setFontWeight("bold");
    headerRange.setBackground("#0B1220");
    headerRange.setFontColor("#E5B85B");
  }
  return sheet;
}

function lookupResourceNameInOptInSheet_(optInSheet, accountId) {
  if (!optInSheet || !accountId || optInSheet.getLastRow() <= 1) return "";
  const data = optInSheet.getRange(2, 2, optInSheet.getLastRow() - 1, 2).getValues();
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0] || "").trim() === accountId) {
      return String(data[i][1] || "").trim();
    }
  }
  return "";
}

function upsertOptInSheetRow_(optInSheet, record, contactSync) {
  const now = new Date().toISOString();
  const rowValues = [
    now,
    cleanSheetCell_(record.accountId),
    cleanSheetCell_(contactSync.resourceName || ""),
    cleanSheetCell_(record.givenName),
    cleanSheetCell_(record.familyName),
    cleanSheetCell_(record.workEmail),
    cleanSheetCell_(record.gmailEmail),
    cleanSheetCell_(record.newsletterEmail),
    cleanSheetCell_(record.phone),
    cleanSheetCell_(record.company),
    cleanSheetCell_(record.note),
    record.newsletterOptIn ? "Opted In" : "Unsubscribed",
    cleanSheetCell_(contactSync.error ? ("error: " + contactSync.error) : (contactSync.action || "ok"))
  ];

  if (record.accountId && optInSheet.getLastRow() > 1) {
    const ids = optInSheet.getRange(2, 2, optInSheet.getLastRow() - 1, 1).getValues();
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0] || "").trim() === record.accountId) {
        optInSheet.getRange(i + 2, 1, 1, rowValues.length).setValues([rowValues]);
        return;
      }
    }
  }

  optInSheet.appendRow(rowValues);
}

/**
 * Upserts the synced Google Contact into the existing "Contacts" tab using
 * its exact 9-column layout:
 * [resourceName, etag, given, family, phones, emails, org, title, notes]
 */
function upsertContactsTabRow_(contactsSheet, person) {
  if (!person || !person.resourceName) return;

  const primaryName = (person.names && person.names[0]) || {};
  const phonesStr = ((person.phoneNumbers || [])
    .map(function (p) {
      const t = String(p.type || "mobile").toLowerCase();
      return t + ": " + String(p.value || "").trim();
    })
    .filter(Boolean)).join("; ");

  const emailsStr = ((person.emailAddresses || [])
    .map(function (em) { return String(em.value || "").trim(); })
    .filter(Boolean)).join("; ");

  const primaryOrg = (person.organizations && person.organizations[0]) || {};
  const primaryBio = (person.biographies && person.biographies[0]) || {};

  const row = [
    cleanSheetCell_(person.resourceName || ""),
    cleanSheetCell_(person.etag || ""),
    cleanSheetCell_(primaryName.givenName || ""),
    cleanSheetCell_(primaryName.familyName || ""),
    cleanSheetCell_(phonesStr),
    cleanSheetCell_(emailsStr),
    cleanSheetCell_(primaryOrg.name || ""),
    cleanSheetCell_(primaryOrg.title || ""),
    cleanSheetCell_(primaryBio.value || "")
  ];

  const lastRow = contactsSheet.getLastRow();
  if (lastRow > 1) {
    const resNames = contactsSheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < resNames.length; i++) {
      if (String(resNames[i][0] || "").trim() === person.resourceName) {
        contactsSheet.getRange(i + 2, 1, 1, row.length).setValues([row]);
        return;
      }
    }
  }

  contactsSheet.appendRow(row);
}

function appendSyncLog_(logSheet, record, contactSync) {
  if (!logSheet) return;
  const ts = new Date().toISOString();
  const status = contactSync.error
    ? ("ERROR (" + contactSync.error + ")")
    : (contactSync.action + (contactSync.resourceName ? " " + contactSync.resourceName : ""));
  const line = "[" + ts + "] Newsletter Sync: " + status +
    " | " + record.givenName + " | " + record.familyName +
    " | Work: " + (record.workEmail || "—") +
    (record.gmailEmail ? " | Gmail: " + record.gmailEmail : "");
  logSheet.appendRow([line]);
}

function cleanSheetCell_(val) {
  if (val === null || val === undefined) return "";
  const str = String(val).trim();
  if (/^[=+\-@\t\r]/.test(str)) {
    return "'" + str;
  }
  return str;
}

function getSyncSecret_() {
  return String(PropertiesService.getScriptProperties().getProperty("CONTACTS_SYNC_SECRET") || "").trim();
}

function nlJsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
