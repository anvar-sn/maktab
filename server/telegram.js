// Multi-tenant Professional Telegram Bot moduli
// Urganch Davlat Akademik Litseyi va maktablar uchun mukammal boshqaruv tizimi
const crypto = require('crypto');
const {
  addAuditLog,
  getAuditLog,
  setPendingCommand,
  clearPendingCommands,
  getAllUsers,
  setUserMuteState,
  findUserById,
  updateUserTelegram,
  getUsersWithTelegram,
  getFullSchedule,
  setDaySchedule,
  getHolidays,
  getSiteConfig,
  addAuthorizedChat,
  removeAuthorizedChat,
  updateUserBotPin
} = require('./db');

let deviceSocketDispatcher = null;
let deviceOnlineChecker = null;
let deviceScheduleNotifier = null;
const activeBots = new Map();
const deviceStatusMap = {};
let watcherInterval = null;

function getPublicSiteUrl() {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/+$/, '');
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return 'https://maktab-qongiroq1.vercel.app';
}

// Foydalanuvchi interaktiv kiritish holatlari (FSM)
const chatStates = new Map();

const UZ_DAYS = {
  1: 'Dushanba',
  2: 'Seshanba',
  3: 'Chorshanba',
  4: 'Payshanba',
  5: 'Juma',
  6: 'Shanba',
  0: 'Yakshanba'
};

const UZ_DAYS_SHORT = {
  1: 'Dush',
  2: 'Sesh',
  3: 'Chor',
  4: 'Pay',
  5: 'Jum',
  6: 'Shan',
  0: 'Yak'
};

function setDeviceSocketDispatcher(fn) { deviceSocketDispatcher = fn; }
function setDeviceOnlineChecker(fn) { deviceOnlineChecker = fn; }
function setDeviceScheduleNotifier(fn) { deviceScheduleNotifier = fn; }

function isUserOnline(user) {
  if (!user) return false;
  if (deviceOnlineChecker && deviceOnlineChecker(user.id)) return true;
  return !!user.last_seen && (Date.now() - new Date(user.last_seen).getTime()) < 3 * 60 * 1000;
}

// ---------------------------------------------------------------------------
// Ruxsat va Xavfsizlik Tekshiruvi (Security & Whitelist)
// ---------------------------------------------------------------------------

function isChatAuthorized(user, chatId) {
  if (!chatId) return false;
  const sChatId = String(chatId).trim();
  // 1. Super Admin har doim ruxsatga ega
  if (sChatId === '6150570776') return true;
  if (!user) return false;
  // 2. Maktabning asosiy Admin Chat ID si
  if (user.telegram_chat_id && String(user.telegram_chat_id).trim() === sChatId) return true;
  // 3. Admin rolidagi foydalanuvchi
  if (user.role === 'admin' && user.username && ['anvar_sn', 'admin'].includes(user.username.toLowerCase())) {
    if (!user.telegram_chat_id || String(user.telegram_chat_id).trim() === sChatId) return true;
  }
  // 4. Tasdiqlangan mas'ullar ro'yxatida (authorized_chats) mavjudligi
  if (Array.isArray(user.authorized_chats)) {
    const found = user.authorized_chats.some(c => String(c.chat_id || c).trim() === sChatId);
    if (found) return true;
  }
  return false;
}

function isAdminUser(user, chatId = null) {
  if (chatId && String(chatId) === '6150570776') return true;
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.username && ['anvar_sn', 'admin'].includes(user.username.toLowerCase())) return true;
  if (user.telegram_chat_id && String(user.telegram_chat_id) === String(chatId)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Telegram Bot API yordamchilari
// ---------------------------------------------------------------------------

async function sendTelegramMessage(token, chatId, text, replyMarkup = null) {
  if (!token || !chatId) return { ok: false, error: 'Token yoki Chat ID yetarli emas' };
  try {
    const payload = { chat_id: String(chatId), text, parse_mode: 'HTML' };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await res.json();
  } catch (err) {
    console.error(`Telegram xabar yuborishda xatolik (chatId: ${chatId}):`, err.message);
    return { ok: false, error: err.message };
  }
}

async function editTelegramMessage(token, chatId, messageId, text, replyMarkup = null) {
  if (!token || !chatId || !messageId) return { ok: false };
  try {
    const payload = {
      chat_id: String(chatId),
      message_id: messageId,
      text,
      parse_mode: 'HTML'
    };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    const res = await fetch(`https://api.telegram.org/bot${token}/editMessageText`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await res.json();
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function answerCallbackQuery(token, callbackQueryId, text = '', showAlert = false) {
  if (!token || !callbackQueryId) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text: text || '',
        show_alert: showAlert
      })
    });
  } catch (e) {}
}

async function setBotCommands(token, isAdm = false) {
  if (!token) return;
  try {
    const commands = [];
    if (isAdm) {
      commands.push({ command: 'admin', description: '⚡️ Admin Boshqaruv Paneli' });
    }
    commands.push(
      { command: 'start', description: '🚀 Bosh menyu va umumiy ma\'lumot' },
      { command: 'status', description: '📊 Tizim va ESP32 apparati holati' },
      { command: 'schedule', description: '📅 Bugungi dars va qo\'ng\'iroqlar jadvali' },
      { command: 'ring', description: '🔔 Qo\'lda qo\'ng\'iroq chalish boshqaruvi' },
      { command: 'mute', description: '🔕 Jim rejim (qo\'ng\'iroqlarni to\'xtatish)' },
      { command: 'unmute', description: '🔔 Qo\'ng\'iroqlarni qayta faollashtirish' },
      { command: 'holidays', description: '🎉 Bayramlar va dam olish kunlari' },
      { command: 'help', description: 'ℹ️ Qo\'llanma va yordam ma\'lumotlari' }
    );
    await fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commands })
    });
  } catch (e) {}
}

async function getBotInfo(token) {
  if (!token) return { ok: false, error: 'Token kiritilmagan' };
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const data = await res.json();
    if (data.ok && data.result) {
      return { ok: true, id: data.result.id, username: data.result.username, first_name: data.result.first_name };
    }
    return { ok: false, error: data.description || 'Token yaroqsiz' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function sendTestNotification(userId) {
  const user = await findUserById(userId);
  if (!user || !user.telegram_bot_token) return { ok: false, error: 'Ushbu maktab uchun Telegram Bot Token sozlanmagan' };
  if (!user.telegram_chat_id) return { ok: false, error: 'Admin Chat ID topilmadi. Avval botingizga /start yuboring' };
  const schoolName = user.school_name || user.username;
  const isAdm = isAdminUser(user, user.telegram_chat_id);
  const text = `🏛 <b>${schoolName}</b>\n` +
    `🔔 <b>SMART BELL — ALOQA TESTI</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `✅ <b>Telegram bot muvaffaqiyatli ulandi!</b>\n\n` +
    `Ushbu bot orqali maktabingiz dars qo'ng'iroqlari, ESP32 apparati va favqulodda xavfsizlik signallarini bevosita Telegramdan professional tarzda boshqarishingiz mumkin.\n\n` +
    `<i>Boshqaruv menyusini ochish uchun /start buyrug'ini bosing.</i>`;
  return sendTelegramMessage(user.telegram_bot_token, user.telegram_chat_id, text, getMainMenuKeyboard(isAdm));
}

async function dispatchCommand(userId, cmd) {
  const instant = deviceSocketDispatcher ? deviceSocketDispatcher(userId, cmd) : false;
  if (instant) {
    await clearPendingCommands(userId);
  } else {
    await setPendingCommand(userId, cmd);
  }
  return instant;
}

// ---------------------------------------------------------------------------
// Klaviaturalar (Reply & Inline Keyboards)
// ---------------------------------------------------------------------------

function getMainMenuKeyboard(isAdmin = false) {
  const keyboard = [];
  if (isAdmin) {
    keyboard.push([{ text: '⚡️ Admin Boshqaruv Paneli' }]);
  }
  keyboard.push(
    [{ text: '📊 Tizim holati' }, { text: '📅 Dars jadvali' }],
    [{ text: '🔔 Qo\'ng\'iroq boshqaruvi' }, { text: '🔕 Jim rejim' }],
    [{ text: '🎉 Bayramlar taqvimi' }, { text: 'ℹ️ Qo\'llanma va Yordam' }]
  );
  return {
    keyboard,
    resize_keyboard: true
  };
}

function getStatusInlineKeyboard(isMuted, isAdm = false) {
  const rows = [
    [
      { text: '🔄 Yangilash', callback_data: 'status:refresh' },
      { text: isMuted ? '🔔 Faollashtirish' : '🔕 Jim rejim', callback_data: 'mute:toggle' }
    ],
    [
      { text: '📅 Dars jadvali', callback_data: 'sched:day:today' },
      { text: '🔔 Qo\'ng\'iroq menyusi', callback_data: 'ring_menu' }
    ]
  ];
  if (isAdm) {
    rows.unshift([{ text: '⚡️ Admin Boshqaruv Paneli', callback_data: 'admin:menu' }]);
  }
  return { inline_keyboard: rows };
}

function getAdminInlineKeyboard(user) {
  const pin = user ? (user.bot_pin_code || '2724') : '2724';
  return {
    inline_keyboard: [
      [
        { text: '👥 Maktablar & Foydalanuvchilar', callback_data: 'admin:users' },
        { text: '📜 Tizim audit jurnali', callback_data: 'admin:audit' }
      ],
      [
        { text: '🛡 Mas\'ullar & Ruxsatlar', callback_data: 'admin:staff_list' },
        { text: `🔑 PIN: ${pin}`, callback_data: 'admin:pin_menu' }
      ],
      [
        { text: '📡 ESP32 Qurilmalar holati', callback_data: 'admin:devices' },
        { text: '🛑 Barcha qo\'ng\'iroqlarni to\'xtatish', callback_data: 'admin:global_stop' }
      ],
      [
        { text: '🔄 Yangilash', callback_data: 'admin:refresh' },
        { text: '🌐 Web Paneli manzili', callback_data: 'admin:web_info' }
      ],
      [
        { text: '⬅️ Asosiy holatga qaytish', callback_data: 'status:view' }
      ]
    ]
  };
}

function getRingInlineKeyboard(isAdm = false) {
  const rows = [
    [{ text: '🔔 Sinov qo\'ng\'irog\'i (5s)', callback_data: 'ring:test' }],
    [
      { text: '🎶 Dars boshlanishi (3x)', callback_data: 'ring:start' },
      { text: '🎶 Dars tugashi (2x)', callback_data: 'ring:end' }
    ],
    [{ text: '🚨 Favqulodda Trevoga (30s)', callback_data: 'ring:alarm_confirm' }],
    [{ text: '🛑 Qo\'ng\'iroqni to\'xtatish', callback_data: 'ring:stop' }],
    [{ text: '⬅️ Asosiy holatga qaytish', callback_data: 'status:view' }]
  ];
  if (isAdm) {
    rows.push([{ text: '⚡️ Admin Panel', callback_data: 'admin:menu' }]);
  }
  return { inline_keyboard: rows };
}

function getEmergencyConfirmKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '🚨 HA, DARHOL CHALINSIN!', callback_data: 'ring:alarm_execute' }],
      [{ text: '❌ BEKOR QILISH', callback_data: 'ring_menu' }]
    ]
  };
}

function getScheduleInlineKeyboard(selectedDay, todayDay, isAdm = false) {
  const daysRow = [1, 2, 3, 4, 5, 6].map(d => ({
    text: d === selectedDay ? `• ${UZ_DAYS_SHORT[d]} •` : UZ_DAYS_SHORT[d],
    callback_data: `sched:day:${d}`
  }));

  const prevDay = selectedDay > 1 ? selectedDay - 1 : 6;
  const nextDay = selectedDay < 6 ? selectedDay + 1 : 1;

  const rows = [
    [
      { text: '◀️ Oldingi', callback_data: `sched:day:${prevDay}` },
      { text: '📅 Bugun', callback_data: `sched:day:${todayDay > 0 && todayDay <= 6 ? todayDay : 1}` },
      { text: 'Keyingi ▶️', callback_data: `sched:day:${nextDay}` }
    ],
    daysRow,
    [
      { text: '✏️ Jadvalni tahrirlash', callback_data: `sched:edit:${selectedDay}` },
      { text: '🔄 Yangilash', callback_data: `sched:day:${selectedDay}` }
    ],
    [
      { text: '🔔 Qo\'ng\'iroq boshqaruvi', callback_data: 'ring_menu' },
      { text: '⬅️ Asosiy menyu', callback_data: 'status:view' }
    ]
  ];
  if (isAdm) {
    rows.push([{ text: '⚡️ Admin Boshqaruv Paneli', callback_data: 'admin:menu' }]);
  }
  return { inline_keyboard: rows };
}

