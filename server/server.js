require('dotenv').config();
const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const {
  pool,
  initDb,
  findUserByUsername, findUserById, findUserByApiKey,
  createUser, updateUserPassword, updateUserProfile, regenerateUserApiKey,
  getAllUsers, deleteUser,
  getSetting, setSetting, getSiteConfig, saveSiteConfig,
  getFullSchedule, setDaySchedule,
  getHolidays, addHoliday, removeHoliday,
  setPendingCommand, clearPendingCommands, popPendingCommand,
  updateUserDeviceStatus, touchUserLastSeen, updateUserCustomCoords,
  getUserMuteState, setUserMuteState, getAllDevicesStatus,
  addAuditLog, getAuditLog,
  getTemplates, createTemplate, deleteTemplate,
  updateUserTelegram
} = require('./db');
const { runMigrations } = require('./migrate');
const {
  initTelegramBot,
  handleWebhookUpdate,
  getPublicSiteUrl,
  setDeviceSocketDispatcher,
  setDeviceOnlineChecker,
  setDeviceScheduleNotifier,
  getBotInfo,
  sendTestNotification
} = require('./telegram');
const pgSession = require('connect-pg-simple')(session);

async function ensureDefaultAdmin() {
  try {
    const allUsers = await getAllUsers();
    if (allUsers && allUsers.length > 0) {
      return; // Bazada foydalanuvchilar mavjud bo'lsa, qayta yaratilmaydi
    }
    const defaultUser = process.env.ADMIN_USER || 'admin';
    const defaultPass = process.env.ADMIN_PASSWORD || 'admin123';
    const hash = bcrypt.hashSync(defaultPass, 12);
    await createUser(defaultUser, hash, 'admin', null, 'Bosh Boshqaruv');
    console.log(`✅ Standart admin avtomatik yaratildi: ${defaultUser}`);
  } catch (e) {}
}

let initDbPromise = null;
function getDbInit() {
  if (!initDbPromise) {
    initDbPromise = initDb()
      .then(() => ensureDefaultAdmin())
      .catch(err => {
        console.error('⚠️ Baza ishga tushirishda xato:', err.message);
        initDbPromise = null;
        throw err;
      });
  }
  return initDbPromise;
}

const app = express();
app.set('trust proxy', 1);

// Vercel Serverless uchun bazaning doimo tayyor bo'lishini ta'minlovchi middleware
app.use(async (req, res, next) => {
  if (req.path.startsWith('/images') || req.path.startsWith('/css') || req.path === '/favicon.ico') {
    return next();
  }
  try {
    await getDbInit();
    next();
  } catch (err) {
    if (req.path.startsWith('/api/')) {
      return res.status(500).json({ error: 'Baza bilan bog\'lanishda xatolik: ' + err.message });
    }
    next();
  }
});
const PORT = process.env.PORT || 3000;
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

app.use(express.json({ limit: '4mb' }));

app.use(session({
  store: new pgSession({
    pool: pool,
    tableName: 'session',
    createTableIfMissing: true
  }),
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 1000 * 60 * 60 * 24 * 7,
    secure: process.env.COOKIE_SECURE === 'true'
  }
}));

// ---------- WEBSOCKET HOLAT ----------
const activeDeviceSockets = new Map();
const lastWsPingTouch = new Map();

function isDeviceWsOnline(userId) {
  const uid = parseInt(userId, 10);
  const wsSet = activeDeviceSockets.get(uid);
  if (!wsSet || wsSet.size === 0) return false;
  for (const ws of wsSet) {
    if (ws.readyState === 1) return true;
  }
  return false;
}

function isDeviceOnline(user) {
  if (!user) return false;
  if (isDeviceWsOnline(user.id)) return true;
  return !!user.last_seen && (Date.now() - new Date(user.last_seen).getTime()) < 3 * 60 * 1000;
}

function sendToDeviceSocket(userId, data) {
  const uid = parseInt(userId, 10);
  const wsSet = activeDeviceSockets.get(uid);
  if (!wsSet || wsSet.size === 0) return false;
  const msg = JSON.stringify(data);
  let sent = false;
  for (const ws of wsSet) {
    if (ws.readyState === 1) {
      try { ws.send(msg); sent = true; } catch (e) {}
    }
  }
  return sent;
}

async function notifyDeviceScheduleUpdate(userId) {
  try {
    const uid = parseInt(userId, 10);
    const user = await findUserById(uid);
    if (!user) return;
    const sch = await getFullSchedule(uid);
    sch.muted = user.bell_muted === true;
    sendToDeviceSocket(uid, { type: 'schedule_updated', schedule: sch, updated_at: Date.now() });
  } catch (e) {}
}

// ---------- ROUTELAR ----------
app.get('/', (req, res) => {
  if (req.session && req.session.userId) return res.redirect('/dashboard.html');
  return res.redirect('/login.html');
});

app.get('/dashboard.html', (req, res) => {
  if (!req.session || !req.session.userId) return res.redirect('/login.html');
  const role = req.session.role === 'admin' ? 'admin' : 'user';
  const filePath = path.join(__dirname, 'private', 'dashboard.html');
  fs.readFile(filePath, 'utf8', (err, html) => {
    if (err) return res.status(500).send('Server xatosi');
    const rendered = html.replace('<body>', `<body class="is-${role}">`);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.send(rendered);
  });
});

