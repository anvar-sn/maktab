require('dotenv').config();
const { Pool } = require('pg');
const crypto = require('crypto');
const { runMigrations } = require('./migrate');

const dbUrl = process.env.DATABASE_URL ||
              process.env.POSTGRES_URL ||
              process.env.STORAGE_URL ||
              process.env.POSTGRES_PRISMA_URL ||
              process.env.POSTGRES_URL_NON_POOLING ||
              '';
const isProduction = process.env.NODE_ENV === 'production' || !!process.env.VERCEL;
const useSsl = process.env.DATABASE_SSL === 'true' ||
               dbUrl.includes('sslmode=require') ||
               dbUrl.includes('neon.tech') ||
               dbUrl.includes('supabase') ||
               dbUrl.includes('pooler') ||
               (isProduction && !dbUrl.includes('localhost') && !dbUrl.includes('127.0.0.1'));

const pool = new Pool({
  connectionString: dbUrl || 'postgresql://postgres:postgres@localhost:5432/school_bell',
  ssl: useSsl ? { rejectUnauthorized: false } : false,
  max: parseInt(process.env.PG_POOL_MAX || '10', 10),
  connectionTimeoutMillis: 10000
});

const DEFAULT_SITE_CONFIG = {
  siteTitle: "Maktab Qo'ng'irog'i — Boshqaruv Tizimi",
  brandName: 'SMART BELL',
  brandSubtitle: "MAKTAB QO'NG'IROG'I TIZIMI",
  loginHeading: 'Tizimga kirish',
  loginSubtitle: "Dars jadvali, ESP32 apparati va Telegram botni yagona zamonaviy paneldan boshqaring.",
  logoUrl: '/images/logo.png',
  accentTheme: 'cyan',
  announcementEnabled: false,
  announcementText: '',
  announcementType: 'info',
  supportPhone: '',
  supportTelegram: '',
  address: '',
  footerText: "Avtomatik Maktab Qo'ng'irog'i Boshqaruv Tizimi"
};

let isInitialized = false;

async function initDb() {
  if (isInitialized) return;
  await runMigrations(null, pool);

  const existingKey = await getSetting('device_api_key');
  if (!existingKey) {
    const randomKey = crypto.randomBytes(24).toString('hex');
    await setSetting('device_api_key', randomKey);
  }
  isInitialized = true;
}

// ---------------- USERS (MULTI-TENANT) ----------------
async function findUserByUsername(username) {
  const { rows } = await pool.query('SELECT * FROM users WHERE username = $1 LIMIT 1', [username]);
  return rows[0] || null;
}

async function findUserById(id) {
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [parseInt(id, 10)]);
  return rows[0] || null;
}

async function findUserByApiKey(apiKey) {
  if (!apiKey) return null;
  const { rows } = await pool.query('SELECT * FROM users WHERE api_key = $1 LIMIT 1', [apiKey]);
  return rows[0] || null;
}