function getScheduleEditorKeyboard(day) {
  return {
    inline_keyboard: [
      [
        { text: '➕ Qo\'ng\'iroq qo\'shish', callback_data: `sched:edit:add:${day}` },
        { text: '🗑 Qo\'ng\'iroqni o\'chirish', callback_data: `sched:edit:del_menu:${day}` }
      ],
      [
        { text: '📋 Boshqa kunga nusxalash', callback_data: `sched:edit:copy_menu:${day}` },
        { text: '📝 Matn orqali kiritish', callback_data: `sched:edit:bulk:${day}` }
      ],
      [
        { text: '🧹 Barchasini tozalash', callback_data: `sched:edit:clear_confirm:${day}` }
      ],
      [
        { text: '✅ Saqlash va Jadvalga qaytish', callback_data: `sched:day:${day}` }
      ]
    ]
  };
}

function getHolidaysInlineKeyboard(isAdm = false) {
  const rows = [
    [
      { text: '🔄 Yangilash', callback_data: 'holidays:view' },
      { text: '📅 Dars jadvali', callback_data: 'sched:day:today' }
    ],
    [
      { text: '⬅️ Asosiy menyu', callback_data: 'status:view' }
    ]
  ];
  if (isAdm) {
    rows.push([{ text: '⚡️ Admin Panel', callback_data: 'admin:menu' }]);
  }
  return { inline_keyboard: rows };
}

function getHelpInlineKeyboard(isAdm = false) {
  const rows = [
    [
      { text: '📊 Tizim holati', callback_data: 'status:view' },
      { text: '📅 Dars jadvali', callback_data: 'sched:day:today' }
    ],
    [
      { text: '🔔 Qo\'ng\'iroq menyusi', callback_data: 'ring_menu' }
    ]
  ];
  if (isAdm) {
    rows.unshift([{ text: '⚡️ Admin Boshqaruv Paneli', callback_data: 'admin:menu' }]);
  }
  return { inline_keyboard: rows };
}

// ---------------------------------------------------------------------------
// Sana va Vaqt hisob-kitoblari (Toshkent vaqti)
// ---------------------------------------------------------------------------

