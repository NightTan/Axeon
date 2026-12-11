const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, clipboard, nativeImage } = require('electron');
const { pathToFileURL } = require('url');
const os = require('os');
const fs = require('fs');
const { execFileSync } = require('child_process');
const path = require('path');
const { autoUpdater } = require('electron-updater');
const { Client, Authenticator } = require('minecraft-launcher-core');
const { Auth } = require('msmc');
const { syncFromManifest, hideModsFolder } = require('./modSync');
const { prepareModLoader } = require('./loaderInstaller');
const { pingMinecraftServer } = require('./serverPing');
const { DiscordRpcClient } = require('./discordRpc');
const { startGameTitleWatcher } = require('./windowTitleWatcher');
const { ensureJava17 } = require('./javaManager');

let mainWindow = null;
let currentAuth = null;
let isLaunching = false;
let lastModSyncAt = 0;
let discordRpc = null;
let titleWatcher = null;

const CONFIG_PATH = path.join(__dirname, '..', 'launcher.config.json');

let recentGameLogs = [];

function getSystemRamInfo() {
  const totalRamGb = Math.max(4, Math.round(os.totalmem() / (1024 ** 3)));
  let recommendedRamGb = 6;
  if (totalRamGb <= 8) recommendedRamGb = 4;
  else if (totalRamGb <= 12) recommendedRamGb = 6;
  else if (totalRamGb <= 20) recommendedRamGb = 8;
  else recommendedRamGb = 10;
  const maxSafeRamGb = Math.max(4, Math.min(16, totalRamGb - 2));
  return { totalRamGb, recommendedRamGb, maxSafeRamGb };
}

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

function getOptionsBackupDir() {
  return path.join(app.getPath('userData'), 'options-backup');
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

function analyzeCrash(code, lines) {
  const joined = (lines || []).join('\n');
  let title = `ตัวเกมปิดตัวลงผิดปกติ (exit code: ${code})`;
  let advice = 'กดปุ่มคัดลอก Log ด้านขวาแล้วส่งให้แอดมินใน Discord เพื่อช่วยตรวจสอบได้ทันทีครับ';

  if (/OutOfMemoryError|Java heap space|GC overhead limit exceeded/i.test(joined)) {
    title = 'หน่วยความจำ (RAM) ไม่เพียงพอ';
    advice = 'ไปที่แท็บ ตั้งค่า & Loader แล้วเพิ่ม RAM ขึ้นอีก 1–2 GB (แนะนำ 8 GB สำหรับเครื่อง RAM 16 GB)';
  } else if (/ModLoadingException|Missing or unsupported mandatory dependencies|DuplicateModsFoundException/i.test(joined)) {
    title = 'พบมอดขัดกันหรือไฟล์มอดไม่ครบ';
    advice = 'ไปที่แท็บ มอดแพ็ก แล้วกดปุ่ม "ซิงก์จาก Manifest" เพื่ออัปเดตมอดให้ตรงกับเซิร์ฟเวอร์';
  } else if (/EXCEPTION_ACCESS_VIOLATION|nvoglv64|atio6axx|ig75icd64|GLFW error/i.test(joined)) {
    title = 'ไดรเวอร์การ์ดจอหรือระบบแสดงผลขัดข้อง';
    advice = 'ลองอัปเดตไดรเวอร์การ์ดจอ (NVIDIA / AMD / Intel) หรือปิดโปรแกรม Overlay ที่ซ้อนทับเกม';
  } else if (/InaccessibleObjectException|UnsupportedClassVersionError|NoClassDefFoundError/i.test(joined)) {
    title = 'ไฟล์ Forge หรือ Java ไม่สมบูรณ์';
    advice = 'ไปที่แท็บ ตั้งค่า & Loader แล้วกดปุ่ม "ซ่อมแซมไฟล์เกม" จากนั้นกดเข้าสู่เกมใหม่อีกครั้ง';
  }

  return {
    code,
    title,
    advice,
    logExcerpt: (lines || []).slice(-60).join('\n')
  };
}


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

function getSettingsPath() {
  return path.join(app.getPath('userData'), 'launcher-settings.json');
}

function getDefaultInstanceDir() {
  return path.join(app.getPath('userData'), 'instance');
}

function buildPerformanceJvmArgs(ramGb) {
  const regionSize = ramGb >= 8 ? '16M' : '8M';
  return [
    '-XX:+UseG1GC',
    '-XX:+ParallelRefProcEnabled',
    '-XX:MaxGCPauseMillis=50',
    '-XX:+UnlockExperimentalVMOptions',
    '-XX:+DisableExplicitGC',
    '-XX:+AlwaysPreTouch',
    '-XX:G1NewSizePercent=30',
    '-XX:G1MaxNewSizePercent=40',
    `-XX:G1HeapRegionSize=${regionSize}`,
    '-XX:G1ReservePercent=20',
    '-XX:G1HeapWastePercent=5',
    '-XX:G1MixedGCCountTarget=4',
    '-XX:InitiatingHeapOccupancyPercent=15',
    '-XX:G1MixedGCLiveThresholdPercent=90',
    '-XX:G1RSetUpdatingPauseTimePercent=5',
    '-XX:SurvivorRatio=32',
    '-XX:+PerfDisableSharedMem',
    '-XX:MaxTenuringThreshold=1'
  ];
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

function resolveWindowlessJava(customJavaPath) {
  if (customJavaPath && fs.existsSync(customJavaPath)) {
    if (process.platform === 'win32' && /java\.exe$/i.test(customJavaPath)) {
      const javaw = customJavaPath.replace(/java\.exe$/i, 'javaw.exe');
      if (fs.existsSync(javaw)) return javaw;
    }
    return customJavaPath;
  }
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where', ['javaw'], { encoding: 'utf8', windowsHide: true });
      const first = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((p) => p && fs.existsSync(p));
      if (first) return first;
    } catch (_) {}
    return 'javaw';
  }
  return undefined;
}