async function createUser(username, passwordHash, role = 'user', apiKey = null, schoolName = '', meta = {}) {
  const key = apiKey || crypto.randomBytes(24).toString('hex');
  const cleanSchool = (schoolName || username).trim();
  const directorName = (meta.directorName || '').trim();
  const contactPhone = (meta.contactPhone || '').trim();
  const address = (meta.address || '').trim();
  try {
    const { rows } = await pool.query(
      `INSERT INTO users (username, password_hash, role, api_key, school_name, director_name, contact_phone, address)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [username, passwordHash, role, key, cleanSchool, directorName, contactPhone, address]
    );
    return rows[0];
  } catch (err) {
    if (err.code === '23505') throw new Error('UNIQUE');
    throw err;
  }
}

async function updateUserPassword(userId, passwordHash) {
  const res = await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, parseInt(userId, 10)]);
  return res.rowCount > 0;
}

async function updateUserRole(userId, role) {
  const res = await pool.query('UPDATE users SET role = $1 WHERE id = $2', [role, parseInt(userId, 10)]);
  return res.rowCount > 0;
}

async function updateUserSchoolName(userId, name) {
  const res = await pool.query('UPDATE users SET school_name = $1 WHERE id = $2', [(name || '').trim(), parseInt(userId, 10)]);
  return res.rowCount > 0;
}

async function updateUserProfile(userId, fields = {}) {
  const uid = parseInt(userId, 10);
  const user = await findUserById(uid);
  if (!user) return null;

  const schoolName = fields.schoolName !== undefined ? String(fields.schoolName).trim() : (user.school_name || user.username);
  const role = fields.role !== undefined ? (fields.role === 'admin' ? 'admin' : 'user') : user.role;
  const directorName = fields.directorName !== undefined ? String(fields.directorName).trim() : (user.director_name || '');
  const contactPhone = fields.contactPhone !== undefined ? String(fields.contactPhone).trim() : (user.contact_phone || '');
  const address = fields.address !== undefined ? String(fields.address).trim() : (user.address || '');

  const { rows } = await pool.query(
    `UPDATE users
     SET school_name = $1, role = $2, director_name = $3, contact_phone = $4, address = $5
     WHERE id = $6
     RETURNING id, username, role, school_name, api_key, director_name, contact_phone, address`,
    [schoolName || user.username, role, directorName, contactPhone, address, uid]
  );
  return rows[0] || null;
}

async function regenerateUserApiKey(userId) {
  const newKey = crypto.randomBytes(24).toString('hex');
  const res = await pool.query('UPDATE users SET api_key = $1 WHERE id = $2 RETURNING api_key', [newKey, parseInt(userId, 10)]);
  return res.rows[0] ? res.rows[0].api_key : null;
}

async function updateUserTelegram(userId, botToken, chatId, botPinCode = null, authorizedChats = null) {
  const uid = parseInt(userId, 10);
  const cleanToken = (botToken || '').trim();
  const cleanChatId = (chatId || '').trim();
  const current = await findUserById(uid);
  const cleanPin = (botPinCode !== null && botPinCode !== undefined && String(botPinCode).trim()) ? String(botPinCode).trim() : (current?.bot_pin_code || '2724');
  let cleanChats = current?.authorized_chats || [];
  if (Array.isArray(authorizedChats)) {
    cleanChats = authorizedChats;
  }
  const res = await pool.query(
    'UPDATE users SET telegram_bot_token = $1, telegram_chat_id = $2, bot_pin_code = $3, authorized_chats = $4::jsonb WHERE id = $5 RETURNING *',
    [cleanToken, cleanChatId, cleanPin, JSON.stringify(cleanChats), uid]
  );
  return res.rows[0] || null;
}

async function addAuthorizedChat(userId, chatObj) {
  const uid = parseInt(userId, 10);
  const user = await findUserById(uid);
  if (!user) return false;
  let list = Array.isArray(user.authorized_chats) ? [...user.authorized_chats] : [];
  const incomingId = String(chatObj.chat_id).trim();
  list = list.filter(c => String(c.chat_id).trim() !== incomingId);
  list.push({
    chat_id: incomingId,
    username: (chatObj.username || '').replace(/^@/, ''),
    name: chatObj.name || 'Mas\'ul xodim',
    role: chatObj.role || 'staff',
    added_at: new Date().toISOString()
  });
  await pool.query('UPDATE users SET authorized_chats = $1::jsonb WHERE id = $2', [JSON.stringify(list), uid]);
  return true;
}

async function removeAuthorizedChat(userId, chatId) {
  const uid = parseInt(userId, 10);
  const user = await findUserById(uid);
  if (!user) return false;
  let list = Array.isArray(user.authorized_chats) ? [...user.authorized_chats] : [];
  const targetId = String(chatId).trim();
  list = list.filter(c => String(c.chat_id).trim() !== targetId);
  await pool.query('UPDATE users SET authorized_chats = $1::jsonb WHERE id = $2', [JSON.stringify(list), uid]);
  return true;
}

async function updateUserBotPin(userId, pin) {
  const uid = parseInt(userId, 10);
  const cleanPin = String(pin || '2724').trim();
  await pool.query('UPDATE users SET bot_pin_code = $1 WHERE id = $2', [cleanPin, uid]);
  return cleanPin;
}

async function getUserTelegram(userId) {
  const uid = parseInt(userId, 10);
  const { rows } = await pool.query(
    'SELECT id, username, school_name, telegram_bot_token, telegram_chat_id FROM users WHERE id = $1',
    [uid]
  );
  return rows[0] || null;
}

async function getUsersWithTelegram() {
  const { rows } = await pool.query(
    `SELECT id, username, school_name, telegram_bot_token, telegram_chat_id, last_seen, last_ip, bell_muted
     FROM users WHERE telegram_bot_token IS NOT NULL AND telegram_bot_token != ''`
  );
  return rows;
}

async function getAllUsers() {
  const { rows } = await pool.query(
    `SELECT id, username, role, school_name, api_key, director_name, contact_phone, address,
            telegram_bot_token, telegram_chat_id, last_seen, last_ip, geo, custom_coords, bell_muted, created_at
     FROM users ORDER BY id ASC`
  );
  return rows;
}

async function deleteUser(userId) {
  const res = await pool.query('DELETE FROM users WHERE id = $1', [parseInt(userId, 10)]);
  return res.rowCount > 0;
}

// ---------------- DEVICE & MUTE STATES ----------------
async function updateUserDeviceStatus(userId, ip, geo) {
  const uid = parseInt(userId, 10);
  const now = new Date().toISOString();
  if (geo) {
    await pool.query(
      `UPDATE users SET last_seen = $1, last_ip = $2, geo = $3::jsonb WHERE id = $4`,
      [now, ip, JSON.stringify(geo), uid]
    );
  } else {
    await pool.query(
      `UPDATE users SET last_seen = $1, last_ip = $2 WHERE id = $3`,
      [now, ip, uid]
    );
  }
}

async function touchUserLastSeen(userId) {
  const uid = parseInt(userId, 10);
  await pool.query('UPDATE users SET last_seen = $1 WHERE id = $2', [new Date().toISOString(), uid]);
}

async function updateUserCustomCoords(userId, coords) {
  const uid = parseInt(userId, 10);
  await pool.query('UPDATE users SET custom_coords = $1::jsonb WHERE id = $2', [JSON.stringify(coords), uid]);
}

async function getUserMuteState(userId) {
  const uid = parseInt(userId, 10);
  const { rows } = await pool.query('SELECT bell_muted FROM users WHERE id = $1', [uid]);
  return rows[0] ? rows[0].bell_muted === true : false;
}

async function setUserMuteState(userId, muted) {
  const uid = parseInt(userId, 10);
  await pool.query('UPDATE users SET bell_muted = $1 WHERE id = $2', [muted === true, uid]);
}

async function getAllDevicesStatus() {
  const { rows } = await pool.query(
    `SELECT id, username, role, school_name, api_key, last_seen, last_ip, geo, custom_coords, bell_muted
     FROM users ORDER BY id ASC`
  );
  return rows;
}

// ---------------- SETTINGS & SITE CMS ----------------
async function getSetting(key) {
  const { rows } = await pool.query('SELECT value FROM settings WHERE key = $1 LIMIT 1', [key]);
  if (!rows[0]) return null;
  return rows[0].value;
}

async function setSetting(key, value) {
  await pool.query(
    `INSERT INTO settings (key, value)
     VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, JSON.stringify(value)]
  );
}