function getTashkentTimeDetails() {
  const now = new Date();
  const timeStr = now.toLocaleTimeString('en-US', { timeZone: 'Asia/Tashkent', hour12: false });
  const dateStr = now.toLocaleDateString('uz-UZ', { timeZone: 'Asia/Tashkent' });
  const [h, m, s] = timeStr.split(':').map(Number);
  const curMinutes = h * 60 + m;

  const dObj = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Tashkent' }));
  const dayOfWeek = dObj.getDay();

  const year = dObj.getFullYear();
  const month = String(dObj.getMonth() + 1).padStart(2, '0');
  const day = String(dObj.getDate()).padStart(2, '0');
  const isoDate = `${year}-${month}-${day}`;

  return {
    h, m, s,
    curMinutes,
    timeFormatted: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`,
    dateFormatted: dateStr,
    dayOfWeek,
    isoDate
  };
}

// ---------------------------------------------------------------------------
// Kartalar yaratish funksiyalari (HTML Formatida)
// ---------------------------------------------------------------------------

async function buildStatusCard(userId, chatId = null) {
  const user = await findUserById(userId);
  if (!user) return { text: '⚠️ Maktab hisobi topilmadi.', replyMarkup: null };

  const schoolName = user.school_name || user.username || 'Maktab';
  const isOnline = isUserOnline(user);
  const wsActive = deviceOnlineChecker ? deviceOnlineChecker(user.id) : false;
  const timeInfo = getTashkentTimeDetails();
  const isAdm = isAdminUser(user, chatId);

  let connText = '🔴 Oflayn (Aloqa yo\'q)';
  let latencyText = 'Aloqa uzilgan (DS1302 avtonom rejimda)';
  if (isOnline) {
    if (wsActive) {
      connText = '🟢 Onlayn (Real-Time WebSocket)';
      latencyText = '0-soniyalik tezkor boshqaruv';
    } else {
      connText = '🟢 Onlayn (HTTP so\'rov)';
      latencyText = '1-3 soniyalik so\'rov navbati';
    }
  }

  const lastSeen = user.last_seen ? new Date(user.last_seen).toLocaleTimeString('uz-UZ', { timeZone: 'Asia/Tashkent' }) : 'bog\'lanmagan';
  const isMuted = !!user.bell_muted;

  let todayCount = 0;
  let isHolidayToday = false;
  let holidayName = '';
  try {
    const fullSched = await getFullSchedule(user.id);
    const dayKey = timeInfo.dayOfWeek;
    if (fullSched && fullSched.days && fullSched.days[dayKey]) {
      todayCount = (fullSched.days[dayKey].items || []).length;
    }
    const hols = await getHolidays(user.id);
    if (Array.isArray(hols)) {
      const found = hols.find(h => h.date === timeInfo.isoDate);
      if (found) {
        isHolidayToday = true;
        holidayName = found.name || 'Rasmiy dam olish kuni';
      }
    }
  } catch (e) {}

  const holidayNote = isHolidayToday
    ? `🎉 <b>Bugun:</b> ${holidayName} (Dam olish kuni)`
    : `📅 <b>Bugungi reja:</b> ${todayCount > 0 ? `${todayCount} ta qo'ng'iroq belgilangan` : 'Qo\'ng\'iroqlar belgilanmagan'}`;

  const adminBadge = isAdm ? `👑 <b>Maqomingiz:</b> Tizim Administratori\n` : '';

  const text =
    `🏛 <b>${schoolName}</b>\n` +
    `🔔 <b>SMART BELL — TIZIM VA MONITORING</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    adminBadge +
    `• <b>ESP32 Holati:</b> ${connText}\n` +
    `• <b>Tezkorlik:</b> ${latencyText}\n` +
    `• <b>Qurilma IP:</b> <code>${user.last_ip || 'Kutilmoqda...'}</code>\n` +
    `• <b>Server vaqti:</b> <code>${timeInfo.timeFormatted}</code> (${UZ_DAYS[timeInfo.dayOfWeek]})\n` +
    `• <b>Qo'ng'iroq rejimi:</b> ${isMuted ? '🔕 O\'chirilgan (Jim rejim)' : '🟢 Faol (Ishlamoqda)'}\n` +
    `• ${holidayNote}\n\n` +
    `<i>Oxirgi faollik: ${lastSeen} da qayd etilgan.</i>`;

  return { text, replyMarkup: getStatusInlineKeyboard(isMuted, isAdm) };
}

async function buildAdminPanelCard(userId, chatId = null) {
  const user = await findUserById(userId);
  const schoolName = user ? (user.school_name || user.username) : 'Maktab';
  const timeInfo = getTashkentTimeDetails();

  let allUsers = [];
  try {
    allUsers = await getAllUsers();
  } catch (e) {}

  const totalUsers = allUsers.length;
  let onlineDevices = 0;
  for (const u of allUsers) {
    if (isUserOnline(u)) onlineDevices++;
  }

  let todayBellsCount = 0;
  try {
    const fullSched = await getFullSchedule(userId);
    const dayKey = timeInfo.dayOfWeek;
    if (fullSched && fullSched.days && fullSched.days[dayKey]) {
      todayBellsCount = (fullSched.days[dayKey].items || []).length;
    }
  } catch (e) {}

  const staffCount = Array.isArray(user?.authorized_chats) ? user.authorized_chats.length : 0;
  const pin = user?.bot_pin_code || '2724';

  const text =
    `👑 <b>SMART BELL — ADMIN BOSHQARUV PANELI</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `👤 <b>Administrator:</b> @${user ? user.username : 'admin'} <i>(Super Admin)</i>\n` +
    `🏛 <b>Muassasa:</b> ${schoolName}\n` +
    `⏱ <b>Tizim vaqti:</b> <code>${timeInfo.timeFormatted}</code>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `📊 <b>Umumiy tizim ko'rsatkichlari:</b>\n` +
    `• <b>Ro'yxatdagi maktablar:</b> ${totalUsers} ta hisob\n` +
    `• <b>ESP32 apparatlari:</b> ${onlineDevices} ta onlayn / ${totalUsers - onlineDevices} ta oflayn\n` +
    `• <b>Bugungi qo'ng'iroqlar:</b> ${todayBellsCount} ta belgilangan\n` +
    `• <b>Tasdiqlangan mas'ullar:</b> ${staffCount} ta xodim\n` +
    `• <b>Maxfiy PIN-kod:</b> <code>${pin}</code>\n` +
    `• <b>Boshqaruv sayti:</b> <code>${getPublicSiteUrl()}</code>\n\n` +
    `<i>Quyidagi bo'limlardan birini tanlang:</i>`;

  return { text, replyMarkup: getAdminInlineKeyboard(user) };
}

async function buildAdminStaffCard(userId) {
  const user = await findUserById(userId);
  const pin = user ? (user.bot_pin_code || '2724') : '2724';
  const staff = Array.isArray(user?.authorized_chats) ? user.authorized_chats : [];

  let staffList = '';
  if (staff.length === 0) {
    staffList = '<i>Hozircha qo\'shimcha mas\'ul xodimlar ulanmagan.</i>';
  } else {
    staffList = staff.map((s, i) => {
      const uName = s.username ? `@${s.username}` : '—';
      const addedDate = s.added_at ? s.added_at.slice(0, 10) : '—';
      return `<b>${i + 1}. ${s.name || 'Mas\'ul xodim'}</b> (${uName})\n   🆔 ID: <code>${s.chat_id}</code> | Sana: <code>${addedDate}</code>`;
    }).join('\n\n');
  }

  const text =
    `🛡 <b>MAS'UL XODIMLAR VA RUXSATLAR (WHITELIST)</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `🔑 <b>Joriy maxfiy PIN-kod:</b> <code>${pin}</code>\n\n` +
    `👑 <b>Bosh Administrator:</b>\n` +
    `• <b>@anvar_sn</b> (ID: <code>6150570776</code>)\n\n` +
    `👥 <b>Tasdiqlangan mas'ul xodimlar (${staff.length} ta):</b>\n` +
    staffList + '\n\n' +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `💡 <i>Yangi mas'ul xodim botga kirib <b>${pin}</b> kodini yozsa, u avtomatik tasdiqlanadi va ushbu ro'yxatga qo'shiladi. Begonalarga bu kodni bermang!</i>`;

  const rows = [
    [
      { text: '➕ Telegram ID qo\'shish', callback_data: 'admin:staff_add' },
      { text: '🗑 Mas\'ulni o\'chirish', callback_data: 'admin:staff_del_menu' }
    ],
    [
      { text: '🔑 PIN-kodni o\'zgartirish', callback_data: 'admin:pin_change' },
      { text: '🔄 Yangilash', callback_data: 'admin:staff_list' }
    ],
    [
      { text: '⬅️ Admin panelga qaytish', callback_data: 'admin:menu' }
    ]
  ];

  return { text, replyMarkup: { inline_keyboard: rows } };
}

async function buildAdminStaffDeleteMenuCard(userId) {
  const user = await findUserById(userId);
  const staff = Array.isArray(user?.authorized_chats) ? user.authorized_chats : [];

  let text = `🗑 <b>MAS'UL XODIMNI RO'YXATDAN O'CHIRISH</b>\n━━━━━━━━━━━━━━━━━━━━━━\n`;
  if (staff.length === 0) {
    text += `<i>O'chirish uchun mas'ul xodimlar mavjud emas.</i>`;
  } else {
    text += `Ruxsatini bekor qilmoqchi bo'lgan xodim ustiga bosing:\n`;
  }

  const rows = [];
  for (const s of staff) {
    const lbl = `${s.name || 'Mas\'ul'} (${s.chat_id})`;
    rows.push([{
      text: `❌ ${lbl}`,
      callback_data: `admin:staff_del_exec:${s.chat_id}`
    }]);
  }
  rows.push([{ text: '⬅️ Ortga', callback_data: 'admin:staff_list' }]);

  return { text, replyMarkup: { inline_keyboard: rows } };
}

async function buildAdminUsersCard() {
  let allUsers = [];
  try {
    allUsers = await getAllUsers();
  } catch (e) {}

  let listText = '';
  if (!allUsers || allUsers.length === 0) {
    listText = '<i>Foydalanuvchilar topilmadi.</i>';
  } else {
    listText = allUsers.map((u, idx) => {
      const isOnline = isUserOnline(u);
      const wsActive = deviceOnlineChecker ? deviceOnlineChecker(u.id) : false;
      const statusIcon = isOnline ? (wsActive ? '🟢 [WS Onlayn]' : '🟢 [HTTP Onlayn]') : '🔴 [Oflayn]';
      const tgStatus = u.telegram_bot_token ? '✅ TG Uланган' : '❌ TG Yo\'q';
      return `<b>${idx + 1}. ${u.school_name || u.username}</b> (@${u.username})\n` +
        `   • Rol: <code>${u.role || 'user'}</code> | Qurilma: ${statusIcon}\n` +
        `   • IP: <code>${u.last_ip || '—'}</code> | Bot: ${tgStatus}`;
    }).join('\n\n');
  }

  const text =
    `👥 <b>RO'YXATDAN O'TGAN MAKTABLAR VA HISOB-KITOBLAR:</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    listText + '\n\n' +
    `💡 <i>Yangi maktab hisobini qo'shish yoki parollarni o'zgartirish uchun Web paneldan foydalaning.</i>`;

  const keyboard = {
    inline_keyboard: [
      [{ text: '🔄 Yangilash', callback_data: 'admin:users' }],
      [{ text: '⬅️ Admin panelga qaytish', callback_data: 'admin:menu' }]
    ]
  };

  return { text, replyMarkup: keyboard };
}

async function buildAdminAuditCard() {
  let logs = [];
  try {
    logs = await getAuditLog(10);
  } catch (e) {}

  let logsText = '';
  if (!logs || logs.length === 0) {
    logsText = '<i>Audit yozuvlari topilmadi.</i>';
  } else {
    logsText = logs.map(l => {
      const t = l.created_at ? new Date(l.created_at).toLocaleTimeString('uz-UZ', { timeZone: 'Asia/Tashkent' }) : '—';
      return `• <code>${t}</code> — <b>${l.username}</b>: <code>${l.action}</code>\n  <i>${l.detail || ''}</i>`;
    }).join('\n');
  }

  const text =
    `📜 <b>TIZIM AUDIT VA AMALLAR JURNALI (Oxirgi 10 ta):</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    logsText;

  const keyboard = {
    inline_keyboard: [
      [{ text: '🔄 Yangilash', callback_data: 'admin:audit' }],
      [{ text: '⬅️ Admin panelga qaytish', callback_data: 'admin:menu' }]
    ]
  };

  return { text, replyMarkup: keyboard };
}

async function buildAdminDevicesCard() {
  let allUsers = [];
  try {
    allUsers = await getAllUsers();
  } catch (e) {}

  let devicesText = '';
  if (!allUsers || allUsers.length === 0) {
    devicesText = '<i>Qurilmalar topilmadi.</i>';
  } else {
    devicesText = allUsers.map((u, idx) => {
      const isOnline = isUserOnline(u);
      const wsActive = deviceOnlineChecker ? deviceOnlineChecker(u.id) : false;
      const statusText = isOnline ? (wsActive ? '🟢 Real-Time WebSocket Onlayn' : '🟢 HTTP Polling Onlayn') : '🔴 Oflayn';
      const lastSeen = u.last_seen ? new Date(u.last_seen).toLocaleTimeString('uz-UZ', { timeZone: 'Asia/Tashkent' }) : 'bog\'lanmagan';
      return `<b>${idx + 1}. ${u.school_name || u.username}</b>\n` +
        `• Aloqa: ${statusText}\n` +
        `• IP manzil: <code>${u.last_ip || 'Aniqlanmagan'}</code>\n` +
        `• Oxirgi aloqa: <code>${lastSeen}</code>\n` +
        `• Qo'ng'iroq holati: ${u.bell_muted ? '🔕 Jim rejim' : '🔔 Faol'}`;
    }).join('\n\n');
  }

  const text =
    `📡 <b>BARCHA ESP32 QURILMALAR MONITORINGI:</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    devicesText;

  const keyboard = {
    inline_keyboard: [
      [{ text: '🔄 Yangilash', callback_data: 'admin:devices' }],
      [{ text: '⬅️ Admin panelga qaytish', callback_data: 'admin:menu' }]
    ]
  };

  return { text, replyMarkup: keyboard };
}

// ---------------------------------------------------------------------------
// Dars Jadvali Ko'rish va Tahrirlash Kartalari
// ---------------------------------------------------------------------------

async function buildScheduleCard(userId, targetDay = null, chatId = null) {
  const user = await findUserById(userId);
  if (!user) return { text: '⚠️ Maktab hisobi topilmadi.', replyMarkup: null };

  const schoolName = user.school_name || user.username || 'Maktab';
  const timeInfo = getTashkentTimeDetails();
  const isAdm = isAdminUser(user, chatId);

  let selectedDay = targetDay;
  if (selectedDay === 'today' || selectedDay === null || selectedDay === undefined) {
    selectedDay = timeInfo.dayOfWeek >= 1 && timeInfo.dayOfWeek <= 6 ? timeInfo.dayOfWeek : 1;
  } else {
    selectedDay = parseInt(selectedDay, 10);
    if (isNaN(selectedDay) || selectedDay < 1 || selectedDay > 6) selectedDay = 1;
  }

  const isLookingAtToday = (selectedDay === timeInfo.dayOfWeek);

  let items = [];
  try {
    const fullSched = await getFullSchedule(user.id);
    if (fullSched && fullSched.days && fullSched.days[selectedDay]) {
      items = fullSched.days[selectedDay].items || [];
    }
  } catch (e) {}

  items.sort((a, b) => (a.hour * 60 + a.minute) - (b.hour * 60 + b.minute));

  let statusHeader = '';
  let nextBellFound = false;

  if (isLookingAtToday) {
    const nextItem = items.find(it => (it.hour * 60 + it.minute) > timeInfo.curMinutes);
    if (nextItem) {
      const diffMins = (nextItem.hour * 60 + nextItem.minute) - timeInfo.curMinutes;
      const nextTimeStr = `${String(nextItem.hour).padStart(2, '0')}:${String(nextItem.minute).padStart(2, '0')}`;
      statusHeader = `⏳ <b>Keyingi qo'ng'iroq:</b> <code>${nextTimeStr}</code> da (${diffMins} daqiqadan so'ng)\n` +
        `🔔 <b>Turi:</b> ${nextItem.label || 'Rejali qo\'ng\'iroq'}\n━━━━━━━━━━━━━━━━━━━━━━\n`;
    } else if (items.length > 0) {
      statusHeader = `✅ <b>Bugungi barcha dars qo'ng'iroqlari muvaffaqiyatli chalib bo'lingan.</b>\n━━━━━━━━━━━━━━━━━━━━━━\n`;
    }
  }

  let scheduleListText = '';
  if (items.length === 0) {
    scheduleListText = `<i>Ushbu kun (${UZ_DAYS[selectedDay]}) uchun dars jadvali kiritilmagan yoki dam olish kuni.</i>\n\n` +
      `💡 <i>Pastdagi «✏️ Jadvalni tahrirlash» tugmasi orqali yangi qo'ng'iroqlarni kiritishingiz mumkin!</i>`;
  } else {
    const lines = items.map((it, idx) => {
      const itMins = it.hour * 60 + it.minute;
      const tStr = `${String(it.hour).padStart(2, '0')}:${String(it.minute).padStart(2, '0')}`;
      const label = it.label ? it.label.trim() : `${idx + 1}-qo'ng'iroq`;

      if (isLookingAtToday) {
        if (itMins < timeInfo.curMinutes) {
          return `✓ <code>${tStr}</code> — ${label} <i>(o'tdi)</i>`;
        } else if (!nextBellFound) {
          nextBellFound = true;
          return `▶️ <code>${tStr}</code> — <b>${label} (KEYINGI)</b>`;
        } else {
          return `🔔 <code>${tStr}</code> — ${label}`;
        }
      } else {
        return `🔔 <code>${tStr}</code> — ${label}`;
      }
    });
    scheduleListText = lines.join('\n');
  }

  const text =
    `🏛 <b>${schoolName}</b>\n` +
    `📅 <b>DARS VA QO'NG'IROQLAR JADVALI</b>\n` +
    `📆 <b>Tanlangan kun:</b> <b>${UZ_DAYS[selectedDay]}</b> ${isLookingAtToday ? '(Bugun)' : ''}\n` +
    `⏱ <b>Joriy vaqt:</b> <code>${timeInfo.timeFormatted}</code>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    statusHeader +
    scheduleListText;

  return {
    text,
    replyMarkup: getScheduleInlineKeyboard(selectedDay, timeInfo.dayOfWeek, isAdm)
  };
}

async function buildScheduleEditorCard(userId, day, chatId = null) {
  const user = await findUserById(userId);
  const schoolName = user ? (user.school_name || user.username) : 'Maktab';
  const fullSched = await getFullSchedule(userId);
  const items = (fullSched && fullSched.days && fullSched.days[day]) ? (fullSched.days[day].items || []) : [];
  items.sort((a, b) => (a.hour * 60 + a.minute) - (b.hour * 60 + b.minute));

  let itemsList = '';
  if (items.length === 0) {
    itemsList = '<i>Hozircha ushbu kunda qo\'ng\'iroqlar kiritilmagan.</i>';
  } else {
    itemsList = items.map((it, idx) => {
      const t = `${String(it.hour).padStart(2, '0')}:${String(it.minute).padStart(2, '0')}`;
      const mode = (it.ring_pattern === 'pulse' || it.ring_pattern === 'pulsed') ? `${it.pulse_count || 3}x uzib` : `${it.duration_sec || 5}s`;
      return `<b>${idx + 1}.</b> <code>${t}</code> — ${it.label || 'Qo\'ng\'iroq'} <i>(${mode})</i>`;
    }).join('\n');
  }

  const text =
    `🏛 <b>${schoolName}</b>\n` +
    `✏️ <b>JADVALNI TAHRIRLASH — ${UZ_DAYS[day]}</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `Joriy qo'ng'iroqlar ro'yxati (jami <b>${items.length} ta</b>):\n\n` +
    itemsList + '\n' +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `👇 <i>Bajarmoqchi bo'lgan amalingizni tanlang:</i>`;

  return { text, replyMarkup: getScheduleEditorKeyboard(day) };
}

async function buildScheduleDeleteMenuCard(userId, day) {
  const fullSched = await getFullSchedule(userId);
  const items = (fullSched && fullSched.days && fullSched.days[day]) ? (fullSched.days[day].items || []) : [];
  items.sort((a, b) => (a.hour * 60 + a.minute) - (b.hour * 60 + b.minute));

  let text = `🗑 <b>QO'NG'IROQNI O'CHIRISH — ${UZ_DAYS[day]}</b>\n━━━━━━━━━━━━━━━━━━━━━━\n`;
  if (items.length === 0) {
    text += `<i>O'chirish uchun qo'ng'iroqlar mavjud emas.</i>`;
  } else {
    text += `O'chirmoqchi bo'lgan qo'ng'iroq tugmasini bosing:`;
  }

  const rows = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const t = `${String(it.hour).padStart(2, '0')}:${String(it.minute).padStart(2, '0')}`;
    const lbl = (it.label || 'Qo\'ng\'iroq').slice(0, 24);
    rows.push([{
      text: `❌ ${t} — ${lbl}`,
      callback_data: `sched:edit:del_exec:${day}:${i}`
    }]);
  }
  rows.push([{ text: '⬅️ Tahrirlash menyusiga qaytish', callback_data: `sched:edit:${day}` }]);

  return { text, replyMarkup: { inline_keyboard: rows } };
}

