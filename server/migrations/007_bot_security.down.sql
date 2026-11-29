-- 007_bot_security.down.sql
ALTER TABLE users DROP COLUMN IF EXISTS bot_pin_code;
ALTER TABLE users DROP COLUMN IF EXISTS authorized_chats;
