/* =====================================================================
   SMART BELL — DASHBOARD CONTROLLER (CLEAN & BUG-FREE)
   ===================================================================== */

const DAYS = [
  { id: 1, name: 'Dushanba' },
  { id: 2, name: 'Seshanba' },
  { id: 3, name: 'Chorshanba' },
  { id: 4, name: 'Payshanba' },
  { id: 5, name: 'Juma' },
  { id: 6, name: 'Shanba' }
];
const ALL_DAYS_UZ = ['Yakshanba', 'Dushanba', 'Seshanba', 'Chorshanba', 'Payshanba', 'Juma', 'Shanba'];

const PAGE_TITLES = {
  schedule: { title: "Qo'ng'iroq jadvali", sub: "Haftalik qo'ng'iroq jadvali va masofaviy boshqaruv" },
  holidays: { title: "Bayramlar va Ta'tillar", sub: "Belgilangan kunlarda qo'ng'iroq avtomatik to'xtatiladi" },
  device:   { title: 'ESP32 Qurilma', sub: 'Real-time WebSocket holati, API kalit va tayyor .ino yuklab olish' },
  account:  { title: 'Hisob & Telegram Bot', sub: 'Maktab profili, Telegram bot va parol sozlamalari' },
  users:    { title: 'Maktablar va Foydalanuvchilar', sub: 'Barcha maktab hisoblarini yaratish va tahrirlash' },
  cms:      { title: 'Sayt sozlamalari (Admin CMS)', sub: 'Brend, logotip, rang mavzusi, e\'lonlar va kirish sahifasini tahrirlash' },
  log:      { title: 'Amallar tarixi', sub: 'Tizimdagi barcha muhim voqealar va tahrirlar jurnali' }
};

const ACTION_META = {
  login_success:        { label: 'Tizimga kirdi',           cat: 'auth',     cls: 'badge-green' },
  login_failed:         { label: 'Xato login urinishi',     cat: 'auth',     cls: 'badge-red' },
  logout:               { label: 'Tizimdan chiqdi',         cat: 'auth',     cls: 'badge-muted' },
  password_changed:     { label: 'Parol o\'zgartirildi',    cat: 'auth',     cls: 'badge-gold' },
  update_day_schedule:  { label: 'Kun jadvali saqlandi',    cat: 'schedule', cls: 'badge-cyan' },
  create_template:      { label: 'Shablon yaratildi',       cat: 'schedule', cls: 'badge-cyan' },
  delete_template:      { label: 'Shablon o\'chirildi',     cat: 'schedule', cls: 'badge-muted' },
  add_holiday:          { label: 'Bayram qo\'shildi',       cat: 'schedule', cls: 'badge-gold' },
  remove_holiday:       { label: 'Bayram o\'chirildi',      cat: 'schedule', cls: 'badge-muted' },
  manual_ring:          { label: 'Qo\'lda qo\'ng\'iroq',    cat: 'ring',     cls: 'badge-gold' },
  manual_stop:          { label: 'Qo\'ng\'iroq to\'xtatildi', cat: 'ring',   cls: 'badge-red' },
  bell_muted:           { label: 'Jim rejim yoqildi',       cat: 'ring',     cls: 'badge-red' },
  bell_unmuted:         { label: 'Qo\'ng\'iroq yoqildi',    cat: 'ring',     cls: 'badge-green' },
  create_user:          { label: 'Yangi maktab yaratildi',  cat: 'admin',    cls: 'badge-green' },
  update_user_profile:  { label: 'Maktab tahrirlandi',      cat: 'admin',    cls: 'badge-cyan' },
  delete_user:          { label: 'Maktab o\'chirildi',      cat: 'admin',    cls: 'badge-red' },
  admin_reset_password: { label: 'Parol tiklandi',          cat: 'admin',    cls: 'badge-gold' },
  regenerate_user_key:  { label: 'API kalit yangilandi',    cat: 'admin',    cls: 'badge-gold' },
  update_school_name:   { label: 'Maktab profili yangilandi', cat: 'admin',  cls: 'badge-cyan' },
  update_site_config:   { label: 'Sayt CMS tahrirlandi',    cat: 'admin',    cls: 'badge-gold' },
  update_telegram:      { label: 'Telegram bot sozlandi',   cat: 'device',   cls: 'badge-cyan' },
  disconnect_telegram:  { label: 'Telegram bot uzildi',     cat: 'device',   cls: 'badge-red' },
  download_firmware:    { label: '.ino dastur yuklandi',    cat: 'device',   cls: 'badge-cyan' },
  device_connected:     { label: 'ESP32 ulandi',            cat: 'device',   cls: 'badge-green' }
};

let currentUser = null;
let siteConfig = {};
let allUsersCache = [];
let activeTab = 'schedule';

let currentDay = Math.min(6, Math.max(1, new Date().getDay() || 1));
let scheduleData = { days: { 1: { items: [] }, 2: { items: [] }, 3: { items: [] }, 4: { items: [] }, 5: { items: [] }, 6: { items: [] } }, holidays: [] };
let dayItems = [];
let currentMuted = false;
let isScheduleDirty = false;
let selectedTargetUserId = null;

let allLogsCache = [];
let toastTimer = null;
let cmsSelectedAccent = 'cyan';

