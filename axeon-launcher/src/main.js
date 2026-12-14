const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  safeStorage,
  clipboard,
  nativeImage,
  Tray,
  Menu
} = require('electron');
const { pathToFileURL } = require('url');
const os = require('os');
const fs = require('fs');
const { execFile } = require('child_process');
const path = require('path');
const { autoUpdater } = require('electron-updater');
const { Client, Authenticator } = require('minecraft-launcher-core');
const { Auth } = require('msmc');
const { syncFromManifest, hideModsFolder } = require('./modSync');
const { prepareModLoader } = require('./loaderInstaller');
const { pingMinecraftServer } = require('./serverPing');
const { DiscordRpcClient } = require('./discordRpc');
const { startGameTitleWatcher } = require('./windowTitleWatcher');
const { ensureJava, requiredJavaMajor } = require('./javaManager');
const { getTotalBytesReceived, addReceivedBytes, makeAbortError, fetchJson } = require('./httpUtil');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const CONFIG_PATH = path.join(__dirname, '..', 'launcher.config.json');
const LOGO_PATH = path.join(__dirname, 'renderer', 'assets', 'logo.png');
const LOG_FLUSH_MS = 200;
const LOG_QUEUE_MAX = 1000;
const GAME_LOG_RING_MAX = 200;
const PROGRESS_THROTTLE_MS = 100;
const SPEED_SAMPLE_MS = 500;

const LAUNCH_MODES = ['tray', 'close', 'minimize'];
const PERF_PRESETS = ['balanced', 'lowspec', 'highfps'];

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let mainWindow = null;
let tray = null;
let trayBalloonShown = false;
let currentAuth = null;
let isLaunching = false;
let gameRunning = false;
let launchCtx = null;
let activeSync = null;
let lastModSyncAt = 0;
let discordRpc = null;
let titleWatcher = null;
let isQuitting = false;

// ---------------------------------------------------------------------------
// Early startup (must run before app 'ready')
// ---------------------------------------------------------------------------
function readRawSavedSettings() {
  try {
    return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'launcher-settings.json'), 'utf8'));
  } catch (_) {
    return {};
  }
}

const earlySettings = readRawSavedSettings();
if (earlySettings.disableHwAccel === true) {
  app.disableHardwareAcceleration();
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

// ---------------------------------------------------------------------------
// System / RAM helpers
// ---------------------------------------------------------------------------
function getSystemRamInfo() {
  const totalRamGb = Math.max(2, Math.round(os.totalmem() / (1024 ** 3)));
  const freeRamGb = Math.max(0, Math.round((os.freemem() / (1024 ** 3)) * 10) / 10);
  const osReserveGb = totalRamGb <= 8 ? 3 : 4;
  let recommendedRamGb = 6;
  if (totalRamGb <= 8) recommendedRamGb = 4;
  else if (totalRamGb <= 12) recommendedRamGb = 6;
  else if (totalRamGb <= 20) recommendedRamGb = 8;
  else recommendedRamGb = 10;
  recommendedRamGb = Math.max(2, Math.min(recommendedRamGb, totalRamGb - osReserveGb));
  const maxSafeRamGb = Math.max(2, Math.min(32, totalRamGb - 2));
  return { totalRamGb, freeRamGb, osReserveGb, recommendedRamGb, maxSafeRamGb };
}

/** Final heap size actually passed to Java (also used as -Xms to avoid heap resize stutters). */
function computeEffectiveRamGb(settings) {
  const info = getSystemRamInfo();
  let ram = Math.round(Number(settings.ramGb) || info.recommendedRamGb);
  ram = Math.max(2, Math.min(32, ram));
  if (settings.perfPreset === 'lowspec') {
    // Always leave at least 4 GB for Windows + background apps
    ram = Math.min(ram, Math.max(2, info.totalRamGb - 4));
  }
  ram = Math.min(ram, info.maxSafeRamGb);
  return ram;
}

function buildPerformanceJvmArgs(ramGb, preset) {
  const common = [
    '-XX:+UseG1GC',
    '-XX:+ParallelRefProcEnabled',
    '-XX:+UnlockExperimentalVMOptions',
    '-XX:+DisableExplicitGC',
    '-XX:+UseStringDeduplication',
    '-XX:+PerfDisableSharedMem',
    '-XX:SurvivorRatio=32',
    '-XX:MaxTenuringThreshold=1',
    '-XX:G1HeapWastePercent=5',
    '-XX:G1MixedGCCountTarget=4',
    '-XX:G1MixedGCLiveThresholdPercent=90',
    '-XX:G1RSetUpdatingPauseTimePercent=5'
  ];

  if (preset === 'lowspec') {
    return [
      ...common,
      '-XX:MaxGCPauseMillis=100',
      '-XX:G1NewSizePercent=20',
      '-XX:G1MaxNewSizePercent=30',
      `-XX:G1HeapRegionSize=${ramGb >= 6 ? '8M' : '4M'}`,
      '-XX:G1ReservePercent=15',
      '-XX:InitiatingHeapOccupancyPercent=20',
      '-XX:ReservedCodeCacheSize=256M'
    ];
  }

  if (preset === 'highfps') {
    return [
      ...common,
      '-XX:MaxGCPauseMillis=37',
      '-XX:+AlwaysPreTouch',
      '-XX:G1NewSizePercent=40',
      '-XX:G1MaxNewSizePercent=50',
      `-XX:G1HeapRegionSize=${ramGb >= 12 ? '32M' : '16M'}`,
      '-XX:G1ReservePercent=15',
      '-XX:InitiatingHeapOccupancyPercent=20',
      '-XX:ReservedCodeCacheSize=400M',
      '-XX:+UseNUMA'
    ];
  }

  // balanced (default): Aikar-style G1 flags, no AlwaysPreTouch so launch stays fast
  return [
    ...common,
    '-XX:MaxGCPauseMillis=50',
    '-XX:G1NewSizePercent=30',
    '-XX:G1MaxNewSizePercent=40',
    `-XX:G1HeapRegionSize=${ramGb >= 8 ? '16M' : '8M'}`,
    '-XX:G1ReservePercent=20',
    '-XX:InitiatingHeapOccupancyPercent=15',
    '-XX:ReservedCodeCacheSize=320M'
  ];
}

// ---------------------------------------------------------------------------
// Auth session persistence
// ---------------------------------------------------------------------------
function getAuthSessionPath() {
  return path.join(app.getPath('userData'), 'auth-session.bin');
}

function saveAuthSession(payloadObj) {
  try {
    const raw = JSON.stringify(payloadObj);
    const outPath = getAuthSessionPath();
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      const enc = safeStorage.encryptString(raw);
      fs.writeFileSync(outPath, Buffer.concat([Buffer.from('ENC1'), enc]));
    } else {
      fs.writeFileSync(outPath, Buffer.concat([Buffer.from('RAW1'), Buffer.from(raw, 'utf8')]));
    }
  } catch (_) {}
}

function loadAuthSession() {
  try {
    const p = getAuthSessionPath();
    if (!fs.existsSync(p)) return null;
    const buf = fs.readFileSync(p);
    const tag = buf.subarray(0, 4).toString('utf8');
    const body = buf.subarray(4);
    if (tag === 'ENC1' && safeStorage && safeStorage.isEncryptionAvailable()) {
      return JSON.parse(safeStorage.decryptString(body));
    }
    if (tag === 'RAW1') {
      return JSON.parse(body.toString('utf8'));
    }
  } catch (_) {}
  return null;
}

function clearAuthSession() {
  try {
    const p = getAuthSessionPath();
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch (_) {}
}

// ---------------------------------------------------------------------------
// Keybind / options backup
// ---------------------------------------------------------------------------
function getOptionsBackupDir() {
  // Each instance keeps its own keybinds (1.21 options don't belong in 1.20.1)
  const id = getActiveInstanceId();
  return path.join(app.getPath('userData'), id === DEFAULT_INSTANCE_ID ? 'options-backup' : `options-backup-${id}`);
}

const OPTION_FILES = [
  'options.txt',
  'optionsof.txt',
  'optionsshaders.txt',
  'servers.dat',
  'config/embeddium-options.json',
  'config/rubidium-options.json',
  'config/sodium-options.json',
  'config/sodium-extra-options.json',
  'config/oculus.properties',
  'config/iris.properties'
];

function backupPlayerOptions(instanceDir) {
  const backupDir = getOptionsBackupDir();
  fs.mkdirSync(backupDir, { recursive: true });
  let count = 0;
  for (const rel of OPTION_FILES) {
    const src = path.join(instanceDir, rel);
    try {
      if (fs.existsSync(src) && fs.statSync(src).size > 0) {
        const dest = path.join(backupDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        count++;
      }
    } catch (_) {}
  }
  return count;
}

function restorePlayerOptions(instanceDir, onlyIfMissing = false) {
  const backupDir = getOptionsBackupDir();
  if (!fs.existsSync(backupDir)) return 0;
  fs.mkdirSync(instanceDir, { recursive: true });
  let count = 0;
  for (const rel of OPTION_FILES) {
    const src = path.join(backupDir, rel);
    const dest = path.join(instanceDir, rel);
    try {
      if (!fs.existsSync(src) || fs.statSync(src).size === 0) continue;
      if (onlyIfMissing && fs.existsSync(dest) && fs.statSync(dest).size > 0) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
      count++;
    } catch (_) {}
  }
  return count;
}

function getVanillaMinecraftDir() {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), '.minecraft');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'minecraft');
  }
  return path.join(os.homedir(), '.minecraft');
}

function importVanillaOptions(instanceDir) {
  const vanillaDir = getVanillaMinecraftDir();
  if (!fs.existsSync(vanillaDir)) return 0;
  fs.mkdirSync(instanceDir, { recursive: true });
  let count = 0;
  for (const rel of ['options.txt', 'optionsof.txt', 'optionsshaders.txt']) {
    const src = path.join(vanillaDir, rel);
    const dest = path.join(instanceDir, rel);
    try {
      if (fs.existsSync(src) && fs.statSync(src).size > 0) {
        fs.copyFileSync(src, dest);
        count++;
      }
    } catch (_) {}
  }
  if (count > 0) backupPlayerOptions(instanceDir);
  return count;
}

// ---------------------------------------------------------------------------
// Crash analysis
// ---------------------------------------------------------------------------
function readLatestCrashReport(instanceDir, sinceMs) {
  try {
    const dir = path.join(instanceDir, 'crash-reports');
    if (!fs.existsSync(dir)) return null;
    let newest = null;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.txt')) continue;
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.mtimeMs >= sinceMs && (!newest || st.mtimeMs > newest.mtimeMs)) {
        newest = { full, name, mtimeMs: st.mtimeMs, size: st.size };
      }
    }
    if (!newest) return null;
    const fd = fs.openSync(newest.full, 'r');
    try {
      const len = Math.min(newest.size, 64 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, 0);
      return { path: newest.full, name: newest.name, text: buf.toString('utf8') };
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return null;
  }
}

const KEY_LINE_RE = /(Exception|Error:|FATAL|Caused by|Description:|Mixin apply|Missing or unsupported|requires|Could not reserve|EXCEPTION_ACCESS_VIOLATION|crash)/i;