app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.js') || filePath.endsWith('.css') || filePath.endsWith('.html')) {
      res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.set('Pragma', 'no-cache');
      res.set('Expires', '0');
    }
  }
}));

// ---------- MIDDLEWARES ----------
function requireLogin(req, res, next) {
  if (req.session && req.session.userId) return next();
  return res.status(401).json({ error: 'Tizimga kirilmagan' });
}

function requireAdmin(req, res, next) {
  if (req.session && req.session.userId && req.session.role === 'admin') return next();
  return res.status(403).json({ error: 'Bu bo\'lim uchun ruxsatingiz yo\'q' });
}

function getTargetUserId(req) {
  if (req.session && req.session.role === 'admin') {
    const raw = (req.query && req.query.userId) || (req.body && req.body.userId) || (req.params && req.params.userId);
    if (raw && !isNaN(parseInt(raw, 10))) return parseInt(raw, 10);
  }
  return req.session ? req.session.userId : null;
}

const loginAttempts = {};
setInterval(() => {
  const now = Date.now();
  for (const ip in loginAttempts) {
    if (now - loginAttempts[ip].first > 15 * 1000) delete loginAttempts[ip];
  }
}, 30 * 1000);

function rateLimitLogin(req, res, next) {
  const ip = req.ip;
  const now = Date.now();
  const rec = loginAttempts[ip] || { count: 0, first: now };
  if (now - rec.first > 15 * 1000) { rec.count = 0; rec.first = now; }
  if (rec.count >= 25) return res.status(429).json({ error: 'Juda ko\'p urinish. 15 soniyadan so\'ng urinib ko\'ring.' });
  rec.count++;
  loginAttempts[ip] = rec;
  next();
}

// ---------- AUTENTIFIKATSIYA ----------
app.post('/api/login', rateLimitLogin, async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Login va parol kiriting' });
  try {
    const user = await findUserByUsername(username);
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      await addAuditLog(username, 'login_failed');
      return res.status(401).json({ error: 'Login yoki parol noto\'g\'ri' });
    }
    req.session.regenerate(async (err) => {
      if (err) return res.status(500).json({ error: 'Sessiya yaratishda xato' });
      req.session.userId = user.id;
      req.session.username = user.username;
      req.session.role = user.role || 'user';
      await addAuditLog(username, 'login_success');
      res.json({ ok: true, username: user.username });
    });
  } catch (err) {
    res.status(500).json({ error: 'Server xatosi' });
  }
});

app.post('/api/logout', async (req, res) => {
  const username = req.session ? req.session.username : null;
  req.session.destroy(async () => {
    if (username) {
      try { await addAuditLog(username, 'logout'); } catch (e) {}
    }
    res.json({ ok: true });
  });
});

app.get('/api/me', async (req, res) => {
  if (req.session && req.session.userId) {
    try {
      const user = await findUserById(req.session.userId);
      if (!user) {
        req.session.destroy(() => {});
        return res.json({ loggedIn: false });
      }
      return res.json({
        loggedIn: true,
        userId: user.id,
        username: user.username,
        schoolName: user.school_name || user.username,
        role: user.role || 'user',
        apiKey: user.api_key || '',
        directorName: user.director_name || '',
        contactPhone: user.contact_phone || '',
        address: user.address || ''
      });
    } catch (e) {
      return res.json({ loggedIn: false });
    }
  }
  res.json({ loggedIn: false });
});

// ---------- SAYT CMS & BRANDING ----------
app.get('/api/site-config', async (req, res) => {
  try {
    const config = await getSiteConfig();
    res.json(config);
  } catch (e) {
    res.status(500).json({ error: 'Sozlamalarni yuklashda xato' });
  }
});

app.post('/api/admin/site-config', requireAdmin, async (req, res) => {
  try {
    const saved = await saveSiteConfig(req.body || {});
    if (saved.brandName) await setSetting('school_name', saved.brandName);
    await addAuditLog(req.session.username, 'update_site_config', `Brend: "${saved.brandName}", Mavzu: ${saved.accentTheme}`);
    res.json({ ok: true, config: saved });
  } catch (e) {
    res.status(500).json({ error: 'Sayt sozlamalarini saqlashda xato' });
  }
});

app.post('/api/admin/upload-logo', requireAdmin, async (req, res) => {
  try {
    const dataUrl = String((req.body && req.body.dataUrl) || '');
    const m = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|svg\+xml);base64,([A-Za-z0-9+/=]+)$/);
    if (!m) return res.status(400).json({ error: 'Faqat PNG, JPG, WEBP yoki SVG rasm yuklash mumkin' });

    const ext = m[1] === 'jpeg' ? 'jpg' : (m[1] === 'svg+xml' ? 'svg' : m[1]);
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 2 * 1024 * 1024) return res.status(400).json({ error: 'Rasm hajmi 2MB dan oshmasligi kerak' });

    const imgDir = path.join(__dirname, 'public', 'images');
    fs.mkdirSync(imgDir, { recursive: true });
    const fileName = `custom-logo.${ext}`;
    fs.writeFileSync(path.join(imgDir, fileName), buf);

    const logoUrl = `/images/${fileName}?v=${Date.now()}`;
    const saved = await saveSiteConfig({ logoUrl });
    await addAuditLog(req.session.username, 'update_site_config', `Yangi logotip yuklandi (${fileName})`);
    res.json({ ok: true, logoUrl, config: saved });
  } catch (e) {
    res.status(500).json({ error: 'Logotip yuklashda xatolik' });
  }
});