// ---------------- HELPERS ----------------
function escHtml(str) {
  return String(str === null || str === undefined ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function pad2(n) { return String(n).padStart(2, '0'); }

function showToast(msg, type = 'ok') {
  const t = document.getElementById('toast');
  if (!t) return;
  if (toastTimer) clearTimeout(toastTimer);
  t.textContent = msg;
  t.className = 'toast show ' + (type === 'err' ? 'err' : 'ok');
  toastTimer = setTimeout(() => {
    t.classList.remove('show');
    toastTimer = null;
  }, 2800);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts
  });
  if (res.status === 401) {
    window.location.href = '/login.html';
    throw new Error('Unauthorized');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Server xatosi');
  return data;
}

function getActiveSchoolId() {
  if (currentUser && currentUser.role === 'admin' && selectedTargetUserId) {
    return parseInt(selectedTargetUserId, 10);
  }
  return currentUser ? currentUser.userId : null;
}

function downloadBlob(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ---------------- CUSTOM MODALS ----------------
function showConfirm({ title = 'Tasdiqlang', message = '', okText = 'Tasdiqlash', danger = false } = {}) {
  return new Promise((resolve) => {
    const modal = document.getElementById('confirmModal');
    const okBtn = document.getElementById('confirmModalOk');
    const cancelBtn = document.getElementById('confirmModalCancel');
    const closeBtn = document.getElementById('confirmModalClose');

    document.getElementById('confirmModalTitle').textContent = title;
    document.getElementById('confirmModalMessage').textContent = message;
    okBtn.textContent = okText;
    okBtn.className = 'btn ' + (danger ? 'btn-emergency-trevoga' : 'btn-primary');

    const cleanup = (val) => {
      modal.classList.remove('open');
      okBtn.onclick = cancelBtn.onclick = closeBtn.onclick = modal.onclick = null;
      resolve(val);
    };

    okBtn.onclick = () => cleanup(true);
    cancelBtn.onclick = () => cleanup(false);
    closeBtn.onclick = () => cleanup(false);
    modal.onclick = (e) => { if (e.target === modal) cleanup(false); };
    modal.classList.add('open');
  });
}

function showPrompt({ title = 'Kiriting', desc = '', placeholder = '', defaultValue = '', inputType = 'text' } = {}) {
  return new Promise((resolve) => {
    const modal = document.getElementById('promptModal');
    const inputEl = document.getElementById('promptModalInput');
    const okBtn = document.getElementById('promptModalOk');
    const cancelBtn = document.getElementById('promptModalCancel');
    const closeBtn = document.getElementById('promptModalClose');

    document.getElementById('promptModalTitle').textContent = title;
    document.getElementById('promptModalDesc').textContent = desc;
    inputEl.type = inputType;
    inputEl.placeholder = placeholder;
    inputEl.value = defaultValue;

    const cleanup = (val) => {
      modal.classList.remove('open');
      okBtn.onclick = cancelBtn.onclick = closeBtn.onclick = inputEl.onkeydown = modal.onclick = null;
      resolve(val);
    };

    okBtn.onclick = () => cleanup(inputEl.value);
    cancelBtn.onclick = () => cleanup(null);
    closeBtn.onclick = () => cleanup(null);
    inputEl.onkeydown = (e) => { if (e.key === 'Enter') cleanup(inputEl.value); if (e.key === 'Escape') cleanup(null); };
    modal.onclick = (e) => { if (e.target === modal) cleanup(null); };

    modal.classList.add('open');
    setTimeout(() => inputEl.focus(), 50);
  });
}

document.querySelectorAll('[data-close-modal]').forEach(btn => {
  btn.addEventListener('click', () => {
    const el = document.getElementById(btn.getAttribute('data-close-modal'));
    if (el) el.classList.remove('open');
  });
});

// ---------------- THEME & CMS APPLY ----------------
function applyThemeIcons() {
  const theme = document.documentElement.getAttribute('data-theme') || 'dark';
  const sun = document.getElementById('themeIconSun');
  const moon = document.getElementById('themeIconMoon');
  if (sun) sun.style.display = theme === 'dark' ? 'inline-block' : 'none';
  if (moon) moon.style.display = theme === 'dark' ? 'none' : 'inline-block';
}

document.getElementById('themeToggleBtn').addEventListener('click', () => {
  const root = document.documentElement;
  const cur = root.getAttribute('data-theme') || 'dark';
  const next = cur === 'dark' ? 'light' : 'dark';
  root.classList.add('theme-switching');
  root.setAttribute('data-theme', next);
  localStorage.setItem('bell_theme', next);
  applyThemeIcons();
  void root.offsetHeight;
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-switching')));
});

function applySiteConfig(cfg) {
  if (!cfg) return;
  siteConfig = cfg;
  if (cfg.accentTheme) {
    document.documentElement.setAttribute('data-accent', cfg.accentTheme);
    localStorage.setItem('accentTheme', cfg.accentTheme);
  }
  if (cfg.siteTitle) document.title = cfg.siteTitle;
  const brandEl = document.getElementById('sidebarSchoolName');
  const subEl = document.getElementById('sidebarBrandSub');
  if (brandEl && cfg.brandName) brandEl.textContent = cfg.brandName;
  if (subEl && cfg.brandSubtitle) subEl.textContent = cfg.brandSubtitle;

  const logoWrap = document.getElementById('sidebarBrandLogo');
  if (logoWrap) {
    if (cfg.logoUrl && /^https?:\/\/|^\//i.test(cfg.logoUrl)) {
      logoWrap.innerHTML = `<img src="${escHtml(cfg.logoUrl)}" alt="Logo">`;
      const fav = document.querySelector('link[rel="icon"]');
      if (fav) fav.href = cfg.logoUrl;
    } else {
      logoWrap.innerHTML = '<i class="fa-solid fa-bell"></i>';
    }
  }

  const annBar = document.getElementById('cmsAnnouncementBar');
  const annText = document.getElementById('cmsAnnouncementText');
  if (annBar && annText) {
    if (cfg.announcementEnabled && cfg.announcementText) {
      annBar.className = 'cms-announcement-bar show type-' + (cfg.announcementType || 'info');
      annText.textContent = cfg.announcementText;
    } else {
      annBar.className = 'cms-announcement-bar';
    }
  }
}

async function loadSiteConfig() {
  try {
    const cfg = await api('/api/site-config');
    applySiteConfig(cfg);
    populateCmsForm(cfg);
  } catch (e) {}
}

// ---------------- CLOCK ----------------
function updateClock() {
  const now = new Date();
  document.getElementById('clockTime').textContent = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
  document.getElementById('clockDay').textContent = `${ALL_DAYS_UZ[now.getDay()]}, ${pad2(now.getDate())}.${pad2(now.getMonth() + 1)}.${now.getFullYear()}`;
}

// ---------------- NAVIGATION ----------------
function switchTab(tab) {
  if (!PAGE_TITLES[tab]) return;
  activeTab = tab;

  Object.keys(PAGE_TITLES).forEach(t => {
    const sec = document.getElementById('tab-' + t);
    if (sec) sec.style.display = (t === tab) ? 'block' : 'none';
  });

  document.querySelectorAll('.sidebar nav a, .mobile-bottom-nav a').forEach(a => {
    a.classList.toggle('active', a.getAttribute('data-tab') === tab);
  });

  document.getElementById('pageTitle').textContent = PAGE_TITLES[tab].title;
  document.getElementById('pageSub').textContent = PAGE_TITLES[tab].sub;

  if (tab === 'schedule') { loadSchedule(); loadTemplates(); }
  if (tab === 'holidays') loadHolidays();
  if (tab === 'device')   { loadDevice(); loadAllDevices(); }
  if (tab === 'account')  { loadAccountProfile(); loadTelegramSettings(); }
  if (tab === 'users')    loadUsers();
  if (tab === 'cms')      loadSiteConfig();
  if (tab === 'log')      loadLogs();
}

document.querySelectorAll('.sidebar nav a, .mobile-bottom-nav a').forEach(a => {
  a.addEventListener('click', () => {
    const tab = a.getAttribute('data-tab');
    if (tab) switchTab(tab);
  });
});

document.getElementById('headerDeviceBadge').addEventListener('click', () => switchTab('device'));

const sidebarBrandBtn = document.getElementById('sidebarBrandBtn');
if (sidebarBrandBtn) {
  const goHome = () => {
    switchTab('schedule');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  sidebarBrandBtn.addEventListener('click', goHome);
  sidebarBrandBtn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); goHome(); }
  });
}

// ---------------- ADMIN SCHOOL SELECTORS ----------------
function populateSchoolSelectors() {
  if (!currentUser || currentUser.role !== 'admin') return;
  const selectIds = ['adminScheduleUserSelect', 'adminHolidayUserSelect', 'adminDeviceUserSelect', 'adminTelegramUserSelect'];
  const currentId = getActiveSchoolId();
  selectIds.forEach(id => {
    const sel = document.getElementById(id);
    if (!sel) return;
    sel.innerHTML = allUsersCache.map(u => {
      const label = `${u.school_name || u.username} (@${u.username})`;
      return `<option value="${u.id}" ${u.id === currentId ? 'selected' : ''}>${escHtml(label)}</option>`;
    }).join('');
  });
}

function bindSchoolSelector(id, onChange) {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('change', () => {
    selectedTargetUserId = parseInt(el.value, 10);
    ['adminScheduleUserSelect', 'adminHolidayUserSelect', 'adminDeviceUserSelect', 'adminTelegramUserSelect'].forEach(otherId => {
      const other = document.getElementById(otherId);
      if (other && other !== el) other.value = String(selectedTargetUserId);
    });
    loadMuteState();
    onChange();
  });
}

// ---------------- MUTE ----------------
async function loadMuteState() {
  try {
    const d = await api(`/api/admin/mute?userId=${getActiveSchoolId()}`);
    currentMuted = d.muted === true;
    renderMuteUI();
  } catch (e) {}
}

function renderMuteUI() {
  const sw = document.getElementById('muteSwitch');
  const icon = document.getElementById('muteIcon');
  const lbl = document.getElementById('muteLabel');
  const banner = document.getElementById('muteBanner');
  if (sw) sw.classList.toggle('muted', currentMuted);
  if (icon) icon.className = currentMuted ? 'fa-solid fa-bell-slash' : 'fa-solid fa-bell';
  if (lbl) lbl.textContent = currentMuted ? "O'chirilgan (Jim)" : "Qo'ng'iroq faol";
  if (banner) banner.classList.toggle('show', currentMuted);
}

