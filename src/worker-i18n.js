/**
 * A-B-Sy FABER Consulting — Worker Internationalization Module
 * Provides language routing helpers, localized automated email templates (Resend),
 * localized API messages, and privacy courtesy banner copy for EN, FR, SW, DE, IT.
 */

export const SUPPORTED_LANGS = ["en", "fr", "sw", "de", "it"];
export const NON_DEFAULT_LANGS = ["fr", "sw", "de", "it"];

export const LANG_LABELS = {
  en: "English (en)",
  fr: "Français (fr)",
  sw: "Kiswahili (sw)",
  de: "Deutsch (de)",
  it: "Italiano (it)"
};

export const OG_LOCALES = {
  en: "en_US",
  fr: "fr_FR",
  sw: "sw_KE",
  de: "de_DE",
  it: "it_IT"
};

export const PRIVACY_COURTESY = {
  fr: {
    badge: "Traduction de courtoisie",
    text: "Cette version française de la politique de confidentialité est fournie à titre informatif. En cas de divergence d’interprétation, les versions allemande et anglaise font juridiquement foi.",
    enLink: "Version anglaise",
    deLink: "Version allemande"
  },
  sw: {
    badge: "Tafsiri ya Hisani",
    text: "Toleo hili la Kiswahili la Sera ya Faragha limetolewa kwa urahisi wa msomaji. Ikiwa kutakuwa na tofauti yoyote ya tafsiri ya kisheria, matoleo ya Kiingereza na Kijerumani ndiyo yatakayokuwa na nguvu ya kisheria.",
    enLink: "Toleo la Kiingereza",
    deLink: "Toleo la Kijerumani"
  },
  it: {
    badge: "Traduzione di cortesia",
    text: "Questa versione italiana dell’Informativa sulla Privacy è fornita esclusivamente per comodità di lettura. In caso di discrepanze interpretative, fanno legalmente fede le versioni in inglese e tedesco.",
    enLink: "Versione inglese",
    deLink: "Versione tedesca"
  }
};

export function normalizeLang(input) {
  if (!input) return "";
  const raw = String(input).trim().toLowerCase();
  const base = raw.split(/[-_]/)[0];
  return SUPPORTED_LANGS.includes(base) ? base : "";
}

export function parseAcceptLanguage(header) {
  if (!header) return "";
  const parts = String(header).split(",");
  for (const part of parts) {
    const code = normalizeLang(part.split(";")[0]);
    if (code) return code;
  }
  return "";
}

export function parseLocalizedPathname(pathname) {
  const path = pathname || "/";
  const m = path.match(/^\/(en|fr|sw|de|it)(?:\/(.*))?$/);
  if (m) {
    return {
      hasPrefix: true,
      lang: m[1],
      canonicalPath: "/" + (m[2] || "")
    };
  }
  return {
    hasPrefix: false,
    lang: "en",
    canonicalPath: path
  };
}

export function localizePath(canonicalPath, lang) {
  const clean = canonicalPath && canonicalPath.startsWith("/") ? canonicalPath : "/" + (canonicalPath || "");
  const code = normalizeLang(lang) || "en";
  if (code === "en") return clean;
  return clean === "/" ? `/${code}/` : `/${code}${clean}`;
}

export function detectPageKeyFromPath(canonicalPath) {
  if (canonicalPath === "/" || canonicalPath === "/index.html") return "home";
  if (canonicalPath === "/privacy" || canonicalPath === "/privacy/" || canonicalPath === "/privacy/index.html") return "privacy";
  if (canonicalPath === "/onboarding/account" || canonicalPath === "/onboarding/account/" || canonicalPath === "/onboarding/account/index.html") return "account";
  if (canonicalPath === "/onboarding/admin" || canonicalPath === "/onboarding/admin/" || canonicalPath === "/onboarding/admin/index.html") return "admin";
  if (canonicalPath === "/onboarding" || canonicalPath === "/onboarding/" || canonicalPath === "/onboarding/index.html") return "onboarding";
  return null;
}

export function resolveRequestLang(request, body, fallbackLang) {
  const fromBody = normalizeLang(body?.lang || body?.preferredLang);
  if (fromBody) return fromBody;

  const fromHeader = normalizeLang(request?.headers?.get("X-Faber-Lang"));
  if (fromHeader) return fromHeader;

  if (request?.url) {
    try {
      const u = new URL(request.url);
      const fromQuery = normalizeLang(u.searchParams.get("lang"));
      if (fromQuery) return fromQuery;
    } catch {
      // ignore invalid URL
    }
  }

  const cookieHeader = request?.headers?.get("Cookie") || "";
  const cookieMatch = cookieHeader.match(/(?:^|;\s*)faber_lang=([^;]+)/);
  if (cookieMatch) {
    const fromCookie = normalizeLang(decodeURIComponent(cookieMatch[1]));
    if (fromCookie) return fromCookie;
  }

  const fromFallback = normalizeLang(fallbackLang);
  if (fromFallback) return fromFallback;

  const fromAccept = parseAcceptLanguage(request?.headers?.get("Accept-Language"));
  if (fromAccept) return fromAccept;

  return "en";
}

