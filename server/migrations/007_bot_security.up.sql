-- 007_bot_security.up.sql
ALTER TABLE users ADD COLUMN IF NOT EXISTS bot_pin_code VARCHAR(20) DEFAULT '2724';
ALTER TABLE users ADD COLUMN IF NOT EXISTS authorized_chats JSONB DEFAULT '[]'::jsonb;
UPDATE users SET bot_pin_code = '2724' WHERE bot_pin_code IS NULL OR bot_pin_code = '';