document.getElementById('muteSwitch').addEventListener('click', async () => {
  try {
    const res = await api('/api/admin/mute', {
      method: 'POST',
      body: JSON.stringify({ muted: !currentMuted, userId: getActiveSchoolId() })
    });
    currentMuted = res.muted === true;
    renderMuteUI();
    showToast(currentMuted ? "Qo'ng'iroq vaqtincha o'chirildi" : "Qo'ng'iroq qayta yoqildi");
  } catch (e) { showToast(e.message, 'err'); }
});

// ---------------- SCHEDULE EDITOR (ALL BUGS FIXED) ----------------
function setDirty(dirty) {
  isScheduleDirty = dirty;
  const badge = document.getElementById('dirtyBadge');
  if (badge) badge.classList.toggle('show', dirty);
}

function renderDayTabs() {
  const wrap = document.getElementById('dayTabs');
  if (!wrap) return;
  wrap.innerHTML = DAYS.map(d => {
    const cnt = (scheduleData.days && scheduleData.days[d.id] && scheduleData.days[d.id].items)
      ? scheduleData.days[d.id].items.length : 0;
    return `<button type="button" class="tab-btn ${d.id === currentDay ? 'active' : ''}" data-day="${d.id}">
      <span>${d.name}</span>
      <span class="tab-count">${cnt}</span>
    </button>`;
  }).join('');

  wrap.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const nextDay = parseInt(btn.getAttribute('data-day'), 10);
      if (nextDay === currentDay) return;
      if (isScheduleDirty) {
        const ok = await showConfirm({
          title: 'Saqlanmagan o\'zgarishlar',
          message: 'Joriy kundagi o\'zgarishlar saqlanmagan. Boshqa kunga o\'tsangiz ular bekor bo\'ladi. Davom etasizmi?',
          okText: 'O\'tish',
          danger: true
        });
        if (!ok) return;
      }
      currentDay = nextDay;
      dayItems = JSON.parse(JSON.stringify((scheduleData.days[currentDay] && scheduleData.days[currentDay].items) || []));
      setDirty(false);
      renderDayTabs();
      renderScheduleRows();
    });
  });
}

function collectRowsFromDom() {
  const rows = document.querySelectorAll('#dayList .schedule-row');
  const out = [];
  rows.forEach(r => {
    const timeVal = r.querySelector('.row-time').value || '08:00';
    const parts = timeVal.split(':');
    const parsedH = Number(parts[0]);
    const parsedM = Number(parts[1]);
    // 00:xx xatosi tuzatildi
    const hour = Number.isFinite(parsedH) ? Math.min(23, Math.max(0, Math.floor(parsedH))) : 8;
    const minute = Number.isFinite(parsedM) ? Math.min(59, Math.max(0, Math.floor(parsedM))) : 0;
    const durVal = Number(r.querySelector('.row-dur').value);
    const duration_sec = Number.isFinite(durVal) ? Math.min(60, Math.max(1, Math.floor(durVal))) : 5;
    const ring_pattern = r.querySelector('.row-pattern').value === 'pulsed' ? 'pulsed' : 'continuous';
    const label = (r.querySelector('.row-label').value || '').trim();
    const pcEl = r.querySelector('.row-pc');
    const pgEl = r.querySelector('.row-pg');
    const pulse_count = pcEl ? Math.min(10, Math.max(2, parseInt(pcEl.value, 10) || 3)) : 3;
    const pulse_gap_sec = pgEl ? Math.min(10, Math.max(1, parseInt(pgEl.value, 10) || 1)) : 1;
    out.push({ hour, minute, duration_sec, ring_pattern, label, pulse_count, pulse_gap_sec });
  });
  return out;
}

function renderScheduleRows() {
  const list = document.getElementById('dayList');
  const empty = document.getElementById('dayEmpty');
  if (!list) return;

  if (!dayItems || dayItems.length === 0) {
    list.innerHTML = '';
    if (empty) empty.style.display = 'flex';
    return;
  }
  if (empty) empty.style.display = 'none';

  list.innerHTML = dayItems.map((it, idx) => {
    const tStr = `${pad2(it.hour)}:${pad2(it.minute)}`;
    const isPulsed = it.ring_pattern === 'pulsed';
    return `
      <div class="schedule-row" data-idx="${idx}">
        <div class="row-idx">${idx + 1}</div>
        <input type="time" class="row-time" value="${tStr}" title="Qo'ng'iroq vaqti">
        <input type="number" class="row-dur" min="1" max="60" value="${it.duration_sec || 5}" title="Davomiyligi (soniya)">
        <select class="row-pattern" title="Chalish turi">
          <option value="continuous" ${!isPulsed ? 'selected' : ''}>Uzluksiz</option>
          <option value="pulsed" ${isPulsed ? 'selected' : ''}>Uzib-uzib</option>
        </select>
        <input type="text" class="row-label" value="${escHtml(it.label || '')}" placeholder="Masalan: 1-dars boshlanishi" maxlength="100">
        <button type="button" class="icon-btn danger row-del-btn" title="O'chirish"><i class="fa-regular fa-trash-can"></i></button>
        ${isPulsed ? `
          <div class="pulse-sub">
            <span>Necha marta:</span>
            <input type="number" class="row-pc" min="2" max="10" value="${it.pulse_count || 3}">
            <span>Oraliq pauza (soniya):</span>
            <input type="number" class="row-pg" min="1" max="10" value="${it.pulse_gap_sec || 1}">
          </div>
        ` : ''}
      </div>
    `;
  }).join('');

  list.querySelectorAll('.schedule-row').forEach((row, idx) => {
    row.querySelectorAll('input, select').forEach(inp => {
      inp.addEventListener('change', () => {
        setDirty(true);
        if (inp.classList.contains('row-pattern')) {
          dayItems = collectRowsFromDom();
          renderScheduleRows();
        }
      });
    });

    row.querySelector('.row-del-btn').addEventListener('click', () => {
      // Avval kiritilgan o'zgarishlarni DOM dan yig'ib olamiz (Bug Fix)
      dayItems = collectRowsFromDom();
      dayItems.splice(idx, 1);
      setDirty(true);
      renderScheduleRows();
    });
  });
}

document.getElementById('addRowBtn').addEventListener('click', () => {
  // Avval kiritilgan o'zgarishlarni DOM dan yig'ib olamiz (Bug Fix)
  dayItems = collectRowsFromDom();
  let nextMinTotal = 8 * 60 + 30;
  let nextLabel = '1-dars boshlanishi';
  if (dayItems.length > 0) {
    const last = dayItems[dayItems.length - 1];
    const step = dayItems.length % 2 === 1 ? 45 : 5;
    nextMinTotal = Math.min(23 * 60 + 55, last.hour * 60 + last.minute + step);
    const lessonNum = Math.floor(dayItems.length / 2) + 1;
    nextLabel = dayItems.length % 2 === 1 ? `${lessonNum}-dars tugashi` : `${lessonNum}-dars boshlanishi`;
  }
  dayItems.push({
    hour: Math.floor(nextMinTotal / 60),
    minute: nextMinTotal % 60,
    duration_sec: 5,
    ring_pattern: 'continuous',
    pulse_count: 3,
    pulse_gap_sec: 1,
    label: nextLabel
  });
  setDirty(true);
  renderScheduleRows();
});

document.getElementById('saveDayBtn').addEventListener('click', async () => {
  const items = collectRowsFromDom().sort((a, b) => (a.hour * 60 + a.minute) - (b.hour * 60 + b.minute));
  try {
    await api('/api/admin/schedule/day', {
      method: 'POST',
      body: JSON.stringify({ day: currentDay, items, userId: getActiveSchoolId() })
    });
    scheduleData.days[currentDay] = { items };
    dayItems = JSON.parse(JSON.stringify(items));
    setDirty(false);
    renderDayTabs();
    renderScheduleRows();
    showToast(`${DAYS.find(d => d.id === currentDay)?.name} jadvali saqlandi`);
  } catch (e) { showToast(e.message, 'err'); }
});