async function getSiteConfig() {
  try {
    const raw = await getSetting('site_config');
    if (raw && typeof raw === 'object') {
      return { ...DEFAULT_SITE_CONFIG, ...raw };
    }
  } catch (e) {}
  return { ...DEFAULT_SITE_CONFIG };
}

async function saveSiteConfig(patch = {}) {
  const current = await getSiteConfig();
  const allowedThemes = ['cyan', 'indigo', 'emerald', 'gold'];
  const allowedAnnTypes = ['info', 'success', 'warning', 'gold'];

  const str = (val, fallback, maxLen = 240) => {
    if (val === undefined || val === null) return fallback;
    return String(val).trim().slice(0, maxLen);
  };

  const next = {
    siteTitle: str(patch.siteTitle, current.siteTitle, 100) || DEFAULT_SITE_CONFIG.siteTitle,
    brandName: str(patch.brandName, current.brandName, 80) || DEFAULT_SITE_CONFIG.brandName,
    brandSubtitle: str(patch.brandSubtitle, current.brandSubtitle, 120),
    loginHeading: str(patch.loginHeading, current.loginHeading, 100),
    loginSubtitle: str(patch.loginSubtitle, current.loginSubtitle, 240),
    logoUrl: str(patch.logoUrl, current.logoUrl, 300),
    accentTheme: allowedThemes.includes(patch.accentTheme) ? patch.accentTheme : current.accentTheme,
    announcementEnabled: patch.announcementEnabled !== undefined ? Boolean(patch.announcementEnabled) : current.announcementEnabled,
    announcementText: str(patch.announcementText, current.announcementText, 240),
    announcementType: allowedAnnTypes.includes(patch.announcementType) ? patch.announcementType : current.announcementType,
    supportPhone: str(patch.supportPhone, current.supportPhone, 60),
    supportTelegram: str(patch.supportTelegram, current.supportTelegram, 100),
    address: str(patch.address, current.address, 200),
    footerText: str(patch.footerText, current.footerText, 180)
  };

  await setSetting('site_config', next);
  return next;
}

