-- A-B-Sy FABER Consulting — Onboarding Accounts, Dual-Email Verification & Admin Tracking Schema

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  corporate_email TEXT NOT NULL UNIQUE,
  gmail_email TEXT DEFAULT '',
  corporate_email_verified INTEGER NOT NULL DEFAULT 0,
  corporate_email_verified_at TEXT,
  gmail_email_verified INTEGER NOT NULL DEFAULT 0,
  gmail_email_verified_at TEXT,
  password_hash TEXT DEFAULT '',
  full_name TEXT NOT NULL DEFAULT '',
  role TEXT DEFAULT '',
  phone TEXT DEFAULT '',
  company TEXT DEFAULT '',
  country TEXT DEFAULT '',
  pep TEXT DEFAULT '',
  persona TEXT DEFAULT '',
  persona_key TEXT DEFAULT '',
  challenge TEXT DEFAULT '',
  recommended_tier TEXT DEFAULT '',
  tier_price TEXT DEFAULT '',
  urgent TEXT DEFAULT 'No',
  transaction_stage TEXT DEFAULT '',
  approx_volume TEXT DEFAULT '',
  sanctions_declaration TEXT DEFAULT '',
  funds_declaration TEXT DEFAULT '',
  production_site_region TEXT DEFAULT '',
  licences_held TEXT DEFAULT '',
  annual_production TEXT DEFAULT '',
  oecd_armed_groups TEXT DEFAULT '',
  oecd_child_labour TEXT DEFAULT '',
  oecd_forced_labour TEXT DEFAULT '',
  oecd_bribery TEXT DEFAULT '',
  oecd_smuggling TEXT DEFAULT '',
  industry_sector TEXT DEFAULT '',
  project_country TEXT DEFAULT '',
  request_nature TEXT DEFAULT '',
  entity_jurisdiction TEXT DEFAULT '',
  compliance_officer TEXT DEFAULT '',
  compliance_email TEXT DEFAULT '',
  gdpr_consent TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'submitted',
  admin_notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'Website Recommender',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_accounts_corporate_email ON accounts(corporate_email);
CREATE INDEX IF NOT EXISTS idx_accounts_gmail_email ON accounts(gmail_email);
CREATE INDEX IF NOT EXISTS idx_accounts_created_at ON accounts(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_accounts_status ON accounts(status);

CREATE TABLE IF NOT EXISTS onboarding_attempts (
  id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL UNIQUE,
  account_id TEXT,
  step_reached INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'started',
  persona TEXT DEFAULT '',
  challenge TEXT DEFAULT '',
  recommended_tier TEXT DEFAULT '',
  tier_price TEXT DEFAULT '',
  urgent TEXT DEFAULT 'No',
  full_name TEXT DEFAULT '',
  role TEXT DEFAULT '',
  corporate_email TEXT DEFAULT '',
  gmail_email TEXT DEFAULT '',
  phone TEXT DEFAULT '',
  company TEXT DEFAULT '',
  country TEXT DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  ip_country TEXT DEFAULT '',
  user_agent TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_attempts_updated_at ON onboarding_attempts(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_attempts_status ON onboarding_attempts(status);
CREATE INDEX IF NOT EXISTS idx_attempts_account_id ON onboarding_attempts(account_id);

CREATE TABLE IF NOT EXISTS verification_tokens (
  id TEXT PRIMARY KEY,
  account_id TEXT,
  email TEXT NOT NULL,
  email_type TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_vtokens_token_hash ON verification_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_vtokens_email_type ON verification_tokens(email, email_type);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  session_type TEXT NOT NULL,
  account_id TEXT,
  email TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