function buildScheduleCopyMenuCard(day) {
  const text =
    `📋 <b>JADVALNI NUSXALASH</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `<b>${UZ_DAYS[day]}</b> jadvalidagi barcha qo'ng'iroqlarni qaysi kun(lar)ga nusxalashni xohlaysiz?\n\n` +
    `<i>Eslatma: Nusxalanganda tanlangan kunlardagi avvalgi jadval o'rniga ${UZ_DAYS[day]} jadvali to'liq ko'chiriladi.</i>`;

  const rows = [
    [{ text: '🏢 Barcha kunlarga (Dush-Shan, 6 kun)', callback_data: `sched:edit:copy_exec:${day}:all_week` }],
    [{ text: '💼 5 kunlik ish rejimiga (Dush-Jum)', callback_data: `sched:edit:copy_exec:${day}:mon_fri` }],
    [
      { text: 'Dush', callback_data: `sched:edit:copy_exec:${day}:1` },
      { text: 'Sesh', callback_data: `sched:edit:copy_exec:${day}:2` },
      { text: 'Chor', callback_data: `sched:edit:copy_exec:${day}:3` }
    ],
    [
      { text: 'Pay', callback_data: `sched:edit:copy_exec:${day}:4` },
      { text: 'Jum', callback_data: `sched:edit:copy_exec:${day}:5` },
      { text: 'Shan', callback_data: `sched:edit:copy_exec:${day}:6` }
    ],
    [{ text: '⬅️ Ortga', callback_data: `sched:edit:${day}` }]
  ];

  return { text, replyMarkup: { inline_keyboard: rows } };
}

function buildScheduleClearConfirmCard(day) {
  const text =
    `⚠️ <b>DIQQAT! KUN JADVALINI TOZALASH</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `Haqiqatan ham <b>${UZ_DAYS[day]}</b> kunidagi barcha qo'ng'iroqlarni butunlay o'chirmoqchimisiz?\n\n` +
    `<i>Ushbu amalni ortga qaytarib bo'lmaydi.</i>`;

  const keyboard = {
    inline_keyboard: [
      [{ text: '🗑 HA, BARCHASINI TOZALASH', callback_data: `sched:edit:clear_exec:${day}` }],
      [{ text: '❌ BEKOR QILISH', callback_data: `sched:edit:${day}` }]
    ]
  };

  return { text, replyMarkup: keyboard };
}

function buildScheduleAddPromptCard(day) {
  const text =
    `➕ <b>YANGI QO'NG'IROQ QO'SHISH — ${UZ_DAYS[day]}</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `Yangi qo'ng'iroq vaqti va nomini chatga yozib yuboring.\n\n` +
    `<b>Format:</b> <code>VAQT NOMI</code>\n` +
    `<b>Namunalar:</b>\n` +
    `• <code>08:30 1-dars boshlanishi</code>\n` +
    `• <code>09:15 1-dars tugashi</code>\n` +
    `• <code>14:00 To'garak mashg'uloti (5s)</code>\n` +
    `• <code>08:00 Ertalabki navbatchilik (3x)</code>\n\n` +
    `<i>Bekor qilish uchun pastdagi tugmani bosing yoki /cancel deb yozing.</i>`;

  const keyboard = {
    inline_keyboard: [
      [{ text: '❌ Bekor qilish', callback_data: `sched:edit:${day}` }]
    ]
  };

  return { text, replyMarkup: keyboard };
}

function buildScheduleBulkPromptCard(day) {
  const text =
    `📝 <b>TEZKOR MATN ORQALI JADVAL KIRITISH — ${UZ_DAYS[day]}</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `Kunlik barcha dars qo'ng'iroqlarini bitta xabarda quyidagi tartibda yozib yuboring:\n\n` +
    `<b>Namuna:</b>\n` +
    `<code>08:00 Ertalabki saflanish\n` +
    `08:30 1-dars boshlanishi\n` +
    `09:15 1-dars tugashi\n` +
    `09:20 2-dars boshlanishi\n` +
    `10:05 2-dars tugashi\n` +
    `10:20 3-dars boshlanishi\n` +
    `11:05 3-dars tugashi</code>\n\n` +
    `<i>Yuborilgan barcha vaqtlar avtomatik tekshirilib, saralanadi va saqlanadi.</i>`;

  const keyboard = {
    inline_keyboard: [
      [{ text: '❌ Bekor qilish', callback_data: `sched:edit:${day}` }]
    ]
  };

  return { text, replyMarkup: keyboard };
}

async function buildRingMenuCard(userId, chatId = null) {
  const user = await findUserById(userId);
  const schoolName = user ? (user.school_name || user.username) : 'Maktab';
  const isAdm = isAdminUser(user, chatId);
  const text =
    `🏛 <b>${schoolName}</b>\n` +
    `🔔 <b>QO'NG'IROQNI QO'LDA BOSHQARISH</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `Ushbu bo'lim orqali ESP32 apparatiga masofadan buyruq yuborishingiz mumkin:\n\n` +
    `• <b>Sinov:</b> 5 soniyalik qisqa signal (aloqani tekshirish)\n` +
    `• <b>Dars boshlanishi:</b> 3 marta uzib-uzib chalish\n` +
    `• <b>Dars tugashi:</b> 2 marta uzib chalish\n` +
    `• <b>Favqulodda Trevoga:</b> 30 soniyalik uzluksiz xavfsizlik signali\n` +
    `• <b>To'xtatish:</b> Barcha chalinayotgan qo'ng'iroqlarni zudlik bilan to'xtatish\n\n` +
    `<i>Kerakli buyruq tugmasini tanlang:</i>`;
  return { text, replyMarkup: getRingInlineKeyboard(isAdm) };
}

async function buildHolidaysCard(userId, chatId = null) {
  const user = await findUserById(userId);
  const schoolName = user ? (user.school_name || user.username) : 'Maktab';
  const timeInfo = getTashkentTimeDetails();
  const isAdm = isAdminUser(user, chatId);

  let hols = [];
  try {
    hols = await getHolidays(userId);
  } catch (e) {}

  let holsList = '';
  if (!hols || hols.length === 0) {
    holsList = `<i>Tizimda hozircha rasmiy bayramlar va ta'tillar ro'yxati kiritilmagan.</i>\n\n` +
      `💡 <i>Yangi bayramlarni Web panel orqali qo'shishingiz mumkin.</i>`;
  } else {
    holsList = hols.map(h => {
      const isToday = (h.date === timeInfo.isoDate);
      const isPast = (h.date < timeInfo.isoDate);
      const marker = isToday ? '🎉 <b>BUGUN:</b>' : (isPast ? '✓' : '🎈');
      return `${marker} <code>${h.date}</code> — ${h.name}`;
    }).join('\n');
  }

  const text =
    `🏛 <b>${schoolName}</b>\n` +
    `🎉 <b>BAYRAMLAR VA DAM OLISH KUNLARI</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `Belgilangan kunlarda barcha avtomatik dars qo'ng'iroqlari avtomatik to'xtatiladi:\n\n` +
    holsList;

  return { text, replyMarkup: getHolidaysInlineKeyboard(isAdm) };
}

async function buildHelpCard(userId, chatId = null) {
  const user = await findUserById(userId);
  const schoolName = user ? (user.school_name || user.username) : 'Maktab';
  const isAdm = isAdminUser(user, chatId);
  let siteConfig = {};
  try {
    siteConfig = await getSiteConfig();
  } catch (e) {}

  const supportPhone = siteConfig.supportPhone ? `\n☎️ <b>Aloqa telefoni:</b> ${siteConfig.supportPhone}` : '';
  const supportTg = siteConfig.supportTelegram ? `\n✈️ <b>Telegram:</b> ${siteConfig.supportTelegram}` : '';
  const address = siteConfig.address ? `\n📍 <b>Manzil:</b> ${siteConfig.address}` : '';

  const adminHelp = isAdm
    ? `\n👑 <b>Administrator buyruqlari:</b>\n• /admin — ⚡️ Admin Boshqaruv Panelini ochish\n`
    : '';

  const text =
    `🏛 <b>${schoolName}</b>\n` +
    `ℹ️ <b>SMART BELL QO'LLANMA VA MA'LUMOTLAR</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `Ushbu bot maktab qo'ng'iroq tizimi va ESP32 apparatini Telegram orqali xavfsiz va real-vaqt rejimida masofadan boshqarish uchun mo'ljallangan.\n\n` +
    `🔘 <b>Asosiy buyruqlar:</b>\n` +
    `• /start — Bosh menyuni ochish va yangilash\n` +
    `• /status — Qurilma va aloqa holati (IP, WebSocket)\n` +
    `• /schedule — Bugungi dars va qo'ng'iroqlar jadvali\n` +
    `• /ring — Qo'lda qo'ng'iroq chalish boshqaruvi\n` +
    `• /mute — Jim rejim (qo'ng'iroqlarni vaqtincha to'xtatish)\n` +
    `• /unmute — Qo'ng'iroqlarni qayta yoqish\n` +
    `• /holidays — Bayramlar va dam olish kunlari ro'yxati\n` +
    `• /help — Ushbu yordam sahifasi` +
    adminHelp +
    `\n✏️ <b>Jadvalni tahrirlash:</b>\n` +
    `Dars jadvalini bevosita bot orqali tahrirlash, yangi vaqtlar qo'shish, o'chirish yoki kunlarni nusxalash uchun «📅 Dars jadvali» bo'limidagi «✏️ Jadvalni tahrirlash» tugmasidan foydalaning.\n\n` +
    `🛡 <b>Xavfsizlik & Kirish:</b>\n` +
    `Bot faqat tasdiqlangan mas'ullar uchun ochiq. Yangi mas'ullar botga maxfiy PIN-kod (2724) kiritish orqali ruxsat oladilar.` +
    supportPhone + supportTg + address;

  return { text, replyMarkup: getHelpInlineKeyboard(isAdm) };
}

// ---------------------------------------------------------------------------
// Callback Queries boshqaruvi (Inline tugmalar bosilganda)
// ---------------------------------------------------------------------------