app.get('/api/branding', async (req, res) => {
  const siteConfig = await getSiteConfig();
  if (req.session && req.session.userId) {
    try {
      const user = await findUserById(req.session.userId);
      if (user && user.school_name) return res.json({ schoolName: user.school_name, siteConfig });
    } catch (e) {}
  }
  res.json({ schoolName: siteConfig.brandName || 'SMART BELL', siteConfig });
});

app.post('/api/admin/branding', requireLogin, async (req, res) => {
  const { schoolName, directorName, contactPhone, address, userId } = req.body || {};
  const cleanName = (schoolName || '').toString().trim();
  if (!cleanName) return res.status(400).json({ error: 'Maktab nomini kiriting' });
  if (cleanName.length > 80) return res.status(400).json({ error: 'Nom juda uzun (max 80 belgi)' });
  try {
    const targetUserId = (req.session.role === 'admin' && userId) ? parseInt(userId, 10) : req.session.userId;
    const updated = await updateUserProfile(targetUserId, {
      schoolName: cleanName,
      directorName,
      contactPhone,
      address
    });
    await addAuditLog(req.session.username, 'update_school_name', `${cleanName} (user=${targetUserId})`);
    res.json({ ok: true, schoolName: cleanName, profile: updated });
  } catch (e) {
    res.status(500).json({ error: 'Saqlashda xatolik' });
  }
});

app.post('/api/change-password', requireLogin, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!newPassword || newPassword.length < 8) {
    return res.status(400).json({ error: 'Yangi parol kamida 8 belgidan iborat bo\'lishi kerak' });
  }
  try {
    const user = await findUserByUsername(req.session.username);
    if (!user || !bcrypt.compareSync(currentPassword, user.password_hash)) {
      return res.status(401).json({ error: 'Joriy parol noto\'g\'ri' });
    }
    await updateUserPassword(user.id, bcrypt.hashSync(newPassword, 12));
    await addAuditLog(user.username, 'password_changed');
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Parolni o\'zgartirishda xato' });
  }
});

// ---------- JADVAL ----------
app.get('/api/admin/schedule', requireLogin, async (req, res) => {
  try {
    const targetUserId = getTargetUserId(req);
    res.json(await getFullSchedule(targetUserId));
  } catch (e) {
    res.status(500).json({ error: 'Jadvalni yuklashda xato' });
  }
});

app.post('/api/admin/schedule/day', requireLogin, async (req, res) => {
  const { day, items, userId } = req.body || {};
  if (day === undefined || day < 1 || day > 6) return res.status(400).json({ error: 'Kun noto\'g\'ri' });
  try {
    const targetUserId = (req.session.role === 'admin' && userId) ? parseInt(userId, 10) : req.session.userId;
    await setDaySchedule(targetUserId, day, items || []);
    await addAuditLog(req.session.username, 'update_day_schedule', `kun=${day} (${(items || []).length} ta vaqt, user=${targetUserId})`);
    notifyDeviceScheduleUpdate(targetUserId);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Jadvalni saqlashda xato' });
  }
});

// ---------- SHABLONLAR ----------
app.get('/api/admin/templates', requireLogin, async (req, res) => {
  try {
    res.json(await getTemplates(getTargetUserId(req)));
  } catch (e) {
    res.status(500).json({ error: 'Shablonlarni yuklashda xato' });
  }
});

app.post('/api/admin/templates', requireLogin, async (req, res) => {
  const { name, items, userId } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'Shablon nomini kiriting' });
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: 'Kamida bitta vaqt bo\'lishi kerak' });
  try {
    const targetUserId = (req.session.role === 'admin' && userId) ? parseInt(userId, 10) : req.session.userId;
    const tpl = await createTemplate(targetUserId, name.trim(), items);
    await addAuditLog(req.session.username, 'create_template', `"${name.trim()}" (${items.length} ta vaqt)`);
    res.json({ ok: true, template: tpl });
  } catch (e) {
    res.status(500).json({ error: 'Shablonni saqlashda xato' });
  }
});