function loadSettings() {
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
    discordButtonUrl: (cfg.discordRpc && cfg.discordRpc.buttonUrl) || ''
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
    if (changed) {
      fs.mkdirSync(path.dirname(getSettingsPath()), { recursive: true });
      fs.writeFileSync(getSettingsPath(), JSON.stringify(merged, null, 2), 'utf8');
    }
    return merged;
  } catch (_) {
    return defaults;
  }
}

function saveSettings(next) {
  const merged = { ...loadSettings(), ...next };
  fs.mkdirSync(path.dirname(getSettingsPath()), { recursive: true });
  fs.writeFileSync(getSettingsPath(), JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

function sendLog(message) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('launcher:log', String(message));
  }
}

function sendProgress(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('launcher:progress', payload);
  }
}

function sendGameState(state) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('launcher:game-state', state);
  }
}

function sendDiscordStatus(status) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('discord:status', status);
  }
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
  return base;
}

function sendUpdateStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('updater:status', payload);
  }
}

function setupAutoUpdater() {
  const cfg = loadAppConfig();
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  if (cfg.updateFeedUrl && cfg.updateFeedUrl.trim()) {
    autoUpdater.setFeedURL({
      provider: 'generic',
      url: cfg.updateFeedUrl.trim()
    });
  }

  autoUpdater.on('checking-for-update', () => {
    sendLog('[Updater] กำลังเช็คอัปเดตตัวรันเชอร์...');
    sendUpdateStatus({ state: 'checking', message: 'กำลังเช็คอัปเดตตัวแอป...' });
  });

  autoUpdater.on('update-available', (info) => {
    sendLog(`[Updater] พบเวอร์ชันใหม่ v${info.version} กำลังดาวน์โหลด...`);
    sendUpdateStatus({
      state: 'downloading',
      version: info.version,
      percent: 0,
      message: `พบอัปเดตใหม่ v${info.version} กำลังดาวน์โหลดอัตโนมัติ...`
    });
  });

  autoUpdater.on('download-progress', (p) => {
    const pct = Math.round(p.percent || 0);
    sendUpdateStatus({
      state: 'downloading',
      percent: pct,
      message: `กำลังดาวน์โหลดอัปเดตตัวแอป... ${pct}%`
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    sendLog(`[Updater] ดาวน์โหลด v${info.version} เสร็จแล้ว พร้อมติดตั้ง`);
    sendUpdateStatus({
      state: 'ready',
      version: info.version,
      percent: 100,
      message: `อัปเดต v${info.version} พร้อมติดตั้งแล้ว`
    });
  });

  autoUpdater.on('update-not-available', () => {
    sendUpdateStatus({ state: 'latest', message: 'ตัวรันเชอร์เป็นเวอร์ชันล่าสุดแล้ว' });
  });

  autoUpdater.on('error', (err) => {
    sendLog('[Updater] ข้ามการเช็คอัปเดตอัตโนมัติ (ยังไม่มีไฟล์อัปเดตใน Latest Release)');
    sendUpdateStatus({ state: 'idle' });
  });

  if (app.isPackaged) {
    setTimeout(() => {
      autoUpdater.checkForUpdates().catch(() => {});
    }, 2500);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 690,
    minWidth: 980,
    minHeight: 620,
    frame: false,
    icon: path.join(__dirname, 'renderer', 'assets', 'logo.png'),
    backgroundColor: '#131624',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  createWindow();
  setupAutoUpdater();
  const cfg = loadAppConfig();
  if (cfg.gameWindowTitle && mainWindow) {
    mainWindow.setTitle(cfg.gameWindowTitle);
  }
  discordRpc = new DiscordRpcClient(getEffectiveDiscordConfig(), sendLog, sendDiscordStatus);
  if (mainWindow && mainWindow.webContents) {
    mainWindow.webContents.once('did-finish-load', () => {
      discordRpc?.start();
    });
  } else {
    discordRpc.start();
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (titleWatcher) titleWatcher.stop();
  if (discordRpc) discordRpc.destroy();
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.on('window:minimize', () => mainWindow?.minimize());
ipcMain.on('window:close', () => mainWindow?.close());

ipcMain.handle('app:get-config', () => loadAppConfig());
ipcMain.handle('app:get-version', () => app.getVersion());
ipcMain.handle('system:get-ram-info', () => getSystemRamInfo());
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

ipcMain.handle('updater:check', async () => {
  if (!app.isPackaged) {
    return { ok: false, message: 'โหมดทดสอบยังไม่ได้แพ็กเป็น .exe (อัปขึ้น GitHub Actions หรือรัน build-exe.bat ก่อน)' };
  }
  try {
    await autoUpdater.checkForUpdates();
    return { ok: true };
  } catch (err) {
    return { ok: false, message: String(err?.message || err) };
  }
});

ipcMain.handle('updater:install', () => {
  autoUpdater.quitAndInstall(false, true);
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

ipcMain.handle('instance:repair', async () => {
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

ipcMain.handle('server:ping', async (_e, { host, port }) => {
  return pingMinecraftServer(host, port);
});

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

ipcMain.handle('mods:sync', async () => {
  const settings = loadSettings();
  fs.mkdirSync(settings.instanceDir, { recursive: true });
  try {
    const res = await syncFromManifest({
      manifestUrl: settings.manifestUrl,
      instanceDir: settings.instanceDir,
      onProgress: sendProgress,
      onLog: sendLog
    });
    if (!res.skipped) lastModSyncAt = Date.now();
    if (res.remoteDiscordRpc && discordRpc) {
      saveSettings({ remoteDiscordRpc: res.remoteDiscordRpc });
      const nextCfg = getEffectiveDiscordConfig(res.remoteDiscordRpc);
      discordRpc.updateConfig(nextCfg);
    }
    if (mainWindow && !mainWindow.isDestroyed() && (res.remoteNews || res.maintenance)) {
      mainWindow.webContents.send('launcher:remote-meta', {
        news: res.remoteNews,
        maintenance: res.maintenance
      });
    }
    return { ok: true, ...res };
  } catch (err) {
    sendLog(`[ModSync Error] ${err.message}`);
    return { ok: false, error: err.message };
  }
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

  isLaunching = true;
  sendGameState('preparing');

  try {
    const recentlySynced = Date.now() - lastModSyncAt < 120000;
    if (settings.autoSyncBeforeLaunch && settings.manifestUrl && !recentlySynced) {
      await syncFromManifest({
        manifestUrl: settings.manifestUrl,
        instanceDir: settings.instanceDir,
        onProgress: sendProgress,
        onLog: sendLog
      });
      lastModSyncAt = Date.now();
    } else if (recentlySynced) {
      sendLog('[ModSync] เพิ่งซิงก์มอดไปแล้ว ข้ามการเช็กซ้ำเพื่อเข้าเกมเร็วขึ้น');
    }

    const resolvedJava = await ensureJava17({
      customJavaPath: settings.javaPath,
      instanceDir: settings.instanceDir,
      onLog: sendLog,
      onProgress: sendProgress
    });
    const loaderInfo = await prepareModLoader({
      modLoader: settings.modLoader,
      mcVersion: settings.minecraftVersion,
      loaderVersion: settings.modLoaderVersion,
      instanceDir: settings.instanceDir,
      javaExe: resolvedJava,
      onLog: sendLog,
      onProgress: sendProgress
    });

    sendProgress({ stage: 'launch', percent: 15, text: 'กำลังเตรียมไฟล์เกม Minecraft...' });
    sendLog(`[Launch] เริ่มเปิด Minecraft ${settings.minecraftVersion} (${settings.modLoader}) RAM: ${settings.ramGb} GB`);

    const launcher = new Client();
    const versionObj = {
      number: settings.minecraftVersion,
      type: 'release'
    };
    if (loaderInfo.customVersion) {
      versionObj.custom = loaderInfo.customVersion;
    }

    const cfg = loadAppConfig();
    const minRamGb = Math.min(settings.ramGb, Math.max(4, Math.floor(settings.ramGb / 2)));
    const fastSkipCheck = hasInstalledVanillaAssets(settings.instanceDir, settings.minecraftVersion);

    const launchOpts = {
      authorization: currentAuth.mclc,
      root: settings.instanceDir,
      version: versionObj,
      memory: {
        max: `${settings.ramGb}G`,
        min: `${minRamGb}G`
      },
      overrides: {
        maxSockets: 16,
        checkFiles: !fastSkipCheck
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

    const perfArgs = buildPerformanceJvmArgs(settings.ramGb);
    const forgeJvmArgs = loadForgeJvmArgs(settings.instanceDir, loaderInfo.customVersion);
    const macArgs = process.platform === 'darwin' && !forgeJvmArgs.includes('-XstartOnFirstThread')
      ? ['-XstartOnFirstThread']
      : [];
    launchOpts.customArgs = [...macArgs, ...perfArgs, ...forgeJvmArgs];
    sendLog(`[Launch] เปิดใช้งาน G1GC Performance Flags + Forge JVM (${launchOpts.customArgs.length} รายการ)`);

    recentGameLogs = [];
    let gameStarted = false;
    launcher.on('debug', (e) => {
      const safe = String(e).replace(/(--accessToken[,\s]+)([^\s,\]]+)/g, '$1[REDACTED]');
      sendLog(`[Debug] ${safe}`);
    });
    launcher.on('data', (e) => {
      const line = e.toString().trim();
      if (line) {
        recentGameLogs.push(line);
        if (recentGameLogs.length > 120) recentGameLogs.shift();
      }
      sendLog(line);
      if (!gameStarted) {
        gameStarted = true;
        sendGameState('running');
        discordRpc?.setMode('game');
        if (titleWatcher) titleWatcher.stop();
        titleWatcher = startGameTitleWatcher(cfg.gameWindowTitle || 'Avasan Project');
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMinimized()) {
          mainWindow.minimize();
        }
      }
    });
    launcher.on('progress', (e) => {
      const pct = e.total > 0 ? Math.round((e.task / e.total) * 100) : 0;
      sendProgress({
        stage: 'download',
        percent: pct,
        text: `กำลังดาวน์โหลด ${e.type}: ${e.task}/${e.total}`
      });
    });
    launcher.on('close', (code) => {
      isLaunching = false;
      const savedOptCount = backupPlayerOptions(settings.instanceDir);
      if (savedOptCount > 0) {
        sendLog(`[Settings] บันทึกสำรองปุ่มกดและการตั้งค่าเกมอัตโนมัติแล้ว (${savedOptCount} ไฟล์)`);
      }
      if (titleWatcher) {
        titleWatcher.stop();
        titleWatcher = null;
      }
      discordRpc?.setMode('launcher');
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      sendGameState('idle');
      sendProgress({ stage: 'idle', percent: 0, text: 'พร้อมเข้าเล่น' });
      sendLog(`[Launch] ปิดตัวเกมแล้ว (exit code: ${code})`);
      if (code && code !== 0 && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('launcher:crash', analyzeCrash(code, recentGameLogs));
      }
    });

    await launcher.launch(launchOpts);
    return { ok: true };
  } catch (err) {
    isLaunching = false;
    sendGameState('idle');
    sendProgress({ stage: 'idle', percent: 0, text: 'เกิดข้อผิดพลาด (ดูในแท็บคอนโซล)' });
    sendLog(`[Launch Error] ${err.message || err}`);
    return { ok: false, error: String(err.message || err) };
  }
});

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

ipcMain.handle('discord:get-status', () => {
  return discordRpc ? discordRpc.getStatus() : { state: 'idle', label: 'ยังไม่พร้อม', detail: '', clientId: '', connectedUser: '' };
});



ipcMain.handle('discord:reconnect', () => {
  if (discordRpc) {
    discordRpc.reconnectNow();
    return discordRpc.getStatus();
  }
  return { state: 'idle', label: 'ยังไม่พร้อม', detail: '' };
});
