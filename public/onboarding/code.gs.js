/**
 * ============================================================================
 * A-B-Sy FABER Consulting — Client Onboarding Backend (Google Apps Script)
 * ============================================================================
 *
 * DEPLOYMENT INSTRUCTIONS:
 * 1. Open your target Google Sheet and click: Extensions → Apps Script.
 * 2. Delete any boilerplate code in Code.gs and paste this entire script.
 * 3. Save the project (Ctrl+S / Cmd+S) — e.g., name it "FABER Onboarding API".
 * 4. Click: Deploy → New deployment.
 * 5. Click the gear icon next to "Select type" and choose: Web app.
 * 6. Configure deployment settings:
 *      - Description: "FABER Onboarding Intake v1"
 *      - Execute as: Me
 *      - Who has access: Anyone
 * 7. Click "Deploy", authorize the requested Google Sheets permissions, and
 *    copy the resulting Web App URL (ending in /exec).
 * 8. Open index.html, locate:
 *      const APPS_SCRIPT_URL = "PASTE_YOUR_APPS_SCRIPT_WEB_APP_URL_HERE";
 *    and replace the placeholder string with your /exec URL.
 *
 * NOTE: If you ever edit this script later, create a new deployment version
 * (Deploy → Manage deployments → Edit → New version) so changes go live.
 * ============================================================================
 */

const SHEET_NAME = "Onboarding";

// Canonical 33-column header order aligned with the OECD/KYC intake form
const HEADERS = [
  "Timestamp",
  "Persona",
  "Challenge",
  "Recommended Tier",
  "Tier Price",
  "Urgent (Y/N)",
  "Full Name",
  "Role/Capacity",
  "Business Email",
  "Phone/WhatsApp",
  "Company/Entity",
  "Country/Jurisdiction",
  "PEP Declaration",
  "Transaction Stage",
  "Approx. Volume",
  "Sanctions Declaration",
  "Funds Declaration",
  "Production Site Region",
  "Licences Held",
  "Annual Production",
  "OECD Annex II Armed Groups",
  "OECD Annex II Child Labour",
  "OECD Annex II Forced Labour",
  "OECD Annex II Bribery",
  "OECD Annex II Smuggling",
  "Industry Sector",
  "Project Country",
  "Request Nature",
  "Entity Jurisdiction",
  "Compliance Officer",
  "Compliance Email",
  "GDPR Consent (Timestamped)",
  "Source"
];

/**
 * Handles incoming POST requests from index.html (sent as text/plain JSON).
 * Uses LockService to guarantee atomic row writes under concurrent traffic.
 */
function doPost(e) {
  const lock = LockService.getScriptLock();

  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse({ status: "error", message: "Empty request payload." });
    }

    const data = JSON.parse(e.postData.contents);

    // Spam protection: silently succeed without writing if honeypot is populated
    if (data.website && String(data.website).trim() !== "") {
      return jsonResponse({ status: "ok" });
    }

    // Acquire script lock (wait up to 15 seconds) to prevent row collisions
    lock.waitLock(15000);

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let sheet = ss.getSheetByName(SHEET_NAME);

    if (!sheet) {
      sheet = ss.insertSheet(SHEET_NAME);
    }

    // Automatically create canonical header row if sheet is empty
    if (sheet.getLastRow() === 0) {
      sheet.appendRow(HEADERS);
      sheet.setFrozenRows(1);

      const headerRange = sheet.getRange(1, 1, 1, HEADERS.length);
      headerRange.setFontWeight("bold");
      headerRange.setBackground("#0A192F");
      headerRange.setFontColor("#D4AF37");
    }

    // Map incoming payload into canonical column order (empty string for non-applicable fields)
    const row = [
      cleanCell(data.timestamp || new Date().toISOString()),
      cleanCell(data.persona),
      cleanCell(data.challenge),
      cleanCell(data.recommendedTier),
      cleanCell(data.tierPrice),
      cleanCell(data.urgent),
      cleanCell(data.fullName),
      cleanCell(data.role),
      cleanCell(data.email),
      cleanCell(data.phone),
      cleanCell(data.company),
      cleanCell(data.country),
      cleanCell(data.pep),
      cleanCell(data.transactionStage),
      cleanCell(data.approxVolume),
      cleanCell(data.sanctionsDeclaration),
      cleanCell(data.fundsDeclaration),
      cleanCell(data.productionSiteRegion),
      cleanCell(data.licencesHeld),
      cleanCell(data.annualProduction),
      cleanCell(data.oecdArmedGroups),
      cleanCell(data.oecdChildLabour),
      cleanCell(data.oecdForcedLabour),
      cleanCell(data.oecdBribery),
      cleanCell(data.oecdSmuggling),
      cleanCell(data.industrySector),
      cleanCell(data.projectCountry),
      cleanCell(data.requestNature),
      cleanCell(data.entityJurisdiction),
      cleanCell(data.complianceOfficer),
      cleanCell(data.complianceEmail),
      cleanCell(data.gdprConsent),
      "Website Recommender"
    ];

    sheet.appendRow(row);

    return jsonResponse({ status: "ok" });
  } catch (err) {
    return jsonResponse({ status: "error", message: String(err) });
  } finally {
    if (lock.hasLock()) {
      lock.releaseLock();
    }
  }
}

/**
 * Sanitizes string values and prevents spreadsheet formula injection (and ensures
 * international phone numbers beginning with "+" stay formatted as clean text).
 */
function cleanCell(value) {
  if (value === null || value === undefined) {
    return "";
  }
  const str = String(value).trim();
  if (/^[=+\-@\t\r]/.test(str)) {
    return "'" + str;
  }
  return str;
}

/**
 * Returns a JSON ContentService response.
 */
function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}