app.delete('/api/admin/templates/:id', requireLogin, async (req, res) => {
  try {
    const ok = await deleteTemplate(getTargetUserId(req), req.params.id);
    if (!ok) return res.status(404).json({ error: 'Shablon topilmadi' });
    await addAuditLog(req.session.username, 'delete_template', `ID: ${req.params.id}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'O\'chirishda xato' });
  }
});

// ---------- BAYRAMLAR ----------
app.get('/api/admin/holidays', requireLogin, async (req, res) => {
  try {
    res.json(await getHolidays(getTargetUserId(req)));
  } catch (e) {
    res.status(500).json({ error: 'Bayramlarni yuklashda xato' });
  }
});

app.post('/api/admin/holidays', requireLogin, async (req, res) => {
  const { date, name, userId } = req.body || {};
  if (!date) return res.status(400).json({ error: 'Sana kiritilishi shart (YYYY-MM-DD)' });
  try {
    const targetUserId = (req.session.role === 'admin' && userId) ? parseInt(userId, 10) : req.session.userId;
    const item = await addHoliday(targetUserId, date, name);
    await addAuditLog(req.session.username, 'add_holiday', `${date}: ${name || 'Bayram'} (user=${targetUserId})`);
    notifyDeviceScheduleUpdate(targetUserId);
    res.json({ ok: true, item });
  } catch (e) {
    res.status(400).json({ error: 'Sana formati noto\'g\'ri' });
  }
});

app.delete('/api/admin/holidays/:id', requireLogin, async (req, res) => {
  try {
    const targetUserId = getTargetUserId(req);
    const ok = await removeHoliday(targetUserId, req.params.id);
    if (!ok) return res.status(404).json({ error: 'Topilmadi' });
    await addAuditLog(req.session.username, 'remove_holiday', `ID: ${req.params.id}`);
    notifyDeviceScheduleUpdate(targetUserId);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'O\'chirishda xato' });
  }
});

// ---------- QURILMA & .INO FIRMWARE GENERATOR ----------
app.get('/api/admin/device-key', requireLogin, async (req, res) => {
  try {
    const user = await findUserById(getTargetUserId(req));
    res.json({ apiKey: user ? user.api_key : '' });
  } catch (e) {
    res.status(500).json({ error: 'Kalitni yuklashda xato' });
  }
});

function escapeCString(val) {
  return String(val || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, '');
}

app.post('/api/device/firmware', requireLogin, async (req, res) => {
  try {
    const targetUserId = getTargetUserId(req);
    const user = await findUserById(targetUserId);
    if (!user) return res.status(404).json({ error: 'Maktab topilmadi' });

    const { wifiSsid, wifiPassword, serverHost, serverPort, useHttps } = req.body || {};
    const templatePath = path.join(__dirname, '..', 'firmware', 'maktab_qongirogi_client.ino');
    if (!fs.existsSync(templatePath)) return res.status(404).json({ error: 'ESP32 shablon fayli topilmadi' });

    let code = fs.readFileSync(templatePath, 'utf8');
    const host = (serverHost || req.hostname || 'localhost').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    const httpsBool = useHttps === true || useHttps === 'true';
    const port = Math.min(65535, Math.max(1, parseInt(serverPort, 10) || (httpsBool ? 443 : (parseInt(PORT, 10) || 3000))));

    code = code.replace(/const char\* WIFI_SSID\s*=\s*"[^"]*";/, `const char* WIFI_SSID     = "${escapeCString(wifiSsid || 'MAKTAB_WIFI_NOMI')}";`);
    code = code.replace(/const char\* WIFI_PASSWORD\s*=\s*"[^"]*";/, `const char* WIFI_PASSWORD = "${escapeCString(wifiPassword || 'MAKTAB_WIFI_PAROLI')}";`);
    code = code.replace(/const char\* SERVER_HOST\s*=\s*"[^"]*";/, `const char* SERVER_HOST   = "${escapeCString(host)}";`);
    code = code.replace(/const int\s+SERVER_PORT\s*=\s*\d+;/, `const int   SERVER_PORT   = ${port};`);
    code = code.replace(/const bool\s+USE_HTTPS\s*=\s*(true|false);/, `const bool  USE_HTTPS     = ${httpsBool ? 'true' : 'false'};`);
    code = code.replace(/const char\* DEVICE_API_KEY\s*=\s*"[^"]*";/, `const char* DEVICE_API_KEY = "${escapeCString(user.api_key)}";`);

    const safeFileName = `maktab_qongirogi_${(user.username || 'device').replace(/[^a-z0-9_-]/gi, '_')}.ino`;
    await addAuditLog(req.session.username, 'download_firmware', `${user.school_name || user.username} (${host}:${port})`);

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
    res.send(code);
  } catch (e) {
    res.status(500).json({ error: 'Firmware yaratishda xatolik' });
  }
});

async function resolveIpGeo(ip) {
  if (!ip) return null;
  const cleanIp = ip.replace(/^.*:/, '').trim();
  if (!cleanIp || cleanIp === '127.0.0.1' || cleanIp === 'localhost' || cleanIp.startsWith('192.168.') || cleanIp.startsWith('10.') || cleanIp.startsWith('172.16.')) {
    return { ip: cleanIp || '127.0.0.1', city: 'Lokal tarmoq', region: '', country: "O'zbekiston", lat: 41.55, lon: 60.63, isp: 'Lokal WiFi', isLocal: true };
  }
  try {
    const res = await fetch(`http://ip-api.com/json/${cleanIp}?fields=status,country,regionName,city,lat,lon,isp`, {
      headers: { 'User-Agent': 'SchoolBellSystem/2.0' },
      signal: AbortSignal.timeout(4000)
    });
    if (res.ok) {
      const data = await res.json();
      if (data.status === 'success') {
        return { ip: cleanIp, city: data.city || '', region: data.regionName || '', country: data.country || "O'zbekiston", lat: data.lat, lon: data.lon, isp: data.isp || '', isLocal: false };
      }
    }
  } catch (err) {}
  return null;
}