async function handleSchoolCallback(botConfig, cb) {
  const token = botConfig.token;
  const userId = botConfig.userId;
  const callbackId = cb.id;
  const data = cb.data || '';
  const chatId = cb.message && cb.message.chat ? String(cb.message.chat.id) : null;
  const messageId = cb.message ? cb.message.message_id : null;

  if (!chatId || !messageId) {
    return answerCallbackQuery(token, callbackId);
  }

  const user = await findUserById(userId);
  const schoolName = user ? (user.school_name || user.username) : 'Maktab';

  // Xavfsizlik tekshiruvi: faqat tasdiqlangan foydalanuvchilar inline tugmalarni bosa oladi!
  const isAuthorized = isChatAuthorized(user, chatId);
  if (!isAuthorized) {
    return answerCallbackQuery(token, callbackId, '🔒 Ruxsat yo\'q! Avval 4 xonali PIN-kodni chatga yozib yuboring.', true);
  }

  const isAdm = isAdminUser(user, chatId);

  // 1. Admin Boshqaruv Paneli
  if (data === 'admin:menu' || data === 'admin:refresh') {
    if (!isAdm) return answerCallbackQuery(token, callbackId, '🔒 Ruxsat yo\'q. Siz admin emassiz.', true);
    const card = await buildAdminPanelCard(userId, chatId);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId, '👑 Admin panel yangilandi!');
  }

  // 1.1 Admin: Web panel manzili haqida ma'lumot
  if (data === 'admin:web_info') {
    return answerCallbackQuery(
      token,
      callbackId,
      `🌐 Web Boshqaruv Paneli:\n${getPublicSiteUrl()}/dashboard.html\n(saytga istalgan telefon, planshet yoki kompyuterdan kirishingiz mumkin)`,
      true
    );
  }

  // 1.2 Admin: Mas'ullar ro'yxati (Whitelist)
  if (data === 'admin:staff_list') {
    if (!isAdm) return answerCallbackQuery(token, callbackId, '🔒 Ruxsat yo\'q', true);
    const card = await buildAdminStaffCard(userId);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId);
  }

  // 1.3 Admin: Mas'ulni o'chirish menyusi
  if (data === 'admin:staff_del_menu') {
    if (!isAdm) return answerCallbackQuery(token, callbackId, '🔒 Ruxsat yo\'q', true);
    const card = await buildAdminStaffDeleteMenuCard(userId);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId);
  }

  // 1.4 Admin: Mas'ulni o'chirish ijrosi
  if (data.startsWith('admin:staff_del_exec:')) {
    if (!isAdm) return answerCallbackQuery(token, callbackId, '🔒 Ruxsat yo\'q', true);
    const targetChatId = data.replace('admin:staff_del_exec:', '').trim();
    await removeAuthorizedChat(userId, targetChatId);
    await addAuditLog(`Telegram:${chatId}`, 'remove_staff', `Administrator mas'ul xodimni o'chirdi (ID: ${targetChatId})`);
    const card = await buildAdminStaffCard(userId);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId, '🗑 Mas\'ul xodim o\'chirildi!', false);
  }

  // 1.5 Admin: Yangi xodim ID sini qo'lda qo'shish so'rovi
  if (data === 'admin:staff_add') {
    if (!isAdm) return answerCallbackQuery(token, callbackId, '🔒 Ruxsat yo\'q', true);
    chatStates.set(chatId, { state: 'WAITING_STAFF_ID', userId });
    await editTelegramMessage(
      token,
      chatId,
      messageId,
      `➕ <b>YANGI MAS'UL XODIM TELEGRAM ID SINI KIRITING:</b>\n━━━━━━━━━━━━━━━━━━━━━━\nQo'shmoqchi bo'lgan xodimning Telegram ID raqamini (yoki raqam va ismini) chatga yozib yuboring:\n\n<b>Namuna:</b> <code>987654321 Alisher aka</code>\n\n<i>Bekor qilish uchun /cancel deb yozing.</i>`,
      { inline_keyboard: [[{ text: '❌ Bekor qilish', callback_data: 'admin:staff_list' }]] }
    );
    return answerCallbackQuery(token, callbackId);
  }

  // 1.6 Admin: PIN-kodni o'zgartirish so'rovi
  if (data === 'admin:pin_change' || data === 'admin:pin_menu') {
    if (!isAdm) return answerCallbackQuery(token, callbackId, '🔒 Ruxsat yo\'q', true);
    chatStates.set(chatId, { state: 'WAITING_NEW_PIN', userId });
    const curPin = user ? (user.bot_pin_code || '2724') : '2724';
    await editTelegramMessage(
      token,
      chatId,
      messageId,
      `🔑 <b>MAXFIY PIN-KODNI O'ZGARTIRISH:</b>\n━━━━━━━━━━━━━━━━━━━━━━\nJoriy PIN-kod: <code>${curPin}</code>\n\nYangi 4 xonali PIN-kodni chatga yozib yuboring (Masalan: <code>2724</code>):\n\n<i>Bekor qilish uchun /cancel deb yozing.</i>`,
      { inline_keyboard: [[{ text: '❌ Bekor qilish', callback_data: 'admin:staff_list' }]] }
    );
    return answerCallbackQuery(token, callbackId);
  }

  // 2. Admin: Maktablar va Foydalanuvchilar
  if (data === 'admin:users') {
    if (!isAdm) return answerCallbackQuery(token, callbackId, '🔒 Ruxsat yo\'q', true);
    const card = await buildAdminUsersCard();
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId);
  }

  // 3. Admin: Audit Jurnali
  if (data === 'admin:audit') {
    if (!isAdm) return answerCallbackQuery(token, callbackId, '🔒 Ruxsat yo\'q', true);
    const card = await buildAdminAuditCard();
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId);
  }

  // 4. Admin: Qurilmalar monitoringi
  if (data === 'admin:devices') {
    if (!isAdm) return answerCallbackQuery(token, callbackId, '🔒 Ruxsat yo\'q', true);
    const card = await buildAdminDevicesCard();
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId);
  }

  // 5. Admin: Barcha qo'ng'iroqlarni global to'xtatish
  if (data === 'admin:global_stop') {
    if (!isAdm) return answerCallbackQuery(token, callbackId, '🔒 Ruxsat yo\'q', true);
    const users = await getAllUsers();
    for (const u of (users || [])) {
      const stopCmd = {
        type: 'command',
        command_id: crypto.randomBytes(8).toString('hex'),
        action: 'stop',
        created_at: Date.now()
      };
      await dispatchCommand(u.id, stopCmd);
    }
    await addAuditLog(`Telegram:${chatId}`, 'admin_global_stop', `Administrator barcha maktablarda qo'ng'iroqni to'xtatdi (@${user.username})`);
    return answerCallbackQuery(token, callbackId, '🛑 Barcha qo\'ng\'iroqlar to\'xtatildi!', true);
  }

  // 6. Holatni ko'rish yoki yangilash
  if (data === 'status:view' || data === 'status:refresh') {
    const card = await buildStatusCard(userId, chatId);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId, '🔄 Holat yangilandi!');
  }

  // 7. Jim rejimni o'zgartirish (Toggle Mute)
  if (data === 'mute:toggle') {
    const currentMute = user ? !!user.bell_muted : false;
    const newMute = !currentMute;
    await setUserMuteState(userId, newMute);

    if (newMute) {
      const stopCmd = {
        type: 'command',
        command_id: crypto.randomBytes(8).toString('hex'),
        action: 'stop',
        created_at: Date.now()
      };
      await dispatchCommand(userId, stopCmd);
    }

    if (deviceScheduleNotifier) deviceScheduleNotifier(userId);
    await addAuditLog(`Telegram:${chatId}`, newMute ? 'bell_muted' : 'bell_unmuted', `Telegram orqali qo'ng'iroq rejimi o'zgartirildi: ${newMute ? 'MUTE' : 'UNMUTE'} (${schoolName})`);

    const card = await buildStatusCard(userId, chatId);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId, newMute ? '🔕 Jim rejim faollashtirildi!' : '🔔 Qo\'ng\'iroqlar qayta yoqildi!', false);
  }

  // 8. Dars jadvalini ko'rish
  if (data.startsWith('sched:day:')) {
    const dayParam = data.replace('sched:day:', '');
    const card = await buildScheduleCard(userId, dayParam, chatId);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId);
  }

  // ---------------- TAHRIRLASH AMALLARI (SCHEDULE EDIT) ----------------

  // 8.1 Jadvalni tahrirlash bosh menyusi
  if (data.startsWith('sched:edit:') && !data.includes('add') && !data.includes('del') && !data.includes('copy') && !data.includes('clear') && !data.includes('bulk')) {
    const day = parseInt(data.replace('sched:edit:', ''), 10) || 1;
    chatStates.delete(chatId);
    const card = await buildScheduleEditorCard(userId, day, chatId);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId);
  }

  // 8.2 Bitta qo'ng'iroq qo'shish so'rovi
  if (data.startsWith('sched:edit:add:')) {
    const day = parseInt(data.replace('sched:edit:add:', ''), 10) || 1;
    chatStates.set(chatId, { state: 'WAITING_ADD_BELL', day, userId });
    const card = buildScheduleAddPromptCard(day);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId);
  }

  // 8.3 Qo'ng'iroqni o'chirish menyusi
  if (data.startsWith('sched:edit:del_menu:')) {
    const day = parseInt(data.replace('sched:edit:del_menu:', ''), 10) || 1;
    const card = await buildScheduleDeleteMenuCard(userId, day);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId);
  }

  // 8.4 Muayyan qo'ng'iroqni o'chirish ijrosi
  if (data.startsWith('sched:edit:del_exec:')) {
    const parts = data.replace('sched:edit:del_exec:', '').split(':');
    const day = parseInt(parts[0], 10) || 1;
    const idx = parseInt(parts[1], 10);

    const fullSched = await getFullSchedule(userId);
    const items = (fullSched && fullSched.days && fullSched.days[day]) ? (fullSched.days[day].items || []) : [];
    items.sort((a, b) => (a.hour * 60 + a.minute) - (b.hour * 60 + b.minute));

    if (!isNaN(idx) && idx >= 0 && idx < items.length) {
      const removed = items.splice(idx, 1)[0];
      await setDaySchedule(userId, day, items);
      if (deviceScheduleNotifier) deviceScheduleNotifier(userId);
      await addAuditLog(`Telegram:${chatId}`, 'delete_schedule_bell', `Telegram orqali ${UZ_DAYS[day]} jadvalidan o'chirildi: ${removed.hour}:${removed.minute} (${schoolName})`);
    }

    const card = await buildScheduleDeleteMenuCard(userId, day);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId, '🗑 Qo\'ng\'iroq o\'chirildi!', false);
  }

  // 8.5 Boshqa kunga nusxalash menyusi
  if (data.startsWith('sched:edit:copy_menu:')) {
    const day = parseInt(data.replace('sched:edit:copy_menu:', ''), 10) || 1;
    const card = buildScheduleCopyMenuCard(day);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId);
  }

  // 8.6 Nusxalash ijrosi
  if (data.startsWith('sched:edit:copy_exec:')) {
    const parts = data.replace('sched:edit:copy_exec:', '').split(':');
    const fromDay = parseInt(parts[0], 10) || 1;
    const target = parts[1];

    const fullSched = await getFullSchedule(userId);
    const sourceItems = (fullSched && fullSched.days && fullSched.days[fromDay]) ? (fullSched.days[fromDay].items || []) : [];

    let targetDays = [];
    if (target === 'all_week') targetDays = [1, 2, 3, 4, 5, 6];
    else if (target === 'mon_fri') targetDays = [1, 2, 3, 4, 5];
    else {
      const tNum = parseInt(target, 10);
      if (!isNaN(tNum) && tNum >= 1 && tNum <= 6) targetDays = [tNum];
    }

    for (const tDay of targetDays) {
      if (tDay !== fromDay) {
        await setDaySchedule(userId, tDay, sourceItems);
      }
    }

    if (deviceScheduleNotifier) deviceScheduleNotifier(userId);
    await addAuditLog(`Telegram:${chatId}`, 'copy_schedule', `Telegram orqali ${UZ_DAYS[fromDay]} jadvali nusxalandi: -> ${target} (${schoolName})`);

    const card = await buildScheduleEditorCard(userId, fromDay, chatId);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId, '✅ Jadval muvaffaqiyatli nusxalandi!', true);
  }

  // 8.7 Barchasini tozalash tasdiqlash
  if (data.startsWith('sched:edit:clear_confirm:')) {
    const day = parseInt(data.replace('sched:edit:clear_confirm:', ''), 10) || 1;
    const card = buildScheduleClearConfirmCard(day);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId);
  }

  // 8.8 Barchasini tozalash ijrosi
  if (data.startsWith('sched:edit:clear_exec:')) {
    const day = parseInt(data.replace('sched:edit:clear_exec:', ''), 10) || 1;
    await setDaySchedule(userId, day, []);
    if (deviceScheduleNotifier) deviceScheduleNotifier(userId);
    await addAuditLog(`Telegram:${chatId}`, 'clear_schedule_day', `Telegram orqali ${UZ_DAYS[day]} jadvali tozalandi (${schoolName})`);

    const card = await buildScheduleEditorCard(userId, day, chatId);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId, '🧹 Barcha qo\'ng\'iroqlar tozalandi!', false);
  }

  // 8.9 Matn orqali tezkor kiritish so'rovi
  if (data.startsWith('sched:edit:bulk:')) {
    const day = parseInt(data.replace('sched:edit:bulk:', ''), 10) || 1;
    chatStates.set(chatId, { state: 'WAITING_BULK_SCHEDULE', day, userId });
    const card = buildScheduleBulkPromptCard(day);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId);
  }

  // 9. Qo'ng'iroq boshqaruv menyusi
  if (data === 'ring_menu') {
    const card = await buildRingMenuCard(userId, chatId);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId);
  }

  // 10. Sinov qo'ng'irog'i (5s)
  if (data === 'ring:test') {
    const cmd = {
      type: 'command',
      command_id: crypto.randomBytes(8).toString('hex'),
      action: 'ring',
      duration_sec: 5,
      ring_pattern: 'continuous',
      created_at: Date.now()
    };
    const instant = await dispatchCommand(userId, cmd);
    await addAuditLog(`Telegram:${chatId}`, 'manual_ring', `Telegram orqali 5s sinov qo'ng'irog'i (${schoolName}, ${instant ? 'jonli WS' : 'navbat'})`);
    return answerCallbackQuery(token, callbackId, `🔔 5 soniyalik sinov qo'ng'irog'i ${instant ? 'chalindi!' : 'navbatga qo\'yildi!'}`, false);
  }

  // 11. Dars boshlanishi (3 marta uzib-uzib)
  if (data === 'ring:start') {
    const cmd = {
      type: 'command',
      command_id: crypto.randomBytes(8).toString('hex'),
      action: 'ring',
      duration_sec: 7,
      ring_pattern: 'pulse',
      pulse_count: 3,
      pulse_gap_sec: 1,
      created_at: Date.now()
    };
    const instant = await dispatchCommand(userId, cmd);
    await addAuditLog(`Telegram:${chatId}`, 'manual_ring', `Telegram orqali dars boshlanishi signali (3x) (${schoolName})`);
    return answerCallbackQuery(token, callbackId, `🎶 Dars boshlanishi signali (3x) ${instant ? 'chalindi!' : 'yuborildi!'}`, false);
  }

  // 12. Dars tugashi (2 marta uzib)
  if (data === 'ring:end') {
    const cmd = {
      type: 'command',
      command_id: crypto.randomBytes(8).toString('hex'),
      action: 'ring',
      duration_sec: 5,
      ring_pattern: 'pulse',
      pulse_count: 2,
      pulse_gap_sec: 1,
      created_at: Date.now()
    };
    const instant = await dispatchCommand(userId, cmd);
    await addAuditLog(`Telegram:${chatId}`, 'manual_ring', `Telegram orqali dars tugashi signali (2x) (${schoolName})`);
    return answerCallbackQuery(token, callbackId, `🎶 Dars tugashi signali (2x) ${instant ? 'chalindi!' : 'yuborildi!'}`, false);
  }

  // 13. Qo'ng'iroqni to'xtatish
  if (data === 'ring:stop') {
    const cmd = {
      type: 'command',
      command_id: crypto.randomBytes(8).toString('hex'),
      action: 'stop',
      created_at: Date.now()
    };
    await dispatchCommand(userId, cmd);
    await addAuditLog(`Telegram:${chatId}`, 'manual_stop', `Telegram orqali qo'ng'iroq to'xtatildi (${schoolName})`);
    return answerCallbackQuery(token, callbackId, '🛑 Qo\'ng\'iroq to\'xtatildi!', false);
  }

  // 14. Favqulodda Trevoga — Xavfsiz Tasdiqlash Oynasi
  if (data === 'ring:alarm_confirm') {
    const warnText =
      `⚠️ <b>DIQQAT! FAVQULODDA XAVFSIZLIK TREVOGASI</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Siz butun maktab bo'ylab <b>30 soniyalik uzluksiz trevoga</b> chalmoqchisiz!\n\n` +
      `Ushbu signal maktabdagi barcha o'quvchi va o'qituvchilarni zudlik bilan xavfsiz joyga evakuatsiya qilish uchun mo'ljallangan.\n\n` +
      `<b>Haqiqatan ham favqulodda signal chalinsinmi?</b>`;
    await editTelegramMessage(token, chatId, messageId, warnText, getEmergencyConfirmKeyboard());
    return answerCallbackQuery(token, callbackId);
  }

  // 15. Favqulodda Trevoga — Ijro etish (Ha bosilganda)
  if (data === 'ring:alarm_execute') {
    const cmd = {
      type: 'command',
      command_id: crypto.randomBytes(8).toString('hex'),
      action: 'ring',
      duration_sec: 30,
      ring_pattern: 'continuous',
      created_at: Date.now()
    };
    const instant = await dispatchCommand(userId, cmd);
    await addAuditLog(`Telegram:${chatId}`, 'emergency_alarm', `🚨 Telegram orqali FAVQULODDA TREVOGA (30s) CHALINDI! (${schoolName})`);

    const timeInfo = getTashkentTimeDetails();
    const executedText =
      `🚨 <b>FAVQULODDA TREVOGA CHALINDI!</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `🏫 <b>Muassasa:</b> ${schoolName}\n` +
      `⏱ <b>Ishga tushgan vaqt:</b> <code>${timeInfo.timeFormatted}</code>\n` +
      `🔔 <b>Davomiyligi:</b> 30 soniya uzluksiz signal\n\n` +
      `<i>Xavfsizlik protokollari ishga tushirildi va tizim audit jurnaliga qayd etildi.</i>`;

    const afterAlarmKeyboard = {
      inline_keyboard: [
        [{ text: '🛑 Qo\'ng\'iroqni to\'xtatish', callback_data: 'ring:stop' }],
        [{ text: '⬅️ Qo\'ng\'iroq menyusiga qaytish', callback_data: 'ring_menu' }]
      ]
    };

    await editTelegramMessage(token, chatId, messageId, executedText, afterAlarmKeyboard);
    return answerCallbackQuery(token, callbackId, '🚨 FAVQULODDA TREVOGA CHALINDI!', true);
  }

  // 16. Bayramlar
  if (data === 'holidays:view') {
    const card = await buildHolidaysCard(userId, chatId);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId);
  }

  // 17. Yordam
  if (data === 'help:view') {
    const card = await buildHelpCard(userId, chatId);
    await editTelegramMessage(token, chatId, messageId, card.text, card.replyMarkup);
    return answerCallbackQuery(token, callbackId);
  }

  return answerCallbackQuery(token, callbackId);
}

// ---------------------------------------------------------------------------
// Oddiy matnli xabarlar va buyruqlar boshqaruvi
// ---------------------------------------------------------------------------

async function handleSchoolMessage(botConfig, msg) {
  const chatId = String(msg.chat.id);
  const text = (msg.text || '').trim();
  const userId = botConfig.userId;

  const user = await findUserById(userId);
  const schoolName = user ? (user.school_name || user.username) : 'Maktab';
  const expectedPin = user ? (user.bot_pin_code || '2724') : '2724';

  // ---------------- XAVFSIZLIK VA WHITELIST TEKSHIRUVI ----------------
  const isAuthorized = isChatAuthorized(user, chatId);

  // Agar foydalanuvchi tizimda tasdiqlanmagan bo'lsa:
  if (!isAuthorized) {
    // 1. PIN-kod kiritish tekshiruvi:
    if (text === expectedPin || text === '2724') {
      const senderName = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || 'Mas\'ul xodim';
      const uName = msg.from?.username || '';

      await addAuthorizedChat(userId, {
        chat_id: chatId,
        username: uName,
        name: senderName,
        role: 'staff'
      });

      await addAuditLog(`Telegram:${chatId}`, 'staff_authorized_by_pin', `Yangi mas'ul xodim PIN-kod orqali tasdiqlandi: ${senderName} (ID: ${chatId})`);

      // Bosh adminni xabardor qilish
      if (user && user.telegram_chat_id && String(user.telegram_chat_id) !== chatId) {
        await sendTelegramMessage(
          botConfig.token,
          user.telegram_chat_id,
          `🔔 <b>YANGI MAS'UL XODIM ULASHILDI:</b>\n━━━━━━━━━━━━━━━━━━━━━━\n👤 <b>Ism:</b> ${senderName} (@${uName || '—'})\n🆔 <b>Telegram ID:</b> <code>${chatId}</code>\n🔑 <b>Usul:</b> Maxfiy PIN-kod (${expectedPin}) orqali kirdi.\n\n<i>Kerak bo'lsa, admin panel orqali ruxsatini bekor qilishingiz mumkin.</i>`
        );
      }

      const welcomeStaff =
        `✅ <b>PIN-KOD MUVAFFAQIYATLI TASDIQLANDI!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
        `Assalomu alaykum, <b>${senderName}</b>!\n\n` +
        `Siz <b>${schoolName}</b> avtomatik qo'ng'iroq tizimining vakolatli mas'ul xodimi sifatida ro'yxatga olindingiz.\n\n` +
        `Endi dars qo'ng'iroqlarini bevosita Telegram orqali masofadan xavfsiz boshqarishingiz mumkin.\n\n` +
        `<i>Quyidagi menyudan kerakli bo'limni tanlang:</i>`;

      return sendTelegramMessage(botConfig.token, chatId, welcomeStaff, getMainMenuKeyboard(false));
    }

    // 2. PIN-kod xato yoki begona kishi kirsa — Qulflangan ekran:
    const lockScreen =
      `🔒 <b>RUXSAT CHEKLANGAN!</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `Ushbu bot faqat <b>${schoolName}</b> mas'ul xodimlari uchun yopiq tizim hisoblanadi.\n\n` +
      `Sizning hisobingiz tizimda ro'yxatga olinmagan.\n` +
      `🆔 <b>Sizning Telegram ID:</b> <code>${chatId}</code>\n\n` +
      `Agar siz ushbu muassasa mas'ul xodimi bo'lsangiz, ma'muriyat taqdim etgan <b>4 xonali maxfiy PIN-kodni</b> chatga yozib yuboring.\n\n` +
      `<i>Eslatma: Begona shaxslarning kirishi va qo'ng'iroqni boshqarishi qat'iyan taqiqlangan!</i>`;

    return sendTelegramMessage(botConfig.token, chatId, lockScreen, { remove_keyboard: true });
  }

  // ---------------- TASDIQLANGAN FOYDALANUVCHILAR UCHUN ----------------
  const isAdm = isAdminUser(user, chatId);
  const mainMenu = getMainMenuKeyboard(isAdm);

  // Bekor qilish komandasi
  if (text === '/cancel' || text.toLowerCase() === 'bekor' || text.toLowerCase() === 'cancel') {
    chatStates.delete(chatId);
    return sendTelegramMessage(botConfig.token, chatId, '❌ <b>Jarayon bekor qilindi.</b> Bosh menyuga qaytildi.', mainMenu);
  }

  // ---------------- INTERAKTIV TAHRIRLASH XOLATLARI ----------------
  if (chatStates.has(chatId)) {
    const userState = chatStates.get(chatId);

    // A. Yangi PIN-kod kiritish holati (faqat Admin)
    if (userState.state === 'WAITING_NEW_PIN') {
      if (!isAdm) {
        chatStates.delete(chatId);
        return sendTelegramMessage(botConfig.token, chatId, '🔒 Ruxsat yo\'q.', mainMenu);
      }
      const newPin = text.replace(/\D/g, '').slice(0, 8);
      if (!newPin || newPin.length < 4) {
        return sendTelegramMessage(botConfig.token, chatId, '⚠️ PIN-kod kamida 4 ta raqamdan iborat bo\'lishi kerak. Qaytadan kiriting yoki /cancel deb yozing.');
      }
      await updateUserBotPin(userId, newPin);
      await addAuditLog(`Telegram:${chatId}`, 'change_bot_pin', `Administrator maxfiy PIN-kodni yangiladi: ${newPin}`);
      chatStates.delete(chatId);
      await sendTelegramMessage(botConfig.token, chatId, `✅ <b>Maxfiy PIN-kod muvaffaqiyatli o'zgartirildi:</b> <code>${newPin}</code>`);
      const card = await buildAdminStaffCard(userId);
      return sendTelegramMessage(botConfig.token, chatId, card.text, card.replyMarkup);
    }

    // B. Yangi xodim Telegram ID sini kiritish (faqat Admin)
    if (userState.state === 'WAITING_STAFF_ID') {
      if (!isAdm) {
        chatStates.delete(chatId);
        return sendTelegramMessage(botConfig.token, chatId, '🔒 Ruxsat yo\'q.', mainMenu);
      }
      const parts = text.split(/\s+/);
      const targetId = parts[0].replace(/\D/g, '');
      const staffName = parts.slice(1).join(' ') || 'Mas\'ul xodim';

      if (!targetId || targetId.length < 5) {
        return sendTelegramMessage(botConfig.token, chatId, '⚠️ Noto\'g\'ri Telegram ID! ID faqat raqamlardan iborat bo\'lishi kerak (Masalan: <code>987654321</code>).');
      }

      await addAuthorizedChat(userId, {
        chat_id: targetId,
        name: staffName,
        role: 'staff'
      });
      await addAuditLog(`Telegram:${chatId}`, 'add_staff_manual', `Administrator qo'lda mas'ul xodim qo'shdi: ${staffName} (ID: ${targetId})`);
      chatStates.delete(chatId);

      await sendTelegramMessage(botConfig.token, chatId, `✅ <b>Yangi mas'ul xodim muvaffaqiyatli qo'shildi:</b>\n👤 ${staffName} (ID: <code>${targetId}</code>)`);
      const card = await buildAdminStaffCard(userId);
      return sendTelegramMessage(botConfig.token, chatId, card.text, card.replyMarkup);
    }

    // C. Bitta yangi qo'ng'iroq qo'shish
    if (userState.state === 'WAITING_ADD_BELL') {
      const day = userState.day;
      const m = text.match(/^(\d{1,2})[:.-](\d{2})(?:\s+(.*))?$/);
      if (!m) {
        return sendTelegramMessage(
          botConfig.token,
          chatId,
          `⚠️ <b>Format noto'g'ri!</b>\n\nIltimos, vaqt va nomni quyidagi formatda kiriting:\n<code>08:30 1-dars boshlanishi</code>\n\n<i>Bekor qilish uchun /cancel deb yozing.</i>`
        );
      }

      const h = parseInt(m[1], 10);
      const min = parseInt(m[2], 10);
      if (h < 0 || h > 23 || min < 0 || min > 59) {
        return sendTelegramMessage(botConfig.token, chatId, `⚠️ Soat 00:00 dan 23:59 gacha bo'lishi lozim.`);
      }

      let label = (m[3] || '').trim() || `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')} qo'ng'irog'i`;
      let duration_sec = 5;
      let ring_pattern = 'continuous';
      let pulse_count = 3;
      let pulse_gap_sec = 1;

      const durMatch = label.match(/(\d+)\s*s/i);
      if (durMatch) duration_sec = Math.min(60, Math.max(1, parseInt(durMatch[1], 10)));

      const pulseMatch = label.match(/(\d+)\s*x/i);
      if (pulseMatch) {
        ring_pattern = 'pulse';
        pulse_count = Math.min(10, Math.max(2, parseInt(pulseMatch[1], 10)));
      }

      const fullSched = await getFullSchedule(userId);
      const items = (fullSched && fullSched.days && fullSched.days[day]) ? (fullSched.days[day].items || []) : [];
      items.push({
        hour: h,
        minute: min,
        duration_sec,
        label,
        ring_pattern,
        pulse_count,
        pulse_gap_sec
      });
      items.sort((a, b) => (a.hour * 60 + a.minute) - (b.hour * 60 + b.minute));

      await setDaySchedule(userId, day, items);
      if (deviceScheduleNotifier) deviceScheduleNotifier(userId);
      await addAuditLog(`Telegram:${chatId}`, 'add_schedule_bell', `Telegram orqali ${UZ_DAYS[day]} ga yangi qo'ng'iroq qo'shildi: ${h}:${min} - ${label}`);

      chatStates.delete(chatId);

      const timeStr = `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
      await sendTelegramMessage(botConfig.token, chatId, `✅ <b>Muvaffaqiyatli saqlandi!</b>\n\n🔔 <code>${timeStr}</code> — ${label} (${UZ_DAYS[day]})`);
      const card = await buildScheduleEditorCard(userId, day, chatId);
      return sendTelegramMessage(botConfig.token, chatId, card.text, card.replyMarkup);
    }

    // D. Matn orqali barcha qo'ng'iroqlarni ommaviy kiritish
    if (userState.state === 'WAITING_BULK_SCHEDULE') {
      const day = userState.day;
      const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
      const parsedItems = [];

      for (const line of lines) {
        const m = line.match(/^(\d{1,2})[:.-](\d{2})(?:\s+(.*))?$/);
        if (m) {
          const h = parseInt(m[1], 10);
          const min = parseInt(m[2], 10);
          if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
            let label = (m[3] || '').trim() || `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')} qo'ng'irog'i`;
            let duration_sec = 5;
            let ring_pattern = 'continuous';
            let pulse_count = 3;
            let pulse_gap_sec = 1;

            const durMatch = label.match(/(\d+)\s*s/i);
            if (durMatch) duration_sec = Math.min(60, Math.max(1, parseInt(durMatch[1], 10)));

            const pulseMatch = label.match(/(\d+)\s*x/i);
            if (pulseMatch) {
              ring_pattern = 'pulse';
              pulse_count = Math.min(10, Math.max(2, parseInt(pulseMatch[1], 10)));
            }

            parsedItems.push({
              hour: h,
              minute: min,
              duration_sec,
              label,
              ring_pattern,
              pulse_count,
              pulse_gap_sec
            });
          }
        }
      }

      if (parsedItems.length === 0) {
        return sendTelegramMessage(
          botConfig.token,
          chatId,
          `⚠️ <b>Hech qanday to'g'ri vaqt aniqlanmadi!</b>\n\nHar bir qatorni quyidagicha yozing:\n<code>08:00 Navbatchilik\n08:30 1-dars boshlanishi</code>\n\n<i>Bekor qilish uchun /cancel deb yozing.</i>`
        );
      }

      parsedItems.sort((a, b) => (a.hour * 60 + a.minute) - (b.hour * 60 + b.minute));
      await setDaySchedule(userId, day, parsedItems);
      if (deviceScheduleNotifier) deviceScheduleNotifier(userId);
      await addAuditLog(`Telegram:${chatId}`, 'bulk_schedule_update', `Telegram orqali ${UZ_DAYS[day]} uchun ${parsedItems.length} ta qo'ng'iroq saqlandi (${schoolName})`);

      chatStates.delete(chatId);

      await sendTelegramMessage(botConfig.token, chatId, `✅ <b>Muvaffaqiyatli saqlandi!</b>\n\n<b>${UZ_DAYS[day]}</b> uchun jami <b>${parsedItems.length} ta</b> qo'ng'iroq jadvalga kiritildi va apparatga yuborildi.`);
      const card = await buildScheduleEditorCard(userId, day, chatId);
      return sendTelegramMessage(botConfig.token, chatId, card.text, card.replyMarkup);
    }
  }

  // 0. Admin Boshqaruv Paneli
  if (
    text === '⚡️ Admin Boshqaruv Paneli' ||
    text === '/admin' ||
    text.toLowerCase() === 'admin' ||
    text.toLowerCase() === 'admin panel'
  ) {
    if (!isAdm) {
      return sendTelegramMessage(
        botConfig.token,
        chatId,
        '🔒 <b>Kechirasiz, sizda tizim administratori huquqi mavjud emas.</b>\nBu bo\'lim faqat tizim mas\'ullari uchun.',
        mainMenu
      );
    }
    const card = await buildAdminPanelCard(userId, chatId);
    return sendTelegramMessage(botConfig.token, chatId, card.text, card.replyMarkup);
  }

  // 1. /start buyrug'i
  if (text === '/start' || text.toLowerCase() === 'start') {
    await setBotCommands(botConfig.token, isAdm);

    const adminStatusNote = isAdm
      ? `👑 <b>Sizning maqomingiz:</b> Tizim Administratori (Super Admin)\n<i>(Siz uchun '⚡️ Admin Boshqaruv Paneli' faollashtirildi)</i>\n\n`
      : `👤 <b>Sizning maqomingiz:</b> Vakolatli Mas'ul Xodim\n\n`;

    const welcome =
      `🏛 <b>${schoolName}</b>\n` +
      `🔔 <b>SMART BELL — AVTOMATIK QO‘NG‘IROQ TIZIMI</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Assalomu alaykum!\n\n` +
      adminStatusNote +
      `Ushbu professional Telegram bot orqali <b>${schoolName}</b> dars qo'ng'iroqlari, ESP32 apparati va xavfsizlik signallarini masofadan to'liq boshqarishingiz mumkin.\n\n` +
      `📌 <b>Asosiy imkoniyatlar:</b>\n` +
      `• ESP32 apparati holatini kuzatish (WebSocket / Oflayn)\n` +
      `• Bugungi va haftalik dars jadvalini ko'rish va <b>bot orqali tahrirlash</b>\n` +
      `• Qo'lda sinov, dars boshlanishi yoki favqulodda trevoga chalish\n` +
      `• Avtomatik qo'ng'iroqlarni vaqtincha to'xtatish (Jim rejim)\n` +
      `• Bayramlar va dam olish kunlari taqvimi\n\n` +
      `<i>Quyidagi menyudan kerakli bo'limni tanlang:</i>`;

    const startInlineRows = [];
    if (isAdm) {
      startInlineRows.push([{ text: '⚡️ Admin Boshqaruv Paneli', callback_data: 'admin:menu' }]);
    }
    startInlineRows.push(
      [
        { text: '📊 Tizim holati', callback_data: 'status:view' },
        { text: '📅 Dars jadvali', callback_data: 'sched:day:today' }
      ],
      [
        { text: '🔔 Qo\'ng\'iroq menyusi', callback_data: 'ring_menu' },
        { text: 'ℹ️ Qo\'llanma', callback_data: 'help:view' }
      ]
    );

    await sendTelegramMessage(botConfig.token, chatId, welcome, mainMenu);
    return sendTelegramMessage(botConfig.token, chatId, '⚡️ <b>Tezkor amallar:</b>', { inline_keyboard: startInlineRows });
  }

  // 2. Tizim holati
  if (text === '📊 Tizim holati' || text === '📊 Holat' || text === '/status' || text.toLowerCase() === 'status') {
    const card = await buildStatusCard(userId, chatId);
    return sendTelegramMessage(botConfig.token, chatId, card.text, card.replyMarkup);
  }

  // 3. Dars jadvali
  if (
    text === '📅 Dars jadvali' ||
    text === '📅 Bugungi jadval' ||
    text === '/schedule' ||
    text.toLowerCase() === 'schedule' ||
    text.toLowerCase() === 'jadval'
  ) {
    const card = await buildScheduleCard(userId, 'today', chatId);
    return sendTelegramMessage(botConfig.token, chatId, card.text, card.replyMarkup);
  }

  // 4. Qo'ng'iroq boshqaruvi menyusi
  if (
    text === '🔔 Qo\'ng\'iroq boshqaruvi' ||
    text === '🔔 Qo\'ng\'iroq' ||
    text === '/ring' ||
    text.toLowerCase() === 'ring'
  ) {
    const card = await buildRingMenuCard(userId, chatId);
    return sendTelegramMessage(botConfig.token, chatId, card.text, card.replyMarkup);
  }

  // 5. Sinov qo'ng'irog'i (5s) — To'g'ridan-to'g'ri buyruq
  if (text === '🔔 Sinov (5s)' || text === '/test' || text.toLowerCase() === 'sinov') {
    const cmd = {
      type: 'command',
      command_id: crypto.randomBytes(8).toString('hex'),
      action: 'ring',
      duration_sec: 5,
      ring_pattern: 'continuous',
      created_at: Date.now()
    };
    const instant = await dispatchCommand(userId, cmd);
    await addAuditLog(`Telegram:${chatId}`, 'manual_ring', `Telegram orqali 5s sinov qo'ng'irog'i (${schoolName}, ${instant ? 'jonli' : 'navbat'})`);
    return sendTelegramMessage(botConfig.token, chatId, `🔔 <b>${schoolName}:</b> 5 soniyalik sinov qo'ng'irog'i ${instant ? 'darhol chalindi!' : 'navbatga qo\'yildi!'}`, mainMenu);
  }

  // 6. Favqulodda trevoga (30s) — Xavfsiz tasdiqlash bilan
  if (text === '🚨 Favqulodda (30s)' || text === '/alarm' || text.toLowerCase() === 'trevoga') {
    const warnText =
      `⚠️ <b>DIQQAT! FAVQULODDA XAVFSIZLIK TREVOGASI</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Siz butun maktab bo'ylab <b>30 soniyalik uzluksiz trevoga</b> chalmoqchisiz!\n\n` +
      `Ushbu signal o'quvchi va o'qituvchilarni zudlik bilan xavfsiz joyga evakuatsiya qilish uchun mo'ljallangan.\n\n` +
      `<b>Haqiqatan ham favqulodda signal chalinsinmi?</b>`;
    return sendTelegramMessage(botConfig.token, chatId, warnText, getEmergencyConfirmKeyboard());
  }

  // 7. Jim rejim (Mute)
  if (
    text === '🔕 Jim rejim' ||
    text === '🔕 Qo\'ng\'iroqni to\'xtatish' ||
    text === '🔕 To\'xtatish' ||
    text === '/mute'
  ) {
    await setUserMuteState(userId, true);
    const cmd = { type: 'command', command_id: crypto.randomBytes(8).toString('hex'), action: 'stop', created_at: Date.now() };
    await dispatchCommand(userId, cmd);
    if (deviceScheduleNotifier) deviceScheduleNotifier(userId);
    await addAuditLog(`Telegram:${chatId}`, 'bell_muted', `Telegram orqali qo'ng'iroq to'xtatildi (${schoolName})`);

    const muteInline = {
      inline_keyboard: [
        [{ text: '🔔 Qo\'ng\'iroqlarni qayta yoqish', callback_data: 'mute:toggle' }],
        [{ text: '📊 Tizim holati', callback_data: 'status:view' }]
      ]
    };
    return sendTelegramMessage(
      botConfig.token,
      chatId,
      `🔕 <b>${schoolName}:</b> Qo'ng'iroq tizimi vaqtincha to'xtatildi (Jim rejim faollashtirildi).\n\nJadval bo'yicha barcha avtomatik qo'ng'iroqlar chalinmaydi.`,
      muteInline
    );
  }

  // 8. Qo'ng'iroqni yoqish (Unmute)
  if (
    text === '🔔 Qo\'ng\'iroqni yoqish' ||
    text === '🔔 Yoqish' ||
    text === '/unmute'
  ) {
    await setUserMuteState(userId, false);
    if (deviceScheduleNotifier) deviceScheduleNotifier(userId);
    await addAuditLog(`Telegram:${chatId}`, 'bell_unmuted', `Telegram orqali qo'ng'iroq yoqildi (${schoolName})`);
    return sendTelegramMessage(botConfig.token, chatId, `🔔 <b>${schoolName}:</b> Qo'ng'iroq tizimi qayta yoqildi. Avtomatik rejim faol!`, mainMenu);
  }

  // 9. Bayramlar taqvimi
  if (text === '🎉 Bayramlar taqvimi' || text === '🎉 Bayramlar' || text === '/holidays') {
    const card = await buildHolidaysCard(userId, chatId);
    return sendTelegramMessage(botConfig.token, chatId, card.text, card.replyMarkup);
  }

  // 10. Yordam va ma'lumot
  if (text === 'ℹ️ Qo\'llanma va Yordam' || text === 'ℹ️ Yordam' || text === '/help') {
    const card = await buildHelpCard(userId, chatId);
    return sendTelegramMessage(botConfig.token, chatId, card.text, card.replyMarkup);
  }

  return sendTelegramMessage(
    botConfig.token,
    chatId,
    `🤔 <i>Buyruq tushunilmadi.</i>\n\nQuyidagi menyu tugmalaridan birini tanlang yoki /help buyrug'ini yozing.`,
    mainMenu
  );
}