// ---------------- SCHEDULE ----------------
async function getFullSchedule(userId) {
  const uid = parseInt(userId, 10);
  const days = { 1: { items: [] }, 2: { items: [] }, 3: { items: [] }, 4: { items: [] }, 5: { items: [] }, 6: { items: [] } };
  const { rows: items } = await pool.query(
    'SELECT * FROM schedule_items WHERE user_id = $1 ORDER BY day_of_week ASC, hour ASC, minute ASC',
    [uid]
  );

  for (const it of items) {
    const d = it.day_of_week;
    if (days[d]) {
      days[d].items.push({
        id: it.id,
        hour: it.hour,
        minute: it.minute,
        duration_sec: it.duration_sec,
        label: it.label || '',
        ring_pattern: it.ring_pattern || 'continuous',
        pulse_count: it.pulse_count || 3,
        pulse_gap_sec: it.pulse_gap_sec || 1
      });
    }
  }

  const { rows: holidays } = await pool.query(
    "SELECT TO_CHAR(date, 'YYYY-MM-DD') AS date FROM holidays WHERE user_id = $1 ORDER BY date ASC",
    [uid]
  );

  return {
    days,
    holidays: holidays.map(h => h.date)
  };
}

async function setDaySchedule(userId, day, items) {
  const uid = parseInt(userId, 10);
  const dayNum = parseInt(day, 10);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM schedule_items WHERE user_id = $1 AND day_of_week = $2', [uid, dayNum]);

    for (const it of (items || [])) {
      const pattern = it.ring_pattern === 'pulsed' ? 'pulsed' : 'continuous';
      const rawH = Number(it.hour);
      const rawM = Number(it.minute);
      const rawD = Number(it.duration_sec);
      const rawPc = Number(it.pulse_count);
      const rawPg = Number(it.pulse_gap_sec);

      const hour = Number.isFinite(rawH) ? Math.min(23, Math.max(0, Math.floor(rawH))) : 8;
      const minute = Number.isFinite(rawM) ? Math.min(59, Math.max(0, Math.floor(rawM))) : 0;
      const duration = Number.isFinite(rawD) ? Math.min(60, Math.max(1, Math.floor(rawD))) : 5;
      const label = (it.label || '').toString().trim().slice(0, 120);
      const pulseCount = Number.isFinite(rawPc) ? Math.min(10, Math.max(2, Math.floor(rawPc))) : 3;
      const pulseGap = Number.isFinite(rawPg) ? Math.min(10, Math.max(1, Math.floor(rawPg))) : 1;

      await client.query(
        `INSERT INTO schedule_items (user_id, day_of_week, hour, minute, duration_sec, label, ring_pattern, pulse_count, pulse_gap_sec)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [uid, dayNum, hour, minute, duration, label, pattern, pulseCount, pulseGap]
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// ---------------- HOLIDAYS ----------------
async function getHolidays(userId) {
  const uid = parseInt(userId, 10);
  const { rows } = await pool.query(
    "SELECT id, TO_CHAR(date, 'YYYY-MM-DD') AS date, name, created_at FROM holidays WHERE user_id = $1 ORDER BY date ASC",
    [uid]
  );
  return rows;
}

async function addHoliday(userId, date, name) {
  const uid = parseInt(userId, 10);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('INVALID_DATE');
  const cleanName = (name || '').trim().slice(0, 120);
  const { rows } = await pool.query(
    `INSERT INTO holidays (user_id, date, name)
     VALUES ($1, $2::date, $3)
     ON CONFLICT (user_id, date) DO UPDATE SET name = EXCLUDED.name
     RETURNING id, TO_CHAR(date, 'YYYY-MM-DD') AS date, name, created_at`,
    [uid, date, cleanName]
  );
  return rows[0];
}

async function removeHoliday(userId, id) {
  const uid = parseInt(userId, 10);
  const res = await pool.query('DELETE FROM holidays WHERE user_id = $1 AND id = $2', [uid, parseInt(id, 10)]);
  return res.rowCount > 0;
}

// ---------------- AUDIT LOG ----------------
async function addAuditLog(username, action, detail = '') {
  await pool.query(
    'INSERT INTO audit_logs (username, action, detail) VALUES ($1, $2, $3)',
    [username || null, action, detail]
  );
}

async function getAuditLog(limit = 200) {
  const safeLimit = Math.min(500, Math.max(10, parseInt(limit, 10) || 200));
  const { rows } = await pool.query(
    'SELECT id, username, action, detail, created_at FROM audit_logs ORDER BY id DESC LIMIT $1',
    [safeLimit]
  );
  return rows;
}

// ---------------- PENDING COMMANDS ----------------
async function setPendingCommand(userId, cmd) {
  const uid = parseInt(userId, 10);
  await pool.query('INSERT INTO pending_commands (user_id, command) VALUES ($1, $2::jsonb)', [uid, JSON.stringify(cmd)]);
}

async function clearPendingCommands(userId) {
  const uid = parseInt(userId, 10);
  await pool.query('DELETE FROM pending_commands WHERE user_id = $1', [uid]);
}

async function popPendingCommand(userId) {
  const uid = parseInt(userId, 10);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT id, command, created_at FROM pending_commands WHERE user_id = $1 ORDER BY id ASC LIMIT 1 FOR UPDATE SKIP LOCKED',
      [uid]
    );
    if (!rows[0]) {
      await client.query('COMMIT');
      return null;
    }
    const item = rows[0];
    await client.query('DELETE FROM pending_commands WHERE id = $1', [item.id]);
    await client.query('COMMIT');
    const cmdData = typeof item.command === 'object' && item.command !== null ? item.command : {};
    return { ...cmdData, created_at: item.created_at };
  } catch (e) {
    await client.query('ROLLBACK');
    return null;
  } finally {
    client.release();
  }
}

// ---------------- SCHEDULE TEMPLATES ----------------
async function getTemplates(userId) {
  const uid = parseInt(userId, 10);
  const { rows } = await pool.query(
    'SELECT id, name, items, created_at FROM schedule_templates WHERE user_id = $1 ORDER BY id ASC',
    [uid]
  );
  return rows.map(r => ({
    id: r.id,
    name: r.name,
    items: Array.isArray(r.items) ? r.items : []
  }));
}

async function createTemplate(userId, name, items) {
  const uid = parseInt(userId, 10);
  const cleanName = (name || 'Yangi shablon').trim().slice(0, 80);
  const cleanItems = Array.isArray(items) ? items : [];
  const { rows } = await pool.query(
    'INSERT INTO schedule_templates (user_id, name, items) VALUES ($1, $2, $3::jsonb) RETURNING id, name, items',
    [uid, cleanName, JSON.stringify(cleanItems)]
  );
  return rows[0];
}

async function deleteTemplate(userId, templateId) {
  const uid = parseInt(userId, 10);
  const tid = parseInt(templateId, 10);
  const res = await pool.query(
    'DELETE FROM schedule_templates WHERE user_id = $1 AND id = $2',
    [uid, tid]
  );
  return res.rowCount > 0;
}

module.exports = {
  pool, initDb, DEFAULT_SITE_CONFIG,
  findUserByUsername, findUserById, findUserByApiKey,
  createUser, updateUserPassword, updateUserRole, updateUserSchoolName, updateUserProfile,
  regenerateUserApiKey,
  getAllUsers, deleteUser,
  getSetting, setSetting, getSiteConfig, saveSiteConfig,
  getFullSchedule, setDaySchedule,
  getHolidays, addHoliday, removeHoliday,
  setPendingCommand, clearPendingCommands, popPendingCommand,
  updateUserDeviceStatus, touchUserLastSeen, updateUserCustomCoords,
  getUserMuteState, setUserMuteState, getAllDevicesStatus,
  addAuditLog, getAuditLog,
  getTemplates, createTemplate, deleteTemplate,
  updateUserTelegram, getUserTelegram, getUsersWithTelegram,
  addAuthorizedChat, removeAuthorizedChat, updateUserBotPin
};