app.get('/api/admin/device-status', requireLogin, async (req, res) => {
  try {
    if (req.session.role === 'admin' && req.query.all === 'true') {
      const allDevices = await getAllDevicesStatus();
      return res.json({
        all: true,
        devices: allDevices.map(dev => ({
          ...dev,
          wsConnected: isDeviceWsOnline(dev.id),
          online: isDeviceOnline(dev)
        }))
      });
    }

    const targetUserId = getTargetUserId(req);
    const user = await findUserById(targetUserId);
    if (!user) return res.status(404).json({ error: 'Foydalanuvchi topilmadi' });

    res.json({
      userId: user.id,
      username: user.username,
      schoolName: user.school_name || user.username,
      apiKey: user.api_key,
      lastSeen: user.last_seen,
      lastIp: user.last_ip,
      online: isDeviceOnline(user),
      wsConnected: isDeviceWsOnline(user.id),
      checkIntervalSec: 120,
      geo: user.custom_coords || user.geo || null
    });
  } catch (e) {
    res.status(500).json({ error: 'Holatni yuklashda xato' });
  }
});

// ---------- MUTE ----------
app.get('/api/admin/mute', requireLogin, async (req, res) => {
  try {
    res.json({ muted: (await getUserMuteState(getTargetUserId(req))) === true });
  } catch (e) {
    res.json({ muted: false });
  }
});

app.post('/api/admin/mute', requireLogin, async (req, res) => {
  const { muted, userId } = req.body || {};
  try {
    const targetUserId = (req.session.role === 'admin' && userId) ? parseInt(userId, 10) : req.session.userId;
    await setUserMuteState(targetUserId, !!muted);
    await addAuditLog(req.session.username, muted ? 'bell_muted' : 'bell_unmuted', `user=${targetUserId}`);
    notifyDeviceScheduleUpdate(targetUserId);
    res.json({ ok: true, muted: !!muted });
  } catch (e) {
    res.status(500).json({ error: 'Xatolik' });
  }
});

// ---------- QO'LDA CHALISH (DOUBLE-RING FIX) ----------
app.post('/api/admin/trigger-bell', requireLogin, async (req, res) => {
  const { action, duration_sec, ring_pattern, pulse_count, pulse_gap_sec, userId } = req.body || {};
  try {
    const targetUserId = (req.session.role === 'admin' && userId) ? parseInt(userId, 10) : req.session.userId;
    const commandId = crypto.randomBytes(8).toString('hex');

    if (action === 'stop') {
      const cmd = { type: 'command', command_id: commandId, action: 'stop', created_at: Date.now() };
      const instant = sendToDeviceSocket(targetUserId, cmd);
      if (instant) await clearPendingCommands(targetUserId);
      else await setPendingCommand(targetUserId, cmd);
      await addAuditLog(req.session.username, 'manual_stop', `Qo'ng'iroq to'xtatildi (user=${targetUserId}, ws=${instant ? 'jonli' : 'navbat'})`);
      return res.json({ ok: true, instant, message: instant ? 'Qo\'ng\'iroq darhol to\'xtatildi (Real-Time)' : 'To\'xtatish buyrug\'i yuborildi' });
    }

    const duration = Math.min(60, Math.max(1, parseInt(duration_sec, 10) || 5));
    const pattern = ring_pattern === 'pulsed' ? 'pulsed' : 'continuous';
    const command = {
      type: 'command',
      command_id: commandId,
      action: 'ring',
      duration_sec: duration,
      ring_pattern: pattern,
      pulse_count: Math.min(10, Math.max(2, parseInt(pulse_count, 10) || 3)),
      pulse_gap_sec: Math.min(10, Math.max(1, parseInt(pulse_gap_sec, 10) || 1)),
      created_at: Date.now()
    };

    const instant = sendToDeviceSocket(targetUserId, command);
    if (instant) await clearPendingCommands(targetUserId);
    else await setPendingCommand(targetUserId, command);

    await addAuditLog(req.session.username, 'manual_ring', `${pattern === 'pulsed' ? 'Uzib-uzib' : 'Uzluksiz'} ${duration}s (user=${targetUserId}, ws=${instant ? 'jonli' : 'navbat'})`);

    res.json({
      ok: true,
      instant,
      message: instant
        ? `${duration} soniyalik signal darhol chalindi (Real-Time)`
        : 'Buyruq navbatga qo\'yildi (ESP32 ulanganda chaladi)'
    });
  } catch (e) {
    res.status(500).json({ error: 'Buyruqni yuborishda xato' });
  }
});