function extractKeyLines(lines, crashText) {
  const pool = [];
  if (crashText) {
    for (const l of crashText.split(/\r?\n/).slice(0, 120)) pool.push(l.trim());
  }
  for (const l of lines) pool.push(String(l).trim());
  const seen = new Set();
  const out = [];
  for (const l of pool) {
    if (!l || l.length > 400 || !KEY_LINE_RE.test(l)) continue;
    if (/^\s*at\s/.test(l) && !/Caused by/.test(l)) continue;
    const key = l.replace(/^\[[^\]]*\]\s*/g, '').slice(0, 160);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(l);
  }
  return out.slice(-14);
}

function analyzeCrash(code, lines, crashReport) {
  const crashText = crashReport ? crashReport.text : '';
  const joined = `${(lines || []).join('\n')}\n${crashText}`;
  let title = `ตัวเกมปิดตัวลงผิดปกติ (exit code: ${code})`;
  let cause = 'ไม่พบสาเหตุที่ชัดเจนจาก Log';
  let advice = 'กดปุ่ม "คัดลอกรายงาน" แล้วส่งให้แอดมินใน Discord เพื่อช่วยตรวจสอบได้ทันทีครับ';

  if (/Could not reserve enough space|Invalid maximum heap size|Initial heap size set to a larger value/i.test(joined)) {
    title = 'จอง RAM ให้เกมไม่สำเร็จ';
    cause = 'ตั้ง RAM สูงเกินกว่าที่ระบบจองให้ได้ในตอนนี้';
    advice = 'ลด RAM ลง 1–2 GB หรือเลือกพรีเซ็ต "Low-Spec Safe" ในแท็บตั้งค่า แล้วปิดโปรแกรมอื่นที่กินแรม';
  } else if (/OutOfMemoryError|Java heap space|GC overhead limit exceeded/i.test(joined)) {
    title = 'หน่วยความจำ (RAM) ไม่เพียงพอ';
    cause = 'Java heap เต็ม (OutOfMemoryError)';
    advice = 'ไปที่แท็บตั้งค่าแล้วเพิ่ม RAM ขึ้นอีก 1–2 GB (แนะนำ 8 GB สำหรับเครื่อง RAM 16 GB)';
  } else if (/ModLoadingException|Missing or unsupported mandatory dependencies|DuplicateModsFoundException|Mod .* requires/i.test(joined)) {
    title = 'พบมอดขัดกันหรือไฟล์มอดไม่ครบ';
    cause = 'Forge โหลดมอดไม่ผ่าน (dependency ขาด/ซ้ำ)';
    advice = 'กด "ซิงก์อัปเดต" ที่การ์ด Modpack เพื่ออัปเดตมอดให้ตรงกับเซิร์ฟเวอร์ แล้วลองใหม่';
  } else if (/Mixin apply.*failed|MixinApplyError|InvalidMixinException/i.test(joined)) {
    title = 'มอดชน Mixin กัน';
    cause = 'มีมอดที่แก้โค้ดเกมจุดเดียวกัน (Mixin) ขัดแย้งกัน';
    advice = 'ถ้าเพิ่มมอดเองให้ลบออกก่อน แล้วกด "ซิงก์อัปเดต" เพื่อกลับไปใช้ชุดมอดของเซิร์ฟเวอร์';
  } else if (/EXCEPTION_ACCESS_VIOLATION|nvoglv64|atio6axx|ig75icd64|ig9icd64|GLFW error|Failed to create window|OpenGL/i.test(joined)) {
    title = 'ไดรเวอร์การ์ดจอหรือระบบแสดงผลขัดข้อง';
    cause = 'ไดรเวอร์กราฟิก/OpenGL ล่ม';
    advice = 'อัปเดตไดรเวอร์การ์ดจอ (NVIDIA / AMD / Intel) และปิดโปรแกรม Overlay ที่ซ้อนทับเกม';
  } else if (/InaccessibleObjectException|UnsupportedClassVersionError|NoClassDefFoundError|ClassNotFoundException/i.test(joined)) {
    title = 'ไฟล์ Forge หรือ Java ไม่สมบูรณ์';
    cause = 'ไลบรารีของ Forge/Java เสียหรือเวอร์ชันไม่ตรง';
    advice = 'ไปที่แท็บตั้งค่าแล้วกด "ซ่อมแซมไฟล์เกม" จากนั้นกดเข้าสู่เกมใหม่อีกครั้ง';
  } else if (code === -1073741819 || code === 3221225477) {
    title = 'ตัวเกมล่มจากระบบ (Access Violation)';
    cause = 'โปรแกรมภายนอกหรือไดรเวอร์ทำให้ Java ล่ม';
    advice = 'ปิด Overlay/แอนตี้ไวรัสที่สแกนเกม แล้วอัปเดตไดรเวอร์การ์ดจอ';
  }

  const keyLines = extractKeyLines(lines || [], crashText);
  const logExcerpt = (lines || []).slice(-80).join('\n');
  return {
    code,
    title,
    cause,
    advice,
    keyLines,
    logExcerpt,
    crashReportName: crashReport ? crashReport.name : '',
    crashReportExcerpt: crashText ? crashText.split(/\r?\n/).slice(0, 60).join('\n') : ''
  };
}

function buildCrashReportText(report, settings) {
  const lines = [
    '=== Axeon Launcher Crash Report ===',
    `Launcher: v${app.getVersion()} • ${os.platform()} ${os.release()} • RAM เครื่อง ${getSystemRamInfo().totalRamGb} GB`,
    `Minecraft: ${settings.minecraftVersion} • ${settings.modLoader} ${settings.modLoaderVersion}`,
    `RAM ที่ใช้: ${computeEffectiveRamGb(settings)} GB • Preset: ${settings.perfPreset}`,
    `Exit code: ${report.code}`,
    `สาเหตุที่คาดว่า: ${report.title} — ${report.cause}`,
    `คำแนะนำ: ${report.advice}`,
    '',
    '--- Key lines ---',
    ...(report.keyLines.length ? report.keyLines : ['(none)']),
    '',
    '--- Last game log ---',
    report.logExcerpt || '(empty)'
  ];
  if (report.crashReportExcerpt) {
    lines.push('', `--- ${report.crashReportName} ---`, report.crashReportExcerpt);
  }
  return lines.join('\n').replace(/(--accessToken[,\s]+)([^\s,\]]+)/g, '$1[REDACTED]');
}

// ---------------------------------------------------------------------------
// Config & settings
// ---------------------------------------------------------------------------
function loadAppConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (_) {
    return {
      launcherName: 'AXEON LAUNCHER',
      studioTag: 'AVASAN • SEASON 2',
      serverName: 'AVASAN — AXEON SS2',
      serverIp: 'projectaxeon.mcsv.me',
      serverPort: 25565,
      minecraftVersion: '1.20.1',
      modLoader: 'forge',
      modLoaderVersion: '47.4.10',
      manifestUrl: '',
      updateFeedUrl: '',
      defaultRamGb: 8,
      minRamGb: 2,
      maxRamGb: 16,
      autoJoinServer: true,
      allowOfflineDevLogin: true,
      news: []
    };
  }
}

// ---------------------------------------------------------------------------
// Instances — "avasan" is the original single instance (top-level config +
// the existing instance folder, untouched). Others come from config.instances
// and live in userData/instances/<id>. The Dev Publisher can override version /
// server per instance through manifest.instance, and restrict who may play
// through manifest.access.allowedPlayers.
// ---------------------------------------------------------------------------
const DEFAULT_INSTANCE_ID = 'avasan';
const INSTANCE_FIELDS = ['instanceDir', 'manifestUrl', 'serverIp', 'serverPort', 'minecraftVersion', 'modLoader', 'modLoaderVersion', 'autoJoinServer'];
const REMOTE_INSTANCE_FIELDS = ['minecraftVersion', 'modLoader', 'modLoaderVersion', 'serverIp', 'serverPort', 'autoJoinServer', 'name', 'subtitle'];

function getInstanceDefs() {
  const cfg = loadAppConfig();
  const base = {
    id: DEFAULT_INSTANCE_ID,
    name: cfg.serverName || 'AVASAN — AXEON SS2',
    shortName: 'Avasan',
    subtitle: cfg.seasonLabel || '',
    minecraftVersion: cfg.minecraftVersion || '1.20.1',
    modLoader: cfg.modLoader || 'forge',
    modLoaderVersion: cfg.modLoaderVersion || '47.4.10',
    manifestUrl: cfg.manifestUrl || '',
    serverIp: cfg.serverIp || '',
    serverPort: cfg.serverPort || 25565,
    autoJoinServer: cfg.autoJoinServer !== false,
    gameWindowTitle: cfg.gameWindowTitle || 'Avasan Project',
    restricted: false,
    monogram: 'A',
    accent: '#2DD4BF',
    logo: 'assets/logo.png'
  };
  const extra = (Array.isArray(cfg.instances) ? cfg.instances : [])
    .filter((i) => i && typeof i.id === 'string' && /^[a-z0-9-]{2,32}$/.test(i.id) && i.id !== DEFAULT_INSTANCE_ID)
    .map((i) => ({
      shortName: i.name,
      subtitle: '',
      modLoader: 'forge',
      modLoaderVersion: 'latest',
      serverPort: 25565,
      autoJoinServer: false,
      restricted: false,
      monogram: String(i.name || i.id).charAt(0).toUpperCase(),
      accent: '#A78BFA',
      logo: '',
      ...i
    }));
  return [base, ...extra];
}

function readRawSettingsFile() {
  try {
    return JSON.parse(fs.readFileSync(getSettingsPath(), 'utf8'));
  } catch (_) {
    return {};
  }
}

function getActiveInstanceId() {
  const id = readRawSettingsFile().activeInstance;
  return getInstanceDefs().some((d) => d.id === id) ? id : DEFAULT_INSTANCE_ID;
}

/** Instance definition with the publisher's remote overrides applied. */
function getInstance(id = getActiveInstanceId()) {
  const def = getInstanceDefs().find((d) => d.id === id) || getInstanceDefs()[0];
  const remote = readRawSettingsFile().instanceRemote?.[def.id]?.instance || null;
  const out = { ...def };
  if (remote && typeof remote === 'object') {
    for (const k of REMOTE_INSTANCE_FIELDS) {
      if (remote[k] !== undefined && remote[k] !== null && remote[k] !== '') out[k] = remote[k];
    }
  }
  out.instanceDir = def.id === DEFAULT_INSTANCE_ID ? null : path.join(app.getPath('userData'), 'instances', def.id);
  return out;
}

function getInstanceAccess(id) {
  return readRawSettingsFile().instanceRemote?.[id]?.access || null;
}