async function loadSchedule() {
  try {
    const sch = await api(`/api/admin/schedule?userId=${getActiveSchoolId()}`);
    scheduleData = sch || { days: {}, holidays: [] };
    dayItems = JSON.parse(JSON.stringify((scheduleData.days[currentDay] && scheduleData.days[currentDay].items) || []));
    setDirty(false);
    renderDayTabs();
    renderScheduleRows();
  } catch (e) { showToast('Jadvalni yuklashda xato', 'err'); }
}

// ---------------- TEMPLATES ----------------
function buildShiftPreset(startH, startM, lessonMin, shortBreak, bigAfter, bigBreak, count) {
  const out = [];
  let cur = startH * 60 + startM;
  for (let i = 1; i <= count; i++) {
    out.push({ hour: Math.floor(cur / 60) % 24, minute: cur % 60, duration_sec: 5, ring_pattern: 'continuous', pulse_count: 3, pulse_gap_sec: 1, label: `${i}-dars boshlanishi` });
    cur += lessonMin;
    out.push({ hour: Math.floor(cur / 60) % 24, minute: cur % 60, duration_sec: 5, ring_pattern: 'continuous', pulse_count: 3, pulse_gap_sec: 1, label: `${i}-dars tugashi` });
    cur += (bigAfter > 0 && i === bigAfter) ? bigBreak : shortBreak;
  }
  return out;
}

document.getElementById('tpl1SmenaBtn').addEventListener('click', () => {
  dayItems = buildShiftPreset(8, 30, 45, 5, 3, 15, 6);
  setDirty(true);
  renderScheduleRows();
  showToast('1-Smena shabloni yuklandi');
});

document.getElementById('tpl2SmenaBtn').addEventListener('click', () => {
  dayItems = buildShiftPreset(13, 30, 45, 5, 3, 10, 6);
  setDirty(true);
  renderScheduleRows();
  showToast('2-Smena shabloni yuklandi');
});

document.getElementById('tplShortDayBtn').addEventListener('click', () => {
  dayItems = buildShiftPreset(8, 30, 35, 5, 3, 10, 6);
  setDirty(true);
  renderScheduleRows();
  showToast('Qisqa kun (35m) shabloni yuklandi');
});

document.getElementById('tplClearDayBtn').addEventListener('click', async () => {
  const ok = await showConfirm({
    title: 'Kunni tozalash',
    message: 'Hozirgi kundagi barcha qo\'ng\'iroq vaqtlarini tozalaysizmi?',
    okText: 'Tozalash',
    danger: true
  });
  if (!ok) return;
  dayItems = [];
  setDirty(true);
  renderScheduleRows();
});

async function loadTemplates() {
  try {
    const list = await api(`/api/admin/templates?userId=${getActiveSchoolId()}`);
    const box = document.getElementById('customTemplatesContainer');
    if (!box) return;
    box.innerHTML = (list || []).map(tpl => `
      <span class="tpl-chip">
        <button type="button" class="tpl-apply" data-id="${tpl.id}">${escHtml(tpl.name)}</button>
        <button type="button" class="tpl-del" data-id="${tpl.id}" title="O'chirish">&times;</button>
      </span>
    `).join('');

    box.querySelectorAll('.tpl-apply').forEach(btn => {
      btn.addEventListener('click', () => {
        const found = list.find(t => t.id === parseInt(btn.getAttribute('data-id'), 10));
        if (found && Array.isArray(found.items)) {
          dayItems = JSON.parse(JSON.stringify(found.items));
          setDirty(true);
          renderScheduleRows();
          showToast(`"${found.name}" shabloni qo'llandi`);
        }
      });
    });

    box.querySelectorAll('.tpl-del').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = parseInt(btn.getAttribute('data-id'), 10);
        const ok = await showConfirm({ title: 'Shablonni o\'chirish', message: 'Bu shablonni o\'chirmoqchimisiz?', okText: 'O\'chirish', danger: true });
        if (!ok) return;
        try {
          await api(`/api/admin/templates/${id}?userId=${getActiveSchoolId()}`, { method: 'DELETE' });
          loadTemplates();
          showToast('Shablon o\'chirildi');
        } catch (e) { showToast(e.message, 'err'); }
      });
    });
  } catch (e) {}
}

document.getElementById('saveAsTemplateBtn').addEventListener('click', async () => {
  const items = collectRowsFromDom();
  if (items.length === 0) return showToast('Avval kamida bitta vaqt qo\'shing', 'err');
  const name = await showPrompt({
    title: 'Shablon sifatida saqlash',
    desc: 'Hozirgi kun jadvalini keyinroq tez qo\'llash uchun nom kiriting:',
    placeholder: 'Masalan: Shanba jadvali'
  });
  if (!name || !name.trim()) return;
  try {
    await api('/api/admin/templates', {
      method: 'POST',
      body: JSON.stringify({ name: name.trim(), items, userId: getActiveSchoolId() })
    });
    loadTemplates();
    showToast('Shablon saqlandi');
  } catch (e) { showToast(e.message, 'err'); }
});

// ---------------- MANUAL RING & TREVOGA ----------------
async function sendTriggerBell(payload) {
  try {
    const res = await api('/api/admin/trigger-bell', {
      method: 'POST',
      body: JSON.stringify({ ...payload, userId: getActiveSchoolId() })
    });
    showToast(res.message || 'Buyruq yuborildi');
  } catch (e) { showToast(e.message, 'err'); }
}

document.getElementById('manualRing5Btn').addEventListener('click', () => {
  sendTriggerBell({ action: 'ring', duration_sec: 5, ring_pattern: 'continuous' });
});

document.getElementById('manualRingPulseBtn').addEventListener('click', () => {
  sendTriggerBell({ action: 'ring', duration_sec: 2, ring_pattern: 'pulsed', pulse_count: 3, pulse_gap_sec: 1 });
});

document.getElementById('emergencyRingBtn').addEventListener('click', async () => {
  const ok = await showConfirm({
    title: '30 Soniyalik Favqulodda Trevoga',
    message: 'Butun maktab bo\'ylab 30 soniyalik favqulodda signalni darhol chalishni tasdiqlaysizmi?',
    okText: 'Ha, trevoga chalish',
    danger: true
  });
  if (!ok) return;
  sendTriggerBell({ action: 'ring', duration_sec: 30, ring_pattern: 'continuous' });
});

document.getElementById('stopRingBtn').addEventListener('click', () => {
  sendTriggerBell({ action: 'stop' });
});

// ---------------- HOLIDAYS (BUG FIXED!) ----------------
async function loadHolidays() {
  try {
    const list = await api(`/api/admin/holidays?userId=${getActiveSchoolId()}`);
    const tbody = document.getElementById('holidaysList');
    const empty = document.getElementById('holidaysEmpty');
    if (!tbody) return;
    if (!list || list.length === 0) {
      tbody.innerHTML = '';
      if (empty) empty.style.display = 'flex';
      return;
    }
    if (empty) empty.style.display = 'none';
    tbody.innerHTML = list.map(h => `
      <tr>
        <td><code>${escHtml(h.date)}</code></td>
        <td><b>${escHtml(h.name || 'Bayram')}</b></td>
        <td style="text-align:right;">
          <button type="button" class="btn btn-danger btn-sm hol-del-btn" data-id="${h.id}">O'chirish</button>
        </td>
      </tr>
    `).join('');

    tbody.querySelectorAll('.hol-del-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/admin/holidays/${parseInt(btn.getAttribute('data-id'), 10)}?userId=${getActiveSchoolId()}`, { method: 'DELETE' });
          loadHolidays();
          showToast('Bayram o\'chirildi');
        } catch (e) { showToast(e.message, 'err'); }
      });
    });
  } catch (e) { showToast(e.message, 'err'); }
}