// ---------- TELEGRAM BOT ----------
app.get('/api/telegram', requireLogin, async (req, res) => {
  try {
    const targetUserId = (req.session.role === 'admin' && req.query.userId) ? parseInt(req.query.userId, 10) : req.session.userId;
    const user = await findUserById(targetUserId);
    if (!user) return res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
    let botInfo = null;
    if (user.telegram_bot_token) botInfo = await getBotInfo(user.telegram_bot_token);
    res.json({
      userId: user.id,
      schoolName: user.school_name || user.username,
      username: user.username,
      token: user.telegram_bot_token || '',
      chatId: user.telegram_chat_id || '',
      botPinCode: user.bot_pin_code || '2724',
      authorizedChats: user.authorized_chats || [],
      botInfo
    });
  } catch (e) {
    res.status(500).json({ error: 'Telegram sozlamalarini yuklashda xato' });
  }
});

app.post('/api/telegram', requireLogin, async (req, res) => {
  const { token, chatId, userId, botPinCode, authorizedChats } = req.body || {};
  try {
    const targetUserId = (req.session.role === 'admin' && userId) ? parseInt(userId, 10) : req.session.userId;
    const cleanToken = (token || '').trim();
    const cleanChatId = (chatId || '').trim();
    let botInfo = null;
    if (cleanToken) {
      botInfo = await getBotInfo(cleanToken);
      if (!botInfo.ok) return res.status(400).json({ error: `Telegram bot tokeni yaroqsiz: ${botInfo.error}` });
    }
    await updateUserTelegram(targetUserId, cleanToken, cleanChatId, botPinCode, authorizedChats);
    await addAuditLog(req.session.username, 'update_telegram', `User ID: ${targetUserId} (${cleanToken ? 'Ulandi' : 'O\'chirildi'})`);

    if (cleanToken && (process.env.VERCEL || process.env.NODE_ENV === 'production')) {
      const publicUrl = getPublicSiteUrl();
      const webhookUrl = `${publicUrl}/api/telegram/webhook/${targetUserId}`;
      try {
        await fetch(`https://api.telegram.org/bot${cleanToken}/setWebhook?url=${encodeURIComponent(webhookUrl)}&drop_pending_updates=false`);
        console.log(`✅ Webhook avtomatik o'rnatildi: ${webhookUrl}`);
      } catch (we) {
        console.error('Webhook o\'rnatishda xato:', we.message);
      }
    }

    await initTelegramBot();
    res.json({ ok: true, botInfo });
  } catch (e) {
    res.status(500).json({ error: 'Telegram sozlamalarini saqlashda xato' });
  }
});

app.post('/api/telegram/test', requireLogin, async (req, res) => {
  try {
    const targetUserId = (req.session.role === 'admin' && req.body.userId) ? parseInt(req.body.userId, 10) : req.session.userId;
    const result = await sendTestNotification(targetUserId);
    if (!result || result.ok === false) return res.status(400).json({ error: result?.error || 'Sinov xabari yuborilmadi' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Sinov xabarini yuborishda xato' });
  }
});

app.post('/api/telegram/disconnect', requireLogin, async (req, res) => {
  try {
    const targetUserId = (req.session.role === 'admin' && req.body.userId) ? parseInt(req.body.userId, 10) : req.session.userId;
    const user = await findUserById(targetUserId);
    if (!user) return res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
    if (user.telegram_bot_token) {
      try {
        await fetch(`https://api.telegram.org/bot${user.telegram_bot_token.trim()}/deleteWebhook`);
      } catch (e) {}
    }
    await updateUserTelegram(targetUserId, '', '');
    await addAuditLog(req.session.username, 'disconnect_telegram', `User ID: ${targetUserId}`);
    await initTelegramBot();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Telegram botni uzishda xato' });
  }
});

// Telegram Webhook qabul qiluvchi endpoint (Vercel Serverless uchun)
app.post(['/api/telegram/webhook', '/api/telegram/webhook/:userId'], async (req, res) => {
  try {
    const rawId = req.params && req.params.userId;
    const userId = rawId ? parseInt(rawId, 10) : null;
    await handleWebhookUpdate(req.body, !isNaN(userId) ? userId : null);
    res.status(200).send('OK');
  } catch (err) {
    console.error('Telegram webhook xatosi:', err.message);
    res.status(200).send('OK');
  }
});

// ---------- FOYDALANUVCHILAR ----------
app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    const users = await getAllUsers();
    res.json(users.map(u => ({ ...u, wsConnected: isDeviceWsOnline(u.id), online: isDeviceOnline(u) })));
  } catch (e) {
    res.status(500).json({ error: 'Foydalanuvchilarni yuklashda xato' });
  }
});

