-- Add GDPR-compliant optional newsletter subscription tracking to client accounts
ALTER TABLE accounts ADD COLUMN newsletter_opt_in INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN newsletter_opt_in_at TEXT;