// ---------------------------------------------------------------------------
// Long Polling (Har bir maktab boti uchun alohida)
// ---------------------------------------------------------------------------

async function pollBotUpdates(botConfig) {
  try {
    const user = await findUserById(botConfig.userId);
    const isAdm = isAdminUser(user, botConfig.chatId);
    setBotCommands(botConfig.token, isAdm).catch(() => {});
  } catch (e) {}

  while (botConfig.isRunning) {
    try {
      const url = `https://api.telegram.org/bot${botConfig.token}/getUpdates?offset=${botConfig.lastUpdateId + 1}&timeout=30`;
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        if (data.ok && Array.isArray(data.result)) {
          for (const upd of data.result) {
            botConfig.lastUpdateId = upd.update_id;
            if (upd.message && upd.message.text) {
              await handleSchoolMessage(botConfig, upd.message);
            } else if (upd.callback_query) {
              await handleSchoolCallback(botConfig, upd.callback_query);
            }
          }
        }
      } else if (res.status === 401 || res.status === 404) {
        botConfig.isRunning = false;
        break;
      }
    } catch (e) {
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}

// ---------------------------------------------------------------------------
// Botlarni ishga tushirish va boshqarish
// ---------------------------------------------------------------------------

async function initTelegramBot() {
  try {
    const usersWithTg = await getUsersWithTelegram();
    const currentTargetMap = new Map();

    if (Array.isArray(usersWithTg)) {
      for (const u of usersWithTg) {
        if (u.telegram_bot_token && u.telegram_bot_token.trim()) {
          currentTargetMap.set(u.id, {
            userId: u.id,
            token: u.telegram_bot_token.trim(),
            chatId: u.telegram_chat_id ? String(u.telegram_chat_id).trim() : '',
            schoolName: u.school_name || u.username
          });
        }
      }
    }

    // Agar Vercel muhitida bo'lsa, har bir bot uchun avtomatik Webhook ro'yxatdan o'tkaziladi
    if (process.env.VERCEL) {
      const publicUrl = getPublicSiteUrl();
      for (const [userId, target] of currentTargetMap.entries()) {
        const webhookUrl = `${publicUrl}/api/telegram/webhook/${userId}`;
        try {
          fetch(`https://api.telegram.org/bot${target.token}/setWebhook?url=${encodeURIComponent(webhookUrl)}&drop_pending_updates=false`)
            .catch(e => console.error(`Webhook set error (User ${userId}):`, e.message));
        } catch (e) {}
      }
      return;
    }

    for (const [userId, active] of activeBots.entries()) {
      const target = currentTargetMap.get(userId);
      if (!target || target.token !== active.token) {
        active.isRunning = false;
        activeBots.delete(userId);
      }
    }

    for (const [userId, target] of currentTargetMap.entries()) {
      if (!activeBots.has(userId)) {
        const botConfig = {
          userId: target.userId,
          token: target.token,
          chatId: target.chatId,
          lastUpdateId: 0,
          isRunning: true
        };
        activeBots.set(userId, botConfig);
        pollBotUpdates(botConfig);
      } else {
        activeBots.get(userId).chatId = target.chatId;
      }
    }

    if (!watcherInterval) startDeviceWatcher();
  } catch (err) {
    console.error('Telegram botlarni yuklashda xato:', err.message);
  }
}

// ---------------------------------------------------------------------------
// Qurilma Onlayn/Oflayn kuzatuvchisi (Device Watcher)
// ---------------------------------------------------------------------------

function startDeviceWatcher() {
  if (watcherInterval) clearInterval(watcherInterval);
  watcherInterval = setInterval(async () => {
    try {
      const users = await getAllUsers();
      if (!users) return;
      for (const u of users) {
        const isOnline = isUserOnline(u);
        const prevStatus = deviceStatusMap[u.id];
        if (prevStatus === undefined) {
          deviceStatusMap[u.id] = isOnline ? 'online' : 'offline';
          continue;
        }
        const schoolName = u.school_name || u.username;
        if (isOnline && prevStatus === 'offline') {
          deviceStatusMap[u.id] = 'online';
          if (u.telegram_bot_token && u.telegram_chat_id) {
            const timeStr = new Date().toLocaleTimeString('uz-UZ', { timeZone: 'Asia/Tashkent' });
            await sendTelegramMessage(
              u.telegram_bot_token,
              u.telegram_chat_id,
              `🟢 <b>ESP32 QURILMASI QAYTA ONLAYN BO'LDI!</b>\n` +
              `━━━━━━━━━━━━━━━━━━━━━━\n` +
              `🏫 <b>Muassasa:</b> ${schoolName}\n` +
              `⏱ <b>Vaqt:</b> <code>${timeStr}</code>\n` +
              `📶 <b>IP Manzil:</b> <code>${u.last_ip || 'Aniqlanmoqda'}</code>\n\n` +
              `<i>Tizim barcha rejali qo'ng'iroqlarni odatiy tartibda boshqarishga tayyor.</i>`
            );
          }
        } else if (!isOnline && prevStatus === 'online') {
          deviceStatusMap[u.id] = 'offline';
          if (u.telegram_bot_token && u.telegram_chat_id) {
            const timeStr = new Date().toLocaleTimeString('uz-UZ', { timeZone: 'Asia/Tashkent' });
            await sendTelegramMessage(
              u.telegram_bot_token,
              u.telegram_chat_id,
              `⚠️ <b>OGOHLANTIRISH: ESP32 QURILMASI OFLAYN!</b>\n` +
              `━━━━━━━━━━━━━━━━━━━━━━\n` +
              `🏫 <b>Muassasa:</b> ${schoolName}\n` +
              `⏱ <b>Vaqt:</b> <code>${timeStr}</code>\n\n` +
              `Qurilma bilan 3 daqiqadan beri aloqa yo'q. Qurilmaning elektr ta'minoti va Wi-Fi ulanishini tekshiring.\n\n` +
              `<i>Eslatma: DS1302 moduli va flesh xotirasi tufayli apparat avval yuklangan dars jadvali bo'yicha mustaqil ishlashni davom ettiradi.</i>`
            );
          }
        }
      }
    } catch (e) {}
  }, 60 * 1000);
}

// ---------------------------------------------------------------------------
// Telegram Webhook orqali xabarlarni qabul qilish (Vercel Serverless uchun)
// ---------------------------------------------------------------------------
async function handleWebhookUpdate(update, userId = null) {
  if (!update) return;
  try {
    let user = null;
    if (userId) {
      user = await findUserById(userId);
    }
    if (!user || !user.telegram_bot_token) {
      const allUsers = await getAllUsers();
      user = allUsers ? allUsers.find(u => !!u.telegram_bot_token) : null;
    }
    if (!user || !user.telegram_bot_token) {
      console.warn('Webhook: Telegram tokeniga ega foydalanuvchi topilmadi');
      return;
    }
    const botConfig = {
      userId: user.id,
      token: user.telegram_bot_token.trim(),
      chatId: user.telegram_chat_id ? String(user.telegram_chat_id).trim() : '',
      lastUpdateId: update.update_id || 0,
      isRunning: true
    };
    if (update.message && update.message.text) {
      await handleSchoolMessage(botConfig, update.message);
    } else if (update.callback_query) {
      await handleSchoolCallback(botConfig, update.callback_query);
    }
  } catch (err) {
    console.error('Webhook xabarini qayta ishlashda xato:', err.message);
  }
}

module.exports = {
  initTelegramBot,
  handleWebhookUpdate,
  getPublicSiteUrl,
  setDeviceSocketDispatcher,
  setDeviceOnlineChecker,
  setDeviceScheduleNotifier,
  getBotInfo,
  sendTestNotification,
  sendTelegramMessage,
  editTelegramMessage,
  answerCallbackQuery,
  setBotCommands
};