app.post('/api/admin/users', requireAdmin, async (req, res) => {
  const { username, password, role, schoolName, directorName, contactPhone, address } = req.body || {};
  const cleanUser = (username || '').trim();
  const cleanPass = (password || '').trim();
  const cleanRole = role === 'admin' ? 'admin' : 'user';
  const cleanSchool = (schoolName || cleanUser).trim();

  if (!cleanUser || !cleanPass) return res.status(400).json({ error: 'Login va parol kiritilishi shart' });
  if (cleanPass.length < 6) return res.status(400).json({ error: 'Parol kamida 6 belgidan iborat bo\'lishi kerak' });

  try {
    const user = await createUser(cleanUser, bcrypt.hashSync(cleanPass, 12), cleanRole, null, cleanSchool, { directorName, contactPhone, address });
    await addAuditLog(req.session.username, 'create_user', `${cleanUser} (${cleanSchool})`);
    res.json({ ok: true, user: { id: user.id, username: user.username, role: user.role, school_name: user.school_name, api_key: user.api_key } });
  } catch (e) {
    if (e.message === 'UNIQUE') return res.status(400).json({ error: 'Bu login allaqachon mavjud' });
    res.status(500).json({ error: 'Foydalanuvchi yaratishda xato' });
  }
});

app.put('/api/admin/users/:id', requireAdmin, async (req, res) => {
  const targetId = parseInt(req.params.id, 10);
  const { schoolName, role, directorName, contactPhone, address } = req.body || {};
  if (req.session.userId === targetId && role && role !== 'admin') {
    return res.status(400).json({ error: 'O\'zingizning admin huquqingizni olib tashlay olmaysiz' });
  }
  try {
    const updated = await updateUserProfile(targetId, { schoolName, role, directorName, contactPhone, address });
    if (!updated) return res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
    await addAuditLog(req.session.username, 'update_user_profile', `ID: ${targetId} (${updated.school_name})`);
    res.json({ ok: true, user: updated });
  } catch (e) {
    res.status(500).json({ error: 'Yangilashda xato' });
  }
});

app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  const targetId = parseInt(req.params.id, 10);
  if (req.session.userId === targetId) return res.status(400).json({ error: 'O\'zingizning hisobingizni o\'chira olmaysiz' });
  try {
    const ok = await deleteUser(targetId);
    if (!ok) return res.status(404).json({ error: 'Topilmadi' });
    await addAuditLog(req.session.username, 'delete_user', `ID: ${targetId}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'O\'chirishda xato' });
  }
});

app.post('/api/admin/users/:id/password', requireAdmin, async (req, res) => {
  const targetId = parseInt(req.params.id, 10);
  const { newPassword } = req.body || {};
  if (!newPassword || newPassword.length < 6) return res.status(400).json({ error: 'Parol kamida 6 belgi bo\'lishi kerak' });
  try {
    const ok = await updateUserPassword(targetId, bcrypt.hashSync(newPassword, 12));
    if (!ok) return res.status(404).json({ error: 'Topilmadi' });
    await addAuditLog(req.session.username, 'admin_reset_password', `ID: ${targetId}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Parolni tiklashda xato' });
  }
});

app.post('/api/admin/users/:id/regenerate-key', requireAdmin, async (req, res) => {
  const targetId = parseInt(req.params.id, 10);
  try {
    const newKey = await regenerateUserApiKey(targetId);
    if (!newKey) return res.status(404).json({ error: 'Topilmadi' });
    await addAuditLog(req.session.username, 'regenerate_user_key', `ID: ${targetId}`);
    res.json({ ok: true, apiKey: newKey });
  } catch (e) {
    res.status(500).json({ error: 'Kalitni yangilashda xato' });
  }
});

app.get('/api/admin/audit-log', requireAdmin, async (req, res) => {
  try {
    res.json(await getAuditLog(parseInt(req.query.limit, 10) || 200));
  } catch (e) {
    res.status(500).json({ error: 'Tarixni yuklashda xato' });
  }
});

