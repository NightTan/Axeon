const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { downloadFile } = require('./httpUtil');
const { isValidZip } = require('./zipCheck');

function toWindowlessJava(javaPath) {
  if (!javaPath) return javaPath;
  if (process.platform === 'win32' && /java\.exe$/i.test(javaPath)) {
    const javaw = javaPath.replace(/java\.exe$/i, 'javaw.exe');
    if (fs.existsSync(javaw)) return javaw;
  }
  return javaPath;
}

function getJavaMajorVersion(javaPath) {
  try {
    const checkBin = process.platform === 'win32'
      ? javaPath.replace(/javaw\.exe$/i, 'java.exe')
      : javaPath;
    const bin = fs.existsSync(checkBin) ? checkBin : javaPath;
    const out = execFileSync(bin, ['-version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return parseMajor(out);
  } catch (err) {
    const combined = `${err?.stdout || ''}\n${err?.stderr || ''}`;
    return parseMajor(combined);
  }
}

function parseMajor(text) {
  const m = String(text || '').match(/version\s+"(\d+)(?:\.(\d+))?/i);
  if (!m) return 0;
  const first = Number(m[1]);
  if (first === 1 && m[2]) return Number(m[2]);
  return first;
}

function findJavawRecursive(rootDir, maxDepth = 4) {
  if (!rootDir || !fs.existsSync(rootDir) || maxDepth < 0) return null;
  const targetName = process.platform === 'win32' ? 'javaw.exe' : 'java';
  const directBin = path.join(rootDir, 'bin', targetName);
  if (fs.existsSync(directBin)) return directBin;
  const macBundleBin = path.join(rootDir, 'Contents', 'Home', 'bin', targetName);
  if (fs.existsSync(macBundleBin)) return macBundleBin;
  if (maxDepth === 0) return null;
  try {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const found = findJavawRecursive(path.join(rootDir, entry.name), maxDepth - 1);
      if (found) return found;
    }
  } catch (_) {}
  return null;
}

function findExistingJava(instanceDir, minMajor = 17) {
  const candidates = [];

  // 1. Previously auto-downloaded runtime inside instanceDir/runtime/java<N>
  const bundledDir = path.join(instanceDir, 'runtime', `java${minMajor}`);
  const bundledBin = findJavawRecursive(bundledDir, 4);
  if (bundledBin) return bundledBin;

  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where', ['javaw'], { encoding: 'utf8', windowsHide: true });
      for (const line of out.split(/\r?\n/)) {
        const p = line.trim();
        if (p && fs.existsSync(p)) candidates.push(p);
      }
    } catch (_) {}

    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

    const directPaths = [
      path.join(programFilesX86, 'Minecraft Launcher', 'runtime', 'java-runtime-gamma', 'windows-x64', 'java-runtime-gamma', 'bin', 'javaw.exe'),
      path.join(localAppData, 'Packages', 'Microsoft.4297127D64EC6_8wekyb3d8bbwe', 'LocalCache', 'Local', 'runtime', 'java-runtime-gamma', 'windows-x64', 'java-runtime-gamma', 'bin', 'javaw.exe'),
      path.join(programFilesX86, 'Minecraft Launcher', 'runtime', 'java-runtime-delta', 'windows-x64', 'java-runtime-delta', 'bin', 'javaw.exe'),
      path.join(localAppData, 'Packages', 'Microsoft.4297127D64EC6_8wekyb3d8bbwe', 'LocalCache', 'Local', 'runtime', 'java-runtime-delta', 'windows-x64', 'java-runtime-delta', 'bin', 'javaw.exe')
    ];
    for (const p of directPaths) {
      if (p && fs.existsSync(p)) candidates.push(p);
    }

    const scanRoots = [
      path.join(programFiles, 'Eclipse Adoptium'),
      path.join(programFiles, 'Java'),
      path.join(programFiles, 'Microsoft'),
      path.join(programFiles, 'Zulu'),
      path.join(programFiles, 'BellSoft')
    ];
    for (const root of scanRoots) {
      if (!fs.existsSync(root)) continue;
      try {
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const bin = path.join(root, entry.name, 'bin', 'javaw.exe');
          if (fs.existsSync(bin)) candidates.push(bin);
        }
      } catch (_) {}
    }
  } else if (process.platform === 'darwin') {
    // Check macOS java_home helper
    try {
      const home = execFileSync('/usr/libexec/java_home', ['-v', String(minMajor)], { encoding: 'utf8', timeout: 4000 }).trim();
      const bin = path.join(home, 'bin', 'java');
      if (fs.existsSync(bin)) candidates.push(bin);
    } catch (_) {}

    const homeDir = os.homedir();
    const macMcPaths = [
      path.join(homeDir, 'Library', 'Application Support', 'minecraft', 'runtime', 'java-runtime-gamma', 'mac-os-arm64', 'java-runtime-gamma', 'jre.bundle', 'Contents', 'Home', 'bin', 'java'),
      path.join(homeDir, 'Library', 'Application Support', 'minecraft', 'runtime', 'java-runtime-gamma', 'mac-os', 'java-runtime-gamma', 'jre.bundle', 'Contents', 'Home', 'bin', 'java')
    ];
    for (const p of macMcPaths) {
      if (fs.existsSync(p)) candidates.push(p);
    }

    const jvmDirs = [
      '/Library/Java/JavaVirtualMachines',
      path.join(homeDir, 'Library', 'Java', 'JavaVirtualMachines')
    ];
    for (const root of jvmDirs) {
      if (!fs.existsSync(root)) continue;
      try {
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const bin = path.join(root, entry.name, 'Contents', 'Home', 'bin', 'java');
          if (fs.existsSync(bin)) candidates.push(bin);
        }
      } catch (_) {}
    }
  }

  // Prefer the exact major version (what the modloader is tested on), else any newer one
  let fallback = null;
  const seen = new Set();
  for (const cand of candidates) {
    const key = cand.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const major = getJavaMajorVersion(cand);
    if (major === minMajor) return toWindowlessJava(cand);
    if (major > minMajor && !fallback) fallback = toWindowlessJava(cand);
  }
  return fallback;
}