/** Can the signed-in account play this instance? */
function checkInstanceAccess(inst, auth = currentAuth) {
  if (!inst.restricted) return { allowed: true };
  if (!auth) return { allowed: false, code: 'login', reason: 'เข้าสู่ระบบก่อน' };
  if (auth.type !== 'microsoft') {
    return { allowed: false, code: 'microsoft', reason: `${inst.shortName || inst.name} เป็นเซิร์ฟเวอร์ส่วนตัว — ต้องเข้าสู่ระบบด้วย Microsoft` };
  }
  const access = getInstanceAccess(inst.id);
  const list = Array.isArray(access?.allowedPlayers) ? access.allowedPlayers : null;
  if (!list) {
    return { allowed: false, code: 'unknown', reason: 'ยังโหลดรายชื่อผู้เล่นที่มีสิทธิ์ไม่ได้ (ต้องต่ออินเทอร์เน็ต หรือผู้พัฒนายังไม่ได้เผยแพร่แพ็ก)' };
  }
  const name = String(auth.name || '').toLowerCase();
  const uuid = String(auth.uuid || '').replace(/-/g, '').toLowerCase();
  const ok = list.some((p) => {
    const v = String(p || '').trim().toLowerCase().replace(/-/g, '');
    return v && (v === name || v === uuid);
  });
  return ok
    ? { allowed: true }
    : { allowed: false, code: 'denied', reason: `บัญชี ${auth.name} ไม่มีสิทธิ์เข้า ${inst.shortName || inst.name} — ติดต่อผู้ดูแลเพื่อขอสิทธิ์` };
}

function saveInstanceRemote(id, patch) {
  const raw = readRawSettingsFile();
  const all = raw.instanceRemote && typeof raw.instanceRemote === 'object' ? raw.instanceRemote : {};
  all[id] = { ...(all[id] || {}), ...patch, updatedAt: Date.now() };
  raw.instanceRemote = all;
  fs.mkdirSync(path.dirname(getSettingsPath()), { recursive: true });
  fs.writeFileSync(getSettingsPath(), JSON.stringify(raw, null, 2), 'utf8');
}

/** Stores access / instance / discord fields from a manifest for the given instance. */
function storeInstanceManifestMeta(id, manifest) {
  if (!manifest || typeof manifest !== 'object') return;
  const patch = {};
  if (manifest.access && typeof manifest.access === 'object') {
    patch.access = {
      allowedPlayers: (Array.isArray(manifest.access.allowedPlayers) ? manifest.access.allowedPlayers : [])
        .map((p) => String(p || '').trim())
        .filter(Boolean)
        .slice(0, 500)
    };
  }
  if (manifest.instance && typeof manifest.instance === 'object') {
    const inst = {};
    for (const k of REMOTE_INSTANCE_FIELDS) if (manifest.instance[k] !== undefined) inst[k] = manifest.instance[k];
    patch.instance = inst;
  }
  if (manifest.discordRpc && typeof manifest.discordRpc === 'object' && id !== DEFAULT_INSTANCE_ID) {
    patch.discordRpc = manifest.discordRpc;
  }
  if (Object.keys(patch).length) saveInstanceRemote(id, patch);
}

/** Fetches the instance manifest just for its metadata (access list etc). */
async function refreshInstanceMeta(id) {
  const inst = getInstance(id);
  if (!inst.manifestUrl) return { ok: false, error: 'no manifest' };
  try {
    const manifest = await fetchJson(inst.manifestUrl, { timeoutMs: 15000 });
    storeInstanceManifestMeta(id, manifest);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: /404/.test(String(err.message)) ? 'ผู้พัฒนายังไม่ได้เผยแพร่แพ็กของเซิร์ฟเวอร์นี้' : err.message };
  }
}

function publicInstanceInfo(inst) {
  const access = checkInstanceAccess(inst);
  return {
    id: inst.id,
    name: inst.name,
    shortName: inst.shortName || inst.name,
    subtitle: inst.subtitle || '',
    minecraftVersion: inst.minecraftVersion,
    modLoader: inst.modLoader,
    modLoaderVersion: inst.modLoaderVersion,
    serverIp: inst.serverIp,
    restricted: Boolean(inst.restricted),
    monogram: inst.monogram,
    accent: inst.accent,
    logo: inst.logo || '',
    allowed: access.allowed,
    accessReason: access.reason || '',
    accessCode: access.code || ''
  };
}

function getSettingsPath() {
  return path.join(app.getPath('userData'), 'launcher-settings.json');
}

function getDefaultInstanceDir() {
  return path.join(app.getPath('userData'), 'instance');
}

function hasInstalledVanillaAssets(instanceDir, mcVersion) {
  const verJar = path.join(instanceDir, 'versions', mcVersion, `${mcVersion}.jar`);
  const assetsDir = path.join(instanceDir, 'assets', 'objects');
  return fs.existsSync(verJar) && fs.existsSync(assetsDir);
}

function loadForgeJvmArgs(instanceDir, customVersion) {
  if (!customVersion) return [];
  const profilePath = path.join(instanceDir, 'versions', customVersion, `${customVersion}.json`);
  if (!fs.existsSync(profilePath)) return [];

  try {
    const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
    const rawJvm = profile?.arguments?.jvm;
    if (!Array.isArray(rawJvm)) return [];

    const libDir = path.join(instanceDir, 'libraries');
    const sep = process.platform === 'win32' ? ';' : ':';

    return rawJvm
      .filter((arg) => typeof arg === 'string')
      .map((arg) =>
        arg
          .replace(/\$\{library_directory\}/g, libDir)
          .replace(/\$\{classpath_separator\}/g, sep)
          .replace(/\$\{version_name\}/g, customVersion)
      );
  } catch (err) {
    sendLog(`[Loader] อ่าน arguments.jvm ไม่สำเร็จ: ${err.message}`);
    return [];
  }
}

function sanitizeSettings(obj) {
  const out = { ...obj };
  if (!LAUNCH_MODES.includes(out.onGameLaunch)) out.onGameLaunch = 'tray';
  if (!PERF_PRESETS.includes(out.perfPreset)) out.perfPreset = 'balanced';
  out.boostPriority = out.boostPriority !== false;
  out.disableHwAccel = out.disableHwAccel === true;
  const ram = Math.round(Number(out.ramGb));
  out.ramGb = Number.isFinite(ram) ? Math.max(2, Math.min(32, ram)) : getSystemRamInfo().recommendedRamGb;
  return out;
}

function loadBaseSettings() {
  const cfg = loadAppConfig();
  const cfgVer = cfg.configVersion || 1;
  const defaults = {
    configVersion: cfgVer,
    ramGb: getSystemRamInfo().recommendedRamGb,
    javaPath: '',
    instanceDir: getDefaultInstanceDir(),
    manifestUrl: cfg.manifestUrl || '',
    serverIp: cfg.serverIp || 'projectaxeon.mcsv.me',
    serverPort: cfg.serverPort || 25565,
    minecraftVersion: cfg.minecraftVersion || '1.20.1',
    modLoader: cfg.modLoader || 'forge',
    modLoaderVersion: cfg.modLoaderVersion || '47.4.10',
    autoSyncBeforeLaunch: true,
    autoJoinServer: cfg.autoJoinServer !== false,
    discordClientId: (cfg.discordRpc && cfg.discordRpc.clientId) || '',
    discordButtonUrl: (cfg.discordRpc && cfg.discordRpc.buttonUrl) || '',
    onGameLaunch: 'tray',
    perfPreset: 'balanced',
    boostPriority: true,
    disableHwAccel: false
  };
  try {
    const saved = JSON.parse(fs.readFileSync(getSettingsPath(), 'utf8'));
    const merged = { ...defaults, ...saved };
    let changed = false;

    if ((saved.configVersion || 0) < cfgVer) {
      merged.configVersion = cfgVer;
      merged.serverIp = defaults.serverIp;
      merged.serverPort = defaults.serverPort;
      merged.minecraftVersion = defaults.minecraftVersion;
      merged.modLoader = defaults.modLoader;
      merged.modLoaderVersion = defaults.modLoaderVersion;
      merged.manifestUrl = defaults.manifestUrl;
      merged.autoJoinServer = defaults.autoJoinServer;
      changed = true;
    }
    if (!merged.manifestUrl || merged.manifestUrl.includes('/releases/tag/')) {
      merged.manifestUrl = defaults.manifestUrl;
      changed = true;
    }
    const clean = sanitizeSettings(merged);
    if (changed) {
      fs.mkdirSync(path.dirname(getSettingsPath()), { recursive: true });
      fs.writeFileSync(getSettingsPath(), JSON.stringify(clean, null, 2), 'utf8');
    }
    return clean;
  } catch (_) {
    return sanitizeSettings(defaults);
  }
}

/** Global settings + the active instance's folder / manifest / versions / server. */
function loadSettings() {
  const base = loadBaseSettings();
  const inst = getInstance(base.activeInstance);
  base.activeInstance = inst.id;
  if (inst.id === DEFAULT_INSTANCE_ID) return base;
  return {
    ...base,
    instanceDir: inst.instanceDir,
    manifestUrl: inst.manifestUrl,
    serverIp: inst.serverIp || '',
    serverPort: inst.serverPort || 25565,
    minecraftVersion: inst.minecraftVersion,
    modLoader: inst.modLoader,
    modLoaderVersion: inst.modLoaderVersion,
    autoJoinServer: Boolean(inst.autoJoinServer && inst.serverIp)
  };
}