// ============================================================================
// LOCALIZED API MESSAGES
// ============================================================================
const API_MESSAGES = {
  en: {
    internalError: "An internal server error occurred. Please try again.",
    endpointNotFound: "Endpoint not found.",
    invalidBody: "Invalid request body.",
    invalidPayload: "Invalid request payload.",
    missingSessionKey: "Missing sessionKey.",
    requiredOnboardingFields: "Please complete all required onboarding and GDPR fields.",
    invalidGmail: "Please enter a valid Gmail address or leave it blank.",
    passwordTooShort: "Account password must be at least 8 characters long.",
    newPasswordTooShort: "New password must be at least 8 characters long.",
    accountExists: "An account with this corporate email is already registered and verified. Please sign in to your Client Account to update your information or submit changes.",
    invalidVerifyCode: "Please enter the valid 6-digit verification code.",
    expiredVerifyCode: "Invalid or expired verification code. Please check your inbox or request a new code.",
    signInToResend: "Please sign in to resend verification emails.",
    accountNotFound: "Account not found.",
    noEmailSaved: "No email address is saved for that field yet.",
    verifyThrottle: "A verification email was just sent. Please wait 30 seconds before requesting another.",
    verifySendFailed: "Could not send verification email right now. Please try again shortly.",
    enterEmailAndPassword: "Please enter both your email address and password.",
    invalidCredentials: "Invalid email or password. If you didn't set a password during onboarding, use the 6-digit email sign-in code below.",
    enterValidEmail: "Please enter a valid email address.",
    loginCodeGenericSent: "If an account exists for that email address, a 6-digit sign-in code has been sent.",
    enterEmailAndCode: "Please enter your email address and the 6-digit code.",
    invalidLoginCode: "Invalid or expired sign-in code.",
    signInToUpdate: "Please sign in to update your account.",
    requiredProfileFields: "Full name, role, valid corporate email, phone, company, and country are required.",
    corporateEmailConflict: "Another account is already registered with that corporate email address.",
    adminPasswordNotConfigured: "Admin password login is not configured yet. Please use the 6-digit Admin Email Code login.",
    invalidAdminPassword: "Invalid admin password.",
    adminUnauthorizedEmail: "That email address is not authorized for Admin Console access.",
    adminCodeSendFailed: "Unable to send the admin login code right now.",
    adminCodeSent: "A 6-digit Admin Login Code has been sent to {email}.",
    adminEnterEmailCode: "Please enter an authorized admin email and 6-digit code.",
    invalidAdminCode: "Invalid or expired admin login code.",
    adminAuthRequired: "Admin authentication required.",
    invalidStatus: "Invalid status value.",
    noGmailForNewsletter: "Please add a Gmail address to your profile before choosing Gmail for the newsletter."
  },
  fr: {
    internalError: "Une erreur interne du serveur s’est produite. Veuillez réessayer.",
    endpointNotFound: "Point de terminaison introuvable.",
    invalidBody: "Corps de requête invalide.",
    invalidPayload: "Données de requête invalides.",
    missingSessionKey: "Clé de session manquante.",
    requiredOnboardingFields: "Veuillez remplir tous les champs obligatoires d’intégration et de consentement RGPD.",
    invalidGmail: "Veuillez saisir une adresse Gmail valide ou laisser le champ vide.",
    passwordTooShort: "Le mot de passe du compte doit contenir au moins 8 caractères.",
    newPasswordTooShort: "Le nouveau mot de passe doit contenir au moins 8 caractères.",
    accountExists: "Un compte associé à cette adresse e-mail professionnelle est déjà enregistré et vérifié. Veuillez vous connecter à votre Compte Client pour mettre à jour vos informations.",
    invalidVerifyCode: "Veuillez saisir un code de vérification valide à 6 chiffres.",
    expiredVerifyCode: "Code de vérification invalide ou expiré. Veuillez vérifier votre boîte de réception ou demander un nouveau code.",
    signInToResend: "Veuillez vous connecter pour renvoyer les e-mails de vérification.",
    accountNotFound: "Compte introuvable.",
    noEmailSaved: "Aucune adresse e-mail n’est encore enregistrée pour ce champ.",
    verifyThrottle: "Un e-mail de vérification vient d’être envoyé. Veuillez patienter 30 secondes avant d’en demander un autre.",
    verifySendFailed: "Impossible d’envoyer l’e-mail de vérification pour le moment. Veuillez réessayer sous peu.",
    enterEmailAndPassword: "Veuillez saisir votre adresse e-mail et votre mot de passe.",
    invalidCredentials: "Adresse e-mail ou mot de passe invalide. Si vous n’avez pas défini de mot de passe lors de l’intégration, utilisez le code de connexion par e-mail à 6 chiffres ci-dessous.",
    enterValidEmail: "Veuillez saisir une adresse e-mail valide.",
    loginCodeGenericSent: "Si un compte existe pour cette adresse e-mail, un code de connexion à 6 chiffres vient d’être envoyé.",
    enterEmailAndCode: "Veuillez saisir votre adresse e-mail et le code à 6 chiffres.",
    invalidLoginCode: "Code de connexion invalide ou expiré.",
    signInToUpdate: "Veuillez vous connecter pour mettre à jour votre compte.",
    requiredProfileFields: "Le nom complet, le rôle, une adresse e-mail professionnelle valide, le téléphone, l’entreprise et le pays sont obligatoires.",
    corporateEmailConflict: "Un autre compte est déjà enregistré avec cette adresse e-mail professionnelle.",
    adminPasswordNotConfigured: "La connexion administrateur par mot de passe n’est pas encore configurée. Veuillez utiliser le code e-mail administrateur à 6 chiffres.",
    invalidAdminPassword: "Mot de passe administrateur invalide.",
    adminUnauthorizedEmail: "Cette adresse e-mail n’est pas autorisée à accéder à la Console Administrateur.",
    adminCodeSendFailed: "Impossible d’envoyer le code de connexion administrateur pour le moment.",
    adminCodeSent: "Un code de connexion administrateur à 6 chiffres a été envoyé à {email}.",
    adminEnterEmailCode: "Veuillez saisir une adresse e-mail administrateur autorisée et le code à 6 chiffres.",
    invalidAdminCode: "Code de connexion administrateur invalide ou expiré.",
    adminAuthRequired: "Authentification administrateur requise.",
    invalidStatus: "Valeur de statut invalide.",
    noGmailForNewsletter: "Veuillez ajouter une adresse Gmail dans votre profil avant de choisir Gmail pour la lettre d’information."
  },
  sw: {
    internalError: "Hitilafu ya ndani ya seva imetokea. Tafadhali jaribu tena.",
    endpointNotFound: "Sehemu ya huduma haikupatikana.",
    invalidBody: "Ombi si sahihi.",
    invalidPayload: "Data ya ombi si sahihi.",
    missingSessionKey: "Ufunguo wa kipindi haupo.",
    requiredOnboardingFields: "Tafadhali jaza sehemu zote za lazima za usajili na idhini ya GDPR.",
    invalidGmail: "Tafadhali weka anwani sahihi ya Gmail au uache wazi.",
    passwordTooShort: "Nenosiri la akaunti lazima liwe na angalau herufi 8.",
    newPasswordTooShort: "Nenosiri jipya lazima liwe na angalau herufi 8.",
    accountExists: "Akaunti yenye barua pepe hii ya kampuni tayari imesajiliwa na kuthibitishwa. Tafadhali ingia katika Akaunti yako ya Mteja ili kusasisha taarifa zako.",
    invalidVerifyCode: "Tafadhali weka msimbo sahihi wa uthibitishaji wa tarakimu 6.",
    expiredVerifyCode: "Msimbo wa uthibitishaji si sahihi au muda wake umeisha. Tafadhali angalia kikasha chako au omba msimbo mpya.",
    signInToResend: "Tafadhali ingia kwenye akaunti ili kutuma tena barua pepe za uthibitishaji.",
    accountNotFound: "Akaunti haikupatikana.",
    noEmailSaved: "Hakuna anwani ya barua pepe iliyohifadhiwa katika sehemu hiyo bado.",
    verifyThrottle: "Barua pepe ya uthibitishaji imetumwa hivi punde. Tafadhali subiri sekunde 30 kabla ya kuomba nyingine.",
    verifySendFailed: "Imeshindikana kutuma barua pepe ya uthibitishaji kwa sasa. Tafadhali jaribu tena baada ya muda mfupi.",
    enterEmailAndPassword: "Tafadhali weka anwani yako ya barua pepe na nenosiri.",
    invalidCredentials: "Barua pepe au nenosiri si sahihi. Ikiwa hukuweka nenosiri wakati wa usajili, tumia msimbo wa kuingia wa tarakimu 6 kupitia barua pepe hapa chini.",
    enterValidEmail: "Tafadhali weka anwani sahihi ya barua pepe.",
    loginCodeGenericSent: "Ikiwa akaunti ipo kwa anwani hiyo ya barua pepe, msimbo wa kuingia wa tarakimu 6 umetumwa.",
    enterEmailAndCode: "Tafadhali weka anwani yako ya barua pepe na msimbo wa tarakimu 6.",
    invalidLoginCode: "Msimbo wa kuingia si sahihi au muda wake umeisha.",
    signInToUpdate: "Tafadhali ingia ili kusasisha akaunti yako.",
    requiredProfileFields: "Jina kamili, wadhifa, barua pepe sahihi ya kampuni, simu, kampuni na nchi vinahitajika.",
    corporateEmailConflict: "Akaunti nyingine tayari imesajiliwa na anwani hiyo ya barua pepe ya kampuni.",
    adminPasswordNotConfigured: "Kuingia kwa nenosiri la msimamizi bado hakujasanidiwa. Tafadhali tumia msimbo wa barua pepe wa msimamizi wa tarakimu 6.",
    invalidAdminPassword: "Nenosiri la msimamizi si sahihi.",
    adminUnauthorizedEmail: "Anwani hiyo ya barua pepe haijaidhinishwa kufikia Dashibodi ya Msimamizi.",
    adminCodeSendFailed: "Imeshindikana kutuma msimbo wa kuingia wa msimamizi kwa sasa.",
    adminCodeSent: "Msimbo wa kuingia wa Msimamizi wa tarakimu 6 umetumwa kwa {email}.",
    adminEnterEmailCode: "Tafadhali weka barua pepe ya msimamizi iliyoidhinishwa na msimbo wa tarakimu 6.",
    invalidAdminCode: "Msimbo wa kuingia wa msimamizi si sahihi au muda wake umeisha.",
    adminAuthRequired: "Uthibitishaji wa msimamizi unahitajika.",
    invalidStatus: "Thamani ya hali si sahihi.",
    noGmailForNewsletter: "Tafadhali ongeza anwani ya Gmail kwenye wasifu wako kabla ya kuchagua Gmail kwa jarida."
  },
  de: {
    internalError: "Ein interner Serverfehler ist aufgetreten. Bitte versuchen Sie es erneut.",
    endpointNotFound: "Endpunkt nicht gefunden.",
    invalidBody: "Ungültiger Anfragetext.",
    invalidPayload: "Ungültige Anfragedaten.",
    missingSessionKey: "Fehlender Sitzungsschlüssel.",
    requiredOnboardingFields: "Bitte füllen Sie alle Pflichtfelder für das Onboarding und die DSGVO-Einwilligung aus.",
    invalidGmail: "Bitte geben Sie eine gültige Gmail-Adresse ein oder lassen Sie das Feld leer.",
    passwordTooShort: "Das Kontopasswort muss mindestens 8 Zeichen lang sein.",
    newPasswordTooShort: "Das neue Passwort muss mindestens 8 Zeichen lang sein.",
    accountExists: "Ein Konto mit dieser geschäftlichen E-Mail-Adresse ist bereits registriert und verifiziert. Bitte melden Sie sich in Ihrem Kundenkonto an, um Ihre Angaben zu aktualisieren.",
    invalidVerifyCode: "Bitte geben Sie den gültigen 6-stelligen Bestätigungscode ein.",
    expiredVerifyCode: "Ungültiger oder abgelaufener Bestätigungscode. Bitte prüfen Sie Ihren Posteingang oder fordern Sie einen neuen Code an.",
    signInToResend: "Bitte melden Sie sich an, um Bestätigungs-E-Mails erneut zu senden.",
    accountNotFound: "Konto nicht gefunden.",
    noEmailSaved: "Für dieses Feld ist noch keine E-Mail-Adresse gespeichert.",
    verifyThrottle: "Eine Bestätigungs-E-Mail wurde soeben versendet. Bitte warten Sie 30 Sekunden, bevor Sie eine weitere anfordern.",
    verifySendFailed: "Die Bestätigungs-E-Mail konnte derzeit nicht gesendet werden. Bitte versuchen Sie es in Kürze erneut.",
    enterEmailAndPassword: "Bitte geben Sie sowohl Ihre E-Mail-Adresse als auch Ihr Passwort ein.",
    invalidCredentials: "Ungültige E-Mail-Adresse oder ungültiges Passwort. Wenn Sie beim Onboarding kein Passwort festgelegt haben, nutzen Sie unten den 6-stelligen E-Mail-Anmeldecode.",
    enterValidEmail: "Bitte geben Sie eine gültige E-Mail-Adresse ein.",
    loginCodeGenericSent: "Falls ein Konto zu dieser E-Mail-Adresse existiert, wurde ein 6-stelliger Anmeldecode versendet.",
    enterEmailAndCode: "Bitte geben Sie Ihre E-Mail-Adresse und den 6-stelligen Code ein.",
    invalidLoginCode: "Ungültiger oder abgelaufener Anmeldecode.",
    signInToUpdate: "Bitte melden Sie sich an, um Ihr Konto zu aktualisieren.",
    requiredProfileFields: "Vollständiger Name, Funktion, gültige geschäftliche E-Mail, Telefonnummer, Unternehmen und Land sind erforderlich.",
    corporateEmailConflict: "Ein anderes Konto ist bereits mit dieser geschäftlichen E-Mail-Adresse registriert.",
    adminPasswordNotConfigured: "Die Admin-Passwortanmeldung ist noch nicht konfiguriert. Bitte nutzen Sie den 6-stelligen Admin-E-Mail-Code.",
    invalidAdminPassword: "Ungültiges Admin-Passwort.",
    adminUnauthorizedEmail: "Diese E-Mail-Adresse ist nicht für den Zugriff auf die Admin-Konsole autorisiert.",
    adminCodeSendFailed: "Der Admin-Anmeldecode konnte derzeit nicht gesendet werden.",
    adminCodeSent: "Ein 6-stelliger Admin-Anmeldecode wurde an {email} gesendet.",
    adminEnterEmailCode: "Bitte geben Sie eine autorisierte Admin-E-Mail-Adresse und den 6-stelligen Code ein.",
    invalidAdminCode: "Ungültiger oder abgelaufener Admin-Anmeldecode.",
    adminAuthRequired: "Admin-Authentifizierung erforderlich.",
    invalidStatus: "Ungültiger Statuswert.",
    noGmailForNewsletter: "Bitte hinterlegen Sie zuerst eine Gmail-Adresse in Ihrem Profil, bevor Sie Gmail für den Newsletter auswählen."
  },
  it: {
    internalError: "Si è verificato un errore interno del server. Riprovi tra poco.",
    endpointNotFound: "Endpoint non trovato.",
    invalidBody: "Corpo della richiesta non valido.",
    invalidPayload: "Dati della richiesta non validi.",
    missingSessionKey: "Chiave di sessione mancante.",
    requiredOnboardingFields: "Compili tutti i campi obbligatori di onboarding e di consenso GDPR.",
    invalidGmail: "Inserisca un indirizzo Gmail valido oppure lasci il campo vuoto.",
    passwordTooShort: "La password dell’account deve contenere almeno 8 caratteri.",
    newPasswordTooShort: "La nuova password deve contenere almeno 8 caratteri.",
    accountExists: "Esiste già un account registrato e verificato con questa e-mail aziendale. Acceda al Suo Account Cliente per aggiornare le informazioni o inviare modifiche.",
    invalidVerifyCode: "Inserisca un codice di verifica valido a 6 cifre.",
    expiredVerifyCode: "Codice di verifica non valido o scaduto. Controlli la casella di posta o richieda un nuovo codice.",
    signInToResend: "Effettui l’accesso per inviare nuovamente le e-mail di verifica.",
    accountNotFound: "Account non trovato.",
    noEmailSaved: "Nessun indirizzo e-mail salvato per questo campo.",
    verifyThrottle: "È stata appena inviata un’e-mail di verifica. Attenda 30 secondi prima di richiederne un’altra.",
    verifySendFailed: "Impossibile inviare l’e-mail di verifica in questo momento. Riprovi tra poco.",
    enterEmailAndPassword: "Inserisca sia l’indirizzo e-mail sia la password.",
    invalidCredentials: "E-mail o password non validi. Se non ha impostato una password durante l’onboarding, utilizzi il codice di accesso a 6 cifre via e-mail qui sotto.",
    enterValidEmail: "Inserisca un indirizzo e-mail valido.",
    loginCodeGenericSent: "Se esiste un account associato a questo indirizzo e-mail, è stato inviato un codice di accesso a 6 cifre.",
    enterEmailAndCode: "Inserisca il Suo indirizzo e-mail e il codice a 6 cifre.",
    invalidLoginCode: "Codice di accesso non valido o scaduto.",
    signInToUpdate: "Effettui l’accesso per aggiornare il Suo account.",
    requiredProfileFields: "Nome completo, ruolo, e-mail aziendale valida, telefono, azienda e Paese sono obbligatori.",
    corporateEmailConflict: "Un altro account è già registrato con questo indirizzo e-mail aziendale.",
    adminPasswordNotConfigured: "L’accesso con password amministratore non è ancora configurato. Utilizzi il codice e-mail amministratore a 6 cifre.",
    invalidAdminPassword: "Password amministratore non valida.",
    adminUnauthorizedEmail: "Questo indirizzo e-mail non è autorizzato ad accedere alla Console Amministratore.",
    adminCodeSendFailed: "Impossibile inviare il codice di accesso amministratore in questo momento.",
    adminCodeSent: "Un codice di accesso amministratore a 6 cifre è stato inviato a {email}.",
    adminEnterEmailCode: "Inserisca un indirizzo e-mail amministratore autorizzato e il codice a 6 cifre.",
    invalidAdminCode: "Codice di accesso amministratore non valido o scaduto.",
    adminAuthRequired: "Autenticazione amministratore richiesta.",
    invalidStatus: "Valore di stato non valido.",
    noGmailForNewsletter: "Aggiunga un indirizzo Gmail al Suo profilo prima di selezionare Gmail per la newsletter."
  }
};