function extractZipWindows(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(destDir, { recursive: true });
    const safeZip = zipPath.replace(/'/g, "''");
    const safeDest = destDir.replace(/'/g, "''");
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Expand-Archive -LiteralPath '${safeZip}' -DestinationPath '${safeDest}' -Force`
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let errBuf = '';
    child.stderr.on('data', (c) => { errBuf += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`แตกไฟล์ Java ไม่สำเร็จ (code ${code}): ${errBuf.slice(-200)}`));
    });
  });
}

function extractTarGzUnix(tarPath, destDir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(destDir, { recursive: true });
    const child = spawn('tar', ['-xzf', tarPath, '-C', destDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let errBuf = '';
    child.stderr.on('data', (c) => { errBuf += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`แตกไฟล์ Java (tar.gz) ไม่สำเร็จ (code ${code}): ${errBuf.slice(-200)}`));
    });
  });
}

async function ensureJava({ customJavaPath, instanceDir, minMajor = 17, onLog, onProgress }) {
  if (customJavaPath && fs.existsSync(customJavaPath)) {
    const major = getJavaMajorVersion(customJavaPath);
    if (!major || major >= minMajor) return toWindowlessJava(customJavaPath);
    onLog?.(`[Java] Java ที่ตั้งไว้เป็นเวอร์ชัน ${major} แต่เกมนี้ต้องการ Java ${minMajor} — จะใช้ Java ${minMajor} อัตโนมัติแทน`);
  }

  const found = findExistingJava(instanceDir, minMajor);
  if (found) {
    return found;
  }

  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  if (!isWin && !isMac) {
    throw new Error(`ไม่พบ Java ${minMajor} ในเครื่อง กรุณาติดตั้ง Java ${minMajor} แล้วลองใหม่อีกครั้ง`);
  }

  const runtimeDir = path.join(instanceDir, 'runtime', `java${minMajor}`);
  const macArch = process.arch === 'arm64' ? 'aarch64' : 'x64';
  const archivePath = path.join(instanceDir, 'runtime', isWin ? `temurin-${minMajor}-jre.zip` : `temurin-${minMajor}-jre.tar.gz`);
  const downloadUrl = isWin
    ? `https://api.adoptium.net/v3/binary/latest/${minMajor}/ga/windows/x64/jre/hotspot/normal/eclipse?project=jdk`
    : `https://api.adoptium.net/v3/binary/latest/${minMajor}/ga/mac/${macArch}/jre/hotspot/normal/eclipse?project=jdk`;

  onLog?.(`[Java] ไม่พบ Java ${minMajor} ในเครื่อง — กำลังดาวน์โหลด Java ${minMajor} (Eclipse Temurin) ให้อัตโนมัติ (ทำแค่ครั้งแรกครั้งเดียว)...`);
  onProgress?.({ stage: 'java', percent: 5, text: `กำลังดาวน์โหลด Java ${minMajor} อัตโนมัติ...` });

  let lastPct = -1;
  await downloadFile(downloadUrl, archivePath, 0, (received, total) => {
    const pct = total > 0 ? Math.round((received / total) * 75) : 15;
    if (pct !== lastPct) {
      lastPct = pct;
      const mbDone = (received / (1024 * 1024)).toFixed(1);
      const mbTotal = total > 0 ? (total / (1024 * 1024)).toFixed(1) : '?';
      onProgress?.({ stage: 'java', percent: pct, text: `กำลังดาวน์โหลด Java ${minMajor} (${mbDone}/${mbTotal} MB)...` });
    }
  });

  if (isWin && !isValidZip(archivePath)) {
    try { fs.unlinkSync(archivePath); } catch (_) {}
    throw new Error(`ไฟล์ Java ${minMajor} ที่ดาวน์โหลดมาไม่สมบูรณ์ กรุณากดเข้าเกมใหม่อีกครั้ง`);
  }

  onLog?.(`[Java] ดาวน์โหลดเสร็จแล้ว กำลังติดตั้ง Java ${minMajor} ลงในโฟลเดอร์รันเชอร์...`);
  onProgress?.({ stage: 'java', percent: 85, text: `กำลังแตกไฟล์และติดตั้ง Java ${minMajor}...` });

  if (fs.existsSync(runtimeDir)) {
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
  if (isWin) {
    await extractZipWindows(archivePath, runtimeDir);
  } else {
    await extractTarGzUnix(archivePath, runtimeDir);
  }
  try { fs.unlinkSync(archivePath); } catch (_) {}

  const installedBin = findJavawRecursive(runtimeDir, 4);
  if (!installedBin) {
    throw new Error(`ติดตั้ง Java ${minMajor} อัตโนมัติไม่สำเร็จ (ไม่พบไฟล์ Java หลังแตกไฟล์)`);
  }
  if (isMac) {
    try { fs.chmodSync(installedBin, 0o755); } catch (_) {}
  }

  onLog?.(`[Java] ติดตั้ง Java ${minMajor} อัตโนมัติสำเร็จ: ${installedBin}`);
  onProgress?.({ stage: 'java', percent: 100, text: `ติดตั้ง Java ${minMajor} สำเร็จแล้ว` });
  return installedBin;
}

/** Backward-compatible wrapper (Avasan / Forge 1.20.1). */
function ensureJava17(opts) {
  return ensureJava({ ...opts, minMajor: 17 });
}

/** Java major a Minecraft version needs: 1.20.5+ → 21, 1.17–1.20.4 → 17, older → 8. */
function requiredJavaMajor(mcVersion) {
  const [, minor = 0, patch = 0] = String(mcVersion || '').split('.').map((n) => parseInt(n, 10) || 0);
  if (minor > 20 || (minor === 20 && patch >= 5)) return 21;
  if (minor >= 17) return 17;
  return 8;
}

module.exports = { ensureJava, ensureJava17, requiredJavaMajor, getJavaMajorVersion };
