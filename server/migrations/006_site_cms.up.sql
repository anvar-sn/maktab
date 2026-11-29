-- 006: Sayt CMS sozlamalari va Maktab profili maydonlari
ALTER TABLE users ADD COLUMN IF NOT EXISTS director_name VARCHAR(120) DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS contact_phone VARCHAR(60) DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS address VARCHAR(200) DEFAULT '';

INSERT INTO settings (key, value)
VALUES (
  'site_config',
  '{
    "siteTitle": "Maktab Qo''ng''irog''i — Boshqaruv Tizimi",
    "brandName": "SMART BELL",
    "brandSubtitle": "MAKTAB QO''NG''IROG''I TIZIMI",
    "loginHeading": "Tizimga kirish",
    "loginSubtitle": "Dars jadvali, ESP32 apparati va Telegram botni yagona zamonaviy paneldan boshqaring.",
    "logoUrl": "/images/logo.png",
    "accentTheme": "cyan",
    "announcementEnabled": false,
    "announcementText": "",
    "announcementType": "info",
    "supportPhone": "",
    "supportTelegram": "",
    "address": "",
    "footerText": "Avtomatik Maktab Qo''ng''irog''i Boshqaruv Tizimi"
  }'::jsonb
)
ON CONFLICT (key) DO NOTHING;