document.getElementById('addHolidayBtn').addEventListener('click', async () => {
  const date = document.getElementById('holidayDateInput').value;
  const name = document.getElementById('holidayNameInput').value.trim();
  if (!date) return showToast('Sanani tanlang', 'err');
  try {
    await api('/api/admin/holidays', {
      method: 'POST',
      body: JSON.stringify({ date, name: name || 'Bayram', userId: getActiveSchoolId() })
    });
    document.getElementById('holidayNameInput').value = '';
    loadHolidays();
    showToast('Bayram qo\'shildi');
  } catch (e) { showToast(e.message, 'err'); }
});

document.querySelectorAll('#quickHolidays button').forEach(btn => {
  btn.addEventListener('click', async () => {
    const mmdd = btn.getAttribute('data-date');
    const name = btn.getAttribute('data-name');
    const now = new Date();
    let year = now.getFullYear();
    if (new Date(`${year}-${mmdd}T23:59:59`) < now) year++;
    const fullDate = `${year}-${mmdd}`;
    try {
      await api('/api/admin/holidays', {
        method: 'POST',
        body: JSON.stringify({ date: fullDate, name, userId: getActiveSchoolId() })
      });
      loadHolidays();
      showToast(`${name} (${fullDate}) qo'shildi`);
    } catch (e) { showToast(e.message, 'err'); }
  });
});

// ---------------- DEVICE & .INO FIRMWARE DOWNLOAD ----------------
function formatRelTime(iso) {
  if (!iso) return 'Hali ulanmagan';
  const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (sec < 10) return 'Hozirgina';
  if (sec < 60) return `${sec} soniya oldin`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} daqiqa oldin`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} soat oldin`;
  return new Date(iso).toLocaleDateString('uz-UZ');
}

function updateGlobalDeviceDots(online, wsConnected) {
  const cls = online ? 'online' : 'offline';
  ['deviceDot', 'headerDeviceDot', 'bottomDeviceDot'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.className = (id === 'bottomDeviceDot' ? 'device-dot bottom-nav-dot ' : 'device-dot ') + cls;
  });
  const txt = document.getElementById('headerDeviceText');
  if (txt) txt.textContent = online ? (wsConnected ? 'ESP32 · Real-Time' : 'ESP32 · Onlayn') : 'ESP32 · Oflayn';
}

async function loadDevice() {
  try {
    const d = await api(`/api/admin/device-status?userId=${getActiveSchoolId()}`);
    // Tanlangan maktabning o'z API Keyi (Bug Fix!)
    const keyEl = document.getElementById('deviceApiKeyVal');
    if (keyEl) keyEl.value = d.apiKey || '—';

    updateGlobalDeviceDots(d.online, d.wsConnected);

    const scene = document.getElementById('connScene');
    const badge = document.getElementById('connBadge');
    const statusText = document.getElementById('deviceStatusText');
    const detail = document.getElementById('deviceStatusDetail');
    const linkLbl = document.getElementById('connLinkLabel');
    const srvSub = document.getElementById('connServerSub');

    if (scene) scene.className = 'conn-scene ' + (d.online ? 'online' : 'offline');
    if (badge) badge.className = 'conn-badge ' + (d.online ? 'online' : 'offline');
    if (statusText) statusText.textContent = d.online ? (d.wsConnected ? 'Onlayn (Real-Time WS)' : 'Onlayn (HTTP)') : 'Oflayn';
    if (linkLbl) linkLbl.textContent = d.online ? (d.wsConnected ? 'Real-Time WebSocket faol' : 'HTTP sinxronizatsiya') : 'Aloqa kutilmoqda...';
    if (srvSub) srvSub.textContent = window.location.host;
    if (detail) detail.textContent = `Oxirgi aloqa: ${formatRelTime(d.lastSeen)}${d.lastIp ? ' · IP: ' + d.lastIp : ''}`;

    const hostInput = document.getElementById('fwServerHost');
    const portInput = document.getElementById('fwServerPort');
    const httpsChk = document.getElementById('fwUseHttps');
    if (hostInput && !hostInput.dataset.inited) {
      const isHttps = window.location.protocol === 'https:';
      hostInput.value = window.location.hostname || 'localhost';
      httpsChk.checked = isHttps;
      portInput.value = window.location.port || (isHttps ? '443' : '80');
      hostInput.dataset.inited = '1';
    }
  } catch (e) {}
}

async function loadAllDevices() {
  if (!currentUser || currentUser.role !== 'admin') return;
  try {
    const res = await api('/api/admin/device-status?all=true');
    const tbody = document.getElementById('allDevicesList');
    if (!tbody) return;
    tbody.innerHTML = (res.devices || []).map(dev => {
      const st = dev.online
        ? (dev.wsConnected ? '<span class="badge badge-green">Real-Time WS</span>' : '<span class="badge badge-cyan">HTTP Onlayn</span>')
        : '<span class="badge badge-red">Oflayn</span>';
      const mt = dev.bell_muted
        ? '<span class="badge badge-red">Jim rejim</span>'
        : '<span class="badge badge-green">Faol</span>';
      return `
        <tr>
          <td><b>${escHtml(dev.school_name || dev.username)}</b></td>
          <td><code>${escHtml(dev.username)}</code></td>
          <td>${st}</td>
          <td>${escHtml(formatRelTime(dev.last_seen))}</td>
          <td>${mt}</td>
          <td style="text-align:right; white-space:nowrap;">
            <button type="button" class="btn btn-ghost btn-sm dev-ring-btn" data-uid="${dev.id}" title="5s sinov"><i class="fa-solid fa-bell"></i></button>
            <button type="button" class="btn btn-ghost btn-sm dev-sel-btn" data-uid="${dev.id}" title="Tanlash"><i class="fa-solid fa-eye"></i></button>
          </td>
        </tr>
      `;
    }).join('');

    tbody.querySelectorAll('.dev-ring-btn').forEach(b => {
      b.addEventListener('click', async () => {
        try {
          const r = await api('/api/admin/trigger-bell', {
            method: 'POST',
            body: JSON.stringify({ action: 'ring', duration_sec: 5, ring_pattern: 'continuous', userId: parseInt(b.getAttribute('data-uid'), 10) })
          });
          showToast(r.message);
        } catch (e) { showToast(e.message, 'err'); }
      });
    });

    tbody.querySelectorAll('.dev-sel-btn').forEach(b => {
      b.addEventListener('click', () => {
        selectedTargetUserId = parseInt(b.getAttribute('data-uid'), 10);
        populateSchoolSelectors();
        loadDevice();
        loadMuteState();
        showToast('Maktab tanlandi');
      });
    });
  } catch (e) {}
}

document.getElementById('refreshDevicesBtn').addEventListener('click', () => {
  loadDevice(); loadAllDevices(); showToast('Holat yangilandi');
});

document.getElementById('copyApiKeyBtn').addEventListener('click', () => {
  const val = document.getElementById('deviceApiKeyVal').value;
  if (val) navigator.clipboard.writeText(val).then(() => showToast('API Kalit nusxalandi'));
});

document.getElementById('downloadFirmwareBtn').addEventListener('click', async () => {
  const wifiSsid = document.getElementById('fwWifiSsid').value.trim() || 'MAKTAB_WIFI_NOMI';
  const wifiPassword = document.getElementById('fwWifiPass').value.trim() || 'MAKTAB_WIFI_PAROLI';
  const serverHost = document.getElementById('fwServerHost').value.trim() || window.location.hostname;
  const serverPort = parseInt(document.getElementById('fwServerPort').value, 10) || 3000;
  const useHttps = document.getElementById('fwUseHttps').checked;

  try {
    const res = await fetch('/api/device/firmware', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wifiSsid, wifiPassword, serverHost, serverPort, useHttps, userId: getActiveSchoolId() })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Yuklab olishda xato');
    }
    const text = await res.text();
    const disp = res.headers.get('Content-Disposition') || '';
    const m = disp.match(/filename="([^"]+)"/);
    const filename = m ? m[1] : 'maktab_qongirogi_client.ino';
    downloadBlob(text, filename, 'text/plain;charset=utf-8');
    showToast(`${filename} yuklab olindi`);
  } catch (e) { showToast(e.message, 'err'); }
});