function saveSettings(next) {
  const patch = { ...(next || {}) };
  // Instance fields of a non-default instance come from its definition — never
  // write them over Avasan's saved values.
  if (getActiveInstanceId() !== DEFAULT_INSTANCE_ID || (patch.activeInstance && patch.activeInstance !== DEFAULT_INSTANCE_ID)) {
    for (const k of INSTANCE_FIELDS) delete patch[k];
  }
  const raw = readRawSettingsFile();
  const merged = sanitizeSettings({ ...loadBaseSettings(), instanceRemote: raw.instanceRemote, ...patch });
  fs.mkdirSync(path.dirname(getSettingsPath()), { recursive: true });
  fs.writeFileSync(getSettingsPath(), JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

// ---------------------------------------------------------------------------
// Renderer messaging: batched logs, throttled progress, eco mode
// ---------------------------------------------------------------------------
function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

let ecoActive = false;
let logQueue = [];
let logFlushTimer = null;
let droppedWhileEco = 0;
const gameLogRing = []; // { seq, line } — last 200 game lines, kept for crash analysis
let gameLogSeq = 0;
let lastSentGameSeq = 0;

function scheduleLogFlush() {
  if (logFlushTimer) return;
  logFlushTimer = setTimeout(flushLogs, LOG_FLUSH_MS);
}

function flushLogs() {
  logFlushTimer = null;
  if (!logQueue.length) return;
  const batch = logQueue;
  logQueue = [];
  sendToRenderer('launcher:log-batch', batch);
}

function queueLog(line, gameSeq = 0) {
  if (!line) return;
  if (ecoActive) {
    droppedWhileEco++;
    return;
  }
  logQueue.push(line);
  if (gameSeq) lastSentGameSeq = gameSeq;
  if (logQueue.length > LOG_QUEUE_MAX) logQueue.splice(0, logQueue.length - LOG_QUEUE_MAX);
  scheduleLogFlush();
}

function sendLog(message) {
  queueLog(String(message));
}

function pushGameLine(line) {
  gameLogSeq++;
  gameLogRing.push({ seq: gameLogSeq, line });
  if (gameLogRing.length > GAME_LOG_RING_MAX) gameLogRing.shift();
  queueLog(line, gameLogSeq);
}

function getRecentGameLines() {
  return gameLogRing.map((e) => e.line);
}

function computeEcoState() {
  if (!mainWindow || mainWindow.isDestroyed()) return true;
  if (!mainWindow.isVisible() || mainWindow.isMinimized()) return true;
  // While the game is running, the launcher only wakes up when the user actually looks at it
  if (gameRunning && !mainWindow.isFocused()) return true;
  return false;
}

function updateEcoMode() {
  const next = computeEcoState();
  if (next === ecoActive) return;
  ecoActive = next;
  if (ecoActive) {
    // Drop anything still pending — it stays available in the ring buffer
    if (logFlushTimer) {
      clearTimeout(logFlushTimer);
      logFlushTimer = null;
    }
    droppedWhileEco += logQueue.length;
    logQueue = [];
  } else if (droppedWhileEco > 0) {
    const missed = gameLogRing.filter((e) => e.seq > lastSentGameSeq).map((e) => e.line);
    logQueue.push(`[Eco] ข้ามการแสดงผล ${droppedWhileEco} บรรทัดระหว่างโหมดประหยัด — แสดงบรรทัดล่าสุดของเกม ${missed.length} บรรทัด`);
    logQueue.push(...missed);
    lastSentGameSeq = gameLogSeq;
    droppedWhileEco = 0;
    scheduleLogFlush();
  }
  sendToRenderer('game:eco-mode', ecoActive);
}

let progressPending = null;
let progressTimer = null;
let lastProgressAt = 0;
let lastProgressStage = '';
let speedMBps = 0;

function stepForStage(stage) {
  switch (stage) {
    case 'sync': return 1;
    case 'java': return 2;
    case 'loader': return 3;
    case 'download':
    case 'launch': return 4;
    default: return 0;
  }
}

function flushProgressNow(p) {
  lastProgressAt = Date.now();
  lastProgressStage = p.stage;
  sendToRenderer('launcher:progress', p);
}

function sendProgress(payload) {
  const percent = Math.max(0, Math.min(100, Math.round(Number(payload.percent) || 0)));
  const step = payload.step || stepForStage(payload.stage);
  const inLaunch = Boolean(launchCtx) && payload.stage !== 'idle';
  const overall = inLaunch && step ? Math.round(((step - 1) * 100 + percent) / 4) : percent;
  const p = { ...payload, percent, step, overall, inLaunch, speedMBps };

  const now = Date.now();
  const urgent = p.stage === 'idle' || percent >= 100 || p.stage !== lastProgressStage;
  if (urgent || now - lastProgressAt >= PROGRESS_THROTTLE_MS) {
    progressPending = null;
    if (progressTimer) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
    flushProgressNow(p);
    return;
  }
  progressPending = p;
  if (!progressTimer) {
    progressTimer = setTimeout(() => {
      progressTimer = null;
      if (progressPending) {
        const next = progressPending;
        progressPending = null;
        flushProgressNow(next);
      }
    }, Math.max(10, PROGRESS_THROTTLE_MS - (now - lastProgressAt)));
  }
}

// Network speed sampler (MB/s) — runs only while something is downloading
let speedTimer = null;
let speedLastBytes = 0;
let speedLastAt = 0;

function startSpeedSampler() {
  if (speedTimer) return;
  speedLastBytes = getTotalBytesReceived();
  speedLastAt = Date.now();
  speedMBps = 0;
  speedTimer = setInterval(() => {
    const now = Date.now();
    const bytes = getTotalBytesReceived();
    const secs = Math.max(0.05, (now - speedLastAt) / 1000);
    const inst = (bytes - speedLastBytes) / secs / (1024 * 1024);
    speedLastBytes = bytes;
    speedLastAt = now;
    speedMBps = speedMBps ? speedMBps * 0.55 + inst * 0.45 : inst;
    if (speedMBps < 0.01) speedMBps = 0;
    if (!ecoActive) sendToRenderer('launcher:net-speed', { mbps: Math.round(speedMBps * 100) / 100 });
  }, SPEED_SAMPLE_MS);
}

function stopSpeedSampler() {
  if (speedTimer) {
    clearInterval(speedTimer);
    speedTimer = null;
  }
  speedMBps = 0;
  sendToRenderer('launcher:net-speed', { mbps: 0 });
}

function sendGameState(state) {
  sendToRenderer('launcher:game-state', state);
  rebuildTrayMenu();
}

function sendDiscordStatus(status) {
  sendToRenderer('discord:status', status);
}

function sendUpdateStatus(payload) {
  sendToRenderer('updater:status', payload);
}

function getEffectiveDiscordConfig(remoteOverride = null) {
  const cfg = loadAppConfig();
  const s = loadSettings();
  const base = { ...(cfg.discordRpc || {}) };
  const cachedRemote = s.remoteDiscordRpc && typeof s.remoteDiscordRpc === 'object' ? s.remoteDiscordRpc : null;
  const applyRemote = (src) => {
    if (!src || typeof src !== 'object') return;
    if (String(src.clientId || '').trim()) base.clientId = String(src.clientId).trim();
    if (String(src.buttonUrl || '').trim()) base.buttonUrl = String(src.buttonUrl).trim();
    if (String(src.buttonLabel || '').trim()) base.buttonLabel = String(src.buttonLabel).trim();
    if (String(src.details || '').trim()) base.details = String(src.details).trim();
    if (String(src.launcherState || '').trim()) base.launcherState = String(src.launcherState).trim();
    if (String(src.inGameState || '').trim()) base.inGameState = String(src.inGameState).trim();
  };
  applyRemote(cachedRemote);
  applyRemote(remoteOverride);
  const activeId = getActiveInstanceId();
  if (activeId !== DEFAULT_INSTANCE_ID) {
    const inst = getInstance(activeId);
    base.largeImageText = inst.name || base.largeImageText;
    base.inGameState = `Playing ${inst.shortName || inst.name}`;
    applyRemote(s.instanceRemote?.[activeId]?.discordRpc || null);
  }
  return base;
}

// ---------------------------------------------------------------------------
// Auto updater
// ---------------------------------------------------------------------------
// One state object is the single source of truth: the renderer asks for it on
// load (updater:get-state) and receives every change (updater:status), so it
// can never miss an event that fired before the window subscribed. Errors are
// always shown with a readable reason, logged to logs/updater.log, and offer a
// manual-download fallback.
const UPDATE_RECHECK_MS = 4 * 60 * 60 * 1000;
const UPDATER_LOG_MAX_BYTES = 256 * 1024;

const updaterState = {
  state: 'idle', // idle | checking | latest | downloading | ready | installing | error | dev
  currentVersion: app.getVersion(),
  version: null,
  percent: 0,
  transferredMb: 0,
  totalMb: 0,
  speedMBps: 0,
  message: '',
  error: null,
  checkedAt: 0,
  required: false,
  force: false,
  minVersion: null,
  policyMessage: ''
};
let updateCheckPromise = null;
let updateRecheckTimer = null;

function compareVersions(a, b) {
  const pa = String(a || '0').replace(/^v/i, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').replace(/^v/i, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

function getUpdaterLogPath() {
  return path.join(app.getPath('userData'), 'logs', 'updater.log');
}

function updaterLog(line) {
  const text = String(line);
  sendLog(`[Updater] ${text}`);
  try {
    const file = getUpdaterLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > UPDATER_LOG_MAX_BYTES) fs.renameSync(file, `${file}.old`);
    } catch (_) {}
    fs.appendFileSync(file, `${new Date().toISOString()} v${app.getVersion()} ${text}\n`, 'utf8');
  } catch (_) {}
}

function getReleasesPageUrl() {
  try {
    const pkg = require(path.join(__dirname, '..', 'package.json'));
    const pub = Array.isArray(pkg.build?.publish) ? pkg.build.publish[0] : pkg.build?.publish;
    if (pub && pub.owner && pub.repo) return `https://github.com/${pub.owner}/${pub.repo}/releases/latest`;
  } catch (_) {}
  return 'https://github.com/NightTan/Axeon/releases/latest';
}

function describeUpdaterError(err) {
  const raw = String(err?.message || err || 'unknown error');
  const code = String(err?.code || '');
  if (/net::ERR_|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|timeout/i.test(raw + code)) {
    return 'เชื่อมต่อ GitHub ไม่ได้ — ตรวจสอบอินเทอร์เน็ตแล้วลองใหม่';
  }
  if (/latest\.yml|404|Cannot find/i.test(raw)) {
    return 'ยังไม่พบไฟล์อัปเดตใน Release ล่าสุด (อาจกำลัง build อยู่) — ลองใหม่ในอีกไม่กี่นาที';
  }
  if (/sha512|checksum/i.test(raw)) {
    return 'ไฟล์อัปเดตเสียระหว่างดาวน์โหลด — กดลองใหม่อีกครั้ง';
  }
  if (/rate limit|\b403\b|\b429\b/i.test(raw)) {
    return 'GitHub จำกัดจำนวนการเช็คชั่วคราว — ลองใหม่ภายหลัง หรือกดดาวน์โหลดเอง';
  }
  if (/EPERM|EBUSY|EACCES/i.test(raw + code)) {
    return 'ไฟล์อัปเดตถูกล็อก (แอนติไวรัสหรือโปรแกรมอื่น) — ลองใหม่ หรือกดดาวน์โหลดเอง';
  }
  return raw.length > 160 ? `${raw.slice(0, 160)}…` : raw;
}

function setUpdaterState(patch) {
  Object.assign(updaterState, patch);
  sendUpdateStatus({ ...updaterState });
}

function checkForLauncherUpdate(source = 'auto') {
  if (!app.isPackaged) {
    setUpdaterState({ state: 'dev', message: 'โหมดทดสอบ (ยังไม่ได้แพ็กเป็น .exe) — ระบบอัปเดตทำงานเฉพาะตัวที่ติดตั้งจริง' });
    return Promise.resolve({ ok: false, state: 'dev', message: updaterState.message });
  }
  if (updaterState.state === 'ready' || updaterState.state === 'installing') {
    return Promise.resolve({ ok: true, state: updaterState.state, version: updaterState.version });
  }
  if (updaterState.state === 'downloading') {
    return Promise.resolve({ ok: true, state: 'downloading', version: updaterState.version });
  }
  if (updateCheckPromise) return updateCheckPromise;

  updaterLog(`เริ่มเช็คอัปเดต (${source})`);
  setUpdaterState({ state: 'checking', error: null, message: 'กำลังเช็คอัปเดตตัวรันเชอร์...' });
  updateCheckPromise = autoUpdater
    .checkForUpdates()
    .then((res) => {
      const remote = res?.updateInfo?.version || null;
      const newer = remote && compareVersions(remote, app.getVersion()) > 0;
      if (!newer && updaterState.state === 'checking') {
        setUpdaterState({ state: 'latest', version: remote, checkedAt: Date.now(), message: `ตัวรันเชอร์เป็นเวอร์ชันล่าสุดแล้ว (v${app.getVersion()})` });
      }
      return { ok: true, state: updaterState.state, version: remote };
    })
    .catch((err) => {
      const message = describeUpdaterError(err);
      updaterLog(`เช็คอัปเดตไม่สำเร็จ: ${err?.stack || err}`);
      setUpdaterState({ state: 'error', error: message, message, checkedAt: Date.now() });
      return { ok: false, state: 'error', message };
    })
    .finally(() => {
      updateCheckPromise = null;
    });
  return updateCheckPromise;
}

/** Applies the launcher policy that the Dev Publisher writes into manifest.json ("launcher" field). */
function applyLauncherPolicy(policy) {
  if (!policy || typeof policy !== 'object') return;
  const minVersion = String(policy.minVersion || '').trim().replace(/^v/i, '');
  const required = Boolean(minVersion) && compareVersions(app.getVersion(), minVersion) < 0;
  const force = required && policy.forceUpdate === true;
  const changed = required !== updaterState.required || force !== updaterState.force || minVersion !== updaterState.minVersion;
  setUpdaterState({
    required,
    force,
    minVersion: minVersion || null,
    policyMessage: String(policy.message || '').slice(0, 300)
  });
  if (changed) {
    try { saveSettings({ remoteLauncherPolicy: { minVersion, forceUpdate: policy.forceUpdate === true, message: String(policy.message || '').slice(0, 300) } }); } catch (_) {}
  }
  if (required) {
    if (changed) updaterLog(`เซิร์ฟเวอร์ต้องการ Launcher v${minVersion} ขึ้นไป (ตอนนี้ v${app.getVersion()})${force ? ' — บังคับอัปเดต' : ''}`);
    checkForLauncherUpdate('policy').catch(() => {});
  }
}

function setupAutoUpdater() {
  const cfg = loadAppConfig();
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.disableWebInstaller = true;
  autoUpdater.logger = {
    info: (m) => updaterLog(String(m)),
    warn: (m) => updaterLog(`WARN ${m}`),
    error: (m) => updaterLog(`ERROR ${m}`),
    debug: () => {}
  };

  if (cfg.updateFeedUrl && cfg.updateFeedUrl.trim()) {
    autoUpdater.setFeedURL({
      provider: 'generic',
      url: cfg.updateFeedUrl.trim()
    });
  }

  autoUpdater.on('update-available', (info) => {
    setUpdaterState({
      state: 'downloading',
      version: info.version,
      percent: 0,
      transferredMb: 0,
      totalMb: 0,
      speedMBps: 0,
      error: null,
      message: `พบ Launcher v${info.version} — กำลังดาวน์โหลด...`
    });
  });

  autoUpdater.on('download-progress', (p) => {
    const pct = Math.max(0, Math.min(100, Math.round(p.percent || 0)));
    if (pct === updaterState.percent && updaterState.state === 'downloading') return;
    setUpdaterState({
      state: 'downloading',
      percent: pct,
      transferredMb: Number(((p.transferred || 0) / 1048576).toFixed(1)),
      totalMb: Number(((p.total || 0) / 1048576).toFixed(1)),
      speedMBps: Number(((p.bytesPerSecond || 0) / 1048576).toFixed(1)),
      message: `กำลังดาวน์โหลด Launcher v${updaterState.version || ''}... ${pct}%`
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    updaterLog(`ดาวน์โหลด v${info.version} เสร็จแล้ว พร้อมติดตั้ง`);
    setUpdaterState({
      state: 'ready',
      version: info.version,
      percent: 100,
      error: null,
      message: `Launcher v${info.version} พร้อมติดตั้งแล้ว`
    });
  });

  autoUpdater.on('update-not-available', (info) => {
    setUpdaterState({
      state: 'latest',
      version: info?.version || null,
      checkedAt: Date.now(),
      error: null,
      message: `ตัวรันเชอร์เป็นเวอร์ชันล่าสุดแล้ว (v${app.getVersion()})`
    });
  });

  // Download / install failures arrive only here (the check promise has already resolved)
  autoUpdater.on('error', (err) => {
    const message = describeUpdaterError(err);
    updaterLog(`ผิดพลาด: ${err?.stack || err}`);
    setUpdaterState({ state: 'error', error: message, message });
  });

  // Last known policy, so a forced update still applies when the manifest can't be reached
  const saved = loadSettings().remoteLauncherPolicy;
  if (saved && typeof saved === 'object') applyLauncherPolicy(saved);

  if (!app.isPackaged) {
    setUpdaterState({ state: 'dev', message: 'โหมดทดสอบ (ยังไม่ได้แพ็กเป็น .exe)' });
    return;
  }
  setTimeout(() => checkForLauncherUpdate('startup').catch(() => {}), 2500);
  updateRecheckTimer = setInterval(() => {
    if (isLaunching || gameRunning) return;
    if (['idle', 'latest', 'error'].includes(updaterState.state)) {
      checkForLauncherUpdate('interval').catch(() => {});
    }
  }, UPDATE_RECHECK_MS);
}

// ---------------------------------------------------------------------------
// Window & tray
// ---------------------------------------------------------------------------
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
  updateEcoMode();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 690,
    minWidth: 980,
    minHeight: 620,
    frame: false,
    show: false,
    icon: LOGO_PATH,
    backgroundColor: '#0B1116',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true,
      spellcheck: false,
      v8CacheOptions: 'bypassHeatCheck'
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
  });

  for (const evt of ['show', 'hide', 'minimize', 'restore', 'focus', 'blur']) {
    mainWindow.on(evt, updateEcoMode);
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

function createTray() {
  if (tray) return;
  try {
    let icon = nativeImage.createFromPath(LOGO_PATH);
    if (!icon.isEmpty()) icon = icon.resize({ width: 16, height: 16, quality: 'best' });
    tray = new Tray(icon);
    tray.setToolTip(loadAppConfig().gameWindowTitle || 'Axeon Launcher');
    tray.on('click', showMainWindow);
    tray.on('double-click', showMainWindow);
    rebuildTrayMenu();
  } catch (err) {
    tray = null;
    sendLog(`[Tray] สร้างไอคอนถาดระบบไม่สำเร็จ: ${err.message}`);
  }
}

function rebuildTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  const busy = isLaunching || gameRunning;
  const menu = Menu.buildFromTemplate([
    { label: 'เปิดหน้าต่าง Launcher', click: showMainWindow },
    {
      label: gameRunning ? 'กำลังเล่นอยู่...' : isLaunching ? 'กำลังเปิดเกม...' : 'เข้าสู่เกม',
      enabled: !busy,
      click: () => {
        showMainWindow();
        sendToRenderer('tray:launch', true);
      }
    },
    { type: 'separator' },
    {
      label: 'ออกจาก Launcher',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(menu);
}

function notifyTrayOnce() {
  if (trayBalloonShown || !tray || tray.isDestroyed() || process.platform !== 'win32') return;
  trayBalloonShown = true;
  try {
    tray.displayBalloon({
      iconType: 'info',
      title: 'Axeon Launcher ทำงานอยู่เบื้องหลัง',
      content: 'Launcher ถูกพับไว้ที่ถาดระบบเพื่อไม่ให้แย่งทรัพยากรเกม คลิกไอคอนเพื่อเปิดกลับมา'
    });
  } catch (_) {}
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------
app.on('second-instance', () => {
  showMainWindow();
});

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  createWindow();
  createTray();
  setupAutoUpdater();
  // Keep private instances' player lists fresh in the background
  setTimeout(() => {
    for (const def of getInstanceDefs().filter((d) => d.restricted)) {
      refreshInstanceMeta(def.id).then(() => sendToRenderer('instance:changed', publicInstanceInfo(getInstance(def.id))));
    }
  }, 1500);
  const cfg = loadAppConfig();
  if (cfg.gameWindowTitle && mainWindow) {
    mainWindow.setTitle(cfg.gameWindowTitle);
  }
  discordRpc = new DiscordRpcClient(getEffectiveDiscordConfig(), sendLog, sendDiscordStatus);
  if (mainWindow && mainWindow.webContents) {
    mainWindow.webContents.once('did-finish-load', () => {
      discordRpc?.start();
      sendToRenderer('game:eco-mode', ecoActive);
    });
  } else {
    discordRpc.start();
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  if (logFlushTimer) clearTimeout(logFlushTimer);
  if (progressTimer) clearTimeout(progressTimer);
  if (speedTimer) clearInterval(speedTimer);
  if (updateRecheckTimer) clearInterval(updateRecheckTimer);
  updateRecheckTimer = null;
  logFlushTimer = null;
  progressTimer = null;
  speedTimer = null;
  if (titleWatcher) {
    titleWatcher.stop();
    titleWatcher = null;
  }
  if (launchCtx && launchCtx.controller) {
    try { launchCtx.controller.abort(); } catch (_) {}
  }
  if (launchCtx && launchCtx.child) {
    // Never kill a running game on launcher exit — just detach from it
    try { launchCtx.child.unref(); } catch (_) {}
  }
  if (discordRpc) {
    try { discordRpc.destroy(); } catch (_) {}
    discordRpc = null;
  }
  if (tray && !tray.isDestroyed()) {
    tray.destroy();
  }
  tray = null;
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || isQuitting) app.quit();
});

ipcMain.on('window:minimize', () => mainWindow?.minimize());
ipcMain.on('window:close', () => {
  if (gameRunning && tray && !tray.isDestroyed()) {
    // Keep crash detection + keybind backup alive while the game runs
    mainWindow?.hide();
    notifyTrayOnce();
    return;
  }
  isQuitting = true;
  mainWindow?.close();
});

// ---------------------------------------------------------------------------
// Basic IPC
// ---------------------------------------------------------------------------
ipcMain.handle('app:get-config', () => loadAppConfig());
ipcMain.handle('app:get-version', () => app.getVersion());
ipcMain.handle('app:relaunch', () => {
  if (isLaunching) return { ok: false, error: 'กำลังเปิดเกมอยู่ รอให้เสร็จก่อนรีสตาร์ต' };
  app.relaunch();
  isQuitting = true;
  app.exit(0);
  return { ok: true };
});
ipcMain.handle('system:get-ram-info', () => getSystemRamInfo());
ipcMain.handle('game:get-eco-mode', () => ecoActive);
ipcMain.handle('logs:get-recent', () => getRecentGameLines());
ipcMain.handle('instance:backup-options', () => {
  const s = loadSettings();
  const count = backupPlayerOptions(s.instanceDir);
  if (count > 0) sendLog(`[Backup] สำรองการตั้งค่าเกม (options.txt) แล้ว ${count} ไฟล์`);
  return { ok: count > 0, count };
});
ipcMain.handle('instance:import-vanilla-options', () => {
  const s = loadSettings();
  const count = importVanillaOptions(s.instanceDir);
  if (count > 0) sendLog(`[Settings] นำเข้าปุ่มกดและการตั้งค่าจาก .minecraft แล้ว (${count} ไฟล์)`);
  return { ok: count > 0, count };
});
ipcMain.handle('instance:restore-options', () => {
  const s = loadSettings();
  const count = restorePlayerOptions(s.instanceDir);
  if (count > 0) sendLog(`[Backup] คืนค่าการตั้งค่าเกม (options.txt) แล้ว ${count} ไฟล์`);
  return { ok: count > 0, count };
});
ipcMain.handle('settings:get', () => loadSettings());
ipcMain.handle('settings:save', (_e, data) => saveSettings(data));

ipcMain.handle('updater:get-state', () => ({ ...updaterState }));

ipcMain.handle('updater:check', async () => {
  // A manual retry after an error must really re-check
  if (updaterState.state === 'error') updaterState.state = 'idle';
  return checkForLauncherUpdate('manual');
});

ipcMain.handle('updater:install', () => {
  if (updaterState.state !== 'ready') {
    return { ok: false, error: 'ยังไม่มีอัปเดตที่ดาวน์โหลดเสร็จ' };
  }
  if (isLaunching) return { ok: false, error: 'กำลังเปิดเกมอยู่ รอให้เสร็จก่อนติดตั้งอัปเดต' };
  if (gameRunning) return { ok: false, error: 'ปิดเกมก่อน แล้วค่อยกดติดตั้งอัปเดต' };
  updaterLog(`ติดตั้ง v${updaterState.version} (silent) แล้วเปิด Launcher ใหม่`);
  setUpdaterState({ state: 'installing', message: `กำลังติดตั้ง v${updaterState.version} — Launcher จะปิดและเปิดใหม่เองในไม่กี่วินาที` });
  // Give the renderer a moment to show the message, then install silently and relaunch
  setTimeout(() => {
    isQuitting = true;
    try {
      autoUpdater.quitAndInstall(true, true);
    } catch (err) {
      isQuitting = false;
      const message = describeUpdaterError(err);
      updaterLog(`ติดตั้งไม่สำเร็จ: ${err?.stack || err}`);
      setUpdaterState({ state: 'error', error: message, message });
    }
  }, 900);
  return { ok: true };
});

ipcMain.handle('updater:open-download-page', async () => {
  await shell.openExternal(getReleasesPageUrl());
  return { ok: true };
});

ipcMain.handle('updater:open-log', async () => {
  const file = getUpdaterLogPath();
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '', 'utf8');
  }
  shell.showItemInFolder(file);
  return { ok: true };
});

ipcMain.handle('dialog:select-java', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'เลือกไฟล์ java.exe หรือ javaw.exe',
    properties: ['openFile'],
    filters: [
      { name: 'Java Executable', extensions: ['exe'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('folder:open-instance', async () => {
  const settings = loadSettings();
  fs.mkdirSync(settings.instanceDir, { recursive: true });
  // Ensure mods folder stays hidden on Windows (attrib +h +s) and macOS (chflags hidden) before opening
  hideModsFolder(settings.instanceDir, true);
  await shell.openPath(settings.instanceDir);
  return true;
});

ipcMain.handle('folder:open-logs', async () => {
  const settings = loadSettings();
  const logsDir = path.join(settings.instanceDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const err = await shell.openPath(logsDir);
  return { ok: !err, error: err || '' };
});

ipcMain.handle('instance:repair', async () => {
  if (isLaunching) return { ok: false, error: 'ปิดเกมก่อนซ่อมแซมไฟล์' };
  const settings = loadSettings();
  backupPlayerOptions(settings.instanceDir);
  for (const sub of ['libraries', 'versions', 'loaders']) {
    const target = path.join(settings.instanceDir, sub);
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
    }
  }
  lastModSyncAt = 0;
  sendLog('[Repair] ล้างแคช libraries, versions และ loaders เรียบร้อยแล้ว (มอดยังอยู่ครบ)');
  return { ok: true };
});

ipcMain.handle('folder:open-mods', async () => {
  const settings = loadSettings();
  const modsDir = path.join(settings.instanceDir, 'mods');
  fs.mkdirSync(modsDir, { recursive: true });
  await shell.openPath(modsDir);
  return true;
});

// ---------------------------------------------------------------------------
// Instances IPC
// ---------------------------------------------------------------------------
ipcMain.handle('instance:list', () => ({
  activeId: getActiveInstanceId(),
  instances: getInstanceDefs().map((d) => publicInstanceInfo(getInstance(d.id)))
}));

ipcMain.handle('instance:switch', async (_e, id) => {
  if (!getInstanceDefs().some((d) => d.id === id)) return { ok: false, error: 'ไม่พบเซิร์ฟเวอร์นี้' };
  if (isLaunching || gameRunning) return { ok: false, error: 'ปิดเกมก่อนแล้วค่อยสลับเซิร์ฟเวอร์' };
  if (activeSync) return { ok: false, error: 'กำลังซิงก์มอดอยู่ รอให้เสร็จก่อน' };
  saveSettings({ activeInstance: id });
  lastModSyncAt = 0;
  const inst = getInstance(id);
  if (inst.instanceDir) fs.mkdirSync(inst.instanceDir, { recursive: true });
  if (discordRpc) discordRpc.updateConfig(getEffectiveDiscordConfig());
  sendLog(`[Instance] สลับไปที่ ${inst.name} (Minecraft ${inst.minecraftVersion} • ${inst.modLoader})`);
  if (inst.restricted) {
    refreshInstanceMeta(id).then(() => sendToRenderer('instance:changed', publicInstanceInfo(getInstance(id))));
  }
  return { ok: true, instance: publicInstanceInfo(inst), settings: loadSettings() };
});

ipcMain.handle('instance:refresh', async (_e, id = getActiveInstanceId()) => {
  const res = await refreshInstanceMeta(id);
  return { ...res, instance: publicInstanceInfo(getInstance(id)) };
});

ipcMain.handle('server:ping', async (_e, { host, port }) => {
  return pingMinecraftServer(host, port);
});

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
ipcMain.handle('auth:get-state', () => {
  if (!currentAuth) return null;
  return { name: currentAuth.name, uuid: currentAuth.uuid, type: currentAuth.type };
});

ipcMain.handle('auth:try-restore', async () => {
  if (currentAuth) {
    return { ok: true, profile: { name: currentAuth.name, uuid: currentAuth.uuid, type: currentAuth.type } };
  }
  const saved = loadAuthSession();
  if (!saved || saved.type !== 'microsoft' || !saved.refreshToken) {
    return { ok: false };
  }
  try {
    sendLog(`[Auth] กำลังกู้คืนการเข้าสู่ระบบอัตโนมัติ (${saved.name || 'Microsoft'})...`);
    const authManager = new Auth('none');
    const xboxManager = await authManager.refresh(saved.refreshToken);
    const token = await xboxManager.getMinecraft();
    const mclc = token.mclc();
    currentAuth = { type: 'microsoft', name: mclc.name, uuid: mclc.uuid, mclc };
    const nextRefresh = xboxManager?.msToken?.refresh_token || (typeof xboxManager?.save === 'function' ? xboxManager.save() : saved.refreshToken);
    if (nextRefresh) {
      saveAuthSession({ type: 'microsoft', refreshToken: nextRefresh, name: mclc.name });
    }
    discordRpc?.setPlayer(currentAuth.name);
    sendLog(`[Auth] เข้าสู่ระบบอัตโนมัติสำเร็จ: ${currentAuth.name}`);
    return { ok: true, profile: { name: currentAuth.name, uuid: currentAuth.uuid, type: 'microsoft' } };
  } catch (err) {
    clearAuthSession();
    sendLog('[Auth] เซสชันหมดอายุ กรุณากดเข้าสู่ระบบ Microsoft ใหม่อีกครั้ง');
    return { ok: false };
  }
});

ipcMain.handle('auth:microsoft', async () => {
  try {
    sendLog('[Auth] กำลังเปิดหน้าต่างล็อกอิน Microsoft...');
    const authManager = new Auth('select_account');
    const xboxManager = await authManager.launch('electron');
    const token = await xboxManager.getMinecraft();
    const mclc = token.mclc();
    currentAuth = { type: 'microsoft', name: mclc.name, uuid: mclc.uuid, mclc };
    const refreshToken = xboxManager?.msToken?.refresh_token || (typeof xboxManager?.save === 'function' ? xboxManager.save() : null);
    if (refreshToken) {
      saveAuthSession({ type: 'microsoft', refreshToken, name: mclc.name });
    }
    discordRpc?.setPlayer(currentAuth.name);
    sendLog(`[Auth] เข้าสู่ระบบสำเร็จ: ${currentAuth.name} (Microsoft) — บันทึกการล็อกอินอัตโนมัติแล้ว`);
    return { ok: true, profile: { name: currentAuth.name, uuid: currentAuth.uuid, type: 'microsoft' } };
  } catch (err) {
    sendLog(`[Auth Error] ${err.message || err}`);
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle('auth:offline', async (_e, username) => {
  const cfg = loadAppConfig();
  if (!cfg.allowOfflineDevLogin) {
    return { ok: false, error: 'ปิดการใช้งานโหมดออฟไลน์ไว้ใน launcher.config.json' };
  }
  const cleanName = String(username || '').trim().replace(/[^a-zA-Z0-9_]/g, '').slice(0, 16);
  if (cleanName.length < 3) {
    return { ok: false, error: 'ชื่อผู้เล่นต้องมีอย่างน้อย 3 ตัวอักษร (A-Z, 0-9, _)' };
  }
  const mclc = await Authenticator.getAuth(cleanName);
  currentAuth = { type: 'offline', name: mclc.name, uuid: mclc.uuid, mclc };
  discordRpc?.setPlayer(currentAuth.name);
  sendLog(`[Auth] เข้าสู่ระบบโหมดทดสอบ (Offline): ${currentAuth.name}`);
  return { ok: true, profile: { name: currentAuth.name, uuid: currentAuth.uuid, type: 'offline' } };
});

ipcMain.handle('auth:logout', () => {
  currentAuth = null;
  clearAuthSession();
  discordRpc?.setPlayer('');
  sendLog('[Auth] ออกจากระบบแล้ว');
  return true;
});

// ---------------------------------------------------------------------------
// Mods
// ---------------------------------------------------------------------------
function copyModFiles(filePaths) {
  const settings = loadSettings();
  const modsDir = path.join(settings.instanceDir, 'mods');
  fs.mkdirSync(modsDir, { recursive: true });
  let added = 0;
  for (const src of filePaths || []) {
    if (!src || !src.toLowerCase().endsWith('.jar')) continue;
    if (!fs.existsSync(src)) continue;
    const dest = path.join(modsDir, path.basename(src));
    fs.copyFileSync(src, dest);
    added++;
    sendLog(`[Mods] เพิ่มมอดในเครื่อง: ${path.basename(src)}`);
  }
  return added;
}

ipcMain.handle('mods:add-dialog', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'เลือกไฟล์มอด (.jar)',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Minecraft Mods (.jar)', extensions: ['jar'] }]
  });
  if (result.canceled || !result.filePaths.length) return { added: 0 };
  return { added: copyModFiles(result.filePaths) };
});

ipcMain.handle('mods:add-paths', async (_e, filePaths) => {
  return { added: copyModFiles(filePaths) };
});

ipcMain.handle('mods:toggle', (_e, fileName) => {
  const settings = loadSettings();
  const modsDir = path.join(settings.instanceDir, 'mods');
  const full = path.join(modsDir, path.basename(fileName));
  if (!fs.existsSync(full)) return { ok: false };
  const next = full.endsWith('.disabled') ? full.slice(0, -9) : `${full}.disabled`;
  fs.renameSync(full, next);
  sendLog(`[Mods] เปลี่ยนสถานะมอด: ${path.basename(next)}`);
  return { ok: true };
});

ipcMain.handle('mods:delete', (_e, fileName) => {
  const settings = loadSettings();
  const modsDir = path.join(settings.instanceDir, 'mods');
  const full = path.join(modsDir, path.basename(fileName));
  if (!fs.existsSync(full)) return { ok: false };
  fs.unlinkSync(full);
  sendLog(`[Mods] ลบมอด: ${path.basename(full)}`);
  return { ok: true };
});

ipcMain.handle('mods:list-local', () => {
  const settings = loadSettings();
  const modsDir = path.join(settings.instanceDir, 'mods');
  if (!fs.existsSync(modsDir)) return [];
  return fs
    .readdirSync(modsDir)
    .filter((f) => f.endsWith('.jar') || f.endsWith('.jar.disabled'))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const stat = fs.statSync(path.join(modsDir, name));
      return {
        name,
        sizeMb: Number((stat.size / (1024 * 1024)).toFixed(2)),
        enabled: name.endsWith('.jar')
      };
    });
});

/** Throws if the signed-in account may not play the active instance. Refreshes the list first. */
async function assertInstanceAccess() {
  const inst = getInstance();
  if (!inst.restricted) return;
  const refreshed = await refreshInstanceMeta(inst.id);
  const check = checkInstanceAccess(getInstance(inst.id));
  sendToRenderer('instance:changed', publicInstanceInfo(getInstance(inst.id)));
  if (!check.allowed) {
    if (check.code === 'unknown' && !refreshed.ok) throw new Error(refreshed.error || check.reason);
    throw new Error(check.reason);
  }
}

function applyRemoteMeta(res, instanceId = getActiveInstanceId()) {
  if (!res) return;
  if (res.manifestMeta) {
    storeInstanceManifestMeta(instanceId, res.manifestMeta);
    sendToRenderer('instance:changed', publicInstanceInfo(getInstance(instanceId)));
  }
  if (instanceId !== DEFAULT_INSTANCE_ID) {
    // Discord presence of a non-default instance comes from its own manifest
    if (discordRpc) discordRpc.updateConfig(getEffectiveDiscordConfig());
    res = { ...res, remoteDiscordRpc: null };
  }
  if (res.remoteDiscordRpc && discordRpc) {
    saveSettings({ remoteDiscordRpc: res.remoteDiscordRpc });
    discordRpc.updateConfig(getEffectiveDiscordConfig(res.remoteDiscordRpc));
  }
  if (res.remoteLauncher) applyLauncherPolicy(res.remoteLauncher);
  if (res.remoteNews || res.maintenance) {
    sendToRenderer('launcher:remote-meta', {
      news: res.remoteNews,
      maintenance: res.maintenance
    });
  }
}

/** De-duplicated mod sync: a manual sync and a launch never write the same files concurrently. */
function runModSync(settings, signal = null) {
  if (activeSync) return activeSync;
  const syncInstanceId = getActiveInstanceId();
  fs.mkdirSync(settings.instanceDir, { recursive: true });
  startSpeedSampler();
  activeSync = syncFromManifest({
    manifestUrl: settings.manifestUrl,
    instanceDir: settings.instanceDir,
    onProgress: sendProgress,
    onLog: sendLog,
    signal
  })
    .then((res) => {
      if (!res.skipped) lastModSyncAt = Date.now();
      applyRemoteMeta(res, syncInstanceId);
      return res;
    })
    .finally(() => {
      activeSync = null;
      if (!launchCtx) stopSpeedSampler();
    });
  return activeSync;
}

ipcMain.handle('mods:sync', async () => {
  if (isLaunching) return { ok: false, error: 'กำลังเปิดเกมอยู่ ซิงก์ให้แล้วระหว่างเปิดเกม' };
  const settings = loadSettings();
  try {
    await assertInstanceAccess();
    const res = await runModSync(settings);
    return { ok: true, ...res };
  } catch (err) {
    sendLog(`[ModSync Error] ${err.message}`);
    return { ok: false, error: err.message };
  }
});

// ---------------------------------------------------------------------------
// Game launch
// ---------------------------------------------------------------------------
function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch (_) {}
}

function boostGamePriority(pid) {
  if (!pid) return;
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
    sendLog(`[Perf] ตั้งค่าความสำคัญของ Minecraft (PID ${pid}) เป็น AboveNormal แล้ว`);
  } catch (err) {
    sendLog(`[Perf] ปรับ Priority ไม่สำเร็จ (${err.code || err.message}) — ข้ามไป`);
  }
}

function checkCancelled(ctx) {
  if (ctx.cancelled) throw makeAbortError();
}

function quitLauncherForGame(ctx) {
  if (ctx.closed || !gameRunning || isQuitting) return;
  sendLog('[Eco] ปิด Launcher อัตโนมัติเพื่อคืนทรัพยากรทั้งหมดให้เกม');
  backupPlayerOptions(ctx.settings.instanceDir);
  if (ctx.child) {
    try { ctx.child.unref(); } catch (_) {}
  }
  isQuitting = true;
  setTimeout(() => app.quit(), 50);
}

function applyGameLaunchBehaviour(ctx) {
  const mode = ctx.settings.onGameLaunch;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mode === 'minimize') {
    if (!mainWindow.isMinimized()) mainWindow.minimize();
  } else if (mode === 'close') {
    mainWindow.hide();
    ctx.closeWhenReady = true;
    // Fallback in case the window title watcher never reports back
    ctx.closeFallbackTimer = setTimeout(() => quitLauncherForGame(ctx), 100000);
  } else {
    if (tray && !tray.isDestroyed()) {
      mainWindow.hide();
      notifyTrayOnce();
    } else {
      mainWindow.minimize();
    }
  }
  updateEcoMode();
}

function finishLaunch(ctx, { code, error, cancelled } = {}) {
  if (ctx.closed) return;
  ctx.closed = true;
  if (ctx.closeFallbackTimer) {
    clearTimeout(ctx.closeFallbackTimer);
    ctx.closeFallbackTimer = null;
  }
  if (launchCtx === ctx) launchCtx = null;
  const wasRunning = ctx.gameStarted;
  isLaunching = false;
  gameRunning = false;
  stopSpeedSampler();
  ctx.mclcBytes.clear();

  if (titleWatcher) {
    titleWatcher.stop();
    titleWatcher = null;
  }
  discordRpc?.setMode('launcher');

  if (code !== undefined) {
    const savedOptCount = backupPlayerOptions(ctx.settings.instanceDir);
    if (savedOptCount > 0) {
      sendLog(`[Settings] บันทึกสำรองปุ่มกดและการตั้งค่าเกมอัตโนมัติแล้ว (${savedOptCount} ไฟล์)`);
    }
  }

  if (wasRunning && !isQuitting) showMainWindow();
  updateEcoMode();
  sendGameState('idle');

  const isCancel = cancelled || ctx.cancelled;
  let text = 'พร้อมเข้าเล่น';
  if (isCancel) text = 'ยกเลิกการเปิดเกมแล้ว';
  else if (error) text = 'เกิดข้อผิดพลาด (ดูในแท็บคอนโซล)';
  sendProgress({ stage: 'idle', percent: isCancel || error ? 0 : 100, text });

  if (code !== undefined) sendLog(`[Launch] ปิดตัวเกมแล้ว (exit code: ${code})`);

  if (!isCancel && code !== undefined && code !== null && code !== 0) {
    const crashFile = readLatestCrashReport(ctx.settings.instanceDir, ctx.startedAt);
    const report = analyzeCrash(code, getRecentGameLines(), crashFile);
    report.fullReport = buildCrashReportText(report, ctx.settings);
    sendToRenderer('launcher:crash', report);
  }
}

ipcMain.handle('game:cancel', () => {
  const ctx = launchCtx;
  if (!ctx || ctx.gameStarted || ctx.closed) return { ok: false };
  ctx.cancelled = true;
  try { ctx.controller.abort(); } catch (_) {}
  if (ctx.child && ctx.child.pid) killProcessTree(ctx.child.pid);
  sendLog('[Launch] ยกเลิกการเปิดเกมตามคำขอของผู้เล่น');
  sendProgress({ stage: 'idle', percent: 0, text: 'กำลังยกเลิก...' });
  return { ok: true };
});

ipcMain.handle('game:launch', async () => {
  if (isLaunching) return { ok: false, error: 'กำลังเปิดเกมอยู่แล้ว' };
  if (!currentAuth) return { ok: false, error: 'กรุณาเข้าสู่ระบบก่อนเริ่มเกม' };

  const settings = loadSettings();
  fs.mkdirSync(settings.instanceDir, { recursive: true });

  // Auto-restore saved keybinds & settings if missing or corrupted (0 bytes), otherwise keep a fresh backup
  const restoredCount = restorePlayerOptions(settings.instanceDir, true);
  if (restoredCount > 0) {
    sendLog(`[Settings] กู้คืนปุ่มกดและการตั้งค่าเกมอัตโนมัติ (${restoredCount} ไฟล์)`);
  } else {
    backupPlayerOptions(settings.instanceDir);
  }

  const ctx = {
    controller: new AbortController(),
    cancelled: false,
    closed: false,
    gameStarted: false,
    child: null,
    settings,
    startedAt: Date.now(),
    mclcBytes: new Map(),
    closeWhenReady: false,
    closeFallbackTimer: null
  };
  launchCtx = ctx;
  isLaunching = true;
  gameLogRing.length = 0;
  sendGameState('preparing');
  startSpeedSampler();

  try {
    // Step 0: private instance — check the player list before downloading anything
    if (getInstance().restricted) {
      sendProgress({ stage: 'sync', percent: 0, text: 'กำลังตรวจสิทธิ์ผู้เล่น...' });
      await assertInstanceAccess();
      sendLog(`[Access] ${currentAuth.name} มีสิทธิ์เข้า ${getInstance().shortName} ✓`);
    }
    checkCancelled(ctx);

    // Step 1: Sync
    sendProgress({ stage: 'sync', percent: 0, text: 'กำลังตรวจสอบมอด...' });
    if (activeSync) {
      sendLog('[ModSync] รอการซิงก์ที่กำลังทำงานอยู่ให้เสร็จก่อน...');
      await activeSync.catch(() => {});
    }
    checkCancelled(ctx);
    const recentlySynced = Date.now() - lastModSyncAt < 120000;
    if (settings.autoSyncBeforeLaunch && settings.manifestUrl && !recentlySynced) {
      await runModSync(settings, ctx.controller.signal);
    } else if (recentlySynced) {
      sendLog('[ModSync] เพิ่งซิงก์มอดไปแล้ว ข้ามการเช็กซ้ำเพื่อเข้าเกมเร็วขึ้น');
    }
    sendProgress({ stage: 'sync', percent: 100, text: 'มอดพร้อมแล้ว' });
    checkCancelled(ctx);
    if (updaterState.force && app.isPackaged) {
      checkForLauncherUpdate('policy').catch(() => {});
      throw new Error(
        updaterState.policyMessage ||
          `เซิร์ฟเวอร์ต้องการ Launcher v${updaterState.minVersion} ขึ้นไป — รออัปเดตให้เสร็จแล้วกด "ติดตั้ง" ก่อนเข้าเกม`
      );
    }

    // Step 2: Java
    const javaMajor = requiredJavaMajor(settings.minecraftVersion);
    sendProgress({ stage: 'java', percent: 0, text: `กำลังตรวจสอบ Java ${javaMajor}...` });
    const resolvedJava = await ensureJava({
      customJavaPath: settings.javaPath,
      instanceDir: settings.instanceDir,
      minMajor: javaMajor,
      onLog: sendLog,
      onProgress: sendProgress
    });
    sendProgress({ stage: 'java', percent: 100, text: `Java ${javaMajor} พร้อมแล้ว` });
    checkCancelled(ctx);

    // Step 3: Forge
    const loaderLabel = { forge: 'Forge', neoforge: 'NeoForge', fabric: 'Fabric' }[String(settings.modLoader).toLowerCase()] || settings.modLoader;
    sendProgress({ stage: 'loader', percent: 0, text: `กำลังตรวจสอบ ${loaderLabel}...` });
    const loaderInfo = await prepareModLoader({
      modLoader: settings.modLoader,
      mcVersion: settings.minecraftVersion,
      loaderVersion: settings.modLoaderVersion,
      instanceDir: settings.instanceDir,
      javaExe: resolvedJava,
      onLog: sendLog,
      onProgress: sendProgress
    });
    sendProgress({ stage: 'loader', percent: 100, text: `${loaderLabel} พร้อมแล้ว` });
    checkCancelled(ctx);

    // Step 4: Launch
    const ramGb = computeEffectiveRamGb(settings);
    sendProgress({ stage: 'launch', percent: 5, text: 'กำลังเตรียมไฟล์เกม Minecraft...' });
    sendLog(`[Launch] เริ่มเปิด Minecraft ${settings.minecraftVersion} (${settings.modLoader}) RAM: ${ramGb} GB (Xms=Xmx) • Preset: ${settings.perfPreset}`);
    if (ramGb !== settings.ramGb) {
      sendLog(`[Perf] ปรับ RAM จาก ${settings.ramGb} GB เป็น ${ramGb} GB เพื่อเหลือหน่วยความจำให้ Windows`);
    }

    const launcher = new Client();
    const versionObj = {
      number: settings.minecraftVersion,
      type: 'release'
    };
    if (loaderInfo.customVersion) {
      versionObj.custom = loaderInfo.customVersion;
    }

    const cfg = loadAppConfig();
    const fastSkipCheck = hasInstalledVanillaAssets(settings.instanceDir, settings.minecraftVersion);

    const launchOpts = {
      authorization: currentAuth.mclc,
      root: settings.instanceDir,
      version: versionObj,
      memory: {
        // Equal min/max heap: no heap grow/shrink pauses mid-game
        max: `${ramGb}G`,
        min: `${ramGb}G`
      },
      overrides: {
        maxSockets: 16,
        checkFiles: !fastSkipCheck,
        detached: true
      }
    };

    if (fastSkipCheck) {
      sendLog('[Launch] โหมดเข้าเกมไว: พบไฟล์เกมหลักครบแล้ว (ข้ามการเช็กซ้ำ)');
    }

    if (loaderInfo.forgeInstallerPath) {
      launchOpts.forge = loaderInfo.forgeInstallerPath;
    }
    if (resolvedJava) {
      launchOpts.javaPath = resolvedJava;
      sendLog(`[Launch] ใช้ Java แบบซ่อนหน้าต่าง CMD: ${resolvedJava}`);
    }
    if (settings.autoJoinServer && settings.serverIp) {
      launchOpts.quickPlay = {
        type: 'multiplayer',
        identifier: `${settings.serverIp}:${settings.serverPort || 25565}`
      };
    }

    const perfArgs = buildPerformanceJvmArgs(ramGb, settings.perfPreset);
    const forgeJvmArgs = loadForgeJvmArgs(settings.instanceDir, loaderInfo.customVersion);
    const macArgs = process.platform === 'darwin' && !forgeJvmArgs.includes('-XstartOnFirstThread')
      ? ['-XstartOnFirstThread']
      : [];
    launchOpts.customArgs = [...macArgs, ...perfArgs, ...forgeJvmArgs];
    sendLog(`[Launch] เปิดใช้งาน JVM Flags (${settings.perfPreset}) + Forge JVM (${launchOpts.customArgs.length} รายการ)`);

    launcher.on('debug', (e) => {
      const safe = String(e).replace(/(--accessToken[,\s]+)([^\s,\]]+)/g, '$1[REDACTED]');
      sendLog(`[Debug] ${safe}`);
    });

    launcher.on('data', (e) => {
      if (ctx.closed) return;
      const text = e.toString();
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (line) pushGameLine(line);
      }
      if (!ctx.gameStarted && !ctx.cancelled) {
        ctx.gameStarted = true;
        gameRunning = true;
        stopSpeedSampler();
        sendProgress({ stage: 'launch', percent: 100, text: 'Minecraft กำลังเปิด...' });
        sendGameState('running');
        discordRpc?.setMode('game');
        if (titleWatcher) titleWatcher.stop();
        titleWatcher = startGameTitleWatcher(getInstance().gameWindowTitle || cfg.gameWindowTitle || 'Avasan Project', {
          pid: ctx.child ? ctx.child.pid : 0,
          onDone: (result) => {
            titleWatcher = null;
            if (result.renamed) sendLog('[Window] ตั้งชื่อหน้าต่างเกมแล้ว ปิดตัวตรวจจับเพื่อคืน CPU');
            if (ctx.closeWhenReady) quitLauncherForGame(ctx);
          }
        });
        applyGameLaunchBehaviour(ctx);
      }
    });

    launcher.on('progress', (e) => {
      const pct = e.total > 0 ? Math.round((e.task / e.total) * 100) : 0;
      sendProgress({
        stage: 'download',
        percent: Math.max(5, pct),
        text: `กำลังดาวน์โหลด ${e.type}: ${e.task}/${e.total}`
      });
    });

    launcher.on('download-status', (e) => {
      if (!e || !e.name) return;
      const prev = ctx.mclcBytes.get(e.name) || 0;
      const cur = Number(e.current) || 0;
      if (cur > prev) addReceivedBytes(cur - prev);
      if (e.total && cur >= e.total) ctx.mclcBytes.delete(e.name);
      else ctx.mclcBytes.set(e.name, cur);
    });

    launcher.on('close', (code) => {
      finishLaunch(ctx, { code });
    });

    checkCancelled(ctx);
    const child = await launcher.launch(launchOpts);
    if (!child) {
      throw new Error('ไม่สามารถเริ่ม Java ได้ (ดูรายละเอียดในแท็บคอนโซล)');
    }
    ctx.child = child;
    if (ctx.cancelled) {
      killProcessTree(child.pid);
      throw makeAbortError();
    }
    if (settings.boostPriority) boostGamePriority(child.pid);
    return { ok: true };
  } catch (err) {
    const cancelled = ctx.cancelled || (err && err.name === 'AbortError');
    if (cancelled) {
      sendLog('[Launch] ยกเลิกการเปิดเกมแล้ว');
      finishLaunch(ctx, { cancelled: true });
      return { ok: false, cancelled: true, error: 'ยกเลิกการเปิดเกมแล้ว' };
    }
    sendLog(`[Launch Error] ${err.message || err}`);
    finishLaunch(ctx, { error: err });
    return { ok: false, error: String(err.message || err) };
  }
});

