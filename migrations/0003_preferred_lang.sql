-- Store each client's preferred communication language (en, fr, sw, de, it)
ALTER TABLE accounts ADD COLUMN preferred_lang TEXT NOT NULL DEFAULT 'en';