// ---------------- ACCOUNT & TELEGRAM ----------------
async function loadAccountProfile() {
  try {
    const me = await api('/api/me');
    if (!me.loggedIn) return;
    currentUser = me;
    document.getElementById('schoolNameInput').value = me.schoolName || '';
    document.getElementById('schoolDirectorInput').value = me.directorName || '';
    document.getElementById('schoolPhoneInput').value = me.contactPhone || '';
    document.getElementById('schoolAddressInput').value = me.address || '';
  } catch (e) {}
}

document.getElementById('saveSchoolProfileBtn').addEventListener('click', async () => {
  const schoolName = document.getElementById('schoolNameInput').value.trim();
  if (!schoolName) return showToast('Maktab nomini kiriting', 'err');
  try {
    await api('/api/admin/branding', {
      method: 'POST',
      body: JSON.stringify({
        schoolName,
        directorName: document.getElementById('schoolDirectorInput').value.trim(),
        contactPhone: document.getElementById('schoolPhoneInput').value.trim(),
        address: document.getElementById('schoolAddressInput').value.trim()
      })
    });
    document.getElementById('userLabel').textContent = schoolName;
    if (currentUser) currentUser.schoolName = schoolName;
    showToast('Maktab profili saqlandi');
  } catch (e) { showToast(e.message, 'err'); }
});

async function loadTelegramSettings() {
  try {
    const d = await api(`/api/telegram?userId=${getActiveSchoolId()}`);
    document.getElementById('tgTokenInput').value = d.token || '';
    document.getElementById('tgChatIdInput').value = d.chatId || '';
    if (document.getElementById('tgPinCodeInput')) {
      document.getElementById('tgPinCodeInput').value = d.botPinCode || '2724';
    }
    if (document.getElementById('tgAuthorizedStaffInput')) {
      const staffIds = Array.isArray(d.authorizedChats) ? d.authorizedChats.map(c => c.chat_id || c).join(', ') : '';
      document.getElementById('tgAuthorizedStaffInput').value = staffIds;
    }
    const badge = document.getElementById('tgBotStatusBadge');
    const discBtn = document.getElementById('disconnectTelegramBtn');
    if (d.token && d.botInfo && d.botInfo.ok) {
      badge.style.display = 'block';
      badge.style.background = 'var(--success-soft)';
      badge.style.color = 'var(--success)';
      badge.textContent = `Bot faol: @${d.botInfo.username} (${d.botInfo.first_name})`;
      discBtn.style.display = 'inline-flex';
    } else if (d.token) {
      badge.style.display = 'block';
      badge.style.background = 'var(--danger-soft)';
      badge.style.color = 'var(--danger)';
      badge.textContent = `Bot tokenida xatolik: ${d.botInfo?.error || 'Tekshiring'}`;
      discBtn.style.display = 'inline-flex';
    } else {
      badge.style.display = 'none';
      discBtn.style.display = 'none';
    }
  } catch (e) {}
}

document.getElementById('saveTelegramBtn').addEventListener('click', async () => {
  try {
    const rawStaff = document.getElementById('tgAuthorizedStaffInput') ? document.getElementById('tgAuthorizedStaffInput').value.trim() : '';
    const staffList = rawStaff ? rawStaff.split(',').map(s => s.trim()).filter(Boolean).map(id => ({ chat_id: id, role: 'staff' })) : [];
    const pinVal = document.getElementById('tgPinCodeInput') ? document.getElementById('tgPinCodeInput').value.trim() : '2724';

    const res = await api('/api/telegram', {
      method: 'POST',
      body: JSON.stringify({
        token: document.getElementById('tgTokenInput').value.trim(),
        chatId: document.getElementById('tgChatIdInput').value.trim(),
        botPinCode: pinVal || '2724',
        authorizedChats: staffList,
        userId: getActiveSchoolId()
      })
    });
    loadTelegramSettings();
    showToast(res.botInfo ? `Bot ulandi: @${res.botInfo.username}` : 'Telegram sozlamalari saqlandi');
  } catch (e) { showToast(e.message, 'err'); }
});

document.getElementById('testTelegramBtn').addEventListener('click', async () => {
  try {
    await api('/api/telegram/test', { method: 'POST', body: JSON.stringify({ userId: getActiveSchoolId() }) });
    showToast('Sinov xabari Telegramga yuborildi');
  } catch (e) { showToast(e.message, 'err'); }
});

document.getElementById('disconnectTelegramBtn').addEventListener('click', async () => {
  const ok = await showConfirm({ title: 'Telegram botni uzish', message: 'Ushbu maktabning Telegram botini uzmoqchimisiz?', okText: 'Uzish', danger: true });
  if (!ok) return;
  try {
    await api('/api/telegram/disconnect', { method: 'POST', body: JSON.stringify({ userId: getActiveSchoolId() }) });
    loadTelegramSettings();
    showToast('Telegram bot uzildi');
  } catch (e) { showToast(e.message, 'err'); }
});

