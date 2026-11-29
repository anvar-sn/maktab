ALTER TABLE users DROP COLUMN IF EXISTS director_name;
ALTER TABLE users DROP COLUMN IF EXISTS contact_phone;
ALTER TABLE users DROP COLUMN IF EXISTS address;
DELETE FROM settings WHERE key = 'site_config';
