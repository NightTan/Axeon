const $ = (id) => document.getElementById(id);
const api = window.launcherAPI;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let appConfig = {};
let settings = {};
let ramInfo = { totalRamGb: 16, freeRamGb: 8, osReserveGb: 4, recommendedRamGb: 8, maxSafeRamGb: 14 };
let lastCrashReportText = '';
let skinViewer = null;
let customHdSkinUrl = null;
let activeLightboxFile = '';
let pingHistory = [42, 38, 45, 41, 44, 39, 43, 40, 46, 42, 39, 41];
let activeTab = 'home';
let ecoFromMain = false;
let launchState = 'idle'; // idle | preparing | running
let lastStep = 0;
let lastPingAt = 0;
let pingInFlight = false;
let countdownTick = null;
let hwAccelAtStartup = false;
const unsubscribers = [];

const LOG_DOM_MAX = 400;
let logLines = [];
let pendingDomLines = [];
let logDomDirty = true;
let logRaf = 0;

const timers = { ping: 0, countdown: 0, toast: 0 };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(timers.toast);
  timers.toast = setTimeout(() => el.classList.add('hidden'), 3500);
}

function isEcoEffective() {
  return ecoFromMain || document.hidden;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_) {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Console (batched, capped at 400 DOM lines, frozen in eco mode)
// ---------------------------------------------------------------------------
function isLogViewLive() {
  return activeTab === 'logs' && !isEcoEffective();
}

function scheduleLogRender() {
  if (!isLogViewLive() || logRaf) return;
  logRaf = requestAnimationFrame(renderLogDom);
}

function buildLogFragment(lines) {
  const frag = document.createDocumentFragment();
  for (const l of lines) frag.appendChild(document.createTextNode(`${l}\n`));
  return frag;
}

function renderLogDom() {
  logRaf = 0;
  const box = $('logOutput');
  if (!box) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
  if (logDomDirty) {
    box.textContent = '';
    box.appendChild(buildLogFragment(logLines));
    logDomDirty = false;
    pendingDomLines = [];
  } else if (pendingDomLines.length) {
    box.appendChild(buildLogFragment(pendingDomLines));
    pendingDomLines = [];
    let excess = box.childNodes.length - LOG_DOM_MAX;
    while (excess-- > 0 && box.firstChild) box.removeChild(box.firstChild);
  }
  if (nearBottom || box.dataset.pinned !== 'false') box.scrollTop = box.scrollHeight;
}

function appendLogLines(lines) {
  if (!Array.isArray(lines) || !lines.length) return;
  const time = new Date().toLocaleTimeString('th-TH', { hour12: false });
  for (const raw of lines) {
    const f = `[${time}] ${raw}`;
    logLines.push(f);
    pendingDomLines.push(f);
  }
  if (logLines.length > LOG_DOM_MAX) logLines.splice(0, logLines.length - LOG_DOM_MAX);
  if (!isLogViewLive()) {
    // Not visible: skip DOM work entirely, re-render once when the console is opened
    logDomDirty = true;
    pendingDomLines = [];
    return;
  }
  if (pendingDomLines.length > LOG_DOM_MAX) {
    logDomDirty = true;
    pendingDomLines = [];
  }
  scheduleLogRender();
}

function appendLog(line) {
  appendLogLines([String(line)]);
}

// ---------------------------------------------------------------------------
// Timers & eco mode
// ---------------------------------------------------------------------------
function startTimers() {
  if (!timers.ping) {
    timers.ping = setInterval(refreshPing, 40000);
    if (Date.now() - lastPingAt > 40000) refreshPing();
  }
  if (!timers.countdown && countdownTick && activeTab === 'home') {
    countdownTick();
    timers.countdown = setInterval(countdownTick, 1000);
  }
}

function stopCountdown() {
  if (timers.countdown) {
    clearInterval(timers.countdown);
    timers.countdown = 0;
  }
}

function stopTimers() {
  if (timers.ping) {
    clearInterval(timers.ping);
    timers.ping = 0;
  }
  stopCountdown();
}

function applyEcoState() {
  const eco = isEcoEffective();
  document.body.classList.toggle('eco', eco);
  $('ecoBadge').classList.toggle('hidden', !ecoFromMain);
  if (eco) {
    stopTimers();
    skinViewer?.pause('eco');
  } else {
    startTimers();
    skinViewer?.resume('eco');
    if (activeTab === 'logs') {
      logDomDirty = true;
      scheduleLogRender();
    }
  }
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------
function switchTab(tabName) {
  activeTab = tabName;
  document.querySelectorAll('.nav-btn[data-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });

  // 3D skin renders only on the Overview tab
  if (tabName === 'home') skinViewer?.resume('tab');
  else skinViewer?.pause('tab');

  if (tabName === 'home' && !isEcoEffective()) startTimers();
  else stopCountdown();

  if (tabName === 'logs') {
    logDomDirty = true;
    scheduleLogRender();
  }
  if (tabName === 'screenshots') refreshScreenshots();
  if (tabName === 'settings') refreshRamInfo();
}

// ---------------------------------------------------------------------------
// Launch bar
// ---------------------------------------------------------------------------
function setLaunchStep(stepNum, mode = 'active') {
  lastStep = stepNum;
  document.querySelectorAll('.lb-step').forEach((el) => {
    const n = Number(el.dataset.step);
    el.classList.toggle('done', n < stepNum);
    el.classList.toggle('active', n === stepNum && mode === 'active');
    el.classList.toggle('error', n === stepNum && mode === 'error');
  });
  document.querySelectorAll('.lb-connector').forEach((el, i) => {
    el.classList.toggle('done', i + 2 <= stepNum);
  });
}

function setProgressBar(pct) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  $('progressFill').style.transform = `scaleX(${clamped / 100})`;
  $('progressPct').textContent = `${clamped}%`;
}

function setSpeed(mbps, visible) {
  const el = $('progressSpeed');
  if (!visible) {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  el.textContent = `${(Number(mbps) || 0).toFixed(mbps >= 10 ? 0 : 1)} MB/s`;
}

function setPlayButtonState(state) {
  launchState = state === 'preparing' || state === 'running' ? state : 'idle';
  const btn = $('btnPlay');
  const icon = $('playBtnIcon');
  const label = $('playBtnLabel');
  btn.classList.remove('state-ready', 'state-preparing', 'state-running');
  $('launchBar').dataset.state = launchState;

  if (state === 'preparing') {
    btn.disabled = true;
    btn.classList.add('state-preparing');
    icon.innerHTML = '<span class="spin-icon"></span>';
    label.textContent = 'กำลังเตรียมไฟล์';
    $('btnCancelLaunch').classList.remove('hidden');
    $('btnCancelLaunch').disabled = false;
  } else if (state === 'running') {
    btn.disabled = true;
    btn.classList.add('state-running');
    icon.innerHTML = '<span class="pulse-dot online"></span>';
    label.textContent = 'กำลังเล่นอยู่';
    $('btnCancelLaunch').classList.add('hidden');
    setSpeed(0, false);
  } else {
    const locked = activeInstance && activeInstance.restricted && !activeInstance.allowed && activeInstance.accessCode !== 'login';
    btn.disabled = Boolean(locked);
    btn.classList.add('state-ready');
    btn.classList.toggle('state-locked', Boolean(locked));
    icon.textContent = locked ? '🔒' : '▶';
    label.textContent = locked ? 'ไม่มีสิทธิ์เข้า' : 'เข้าสู่เกม';
    btn.title = locked ? activeInstance.accessReason : '';
    $('btnCancelLaunch').classList.add('hidden');
    setSpeed(0, false);
  }
  renderInstanceSwitcher();
}

// ---------------------------------------------------------------------------
// Instances (Avasan / Wikrit / ...)
// ---------------------------------------------------------------------------
let instances = [];
let activeInstance = null;

function renderInstanceSwitcher() {
  const wrap = $('instanceSwitcher');
  if (!wrap) return;
  wrap.classList.toggle('hidden', instances.length < 2);
  const busy = launchState !== 'idle';
  wrap.innerHTML = instances
    .map((i) => {
      const icon = i.logo
        ? `<img src="${escapeHtml(i.logo)}" alt="" />`
        : escapeHtml(i.monogram || i.shortName.charAt(0));
      const lock = i.restricted ? `<span class="inst-lock" title="${escapeHtml(i.allowed ? 'คุณมีสิทธิ์เข้า' : i.accessReason)}">${i.allowed ? '🔓' : '🔒'}</span>` : '';
      return `<button class="inst-tab${activeInstance && i.id === activeInstance.id ? ' active' : ''}" role="tab" data-id="${escapeHtml(i.id)}" style="--inst-accent:${escapeHtml(i.accent || '#2DD4BF')}" ${busy ? 'disabled' : ''}>
        <span class="inst-icon">${icon}</span>
        <span class="inst-meta"><span>${escapeHtml(i.shortName)}${lock}</span><small>MC ${escapeHtml(i.minecraftVersion)} • ${escapeHtml(loaderName(i.modLoader))}</small></span>
      </button>`;
    })
    .join('');
}

function javaMajorFor(mc) {
  const [, minor = 0, patch = 0] = String(mc || '').split('.').map(Number);
  if (minor > 20 || (minor === 20 && patch >= 5)) return 21;
  return minor >= 17 ? 17 : 8;
}

function loaderName(id) {
  return { forge: 'Forge', neoforge: 'NeoForge', fabric: 'Fabric' }[String(id || '').toLowerCase()] || id || '';
}

function applyInstanceToHero() {
  const i = activeInstance;
  if (!i) return;
  const isDefault = i.id === 'avasan';
  const hero = document.querySelector('.hero-banner');
  hero?.style.setProperty('--inst-accent', i.accent || '#2DD4BF');
  $('serverTitle').textContent = i.name;
  $('heroSeason').textContent = i.subtitle || (isDefault ? appConfig.seasonLabel || '' : '');
  $('tbTitle').textContent = isDefault ? appConfig.gameWindowTitle || 'Avasan Project' : i.shortName;
  const useImg = Boolean(i.logo);
  $('heroLogo').classList.toggle('hidden', !useImg);
  if (useImg) $('heroLogo').src = i.logo;
  $('heroMonogram').classList.toggle('hidden', useImg);
  $('heroMonogram').textContent = i.monogram || i.shortName.charAt(0);
  $('heroEmblem').classList.toggle('monogram', !useImg);
  $('heroBadge').textContent = isDefault ? 'SS2' : { neoforge: 'NEO', forge: 'FORGE', fabric: 'FABRIC' }[i.modLoader] || 'MC';
  $('lbLoaderName').textContent = loaderName(i.modLoader) || 'Loader';
  $('sbJava').textContent = settings.javaPath ? 'Java กำหนดเอง' : `Java ${javaMajorFor(i.minecraftVersion)} อัตโนมัติ`;
  $('heroLockPill').classList.toggle('hidden', !i.restricted);
  const note = $('heroAccessNote');
  note.classList.toggle('hidden', !i.restricted);
  note.classList.toggle('ok', Boolean(i.allowed));
  note.textContent = i.allowed ? 'คุณอยู่ในรายชื่อผู้เล่นที่มีสิทธิ์ ✓' : i.accessReason || '';
  $('heroEventCard').classList.toggle('hidden', !isDefault || !appConfig.nextEvent || appConfig.nextEvent.enabled === false);
  $('btnCopyIp').classList.toggle('hidden', !settings.serverIp);
  if (launchState === 'idle') setPlayButtonState('ready');
}

async function refreshInstancesUI() {
  try {
    const res = await api.listInstances();
    instances = res.instances || [];
    activeInstance = instances.find((i) => i.id === res.activeId) || instances[0] || null;
    renderInstanceSwitcher();
    applyInstanceToHero();
  } catch (_) {}
}

async function switchInstance(id) {
  if (!id || (activeInstance && id === activeInstance.id)) return;
  const res = await api.switchInstance(id);
  if (!res.ok) {
    showToast(res.error);
    return;
  }
  settings = res.settings;
  activeInstance = res.instance;
  instances = instances.map((i) => (i.id === res.instance.id ? res.instance : i));
  renderInstanceSwitcher();
  applyInstanceToHero();
  updateHeroBadges();
  $('modpackMeta').textContent = 'ยังไม่ได้ซิงก์ในรอบนี้';
  $('heroPackPill').textContent = 'Modpack พร้อมซิงก์';
  pingHistory = [];
  renderPingBars();
  setLaunchStep(0);
  setProgressBar(0);
  renderNews(activeInstance.id === 'avasan' ? appConfig.news : []);
  refreshPing();
  showToast(`สลับไปที่ ${res.instance.shortName}`);
}

function handleProgress(p) {
  if (!p) return;
  $('progressText').textContent = p.text || '';
  if (p.stage === 'idle') {
    setProgressBar(p.percent);
    if (p.percent >= 100) setLaunchStep(5);
    else if (lastStep > 0 && lastStep < 5) setLaunchStep(lastStep, 'error');
    setSpeed(0, false);
    return;
  }
  setProgressBar(p.inLaunch ? p.overall : p.percent);
  if (p.step) setLaunchStep(p.step);
  if (typeof p.speedMBps === 'number' && (launchState === 'preparing' || p.stage === 'sync')) {
    setSpeed(p.speedMBps, true);
  }
}

async function startLaunch() {
  if (launchState !== 'idle') return;
  $('crashModal').classList.add('hidden');
  const auth = await api.getAuthState();
  if (!auth) {
    $('accountModal').classList.remove('hidden');
    showToast('กรุณาเข้าสู่ระบบก่อนเริ่มเกม');
    return;
  }
  setPlayButtonState('preparing');
  setLaunchStep(1);
  setProgressBar(0);
  setSpeed(0, true);
  const res = await api.launchGame();
  if (!res.ok) {
    if (!res.cancelled) showToast(res.error || 'เปิดเกมไม่สำเร็จ');
    if (launchState === 'preparing') setPlayButtonState('ready');
  }
}

async function cancelLaunch() {
  const btn = $('btnCancelLaunch');
  btn.disabled = true;
  const res = await api.cancelLaunch();
  if (res.ok) showToast('กำลังยกเลิกการเปิดเกม...');
  else btn.disabled = false;
}

// ---------------------------------------------------------------------------
// RAM (quick selector + smart bar)
// ---------------------------------------------------------------------------
function computeEffectiveRam(ramGb, preset) {
  let ram = Math.max(2, Math.min(32, Math.round(Number(ramGb) || ramInfo.recommendedRamGb)));
  if (preset === 'lowspec') ram = Math.min(ram, Math.max(2, ramInfo.totalRamGb - 4));
  return Math.min(ram, ramInfo.maxSafeRamGb);
}

function getSelectedPreset() {
  const el = document.querySelector('input[name="perfPreset"]:checked');
  return el ? el.value : settings.perfPreset || 'balanced';
}

function updateRamSelectors() {
  const preset = getSelectedPreset();
  const chosen = Number(settings.ramGb) || ramInfo.recommendedRamGb;
  const effective = computeEffectiveRam(chosen, preset);
  const total = Math.max(1, ramInfo.totalRamGb);
  const osReserve = ramInfo.osReserveGb;

  $('sbRam').textContent = `แรม ${effective} GB`;
  $('ramValue').textContent = effective !== chosen ? `${chosen} GB → ใช้จริง ${effective} GB` : `${chosen} GB`;
  $('ramSlider').value = chosen;
  document.querySelectorAll('.ram-opt').forEach((btn) => {
    const val = Number(btn.dataset.ram);
    btn.classList.toggle('active', val === chosen);
    btn.disabled = val > ramInfo.maxSafeRamGb;
    btn.title = btn.disabled ? `เครื่องคุณมี RAM ${ramInfo.totalRamGb} GB — ตั้งค่านี้ไม่ได้` : '';
  });

  // Smart bar: [OS reserved | Minecraft | Free]
  const overflow = effective + osReserve > total;
  const mcW = Math.min(effective, total);
  const osW = overflow ? Math.max(0, total - mcW) : osReserve;
  const freeW = Math.max(0, total - osW - mcW);
  $('ramBarOs').style.flexGrow = String(osW);
  $('ramBarMc').style.flexGrow = String(mcW);
  $('ramBarFree').style.flexGrow = String(freeW);
  $('ramLegOs').textContent = `${osReserve} GB`;
  $('ramLegMc').textContent = `${effective} GB`;
  $('ramLegFree').textContent = `${Math.max(0, Math.round((total - osReserve - effective) * 10) / 10)} GB`;

  const warn = $('ramWarning');
  const bar = document.querySelector('.ram-bar');
  warn.classList.remove('level-ok', 'level-warn', 'level-danger');
  bar.classList.remove('level-warn', 'level-danger');
  const leftForOs = total - effective;
  if (overflow) {
    warn.textContent = `อันตราย: เหลือ RAM ให้ Windows แค่ ${leftForOs} GB (ควรเหลือ ≥ ${osReserve} GB) — เสี่ยงเครื่องค้างหรือเกมกระตุกหนัก แนะนำ ${ramInfo.recommendedRamGb} GB`;
    warn.classList.add('level-danger');
    bar.classList.add('level-danger');
  } else if (effective > ramInfo.recommendedRamGb + 2 || (ramInfo.freeRamGb && effective > ramInfo.freeRamGb + 1)) {
    warn.textContent = `ค่อนข้างสูง: ตอนนี้เครื่องว่าง ~${ramInfo.freeRamGb} GB ถ้าเปิด Discord/เบราว์เซอร์ค้างไว้อาจกระตุก แนะนำ ${ramInfo.recommendedRamGb} GB`;
    warn.classList.add('level-warn');
    bar.classList.add('level-warn');
  } else {
    warn.textContent = `เหมาะสำหรับเครื่องคุณ (RAM ${total} GB • แนะนำ ${ramInfo.recommendedRamGb} GB)${effective !== chosen ? ' • Low-Spec จำกัดให้อัตโนมัติ' : ''}`;
    warn.classList.add('level-ok');
  }
}

async function refreshRamInfo() {
  try {
    ramInfo = await api.getSystemRamInfo();
    updateRamSelectors();
  } catch (_) {}
}

// ---------------------------------------------------------------------------
// Hero / event countdown
// ---------------------------------------------------------------------------
function updateHeroBadges() {
  $('serverAddressText').textContent = `${settings.serverIp}:${settings.serverPort}`;
  $('sbServer').textContent = `เซิร์ฟเวอร์: ${settings.serverIp}`;
  $('versionPill').textContent = `MC ${settings.minecraftVersion}`;
  const loaderLabel = (settings.modLoader || 'forge').replace(/^./, (c) => c.toUpperCase());
  const lv = settings.modLoaderVersion && settings.modLoaderVersion !== 'latest' ? settings.modLoaderVersion : 'ล่าสุด';
  $('loaderPill').textContent = `${loaderName(settings.modLoader) || loaderLabel} ${lv}`;
  $('serverAddressText').textContent = settings.serverIp ? `${settings.serverIp}:${settings.serverPort}` : '-';
  $('sbServer').textContent = settings.serverIp ? `เซิร์ฟเวอร์: ${settings.serverIp}` : 'เซิร์ฟเวอร์: - (ไม่ auto-join)';
}

function setupEventCountdown() {
  const ev = appConfig.nextEvent;
  if (!ev || ev.enabled === false) {
    $('heroEventCard')?.classList.add('hidden');
    countdownTick = null;
    return;
  }
  $('eventKicker').textContent = ev.label || 'อีเวนต์ถัดไป';
  $('eventTitle').textContent = ev.title || 'บอสโลก: Axeon Warden';
  $('eventSub').textContent = ev.location || 'วันนี้ 21:00 น. • โซน Spawn';

  const timerEl = $('eventTimer');
  let lastText = '';
  countdownTick = () => {
    const now = new Date();
    const target = new Date(now);
    target.setHours(ev.dailyHour ?? 21, ev.dailyMinute ?? 0, 0, 0);
    if (target <= now) target.setDate(target.getDate() + 1);
    const diff = Math.max(0, Math.floor((target - now) / 1000));
    const h = String(Math.floor(diff / 3600)).padStart(2, '0');
    const m = String(Math.floor((diff % 3600) / 60)).padStart(2, '0');
    const s = String(diff % 60).padStart(2, '0');
    const text = `${h}:${m}:${s}`;
    if (text !== lastText) {
      lastText = text;
      timerEl.textContent = text;
    }
  };
}

// ---------------------------------------------------------------------------
// Profile / server status / news
// ---------------------------------------------------------------------------
function renderProfile(profile) {
  if (!profile) {
    $('accountSignedOut').classList.remove('hidden');
    $('accountSignedIn').classList.add('hidden');
    $('topAvatar').classList.add('hidden');
    $('topAccountName').textContent = 'เข้าสู่ระบบ';
    $('skinPlayerName').textContent = 'AVASAN Player';
    if (!customHdSkinUrl) skinViewer?.loadPlayer('MHF_Steve');
    return;
  }
  const avatarUrl = `https://mc-heads.net/avatar/${encodeURIComponent(profile.name)}/64`;
  $('accountSignedOut').classList.add('hidden');
  $('accountSignedIn').classList.remove('hidden');
  $('playerName').textContent = profile.name;
  $('playerType').textContent = profile.type === 'microsoft' ? 'Microsoft Account' : 'Offline Dev Mode';
  $('playerAvatar').src = avatarUrl;
  $('topAvatar').src = avatarUrl;
  $('topAvatar').classList.remove('hidden');
  $('topAccountName').textContent = profile.name;
  $('skinPlayerName').textContent = profile.name;
  if (customHdSkinUrl) skinViewer?.loadTextureUrl(customHdSkinUrl);
  else skinViewer?.loadPlayer(profile.name);
  refreshInstancesUI();
}

function renderPingBars() {
  const wrap = $('pingBars');
  if (!wrap) return;
  const maxMs = Math.max(120, ...pingHistory);
  wrap.innerHTML = pingHistory
    .map((ms) => {
      const pct = Math.max(18, Math.min(100, Math.round((ms / maxMs) * 100)));
      return `<div class="ping-bar" style="height:${pct}%" title="${Number(ms)} ms"></div>`;
    })
    .join('');
}

function renderOnlinePlayers(totalOnline, sample) {
  $('prCount').textContent = String(totalOnline || 0);
  const list = $('onlinePlayersList');
  list.textContent = '';
  if (!sample.length) {
    const empty = document.createElement('div');
    empty.className = 'muted small';
    empty.textContent = totalOnline > 0 ? `มีผู้เล่นออนไลน์ ${totalOnline} คน` : 'ยังไม่มีผู้เล่นออนไลน์ตอนนี้';
    list.appendChild(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const p of sample) {
    const name = String(p.name || '');
    const row = document.createElement('div');
    row.className = 'online-row';
    row.innerHTML = `
      <img src="https://mc-heads.net/avatar/${encodeURIComponent(name)}/48" alt="" loading="lazy" />
      <div>
        <div class="online-name">${escapeHtml(name)}</div>
        <div class="online-sub">กำลังเล่นอยู่ในเซิร์ฟ</div>
      </div>
    `;
    frag.appendChild(row);
  }
  list.appendChild(frag);
}

async function refreshPing() {
  if (pingInFlight) return;
  if (!settings.serverIp) {
    $('statusDot').classList.remove('online');
    $('statusText').textContent = 'ไม่มีเซิร์ฟเวอร์';
    $('tbPingText').textContent = 'เล่นแบบเลือกเอง';
    $('playersText').textContent = '-';
    $('serverHealthTag').textContent = 'ยังไม่ตั้ง IP';
    $('cardStatusVal').textContent = 'ไม่มี IP';
    $('cardStatusVal').style.color = 'var(--text-dim)';
    $('cardPingVal').textContent = '- ms';
    $('cardPlayersVal').textContent = '-';
    renderOnlinePlayers(0, []);
    return;
  }
  pingInFlight = true;
  lastPingAt = Date.now();
  let res;
  try {
    res = await api.pingServer(settings.serverIp, settings.serverPort);
  } catch (_) {
    res = { online: false };
  } finally {
    pingInFlight = false;
  }
  const dot = $('statusDot');
  if (res && res.online) {
    dot.classList.add('online');
    $('statusText').textContent = 'ออนไลน์';
    $('tbPingText').textContent = `ปิง ${res.latency}ms`;
    $('playersText').textContent = `${res.playersOnline}/${res.playersMax} คน`;
    $('serverHealthTag').textContent = res.latency < 120 ? 'ปกติ' : 'ปิงสูงเล็กน้อย';
    $('cardStatusVal').textContent = 'ออนไลน์';
    $('cardStatusVal').style.color = 'var(--ok)';
    $('cardPingVal').textContent = `${res.latency}ms`;
    $('cardPlayersVal').textContent = `${res.playersOnline}/${res.playersMax}`;
    pingHistory.push(res.latency);
    if (pingHistory.length > 14) pingHistory.shift();
    renderPingBars();
    renderOnlinePlayers(res.playersOnline, res.playersSample || []);
  } else {
    dot.classList.remove('online');
    $('statusText').textContent = 'ออฟไลน์';
    $('tbPingText').textContent = 'ปิง - ms';
    $('playersText').textContent = '0/60 คน';
    $('serverHealthTag').textContent = 'ออฟไลน์';
    $('cardStatusVal').textContent = 'ออฟไลน์';
    $('cardStatusVal').style.color = 'var(--danger)';
    $('cardPingVal').textContent = '- ms';
    $('cardPlayersVal').textContent = '0/60';
    renderOnlinePlayers(0, []);
  }
}

function renderNews(items) {
  const wrap = $('newsList');
  wrap.textContent = '';
  const list = Array.isArray(items) ? items : [];
  if (!list.length) {
    wrap.innerHTML = '<div class="news-item"><div class="news-body"><p class="muted">ยังไม่มีประกาศใหม่จากเซิร์ฟเวอร์</p></div></div>';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const n of list) {
    const tag = String(n.tag || 'ประกาศ');
    let badgeCls = '';
    if (/อีเวนต์|event/i.test(tag)) badgeCls = 'badge-event';
    else if (/ปิด|ปรับปรุง|maint/i.test(tag)) badgeCls = 'badge-maint';
    const item = document.createElement('article');
    item.className = 'news-item';
    item.innerHTML = `
      <div class="news-badge ${badgeCls}">${escapeHtml(tag)}</div>
      <div class="news-body">
        <h3>${escapeHtml(n.title)}</h3>
        <p>${escapeHtml(n.body)}</p>
        <div class="news-date">${escapeHtml(n.date)}</div>
      </div>
    `;
    frag.appendChild(item);
  }
  wrap.appendChild(frag);
}

function applyMaintenance(maintenance) {
  if (maintenance && maintenance.enabled) {
    $('maintenanceText').textContent = maintenance.message || 'เซิร์ฟเวอร์กำลังปิดปรับปรุงชั่วคราว';
    $('maintenanceBanner').classList.remove('hidden');
  } else {
    $('maintenanceBanner').classList.add('hidden');
  }
}

async function runModSyncUI() {
  if (launchState !== 'idle') return;
  setPlayButtonState('preparing');
  $('btnCancelLaunch').classList.add('hidden');
  setLaunchStep(1);
  setProgressBar(5);
  $('progressText').textContent = 'กำลังตรวจไฟล์มอดและอัปเดตจากเซิร์ฟเวอร์...';

  let res;
  try {
    res = await api.syncMods();
  } catch (err) {
    res = { ok: false, error: err.message };
  }
  setPlayButtonState('ready');

  if (res.ok && !res.skipped) {
    setLaunchStep(5);
    setProgressBar(100);
    $('progressText').textContent = res.unchanged && !res.downloaded
      ? 'แพ็กเกมเป็นเวอร์ชันล่าสุดแล้ว • พร้อมเข้าเล่น'
      : 'ซิงก์มอดและ Config เสร็จสมบูรณ์ • พร้อมเข้าเล่น';
    const timeStr = new Date().toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', hour12: false });
    $('heroPackPill').textContent = `Modpack • ${res.total} ไฟล์`;
    $('modpackMeta').innerHTML = `ไฟล์แพ็กทั้งหมด ${Number(res.total) || 0} ไฟล์ • อัปเดต ${Number(res.downloaded) || 0} รายการ<br/>ซิงก์ล่าสุดเวลา ${escapeHtml(timeStr)} น.`;
    if (Array.isArray(res.remoteNews)) renderNews(res.remoteNews);
    applyMaintenance(res.maintenance);
    if (res.downloaded > 0 || res.removed > 0) {
      showToast(`อัปเดตแพ็กเกมแล้ว (โหลด ${res.downloaded}, ลบ ${res.removed})`);
    }
  } else if (res.ok && res.skipped) {
    setLaunchStep(5);
    setProgressBar(100);
    $('progressText').textContent = 'พร้อมเข้าสู่เซิร์ฟเวอร์';
  } else if (!res.ok) {
    setLaunchStep(1, 'error');
    $('progressText').textContent = `ซิงก์ไม่สำเร็จ: ${res.error}`;
    showToast(`ซิงก์ไม่สำเร็จ: ${res.error}`);
  }
}

// ---------------------------------------------------------------------------
// Screenshots
// ---------------------------------------------------------------------------
async function refreshScreenshots() {
  const grid = $('screenshotsGrid');
  if (!grid) return;
  const items = await api.listScreenshots();
  grid.textContent = '';
  if (!items.length) {
    grid.innerHTML = '<div class="panel-card"><p class="muted">ยังไม่มีภาพถ่ายในเกม — กดปุ่ม F2 ระหว่างเล่นเพื่อถ่ายภาพแล้วจะมาโผล่ที่นี่อัตโนมัติ</p></div>';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'ss-card';
    card.innerHTML = `
      <img class="ss-thumb" src="${escapeHtml(item.fileUrl)}" alt="" loading="lazy" decoding="async" />
      <div class="ss-foot">
        <span class="ss-name">${escapeHtml(item.name)}</span>
        <div class="btn-group">
          <button class="btn btn-accent btn-xs btn-copy-ss">คัดลอก</button>
          <button class="btn btn-danger btn-xs btn-del-ss">ลบ</button>
        </div>
      </div>
    `;
    card.querySelector('.ss-thumb').addEventListener('click', () => {
      activeLightboxFile = item.name;
      $('ssPreviewImg').src = item.fileUrl;
      $('ssPreviewName').textContent = `${item.name} (${item.sizeKb} KB)`;
      $('ssModal').classList.remove('hidden');
    });
    card.querySelector('.btn-copy-ss').addEventListener('click', async () => {
      const res = await api.copyScreenshotImage(item.name);
      showToast(res.ok ? 'คัดลอกรูปแล้ว กด Ctrl+V วางใน Discord ได้เลย!' : 'คัดลอกรูปไม่สำเร็จ');
    });
    card.querySelector('.btn-del-ss').addEventListener('click', async () => {
      await api.deleteScreenshot(item.name);
      showToast(`ลบภาพ ${item.name} แล้ว`);
      refreshScreenshots();
    });
    frag.appendChild(card);
  }
  grid.appendChild(frag);
}

// ---------------------------------------------------------------------------
// Discord status
// ---------------------------------------------------------------------------
function renderDiscordStatus(st) {
  if (!st) return;
  const badge = $('discordStatusBadge');
  const detail = $('discordStatusDetail');
  const sb = $('sbDiscord');

  let color = 'var(--event)';
  let bg = 'rgba(251, 191, 36, 0.12)';
  let border = 'rgba(251, 191, 36, 0.35)';
  if (st.state === 'connected') {
    color = 'var(--accent)';
    bg = 'rgba(45, 212, 191, 0.14)';
    border = 'rgba(45, 212, 191, 0.38)';
  } else if (st.state === 'error' || st.state === 'no_discord' || st.state === 'admin_mismatch') {
    color = 'var(--danger)';
    bg = 'rgba(248, 113, 113, 0.12)';
    border = 'rgba(248, 113, 113, 0.35)';
  }

  if (badge) {
    badge.textContent = st.connectedUser ? `เชื่อมต่อแล้ว (${st.connectedUser})` : (st.label || 'กำลังตรวจสอบ');
    badge.style.color = color;
    badge.style.background = bg;
    badge.style.borderColor = border;
  }
  if (detail) {
    detail.textContent = st.detail || '';
  }
  if (sb) {
    sb.textContent = `Discord: ${st.label || 'กำลังเช็ก...'}`;
    sb.style.color = color;
  }
}

// ---------------------------------------------------------------------------
// Crash modal
// ---------------------------------------------------------------------------
function showCrashModal(report) {
  lastCrashReportText = report.fullReport || report.logExcerpt || logLines.join('\n');
  $('crashTitle').textContent = report.title || 'ตัวเกมปิดตัวลงผิดปกติ';
  $('crashCode').textContent = `exit code ${report.code}`;
  $('crashCause').textContent = report.cause || '-';
  $('crashAdvice').textContent = report.advice || '-';
  $('crashReportName').textContent = report.crashReportName ? `• ${report.crashReportName}` : '';
  const keyLines = Array.isArray(report.keyLines) && report.keyLines.length
    ? report.keyLines.join('\n')
    : (report.logExcerpt || '').split('\n').slice(-12).join('\n') || 'ไม่พบบรรทัดผิดพลาดที่ชัดเจน';
  $('crashKeyLines').textContent = keyLines;
  $('crashModal').classList.remove('hidden');
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
function setRadio(name, value) {
  const el = document.querySelector(`input[name="${name}"][value="${value}"]`);
  if (el) el.checked = true;
}

function getRadio(name, fallback) {
  const el = document.querySelector(`input[name="${name}"]:checked`);
  return el ? el.value : fallback;
}

function applySettingsToForm() {
  $('inputJavaPath').value = settings.javaPath || '';
  $('chkAutoJoin').checked = Boolean(settings.autoJoinServer);
  $('chkBoostPriority').checked = settings.boostPriority !== false;
  $('chkDisableHwAccel').checked = Boolean(settings.disableHwAccel);
  setRadio('perfPreset', settings.perfPreset || 'balanced');
  setRadio('onGameLaunch', settings.onGameLaunch || 'tray');
  $('sbJava').textContent = settings.javaPath ? 'Java กำหนดเอง' : `Java ${javaMajorFor(settings.minecraftVersion)} อัตโนมัติ`;
}

function updateHwAccelNotice() {
  $('hwAccelNotice').classList.toggle('hidden', Boolean(settings.disableHwAccel) === hwAccelAtStartup);
}

async function saveSettingPartial(patch, toastMsg) {
  settings = await api.saveSettings(patch);
  updateRamSelectors();
  updateHwAccelNotice();
  if (toastMsg) showToast(toastMsg);
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Launcher self-update banner
// ---------------------------------------------------------------------------
const updateUi = { manual: false, dismissed: false, lastState: null };

function setHidden(id, hidden) {
  const el = $(id);
  if (el) el.classList.toggle('hidden', hidden);
}

function renderUpdateState(s) {
  if (!s || !s.state) return;
  const banner = $('updateBanner');
  const text = $('updateBannerText');
  const btnCheck = $('btnCheckUpdate');
  if (!banner || !text) return;
  const prev = updateUi.lastState;
  updateUi.lastState = s.state;
  if (s.state !== prev) updateUi.dismissed = false;

  const policyLine = s.required
    ? (s.policyMessage || `เซิร์ฟเวอร์ต้องการ Launcher v${s.minVersion} ขึ้นไป (ตอนนี้ v${s.currentVersion})`)
    : '';

  let show = false;
  let tone = 'banner-update';
  let msg = s.message || '';
  let showTrack = false;
  const buttons = { btnInstallUpdate: false, btnRetryUpdate: false, btnManualUpdate: false, btnUpdaterLog: false, btnDismissUpdate: false };

  switch (s.state) {
    case 'checking':
      show = updateUi.manual || s.required;
      break;
    case 'downloading': {
      show = true;
      showTrack = true;
      const size = s.totalMb ? ` • ${s.transferredMb}/${s.totalMb} MB` : '';
      const speed = s.speedMBps ? ` • ${s.speedMBps} MB/s` : '';
      msg = `กำลังดาวน์โหลด Launcher v${s.version || ''} ${s.percent || 0}%${size}${speed}`;
      break;
    }
    case 'ready':
      show = true;
      msg = s.required ? `${policyLine} — อัปเดต v${s.version} พร้อมแล้ว` : `Launcher v${s.version} พร้อมติดตั้งแล้ว`;
      buttons.btnInstallUpdate = true;
      buttons.btnDismissUpdate = !s.force;
      break;
    case 'installing':
      show = true;
      break;
    case 'error':
      show = updateUi.manual || s.required;
      tone = 'banner-error';
      msg = `อัปเดต Launcher ไม่สำเร็จ: ${s.error || s.message}`;
      buttons.btnRetryUpdate = true;
      buttons.btnManualUpdate = true;
      buttons.btnUpdaterLog = true;
      buttons.btnDismissUpdate = !s.force;
      break;
    case 'latest':
      if (updateUi.manual) showToast(s.message || 'ตัวรันเชอร์เป็นเวอร์ชันล่าสุดแล้ว');
      if (s.required) {
        // Server wants a version that isn't on GitHub yet / can't be found
        show = true;
        tone = 'banner-warn';
        msg = `${policyLine} — ยังหาไฟล์อัปเดตไม่เจอ ลองดาวน์โหลดเอง`;
        buttons.btnManualUpdate = true;
        buttons.btnRetryUpdate = true;
      }
      break;
    case 'dev':
      if (updateUi.manual) showToast(s.message);
      break;
    default:
      break;
  }

  if (s.required && s.state !== 'error' && s.state !== 'latest' && s.state !== 'ready') {
    tone = 'banner-warn';
    if (s.state !== 'downloading' && s.state !== 'installing') msg = policyLine;
  }

  if (['latest', 'dev', 'error', 'ready'].includes(s.state)) updateUi.manual = false;

  banner.classList.remove('banner-update', 'banner-warn', 'banner-error');
  banner.classList.add(tone);
  text.textContent = msg;
  text.title = msg;
  setHidden('updateBannerTrack', !showTrack);
  const fill = $('updateBannerFill');
  if (fill) fill.style.transform = `scaleX(${Math.max(0, Math.min(100, s.percent || 0)) / 100})`;
  for (const [id, visible] of Object.entries(buttons)) setHidden(id, !visible);
  banner.classList.toggle('hidden', !show || (updateUi.dismissed && !s.force));

  if (btnCheck) {
    btnCheck.disabled = s.state === 'checking' || s.state === 'installing';
    btnCheck.classList.toggle('has-update', s.state === 'ready');
    btnCheck.classList.toggle('is-error', s.state === 'error');
    btnCheck.textContent = s.state === 'checking' ? '… เช็คอยู่'
      : s.state === 'downloading' ? `↓ ${s.percent || 0}%`
      : s.state === 'ready' ? '★ ติดตั้ง'
      : '↻ อัปเดต';
    btnCheck.title = s.state === 'error' ? `อัปเดตไม่สำเร็จ: ${s.error || ''}` : `Launcher v${s.currentVersion || ''} — เช็คอัปเดต`;
  }
}

function on(id, evt, fn) {
  const el = $(id);
  if (el) el.addEventListener(evt, fn);
}

async function init() {
  renderPingBars();

  document.querySelectorAll('.nav-btn[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  on('btnMinimize', 'click', () => api.minimizeWindow());
  on('btnClose', 'click', () => api.closeWindow());
  on('hudServerPill', 'click', refreshPing);
  on('btnRefreshPing', 'click', refreshPing);
  on('btnOpenLogsBar', 'click', () => switchTab('logs'));

  on('btnAccountChip', 'click', () => $('accountModal').classList.remove('hidden'));
  on('btnCloseAccountModal', 'click', () => $('accountModal').classList.add('hidden'));
  on('accountModal', 'click', (e) => {
    if (e.target === $('accountModal')) $('accountModal').classList.add('hidden');
  });

  on('btnCheckUpdate', 'click', async () => {
    if (updateUi.lastState === 'ready') {
      const r = await api.installAppUpdate();
      if (r && !r.ok && r.error) showToast(r.error);
      return;
    }
    updateUi.manual = true;
    updateUi.dismissed = false;
    const res = await api.checkAppUpdate();
    if (res && res.state === 'downloading') showToast(`กำลังดาวน์โหลด Launcher v${res.version || ''} อยู่แล้ว`);
    if (res && res.state === 'ready') showToast('อัปเดตพร้อมแล้ว กด "รีสตาร์ตเพื่อติดตั้ง"');
  });
  on('btnInstallUpdate', 'click', async () => {
    const res = await api.installAppUpdate();
    if (res && !res.ok && res.error) showToast(res.error);
  });
  on('btnRetryUpdate', 'click', () => {
    updateUi.manual = true;
    api.checkAppUpdate();
  });
  on('btnManualUpdate', 'click', () => api.openUpdateDownloadPage());
  on('btnUpdaterLog', 'click', () => api.openUpdaterLog());
  on('btnDismissUpdate', 'click', () => {
    updateUi.dismissed = true;
    $('updateBanner').classList.add('hidden');
  });

  unsubscribers.push(api.onUpdateStatus(renderUpdateState));
  api.getUpdateState().then(renderUpdateState).catch(() => {});

  unsubscribers.push(api.onRemoteMeta(({ news, maintenance }) => {
    if (Array.isArray(news)) renderNews(news);
    applyMaintenance(maintenance);
  }));

  // Crash modal
  unsubscribers.push(api.onCrashReport(showCrashModal));
  on('btnCopyCrashLog', 'click', async () => {
    const ok = await copyText(lastCrashReportText || logLines.join('\n'));
    showToast(ok ? 'คัดลอกรายงานแล้ว ส่งให้แอดมินใน Discord ได้เลย' : 'คัดลอกไม่สำเร็จ');
  });
  on('btnOpenLogsCrash', 'click', () => api.openLogsFolder());
  on('btnCloseCrash', 'click', () => $('crashModal').classList.add('hidden'));
  on('crashModal', 'click', (e) => {
    if (e.target === $('crashModal')) $('crashModal').classList.add('hidden');
  });

  appConfig = await api.getConfig();
  settings = await api.getSettings();
  ramInfo = await api.getSystemRamInfo();
  hwAccelAtStartup = Boolean(settings.disableHwAccel);
  const ver = await api.getAppVersion();

  $('appVerBadge').textContent = `v${ver}`;
  $('sbVersion').textContent = `Launcher v${ver} • ล่าสุด`;
  $('tbTitle').textContent = appConfig.gameWindowTitle || 'Avasan Project';
  $('serverTitle').textContent = appConfig.serverName || 'AVASAN — AXEON SS2';
  if (appConfig.seasonLabel) $('heroSeason').textContent = appConfig.seasonLabel;

  $('ramSlider').min = appConfig.minRamGb || 2;
  $('ramSlider').max = ramInfo.maxSafeRamGb;
  $('ramSystemHint').textContent = `เครื่องคุณ ${ramInfo.totalRamGb} GB • แนะนำ ${ramInfo.recommendedRamGb} GB`;
  applySettingsToForm();

  updateHeroBadges();
  $('instanceSwitcher').addEventListener('click', (e) => {
    const b = e.target.closest('.inst-tab');
    if (b && !b.disabled) switchInstance(b.dataset.id);
  });
  unsubscribers.push(api.onInstanceChanged((info) => {
    instances = instances.map((i) => (i.id === info.id ? info : i));
    if (activeInstance && info.id === activeInstance.id) activeInstance = info;
    renderInstanceSwitcher();
    applyInstanceToHero();
  }));
  await refreshInstancesUI();
  updateRamSelectors();
  setupEventCountdown();
  renderNews(appConfig.news);
  setLaunchStep(5);
  setProgressBar(100);

  // Quick RAM 8 / 12 / 16 GB buttons
  document.querySelectorAll('.ram-opt').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextRam = Number(btn.dataset.ram);
      if (nextRam > ramInfo.maxSafeRamGb) return;
      await saveSettingPartial({ ramGb: nextRam }, `ตั้งค่าแรมให้เกมเป็น ${nextRam} GB แล้ว`);
    });
  });

  on('ramSlider', 'input', (e) => {
    settings.ramGb = Number(e.target.value);
    updateRamSelectors();
  });
  on('ramSlider', 'change', async (e) => {
    await saveSettingPartial({ ramGb: Number(e.target.value) });
  });

  document.querySelectorAll('input[name="perfPreset"]').forEach((el) => {
    el.addEventListener('change', async () => {
      const labels = { balanced: 'Balanced (G1GC)', lowspec: 'Low-Spec Safe', highfps: 'High-FPS' };
      await saveSettingPartial({ perfPreset: el.value }, `ใช้พรีเซ็ต ${labels[el.value] || el.value} แล้ว`);
    });
  });
  document.querySelectorAll('input[name="onGameLaunch"]').forEach((el) => {
    el.addEventListener('change', async () => {
      await saveSettingPartial({ onGameLaunch: el.value }, 'บันทึกการทำงานเมื่อเปิดเกมแล้ว');
    });
  });
  on('chkBoostPriority', 'change', async (e) => {
    await saveSettingPartial({ boostPriority: e.target.checked });
  });
  on('chkDisableHwAccel', 'change', async (e) => {
    await saveSettingPartial({ disableHwAccel: e.target.checked }, 'บันทึกแล้ว • รีสตาร์ต Launcher เพื่อให้มีผล');
  });
  on('chkAutoJoin', 'change', async (e) => {
    await saveSettingPartial({ autoJoinServer: e.target.checked });
  });
  on('btnRelaunch', 'click', async () => {
    const res = await api.relaunchApp();
    if (res && !res.ok && res.error) showToast(res.error);
  });

  // 3D HD Skin Viewer
  customHdSkinUrl = await api.getHdSkin();
  if ($('skinCanvas') && window.AxeonSkin3D) {
    skinViewer = new window.AxeonSkin3D($('skinCanvas'), $('skinFallback'));
    if (customHdSkinUrl) {
      skinViewer.loadTextureUrl(customHdSkinUrl);
      $('btnResetHdSkin').classList.remove('hidden');
    } else {
      skinViewer.loadPlayer('MHF_Steve');
    }
  }
  on('btnPickHdSkin', 'click', async () => {
    const res = await api.pickHdSkin();
    if (res.ok && res.fileUrl) {
      customHdSkinUrl = res.fileUrl;
      skinViewer?.loadTextureUrl(customHdSkinUrl);
      $('btnResetHdSkin').classList.remove('hidden');
      showToast('โหลดสกิน HD เรียบร้อยแล้ว!');
    }
  });
  on('btnResetHdSkin', 'click', async () => {
    await api.clearHdSkin();
    customHdSkinUrl = null;
    $('btnResetHdSkin').classList.add('hidden');
    const auth = await api.getAuthState();
    skinViewer?.loadPlayer(auth?.name || 'MHF_Steve');
    showToast('กลับไปใช้สกินบัญชีหลักแล้ว');
  });
  on('btnToggleWalk', 'click', () => {
    if (!skinViewer) return;
    const isWalking = skinViewer.toggleWalk();
    $('btnToggleWalk').textContent = isWalking ? 'ท่าเดิน' : 'ท่ายืน';
  });

  // QuickLinks & Discord
  const openDiscord = () => {
    const url = settings?.remoteDiscordRpc?.buttonUrl || appConfig?.discordRpc?.buttonUrl || appConfig?.quickLinks?.discordUrl;
    if (url) api.openExternal(url);
    else showToast('ยังไม่ได้ใส่ลิงก์ Discord ใน launcher.config.json');
  };
  on('btnSideDiscord', 'click', openDiscord);
  on('qlWebsite', 'click', () => {
    const url = appConfig?.quickLinks?.websiteUrl || 'https://github.com/NightTan/Axeon';
    api.openExternal(url);
  });
  on('qlRules', 'click', () => {
    showToast('กฎเซิร์ฟ: ห้ามใช้โปร/X-Ray • เคารพผู้เล่นอื่น • ห้ามทำลายของผู้อื่น');
  });
  on('qlBackup', 'click', async () => {
    const res = await api.backupOptions();
    showToast(res.ok ? `สำรองปุ่มกดแล้ว (${res.count} ไฟล์)` : 'ยังไม่มีไฟล์ options.txt ในเครื่อง');
  });
  on('qlReport', 'click', async () => {
    await copyText(logLines.join('\n') || 'ยังไม่มีบันทึก Log');
    showToast('คัดลอก Log ล่าสุดแล้ว ส่งแจ้งปัญหาให้แอดมินใน Discord ได้เลย');
  });

  // Auth
  if (!appConfig.allowOfflineDevLogin) $('offlineBox').classList.add('hidden');
  renderProfile(await api.getAuthState());
  api.tryRestoreAuth().then((restored) => {
    if (restored.ok && restored.profile) renderProfile(restored.profile);
  }).catch(() => {});

  on('btnMsLogin', 'click', async () => {
    const btn = $('btnMsLogin');
    btn.disabled = true;
    btn.textContent = 'กำลังเปิดหน้าล็อกอิน...';
    const res = await api.loginMicrosoft();
    btn.disabled = false;
    btn.textContent = 'เข้าสู่ระบบ Microsoft';
    if (res.ok) {
      renderProfile(res.profile);
      $('accountModal').classList.add('hidden');
      showToast(`เข้าสู่ระบบสำเร็จ: ${res.profile.name}`);
    } else {
      showToast(`ล็อกอินไม่สำเร็จ: ${res.error}`);
    }
  });
  on('btnOfflineLogin', 'click', async () => {
    const res = await api.loginOffline($('offlineName').value);
    if (res.ok) {
      renderProfile(res.profile);
      $('accountModal').classList.add('hidden');
      showToast(`เข้าสู่ระบบโหมดทดสอบ: ${res.profile.name}`);
    } else {
      showToast(res.error);
    }
  });
  on('btnLogout', 'click', async () => {
    await api.logout();
    renderProfile(null);
    $('accountModal').classList.add('hidden');
    showToast('ออกจากระบบแล้ว');
  });

  // Copy IP, Sync, Repair, Settings
  on('btnCopyIp', 'click', async () => {
    await copyText(`${settings.serverIp}:${settings.serverPort}`);
    showToast('คัดลอก IP เซิร์ฟเวอร์แล้ว');
  });
  on('btnSyncNow', 'click', runModSyncUI);
  on('btnRefreshNews', 'click', runModSyncUI);
  const openGameFolder = async () => {
    await api.openInstanceFolder();
    showToast('เปิดโฟลเดอร์เกมแล้ว (ซ่อนโฟลเดอร์มอดอัตโนมัติ)');
  };
  on('btnOpenGameFolderCard', 'click', openGameFolder);
  on('btnOpenGameFolder', 'click', openGameFolder);
  const doRepair = async () => {
    const res = await api.repairInstance();
    showToast(res.ok ? 'สำรองปุ่มกดและล้างแคชไฟล์ระบบแล้ว กดเข้าสู่เกมได้เลย' : (res.error || 'ซ่อมแซมไม่สำเร็จ'));
  };
  on('btnQuickRepair', 'click', doRepair);
  on('btnRepairInstance', 'click', doRepair);
  on('btnBackupOptions', 'click', async () => {
    const res = await api.backupOptions();
    showToast(res.ok ? `สำรองปุ่มกดแล้ว (${res.count} ไฟล์)` : 'ยังไม่มีไฟล์ options.txt ในเครื่อง');
  });
  on('btnRestoreOptions', 'click', async () => {
    const res = await api.restoreOptions();
    showToast(res.ok ? `คืนค่าปุ่มกดและการตั้งค่าแล้ว (${res.count} ไฟล์)` : 'ยังไม่พบไฟล์สำรองในเครื่อง');
  });
  on('btnImportVanillaOptions', 'click', async () => {
    const res = await api.importVanillaOptions();
    showToast(res.ok ? `นำเข้าปุ่มกดและการตั้งค่าจาก .minecraft แล้ว (${res.count} ไฟล์)` : 'ไม่พบไฟล์ options.txt ใน .minecraft เดิม');
  });
  on('btnBrowseJava', 'click', async () => {
    const picked = await api.selectJavaPath();
    if (picked) $('inputJavaPath').value = picked;
  });
  on('btnSaveSettings', 'click', async () => {
    settings = await api.saveSettings({
      ramGb: Number($('ramSlider').value),
      javaPath: $('inputJavaPath').value.trim(),
      autoJoinServer: $('chkAutoJoin').checked,
      boostPriority: $('chkBoostPriority').checked,
      disableHwAccel: $('chkDisableHwAccel').checked,
      perfPreset: getRadio('perfPreset', 'balanced'),
      onGameLaunch: getRadio('onGameLaunch', 'tray')
    });
    applySettingsToForm();
    updateRamSelectors();
    updateHwAccelNotice();
    showToast('บันทึกการตั้งค่าแล้ว');
  });

  // Screenshots
  on('btnRefreshScreenshots', 'click', refreshScreenshots);
  on('btnCloseSsModal', 'click', () => $('ssModal').classList.add('hidden'));
  on('ssModal', 'click', (e) => {
    if (e.target === $('ssModal')) $('ssModal').classList.add('hidden');
  });
  on('btnCopySsModal', 'click', async () => {
    if (!activeLightboxFile) return;
    const res = await api.copyScreenshotImage(activeLightboxFile);
    showToast(res.ok ? 'คัดลอกรูปแล้ว กด Ctrl+V วางใน Discord ได้เลย!' : 'คัดลอกรูปไม่สำเร็จ');
  });

  // Logs
  on('btnCopyAllLogs', 'click', async () => {
    await copyText(logLines.join('\n'));
    showToast('คัดลอก Log ทั้งหมดแล้ว');
  });
  on('btnClearLogs', 'click', () => {
    logLines = [];
    pendingDomLines = [];
    logDomDirty = false;
    $('logOutput').textContent = '';
  });
  on('btnOpenLogsFolder', 'click', () => api.openLogsFolder());
  on('logOutput', 'scroll', () => {
    const box = $('logOutput');
    box.dataset.pinned = String(box.scrollHeight - box.scrollTop - box.clientHeight < 48);
  });

  // Launch Game
  on('btnPlay', 'click', startLaunch);
  on('btnCancelLaunch', 'click', cancelLaunch);
  unsubscribers.push(api.onTrayLaunch(() => startLaunch()));

  // Progress, speed, game state, logs, eco
  unsubscribers.push(api.onLogBatch(appendLogLines));
  unsubscribers.push(api.onProgress(handleProgress));
  unsubscribers.push(api.onNetSpeed(({ mbps }) => {
    if (launchState === 'preparing') setSpeed(mbps, true);
  }));
  unsubscribers.push(api.onGameState((state) => {
    if (state === 'preparing') setPlayButtonState('preparing');
    else if (state === 'running') {
      setPlayButtonState('running');
      setLaunchStep(5);
    } else {
      setPlayButtonState('ready');
    }
  }));
  unsubscribers.push(api.onEcoMode((active) => {
    ecoFromMain = Boolean(active);
    applyEcoState();
  }));
  document.addEventListener('visibilitychange', applyEcoState);

  // Discord Rich Presence UI & Live Status
  on('sbDiscord', 'click', async () => {
    const st = await api.reconnectDiscord();
    renderDiscordStatus(st);
    showToast(st.state === 'connected' ? 'เชื่อมต่อสถานะ Discord แล้ว' : (st.detail || 'กำลังลองเชื่อมต่อ Discord ใหม่...'));
  });
  on('btnOpenDiscordPortal', 'click', () => {
    api.openExternal('https://discord.com/developers/applications');
  });
  on('btnConnectDiscord', 'click', async () => {
    const clientId = $('inputDiscordClientId').value.trim();
    const buttonUrl = $('inputDiscordUrl').value.trim();
    const st = await api.updateDiscordConfig({ clientId, buttonUrl });
    settings = await api.getSettings();
    renderDiscordStatus(st);
    showToast(clientId ? 'บันทึกและกำลังเชื่อมต่อ Discord...' : 'ล้างค่า Application ID แล้ว');
  });
  unsubscribers.push(api.onDiscordStatus((st) => renderDiscordStatus(st)));
  api.getDiscordStatus().then(renderDiscordStatus).catch(() => {});

  // Eco state may already be active (e.g. launcher started minimized)
  ecoFromMain = Boolean(await api.getEcoMode());
  applyEcoState();
  if (!isEcoEffective()) refreshPing();

  if (settings.autoSyncBeforeLaunch && settings.manifestUrl) {
    runModSyncUI();
  }
}

window.addEventListener('beforeunload', () => {
  stopTimers();
  clearTimeout(timers.toast);
  if (logRaf) cancelAnimationFrame(logRaf);
  for (const off of unsubscribers.splice(0)) {
    try { off(); } catch (_) {}
  }
  document.removeEventListener('visibilitychange', applyEcoState);
  skinViewer?.destroy();
  skinViewer = null;
});

init().catch((err) => {
  appendLog(`[UI Error] ${err && err.message ? err.message : err}`);
});
