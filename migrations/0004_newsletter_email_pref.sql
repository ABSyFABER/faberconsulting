-- Store each client's preferred newsletter delivery email ('corporate' or 'gmail')
ALTER TABLE accounts ADD COLUMN newsletter_email_type TEXT NOT NULL DEFAULT 'corporate';