document.getElementById('changePassBtn').addEventListener('click', async () => {
  const currentPassword = document.getElementById('curPass').value;
  const newPassword = document.getElementById('newPass').value;
  if (!currentPassword || !newPassword) return showToast('Parollarni kiriting', 'err');
  try {
    await api('/api/change-password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) });
    document.getElementById('curPass').value = '';
    document.getElementById('newPass').value = '';
    showToast('Parol muvaffaqiyatli yangilandi');
  } catch (e) { showToast(e.message, 'err'); }
});

// ---------------- USERS / SCHOOLS (ADMIN) ----------------
function renderUsersTable() {
  const tbody = document.getElementById('usersList');
  if (!tbody) return;
  const q = (document.getElementById('usersSearchInput')?.value || '').trim().toLowerCase();
  const filtered = allUsersCache.filter(u => {
    if (!q) return true;
    return [u.school_name, u.username, u.director_name, u.contact_phone, u.address]
      .some(v => String(v || '').toLowerCase().includes(q));
  });

  tbody.innerHTML = filtered.map(u => {
    const roleBadge = u.role === 'admin' ? '<span class="badge badge-gold">Admin</span>' : '<span class="badge badge-cyan">Maktab</span>';
    const espBadge = u.online ? '<span class="badge badge-green">Onlayn</span>' : '<span class="badge badge-muted">Oflayn</span>';
    const tgBadge = u.telegram_bot_token ? '<span class="badge badge-green">Ulangan</span>' : '<span class="badge badge-muted">—</span>';
    const shortKey = u.api_key ? u.api_key.slice(0, 10) + '...' : '—';
    const isSelf = currentUser && u.id === currentUser.userId;

    return `
      <tr>
        <td>#${u.id}</td>
        <td>
          <b>${escHtml(u.school_name || u.username)}</b>
          ${u.director_name ? `<div style="font-size:11.5px; color:var(--text-muted);">${escHtml(u.director_name)}</div>` : ''}
        </td>
        <td><code>${escHtml(u.username)}</code></td>
        <td>${roleBadge}</td>
        <td>${espBadge}</td>
        <td>${tgBadge}</td>
        <td><code style="cursor:pointer;" class="user-copy-key" data-key="${escHtml(u.api_key || '')}" title="Nusxalash">${escHtml(shortKey)}</code></td>
        <td style="text-align:right; white-space:nowrap;">
          <button type="button" class="btn btn-ghost btn-sm usr-edit-btn" data-id="${u.id}" title="Tahrirlash"><i class="fa-solid fa-pen-to-square"></i></button>
          <button type="button" class="btn btn-ghost btn-sm usr-pass-btn" data-id="${u.id}" title="Parolni tiklash"><i class="fa-solid fa-key"></i></button>
          <button type="button" class="btn btn-ghost btn-sm usr-key-btn" data-id="${u.id}" title="API kalitni yangilash"><i class="fa-solid fa-rotate"></i></button>
          ${!isSelf ? `<button type="button" class="btn btn-danger btn-sm usr-del-btn" data-id="${u.id}" title="O'chirish"><i class="fa-regular fa-trash-can"></i></button>` : ''}
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('.user-copy-key').forEach(el => {
    el.addEventListener('click', () => {
      const k = el.getAttribute('data-key');
      if (k) navigator.clipboard.writeText(k).then(() => showToast('API kalit nusxalandi'));
    });
  });

  tbody.querySelectorAll('.usr-edit-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const u = allUsersCache.find(x => x.id === parseInt(btn.getAttribute('data-id'), 10));
      if (!u) return;
      document.getElementById('editUserId').value = u.id;
      document.getElementById('editUserSub').textContent = `Login: @${u.username} (ID #${u.id})`;
      document.getElementById('editSchoolName').value = u.school_name || '';
      document.getElementById('editUserRole').value = u.role || 'user';
      document.getElementById('editDirectorName').value = u.director_name || '';
      document.getElementById('editContactPhone').value = u.contact_phone || '';
      document.getElementById('editAddress').value = u.address || '';
      document.getElementById('editUserModal').classList.add('open');
    });
  });

  tbody.querySelectorAll('.usr-pass-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = parseInt(btn.getAttribute('data-id'), 10);
      const newPassword = await showPrompt({
        title: 'Yangi parol o\'rnatish',
        desc: 'Kamida 6 ta belgidan iborat yangi parolni kiriting:',
        placeholder: 'Yangi parol',
        inputType: 'password'
      });
      if (!newPassword) return;
      try {
        await api(`/api/admin/users/${id}/password`, { method: 'POST', body: JSON.stringify({ newPassword }) });
        showToast('Parol yangilandi');
      } catch (e) { showToast(e.message, 'err'); }
    });
  });

  tbody.querySelectorAll('.usr-key-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = parseInt(btn.getAttribute('data-id'), 10);
      const ok = await showConfirm({ title: 'API kalitni yangilash', message: 'Eski kalit ishlamay qoladi. Yangi API kalit yaratilsinmi?', okText: 'Yangilash', danger: true });
      if (!ok) return;
      try {
        await api(`/api/admin/users/${id}/regenerate-key`, { method: 'POST' });
        loadUsers();
        showToast('Yangi API kalit yaratildi');
      } catch (e) { showToast(e.message, 'err'); }
    });
  });

  tbody.querySelectorAll('.usr-del-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = parseInt(btn.getAttribute('data-id'), 10);
      const u = allUsersCache.find(x => x.id === id);
      const ok = await showConfirm({
        title: 'Maktab hisobini o\'chirish',
        message: `"${u ? (u.school_name || u.username) : id}" hisobi va barcha jadvallari o'chiriladi.`,
        okText: 'O\'chirish',
        danger: true
      });
      if (!ok) return;
      try {
        await api(`/api/admin/users/${id}`, { method: 'DELETE' });
        loadUsers();
        showToast('Hisob o\'chirildi');
      } catch (e) { showToast(e.message, 'err'); }
    });
  });
}

async function loadUsers() {
  if (!currentUser || currentUser.role !== 'admin') return;
  try {
    allUsersCache = await api('/api/admin/users');
    populateSchoolSelectors();
    renderUsersTable();
  } catch (e) {}
}

document.getElementById('usersSearchInput')?.addEventListener('input', renderUsersTable);

document.getElementById('createUserBtn').addEventListener('click', async () => {
  const schoolName = document.getElementById('newSchoolNameInput').value.trim();
  const username = document.getElementById('newUsernameInput').value.trim();
  const password = document.getElementById('newUserPasswordInput').value;
  const role = document.getElementById('newUserRoleSelect').value;
  const directorName = document.getElementById('newUserDirectorInput').value.trim();
  const contactPhone = document.getElementById('newUserPhoneInput').value.trim();
  if (!username || !password) return showToast('Login va parolni kiriting', 'err');
  try {
    await api('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify({ schoolName: schoolName || username, username, password, role, directorName, contactPhone })
    });
    ['newSchoolNameInput', 'newUsernameInput', 'newUserPasswordInput', 'newUserDirectorInput', 'newUserPhoneInput'].forEach(id => {
      document.getElementById(id).value = '';
    });
    loadUsers();
    showToast(`"${schoolName || username}" yaratildi`);
  } catch (e) { showToast(e.message, 'err'); }
});

document.getElementById('saveEditUserBtn').addEventListener('click', async () => {
  const id = parseInt(document.getElementById('editUserId').value, 10);
  try {
    await api(`/api/admin/users/${id}`, {
      method: 'PUT',
      body: JSON.stringify({
        schoolName: document.getElementById('editSchoolName').value.trim(),
        role: document.getElementById('editUserRole').value,
        directorName: document.getElementById('editDirectorName').value.trim(),
        contactPhone: document.getElementById('editContactPhone').value.trim(),
        address: document.getElementById('editAddress').value.trim()
      })
    });
    document.getElementById('editUserModal').classList.remove('open');
    loadUsers();
    showToast('Maktab ma\'lumotlari yangilandi');
  } catch (e) { showToast(e.message, 'err'); }
});

// ---------------- ADMIN CMS ----------------
function updateCmsPreview() {
  const brand = document.getElementById('cmsBrandName')?.value.trim() || 'SMART BELL';
  const sub = document.getElementById('cmsBrandSubtitle')?.value.trim() || "MAKTAB QO'NG'IROG'I TIZIMI";
  const logoUrl = document.getElementById('cmsLogoUrl')?.value.trim() || '';
  const annOn = document.getElementById('cmsAnnEnabled')?.checked;
  const annText = document.getElementById('cmsAnnText')?.value.trim() || '';

  const pBrand = document.getElementById('cmsPreviewBrand');
  const pSub = document.getElementById('cmsPreviewSub');
  const pLogo = document.getElementById('cmsPreviewLogo');
  const pAnn = document.getElementById('cmsPreviewAnn');

  if (pBrand) pBrand.textContent = brand;
  if (pSub) pSub.textContent = sub;
  if (pLogo) {
    pLogo.innerHTML = (logoUrl && /^https?:\/\/|^\//i.test(logoUrl))
      ? `<img src="${escHtml(logoUrl)}" alt="Logo">`
      : '<i class="fa-solid fa-bell"></i>';
  }
  if (pAnn) pAnn.textContent = (annOn && annText) ? annText.slice(0, 44) : 'Jonli oldindan ko\'rish';
  document.documentElement.setAttribute('data-accent', cmsSelectedAccent);
}

function populateCmsForm(cfg) {
  if (!cfg) return;
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
  setVal('cmsSiteTitle', cfg.siteTitle);
  setVal('cmsBrandName', cfg.brandName);
  setVal('cmsBrandSubtitle', cfg.brandSubtitle);
  setVal('cmsLogoUrl', cfg.logoUrl);
  setVal('cmsLoginHeading', cfg.loginHeading);
  setVal('cmsLoginSubtitle', cfg.loginSubtitle);
  setVal('cmsAnnText', cfg.announcementText);
  setVal('cmsAnnType', cfg.announcementType || 'info');
  setVal('cmsSupportPhone', cfg.supportPhone);
  setVal('cmsSupportTelegram', cfg.supportTelegram);
  setVal('cmsAddress', cfg.address);
  setVal('cmsFooterText', cfg.footerText);

  const annChk = document.getElementById('cmsAnnEnabled');
  if (annChk) annChk.checked = Boolean(cfg.announcementEnabled);

  cmsSelectedAccent = cfg.accentTheme || 'cyan';
  document.querySelectorAll('#cmsAccentGrid .accent-swatch').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-accent') === cmsSelectedAccent);
  });
  updateCmsPreview();
}