export function apiMsg(lang, key, vars = {}) {
  const code = normalizeLang(lang) || "en";
  const dict = API_MESSAGES[code] || API_MESSAGES.en;
  let text = dict[key] || API_MESSAGES.en[key] || key;
  for (const [k, v] of Object.entries(vars)) {
    text = text.replaceAll(`{${k}}`, String(v));
  }
  return text;
}

// ============================================================================
// LOCALIZED AUTOMATED EMAIL TEMPLATES
// ============================================================================
const EMAIL_COPY = {
  en: {
    brandSub: "Advisory & Due Diligence · #buildandprotect",
    footerLine: "A-B-Sy FABER Consulting · Friedhofstraße 13, 63263 Neu-Isenburg, Germany · gold@absyfaberconsulting.de · +49 1521 8486040",
    defaultClientName: "Client",
    greetingPrefix: "Dear {name},",
    clientLogin: {
      subject: "Your Sign-In Code ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "CLIENT PORTAL SIGN-IN",
      title: "Your One-Time Sign-In Code",
      intro: "Use the 6-digit verification code below to sign in to your A-B-Sy FABER Consulting onboarding account and review or update your information:",
      expiry: "This code expires in 15 minutes. If you did not request this code, you may safely ignore this message."
    },
    verifyCorporate: {
      subject: "Verify Your Corporate Email ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "CORPORATE EMAIL VERIFICATION",
      title: "Verify Your Corporate Email Address",
      explanation: "Your A-B-Sy FABER Consulting client onboarding account has been automatically created. Please verify your corporate email address so our advisory desk can activate your file and communicate with you securely.",
      cta: "Verify Corporate Email Address →",
      codePrompt: "Or enter this 6-digit verification code on the onboarding page or inside your Client Account:",
      portalNote: "You can sign in anytime at {link} to update your contact details, Gmail address, or compliance profile."
    },
    verifyGmail: {
      subject: "Verify Your Gmail Address ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "GMAIL COLLABORATION VERIFICATION",
      title: "Verify Your Gmail Address",
      explanation: "You provided this Gmail address for Google Workspace collaboration with A-B-Sy FABER Consulting — we use your Gmail address for <strong>sharing Google Docs, scheduling calls, and calling directly using Google Meet</strong>.",
      cta: "Verify Gmail Address →",
      codePrompt: "Or enter this 6-digit verification code on the onboarding page or inside your Client Account:",
      portalNote: "You can sign in anytime at {link} to update your contact details, Gmail address, or compliance profile."
    },
    adminLogin: {
      subject: "Admin Login Code ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "ADMIN CONSOLE ACCESS",
      title: "Your Admin Login Code",
      greeting: "A-B-Sy FABER Consulting Admin Desk,",
      intro: "Enter the 6-digit code below to sign in to the Onboarding Admin Console:",
      expiry: "This code expires in 15 minutes."
    },
    newsletterConfirmed: {
      subject: "Newsletter Subscription Confirmed — A-B-Sy FABER Consulting",
      eyebrow: "NEWSLETTER SUBSCRIPTION",
      title: "You Are Subscribed to the A-B-Sy FABER Consulting Newsletter",
      intro: "Thank you for opting in to the A-B-Sy FABER Consulting newsletter. You will receive curated updates on <strong>new strategic partnerships, market intelligence, and exclusive offers</strong>.",
      deliveryLabel: "Active delivery address",
      gdprNote: "Your subscription is based on your voluntary consent (Art. 6(1)(a) GDPR). You may change your delivery email address or unsubscribe at any time inside your Client Account.",
      cta: "Manage Newsletter Preferences →"
    }
  },
  fr: {
    brandSub: "Conseil & Due Diligence · #buildandprotect",
    footerLine: "A-B-Sy FABER Consulting · Friedhofstraße 13, 63263 Neu-Isenburg, Allemagne · gold@absyfaberconsulting.de · +49 1521 8486040",
    defaultClientName: "Madame, Monsieur",
    greetingPrefix: "Bonjour {name},",
    clientLogin: {
      subject: "Votre code de connexion ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "CONNEXION AU PORTAIL CLIENT",
      title: "Votre code de connexion à usage unique",
      intro: "Utilisez le code de vérification à 6 chiffres ci-dessous pour vous connecter à votre compte d’intégration A-B-Sy FABER Consulting et consulter ou mettre à jour vos informations :",
      expiry: "Ce code expire dans 15 minutes. Si vous n’êtes pas à l’origine de cette demande, vous pouvez ignorer ce message en toute sécurité."
    },
    verifyCorporate: {
      subject: "Vérifiez votre adresse e-mail professionnelle ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "VÉRIFICATION DE L’E-MAIL PROFESSIONNEL",
      title: "Vérifiez votre adresse e-mail professionnelle",
      explanation: "Votre compte client d’intégration A-B-Sy FABER Consulting a été créé automatiquement. Veuillez vérifier votre adresse e-mail professionnelle afin que notre équipe de conseil puisse activer votre dossier et communiquer avec vous en toute sécurité.",
      cta: "Vérifier l’adresse e-mail professionnelle →",
      codePrompt: "Ou saisissez ce code de vérification à 6 chiffres sur la page d’intégration ou dans votre Compte Client :",
      portalNote: "Vous pouvez vous connecter à tout moment sur {link} pour mettre à jour vos coordonnées, votre adresse Gmail ou votre profil de conformité."
    },
    verifyGmail: {
      subject: "Vérifiez votre adresse Gmail ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "VÉRIFICATION GMAIL DE COLLABORATION",
      title: "Vérifiez votre adresse Gmail",
      explanation: "Vous avez fourni cette adresse Gmail pour la collaboration Google Workspace avec A-B-Sy FABER Consulting — nous l’utilisons pour <strong>partager des fichiers Google Docs, planifier des appels et communiquer directement via Google Meet</strong>.",
      cta: "Vérifier l’adresse Gmail →",
      codePrompt: "Ou saisissez ce code de vérification à 6 chiffres sur la page d’intégration ou dans votre Compte Client :",
      portalNote: "Vous pouvez vous connecter à tout moment sur {link} pour mettre à jour vos coordonnées, votre adresse Gmail ou votre profil de conformité."
    },
    adminLogin: {
      subject: "Code de connexion administrateur ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "ACCÈS CONSOLE ADMINISTRATEUR",
      title: "Votre code de connexion administrateur",
      greeting: "Bureau Administrateur A-B-Sy FABER Consulting,",
      intro: "Saisissez le code à 6 chiffres ci-dessous pour vous connecter à la Console Administrateur d’intégration :",
      expiry: "Ce code expire dans 15 minutes."
    },
    newsletterConfirmed: {
      subject: "Inscription à la lettre d’information confirmée — A-B-Sy FABER Consulting",
      eyebrow: "LETTRE D’INFORMATION",
      title: "Vous êtes inscrit à la lettre d’information d’A-B-Sy FABER Consulting",
      intro: "Merci pour votre inscription à la lettre d’information d’A-B-Sy FABER Consulting. Vous recevrez des actualités sélectionnées sur nos <strong>nouveaux partenariats stratégiques, analyses de marché et offres exclusives</strong>.",
      deliveryLabel: "Adresse de réception active",
      gdprNote: "Votre inscription repose sur votre consentement volontaire (art. 6(1)(a) RGPD). Vous pouvez modifier votre adresse de réception ou vous désinscrire à tout moment depuis votre Compte Client.",
      cta: "Gérer mes préférences de lettre d’information →"
    }
  },
  sw: {
    brandSub: "Ushauri na Uchunguzi wa Kina · #buildandprotect",
    footerLine: "A-B-Sy FABER Consulting · Friedhofstraße 13, 63263 Neu-Isenburg, Ujerumani · gold@absyfaberconsulting.de · +49 1521 8486040",
    defaultClientName: "Mteja",
    greetingPrefix: "Ndugu {name},",
    clientLogin: {
      subject: "Msimbo Wako wa Kuingia ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "KUINGIA KATIKA AKAUNTI YA MTEJA",
      title: "Msimbo Wako wa Kuingia wa Mara Moja",
      intro: "Tumia msimbo wa uthibitishaji wa tarakimu 6 hapa chini ili kuingia katika akaunti yako ya usajili ya A-B-Sy FABER Consulting na kukagua au kusasisha taarifa zako:",
      expiry: "Msimbo huu unaisha muda baada ya dakika 15. Ikiwa hukuomba msimbo huu, unaweza kupuuza ujumbe huu kwa usalama."
    },
    verifyCorporate: {
      subject: "Thibitisha Barua Pepe Yako ya Kampuni ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "UTHIBITISHAJI WA BARUA PEPE YA KAMPUNI",
      title: "Thibitisha Anwani Yako ya Barua Pepe ya Kampuni",
      explanation: "Akaunti yako ya usajili ya mteja katika A-B-Sy FABER Consulting imeundwa kiotomatiki. Tafadhali thibitisha anwani yako ya barua pepe ya kampuni ili dawati letu la ushauri liweze kuamilisha faili yako na kuwasiliana nawe kwa usalama.",
      cta: "Thibitisha Barua Pepe ya Kampuni →",
      codePrompt: "Au ingiza msimbo huu wa uthibitishaji wa tarakimu 6 kwenye ukurasa wa usajili au ndani ya Akaunti yako ya Mteja:",
      portalNote: "Unaweza kuingia wakati wowote kupitia {link} ili kusasisha maelezo yako ya mawasiliano, anwani ya Gmail, au wasifu wako wa uzingatiaji."
    },
    verifyGmail: {
      subject: "Thibitisha Anwani Yako ya Gmail ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "UTHIBITISHAJI WA GMAIL KWA USHIRIKIANO",
      title: "Thibitisha Anwani Yako ya Gmail",
      explanation: "Ulitoa anwani hii ya Gmail kwa ushirikiano wa Google Workspace na A-B-Sy FABER Consulting — tunatumia anwani yako ya Gmail kwa <strong>kushiriki Google Docs, kupanga simu, na kupiga simu moja kwa moja kupitia Google Meet</strong>.",
      cta: "Thibitisha Anwani ya Gmail →",
      codePrompt: "Au ingiza msimbo huu wa uthibitishaji wa tarakimu 6 kwenye ukurasa wa usajili au ndani ya Akaunti yako ya Mteja:",
      portalNote: "Unaweza kuingia wakati wowote kupitia {link} ili kusasisha maelezo yako ya mawasiliano, anwani ya Gmail, au wasifu wako wa uzingatiaji."
    },
    adminLogin: {
      subject: "Msimbo wa Kuingia wa Msimamizi ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "UFIKIAJI WA DASHIBODI YA MSIMAMIZI",
      title: "Msimbo Wako wa Kuingia wa Msimamizi",
      greeting: "Dawati la Usimamizi la A-B-Sy FABER Consulting,",
      intro: "Ingiza msimbo wa tarakimu 6 hapa chini ili kuingia kwenye Dashibodi ya Msimamizi wa Usajili:",
      expiry: "Msimbo huu unaisha muda baada ya dakika 15."
    },
    newsletterConfirmed: {
      subject: "Usajili wa Jarida Umethibitishwa — A-B-Sy FABER Consulting",
      eyebrow: "USAJILI WA JARIDA",
      title: "Umesajiliwa kwenye Jarida la A-B-Sy FABER Consulting",
      intro: "Asante kwa kujiunga na jarida la A-B-Sy FABER Consulting. Utapokea taarifa zilizochaguliwa kuhusu <strong>ushirikiano mpya wa kimkakati, uchambuzi wa soko, na ofa za kipekee</strong>.",
      deliveryLabel: "Anwani inayopokea jarida",
      gdprNote: "Usajili wako unategemea ridhaa yako ya hiari (Kif. 6(1)(a) cha GDPR). Unaweza kubadilisha anwani yako ya kupokea barua pepe au kujiondoa wakati wowote ndani ya Akaunti yako ya Mteja.",
      cta: "Simamia Mapendeleo ya Jarida →"
    }
  },
  de: {
    brandSub: "Beratung & Due Diligence · #buildandprotect",
    footerLine: "A-B-Sy FABER Consulting · Friedhofstraße 13, 63263 Neu-Isenburg, Deutschland · gold@absyfaberconsulting.de · +49 1521 8486040",
    defaultClientName: "Kundin / Kunde",
    greetingPrefix: "Sehr geehrte(r) {name},",
    clientLogin: {
      subject: "Ihr Anmeldecode ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "KUNDENPORTAL-ANMELDUNG",
      title: "Ihr Einmal-Anmeldecode",
      intro: "Verwenden Sie den folgenden 6-stelligen Bestätigungscode, um sich in Ihrem Onboarding-Konto von A-B-Sy FABER Consulting anzumelden und Ihre Angaben zu prüfen oder zu aktualisieren:",
      expiry: "Dieser Code ist 15 Minuten gültig. Falls Sie diesen Code nicht angefordert haben, können Sie diese Nachricht ignorieren."
    },
    verifyCorporate: {
      subject: "Geschäftliche E-Mail bestätigen ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "VERIFIZIERUNG DER GESCHÄFTS-E-MAIL",
      title: "Bestätigen Sie Ihre geschäftliche E-Mail-Adresse",
      explanation: "Ihr Kunden-Onboarding-Konto bei A-B-Sy FABER Consulting wurde automatisch erstellt. Bitte bestätigen Sie Ihre geschäftliche E-Mail-Adresse, damit unser Beratungsteam Ihre Akte freischalten und sicher mit Ihnen kommunizieren kann.",
      cta: "Geschäftliche E-Mail-Adresse bestätigen →",
      codePrompt: "Oder geben Sie diesen 6-stelligen Bestätigungscode auf der Onboarding-Seite bzw. in Ihrem Kundenkonto ein:",
      portalNote: "Sie können sich jederzeit unter {link} anmelden, um Ihre Kontaktdaten, Gmail-Adresse oder Compliance-Angaben zu aktualisieren."
    },
    verifyGmail: {
      subject: "Gmail-Adresse bestätigen ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "GMAIL-KOLLABORATIONS-VERIFIZIERUNG",
      title: "Bestätigen Sie Ihre Gmail-Adresse",
      explanation: "Sie haben diese Gmail-Adresse für die Google-Workspace-Zusammenarbeit mit A-B-Sy FABER Consulting angegeben — wir nutzen Ihre Gmail-Adresse zum <strong>Teilen von Google Docs, Terminieren von Gesprächen und direkten Anrufen über Google Meet</strong>.",
      cta: "Gmail-Adresse bestätigen →",
      codePrompt: "Oder geben Sie diesen 6-stelligen Bestätigungscode auf der Onboarding-Seite bzw. in Ihrem Kundenkonto ein:",
      portalNote: "Sie können sich jederzeit unter {link} anmelden, um Ihre Kontaktdaten, Gmail-Adresse oder Compliance-Angaben zu aktualisieren."
    },
    adminLogin: {
      subject: "Admin-Anmeldecode ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "ADMIN-KONSOLENZUGANG",
      title: "Ihr Admin-Anmeldecode",
      greeting: "A-B-Sy FABER Consulting Admin-Desk,",
      intro: "Geben Sie den folgenden 6-stelligen Code ein, um sich in der Onboarding-Admin-Konsole anzumelden:",
      expiry: "Dieser Code ist 15 Minuten gültig."
    },
    newsletterConfirmed: {
      subject: "Newsletter-Anmeldung bestätigt — A-B-Sy FABER Consulting",
      eyebrow: "NEWSLETTER-ABONNEMENT",
      title: "Sie sind für den Newsletter von A-B-Sy FABER Consulting angemeldet",
      intro: "Vielen Dank für Ihre Anmeldung zum Newsletter von A-B-Sy FABER Consulting. Sie erhalten kuratierte Informationen über <strong>neue strategische Partnerschaften, Marktanalysen und exklusive Angebote</strong>.",
      deliveryLabel: "Aktive Empfangsadresse",
      gdprNote: "Ihr Abonnement erfolgt auf Grundlage Ihrer freiwilligen Einwilligung (Art. 6 Abs. 1 lit. a DSGVO). Sie können Ihre Empfangsadresse jederzeit in Ihrem Kundenkonto ändern oder den Newsletter abbestellen.",
      cta: "Newsletter-Einstellungen verwalten →"
    }
  },
  it: {
    brandSub: "Consulenza & Due Diligence · #buildandprotect",
    footerLine: "A-B-Sy FABER Consulting · Friedhofstraße 13, 63263 Neu-Isenburg, Germania · gold@absyfaberconsulting.de · +49 1521 8486040",
    defaultClientName: "Cliente",
    greetingPrefix: "Gentile {name},",
    clientLogin: {
      subject: "Il Suo codice di accesso ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "ACCESSO AL PORTALE CLIENTI",
      title: "Il Suo codice di accesso monouso",
      intro: "Utilizzi il codice di verifica a 6 cifre qui sotto per accedere al Suo account di onboarding A-B-Sy FABER Consulting e consultare o aggiornare le Sue informazioni:",
      expiry: "Questo codice scade tra 15 minuti. Se non ha richiesto questo codice, può ignorare tranquillamente questo messaggio."
    },
    verifyCorporate: {
      subject: "Verifichi la Sua e-mail aziendale ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "VERIFICA E-MAIL AZIENDALE",
      title: "Verifichi il Suo indirizzo e-mail aziendale",
      explanation: "Il Suo account cliente di onboarding presso A-B-Sy FABER Consulting è stato creato automaticamente. Verifichi il Suo indirizzo e-mail aziendale affinché il nostro desk di consulenza possa attivare la Sua pratica e comunicare con Lei in sicurezza.",
      cta: "Verifica indirizzo e-mail aziendale →",
      codePrompt: "Oppure inserisca questo codice di verifica a 6 cifre nella pagina di onboarding o all’interno del Suo Account Cliente:",
      portalNote: "Può accedere in qualsiasi momento su {link} per aggiornare i Suoi recapiti, l’indirizzo Gmail o il profilo di conformità."
    },
    verifyGmail: {
      subject: "Verifichi il Suo indirizzo Gmail ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "VERIFICA COLLABORAZIONE GMAIL",
      title: "Verifichi il Suo indirizzo Gmail",
      explanation: "Ha fornito questo indirizzo Gmail per la collaborazione tramite Google Workspace con A-B-Sy FABER Consulting — utilizziamo il Suo indirizzo Gmail per <strong>condividere Google Docs, programmare chiamate e collegarci direttamente tramite Google Meet</strong>.",
      cta: "Verifica indirizzo Gmail →",
      codePrompt: "Oppure inserisca questo codice di verifica a 6 cifre nella pagina di onboarding o all’interno del Suo Account Cliente:",
      portalNote: "Può accedere in qualsiasi momento su {link} per aggiornare i Suoi recapiti, l’indirizzo Gmail o il profilo di conformità."
    },
    adminLogin: {
      subject: "Codice di accesso amministratore ({code}) — A-B-Sy FABER Consulting",
      eyebrow: "ACCESSO CONSOLE AMMINISTRATORE",
      title: "Il Suo codice di accesso amministratore",
      greeting: "Desk Amministratore A-B-Sy FABER Consulting,",
      intro: "Inserisca il codice a 6 cifre qui sotto per accedere alla Console Amministratore di Onboarding:",
      expiry: "Questo codice scade tra 15 minuti."
    },
    newsletterConfirmed: {
      subject: "Iscrizione alla newsletter confermata — A-B-Sy FABER Consulting",
      eyebrow: "ISCRIZIONE NEWSLETTER",
      title: "È iscritto alla newsletter di A-B-Sy FABER Consulting",
      intro: "Grazie per aver scelto di ricevere la newsletter di A-B-Sy FABER Consulting. Riceverà aggiornamenti selezionati su <strong>nuove partnership strategiche, analisi di mercato e offerte esclusive</strong>.",
      deliveryLabel: "Indirizzo di ricezione attivo",
      gdprNote: "La Sua iscrizione si basa sul Suo consenso volontario (Art. 6(1)(a) GDPR). Può modificare l’indirizzo di ricezione o revocare l’iscrizione in qualsiasi momento dal Suo Account Cliente.",
      cta: "Gestisci preferenze newsletter →"
    }
  }
};

export function getEmailCopy(lang) {
  const code = normalizeLang(lang) || "en";
  return { lang: code, copy: EMAIL_COPY[code] || EMAIL_COPY.en };
}