// ---------------------------------------------------------------------------
// Screenshots
// ---------------------------------------------------------------------------
ipcMain.handle('screenshots:list', () => {
  const settings = loadSettings();
  const ssDir = path.join(settings.instanceDir, 'screenshots');
  if (!fs.existsSync(ssDir)) return [];
  return fs
    .readdirSync(ssDir)
    .filter((f) => /\.(png|jpe?g|webp)$/i.test(f))
    .map((name) => {
      const full = path.join(ssDir, name);
      const stat = fs.statSync(full);
      return {
        name,
        fileUrl: pathToFileURL(full).href,
        sizeKb: Math.round(stat.size / 1024),
        mtimeMs: stat.mtimeMs
      };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 60);
});

ipcMain.handle('screenshots:copy-image', (_e, fileName) => {
  const settings = loadSettings();
  const full = path.join(settings.instanceDir, 'screenshots', path.basename(fileName));
  if (!fs.existsSync(full)) return { ok: false };
  const img = nativeImage.createFromPath(full);
  if (img.isEmpty()) return { ok: false };
  clipboard.writeImage(img);
  return { ok: true };
});

ipcMain.handle('screenshots:delete', (_e, fileName) => {
  const settings = loadSettings();
  const full = path.join(settings.instanceDir, 'screenshots', path.basename(fileName));
  if (!fs.existsSync(full)) return { ok: false };
  fs.unlinkSync(full);
  return { ok: true };
});

// ---------------------------------------------------------------------------
// HD skin
// ---------------------------------------------------------------------------
ipcMain.handle('skin:pick-hd', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'เลือกไฟล์สกิน Minecraft (รองรับ HD 64x64 ถึง 1024x1024 PNG)',
    properties: ['openFile'],
    filters: [{ name: 'Minecraft Skin PNG', extensions: ['png'] }]
  });
  if (res.canceled || !res.filePaths.length) return { ok: false };
  const dest = path.join(app.getPath('userData'), 'custom-hd-skin.png');
  fs.copyFileSync(res.filePaths[0], dest);
  return { ok: true, fileUrl: `${pathToFileURL(dest).href}?t=${Date.now()}` };
});