// Faqat autentifikatsiyadan o'tgan Admin + aniq tasdiqlash bilan
app.post('/api/admin/reset-database', requireAdmin, async (req, res) => {
  const { confirm } = req.body || {};
  if (confirm !== 'RESET_ALL_DATA') return res.status(400).json({ error: 'Tasdiqlash iborasi noto\'g\'ri' });
  const client = await pool.connect();
  try {
    await client.query('DROP SCHEMA public CASCADE;');
    await client.query('CREATE SCHEMA public;');
    await client.query('GRANT ALL ON SCHEMA public TO public;');
    await runMigrations(null, pool);
    const hash = bcrypt.hashSync('admin123', 12);
    await client.query(
      `INSERT INTO users (username, password_hash, role, api_key, school_name) VALUES ($1, $2, $3, $4, $5)`,
      ['admin', hash, 'admin', 'admin_key_' + crypto.randomBytes(8).toString('hex'), 'Bosh Boshqaruv']
    );
    if (req.session) req.session.destroy(() => {});
    res.json({ ok: true, message: 'Baza tozalandi. Login: admin / admin123' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// ---------- ESP32 HTTP API ----------
async function requireDeviceKey(req, res, next) {
  const key = req.header('X-API-KEY');
  if (!key) return res.status(401).json({ error: 'API kalit kiritilmagan' });
  try {
    const userWithKey = await findUserByApiKey(key);
    if (!userWithKey) return res.status(401).json({ error: 'API kalit noto\'g\'ri' });
    req.deviceUser = userWithKey;
    next();
  } catch (e) {
    return res.status(500).json({ error: 'Autentifikatsiya xatosi' });
  }
}

app.get('/api/device/schedule', requireDeviceKey, async (req, res) => {
  try {
    const deviceUser = req.deviceUser;
    const clientIp = (req.headers['x-forwarded-for'] ? req.headers['x-forwarded-for'].split(',')[0].trim() : req.ip) || req.socket.remoteAddress;
    const wasOffline = !isDeviceOnline(deviceUser);

    resolveIpGeo(clientIp).then(async (geo) => {
      await updateUserDeviceStatus(deviceUser.id, clientIp, geo);
    }).catch(async () => {
      await updateUserDeviceStatus(deviceUser.id, clientIp, null);
    });

    if (wasOffline) {
      await addAuditLog(null, 'device_connected', `IP: ${clientIp} (${deviceUser.school_name || deviceUser.username})`);
    }

    const payload = await getFullSchedule(deviceUser.id);
    payload.muted = deviceUser.bell_muted === true;

    const cmd = await popPendingCommand(deviceUser.id);
    if (cmd) {
      const createdAtMs = cmd.created_at ? new Date(cmd.created_at).getTime() : Date.now();
      if (Date.now() - createdAtMs < 2 * 60 * 1000) payload.command = cmd;
    }

    res.json(payload);
  } catch (e) {
    res.status(500).json({ error: 'Jadvalni yuklashda xatolik' });
  }
});

app.get('/api/device/test-ring', requireDeviceKey, async (req, res) => {
  try {
    const deviceUser = req.deviceUser;
    const clientIp = (req.headers['x-forwarded-for'] ? req.headers['x-forwarded-for'].split(',')[0].trim() : req.ip) || req.socket.remoteAddress;
    await updateUserDeviceStatus(deviceUser.id, clientIp, null);

    const cmd = await popPendingCommand(deviceUser.id);
    if (cmd) {
      const createdAtMs = cmd.created_at ? new Date(cmd.created_at).getTime() : Date.now();
      if (Date.now() - createdAtMs < 2 * 60 * 1000) {
        return res.json({ ring: true, command: cmd, muted: deviceUser.bell_muted === true });
      }
    }
    res.json({ ring: false, muted: deviceUser.bell_muted === true });
  } catch (e) {
    res.status(500).json({ error: 'Xatolik' });
  }
});

// ---------- WEBSOCKET SERVER ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', async (request, socket, head) => {
  try {
    const parsedUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    if (parsedUrl.pathname === '/ws/device' || parsedUrl.pathname === '/ws') {
      const apiKey = parsedUrl.searchParams.get('key') || request.headers['x-api-key'];
      if (!apiKey) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
      const user = await findUserByApiKey(apiKey);
      if (!user) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
      wss.handleUpgrade(request, socket, head, (ws) => {
        ws.deviceUser = user;
        wss.emit('connection', ws, request);
      });
    } else {
      socket.destroy();
    }
  } catch (err) {
    socket.destroy();
  }
});

wss.on('connection', async (ws, req) => {
  const user = ws.deviceUser;
  const userId = user.id;
  if (!activeDeviceSockets.has(userId)) activeDeviceSockets.set(userId, new Set());
  activeDeviceSockets.get(userId).add(ws);

  const rawIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  const clientIp = (rawIp ? rawIp.split(',')[0].trim() : '127.0.0.1').replace(/^::ffff:/, '');
  console.log(`🔌 [WebSocket] ESP32 ulandi: "${user.school_name || user.username}" (${clientIp})`);

  resolveIpGeo(clientIp).then(async (geo) => {
    await updateUserDeviceStatus(userId, clientIp, geo);
  }).catch(async () => {
    await updateUserDeviceStatus(userId, clientIp, null);
  });

  try {
    const fullSchedule = await getFullSchedule(userId);
    fullSchedule.muted = user.bell_muted === true;
    ws.send(JSON.stringify({ type: 'init', schoolName: user.school_name || user.username, schedule: fullSchedule }));
  } catch (e) {}

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', time: Date.now() }));
        const last = lastWsPingTouch.get(userId) || 0;
        if (Date.now() - last > 30 * 1000) {
          lastWsPingTouch.set(userId, Date.now());
          touchUserLastSeen(userId).catch(() => {});
        }
      }
    } catch (e) {}
  });

  ws.on('close', () => {
    const set = activeDeviceSockets.get(userId);
    if (set) {
      set.delete(ws);
      if (set.size === 0) activeDeviceSockets.delete(userId);
    }
  });
});

async function startServer() {
  try {
    await initDb();
    await ensureDefaultAdmin();
  } catch (err) {
    console.error('⚠️ Baza ulanishida xato:', err.message);
  }
  setDeviceSocketDispatcher(sendToDeviceSocket);
  setDeviceOnlineChecker(isDeviceWsOnline);
  setDeviceScheduleNotifier(notifyDeviceScheduleUpdate);

  if (!process.env.VERCEL) {
    server.listen(PORT, () => {
      console.log(`Server ishga tushdi (HTTP + WebSocket): http://localhost:${PORT}`);
      initTelegramBot();
    });
  }
}

startServer();

module.exports = app;