document.querySelectorAll('#cmsAccentGrid .accent-swatch').forEach(btn => {
  btn.addEventListener('click', () => {
    cmsSelectedAccent = btn.getAttribute('data-accent') || 'cyan';
    document.querySelectorAll('#cmsAccentGrid .accent-swatch').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    updateCmsPreview();
  });
});

['cmsBrandName', 'cmsBrandSubtitle', 'cmsLogoUrl', 'cmsAnnEnabled', 'cmsAnnText'].forEach(id => {
  const el = document.getElementById(id);
  if (el) el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', updateCmsPreview);
});

document.getElementById('cmsLogoUploadBtn')?.addEventListener('click', () => {
  document.getElementById('cmsLogoFile')?.click();
});

document.getElementById('cmsLogoFile')?.addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (file.size > 2 * 1024 * 1024) return showToast('Rasm hajmi 2MB dan oshmasligi kerak', 'err');
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const res = await api('/api/admin/upload-logo', {
        method: 'POST',
        body: JSON.stringify({ dataUrl: reader.result })
      });
      document.getElementById('cmsLogoUrl').value = res.logoUrl;
      applySiteConfig(res.config);
      updateCmsPreview();
      showToast('Logotip muvaffaqiyatli yuklandi');
    } catch (err) {
      showToast(err.message, 'err');
    }
  };
  reader.readAsDataURL(file);
});

document.getElementById('saveCmsBtn').addEventListener('click', async () => {
  const val = (id) => (document.getElementById(id)?.value || '').trim();
  const payload = {
    siteTitle: val('cmsSiteTitle'),
    brandName: val('cmsBrandName'),
    brandSubtitle: val('cmsBrandSubtitle'),
    logoUrl: val('cmsLogoUrl'),
    accentTheme: cmsSelectedAccent,
    announcementEnabled: Boolean(document.getElementById('cmsAnnEnabled')?.checked),
    announcementText: val('cmsAnnText'),
    announcementType: val('cmsAnnType') || 'info',
    supportPhone: val('cmsSupportPhone'),
    supportTelegram: val('cmsSupportTelegram'),
    address: val('cmsAddress')
  };
  try {
    const res = await api('/api/admin/site-config', { method: 'POST', body: JSON.stringify(payload) });
    applySiteConfig(res.config);
    showToast('Sayt sozlamalari saqlandi');
  } catch (e) { showToast(e.message, 'err'); }
});

document.getElementById('resetCmsDefaultsBtn').addEventListener('click', async () => {
  const ok = await showConfirm({ title: 'Standart sozlamalar', message: 'Sayt brendi va mavzusini dastlabki holatga qaytarasizmi?', okText: 'Qaytarish' });
  if (!ok) return;
  const defaults = {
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
  try {
    const res = await api('/api/admin/site-config', { method: 'POST', body: JSON.stringify(defaults) });
    applySiteConfig(res.config);
    populateCmsForm(res.config);
    showToast('Standart sozlamalar tiklandi');
  } catch (e) { showToast(e.message, 'err'); }
});

// ---------------- AUDIT LOG ----------------
function renderLogsTable() {
  const tbody = document.querySelector('#logTable tbody');
  if (!tbody) return;
  const q = (document.getElementById('logSearchInput')?.value || '').trim().toLowerCase();
  const cat = document.getElementById('logActionFilter')?.value || '';

  const filtered = allLogsCache.filter(l => {
    const meta = ACTION_META[l.action] || { label: l.action, cat: 'admin', cls: 'badge-muted' };
    if (cat && meta.cat !== cat) return false;
    if (q) {
      const hay = `${l.username || ''} ${l.action || ''} ${meta.label} ${l.detail || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" style="text-align:center; padding:24px; color:var(--text-muted);">Yozuvlar topilmadi</td></tr>';
    return;
  }

  tbody.innerHTML = filtered.map(l => {
    const meta = ACTION_META[l.action] || { label: l.action, cls: 'badge-muted' };
    const dt = l.created_at ? new Date(l.created_at).toLocaleString('uz-UZ') : '—';
    return `
      <tr>
        <td style="white-space:nowrap;"><code>${escHtml(dt)}</code></td>
        <td><b>${escHtml(l.username || 'Tizim')}</b></td>
        <td><span class="badge ${meta.cls}">${escHtml(meta.label)}</span></td>
        <td>${escHtml(l.detail || '—')}</td>
      </tr>
    `;
  }).join('');
}

async function loadLogs() {
  if (!currentUser || currentUser.role !== 'admin') return;
  try {
    allLogsCache = await api('/api/admin/audit-log?limit=200');
    renderLogsTable();
  } catch (e) {}
}

document.getElementById('logSearchInput')?.addEventListener('input', renderLogsTable);
document.getElementById('logActionFilter')?.addEventListener('change', renderLogsTable);
document.getElementById('refreshLogBtn')?.addEventListener('click', () => { loadLogs(); showToast('Tarix yangilandi'); });

document.getElementById('exportLogCsvBtn')?.addEventListener('click', () => {
  const rows = [['Vaqt', 'Foydalanuvchi', 'Amal', 'Tafsilot']];
  allLogsCache.forEach(l => {
    const meta = ACTION_META[l.action] || { label: l.action };
    rows.push([
      l.created_at ? new Date(l.created_at).toLocaleString('uz-UZ') : '',
      l.username || 'Tizim',
      meta.label,
      (l.detail || '').replace(/"/g, '""')
    ]);
  });
  const csv = '\uFEFF' + rows.map(r => r.map(v => `"${v}"`).join(',')).join('\r\n');
  downloadBlob(csv, `audit_log_${new Date().toISOString().slice(0, 10)}.csv`, 'text/csv;charset=utf-8;');
  showToast('Tarix CSV formatda yuklab olindi');
});

// ---------------- LOGOUT ----------------
document.getElementById('logoutBtn').addEventListener('click', async () => {
  try { await fetch('/api/logout', { method: 'POST' }); } catch (e) {}
  window.location.href = '/login.html';
});

// ---------------- INIT ----------------
async function init() {
  applyThemeIcons();
  updateClock();
  setInterval(updateClock, 1000);

  try {
    const me = await api('/api/me');
    if (!me.loggedIn) { window.location.href = '/login.html'; return; }
    currentUser = me;
    selectedTargetUserId = me.userId;

    document.body.classList.toggle('is-admin', me.role === 'admin');
    document.body.classList.toggle('is-user', me.role !== 'admin');

    document.getElementById('userLabel').textContent = me.schoolName || me.username;
    document.getElementById('userRoleLabel').textContent = me.role === 'admin' ? 'Administrator' : `@${me.username}`;

    await loadSiteConfig();

    if (me.role === 'admin') {
      await loadUsers();
      bindSchoolSelector('adminScheduleUserSelect', () => { loadSchedule(); loadTemplates(); });
      bindSchoolSelector('adminHolidayUserSelect', () => loadHolidays());
      bindSchoolSelector('adminDeviceUserSelect', () => loadDevice());
      bindSchoolSelector('adminTelegramUserSelect', () => loadTelegramSettings());
    }

    await Promise.all([loadMuteState(), loadSchedule(), loadTemplates(), loadDevice()]);

    setInterval(() => {
      loadDevice();
      if (activeTab === 'device' && currentUser.role === 'admin') loadAllDevices();
    }, 15000);
  } catch (e) {
    console.error('Init error:', e);
  }
}

init();