ipcMain.handle('skin:get-hd', () => {
  const dest = path.join(app.getPath('userData'), 'custom-hd-skin.png');
  if (!fs.existsSync(dest)) return null;
  return `${pathToFileURL(dest).href}?t=${Date.now()}`;
});

ipcMain.handle('skin:clear-hd', () => {
  const dest = path.join(app.getPath('userData'), 'custom-hd-skin.png');
  if (fs.existsSync(dest)) fs.unlinkSync(dest);
  return { ok: true };
});

ipcMain.handle('shell:open-external', async (_e, url) => {
  if (url && /^https?:\/\//i.test(url)) {
    await shell.openExternal(url);
    return true;
  }
  return false;
});

// ---------------------------------------------------------------------------
// Discord RPC
// ---------------------------------------------------------------------------
ipcMain.handle('discord:get-status', () => {
  return discordRpc ? discordRpc.getStatus() : { state: 'idle', label: 'ยังไม่พร้อม', detail: '', clientId: '', connectedUser: '' };
});

ipcMain.handle('discord:update-config', (_e, payload) => {
  const clientId = String(payload?.clientId || '').trim();
  const buttonUrl = String(payload?.buttonUrl || '').trim();
  saveSettings({ discordClientId: clientId, discordButtonUrl: buttonUrl });
  if (!discordRpc) return { state: 'idle', label: 'ยังไม่พร้อม', detail: '' };
  const next = getEffectiveDiscordConfig();
  if (clientId) next.clientId = clientId;
  if (buttonUrl) next.buttonUrl = buttonUrl;
  discordRpc.updateConfig(next);
  return discordRpc.getStatus();
});

ipcMain.handle('discord:reconnect', () => {
  if (discordRpc) {
    discordRpc.reconnectNow();
    return discordRpc.getStatus();
  }
  return { state: 'idle', label: 'ยังไม่พร้อม', detail: '' };
});

