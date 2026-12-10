const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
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

function findJavawRecursive(rootDir, maxDepth = 3) {
  if (!rootDir || !fs.existsSync(rootDir) || maxDepth < 0) return null;
  const targetName = process.platform === 'win32' ? 'javaw.exe' : 'java';
  const directBin = path.join(rootDir, 'bin', targetName);
  if (fs.existsSync(directBin)) return directBin;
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

function findExistingJava17(instanceDir) {
  const candidates = [];

  // 1. Previously auto-downloaded runtime inside instanceDir/runtime/java17
  const bundledDir = path.join(instanceDir, 'runtime', 'java17');
  const bundledBin = findJavawRecursive(bundledDir, 3);
  if (bundledBin) return bundledBin;

  if (process.platform === 'win32') {
    // 2. PATH via `where javaw`
    try {
      const out = execFileSync('where', ['javaw'], { encoding: 'utf8', windowsHide: true });
      for (const line of out.split(/\r?\n/)) {
        const p = line.trim();
        if (p && fs.existsSync(p)) candidates.push(p);
      }
    } catch (_) {}

    // 3. Common Java 17 install directories & official Minecraft Launcher runtime
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

    const directPaths = [
      path.join(programFilesX86, 'Minecraft Launcher', 'runtime', 'java-runtime-gamma', 'windows-x64', 'java-runtime-gamma', 'bin', 'javaw.exe'),
      path.join(localAppData, 'Packages', 'Microsoft.4297127D64EC6_8wekyb3d8bbwe', 'LocalCache', 'Local', 'runtime', 'java-runtime-gamma', 'windows-x64', 'java-runtime-gamma', 'bin', 'javaw.exe')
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
  }

  for (const cand of candidates) {
    const major = getJavaMajorVersion(cand);
    if (major >= 17) return toWindowlessJava(cand);
  }
  return null;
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

async function ensureJava17({ customJavaPath, instanceDir, onLog, onProgress }) {
  if (customJavaPath && fs.existsSync(customJavaPath)) {
    return toWindowlessJava(customJavaPath);
  }

  const found = findExistingJava17(instanceDir);
  if (found) {
    return found;
  }

  if (process.platform !== 'win32') {
    throw new Error('ไม่พบ Java 17 ในเครื่อง กรุณาติดตั้ง Java 17 แล้วลองใหม่อีกครั้ง');
  }

  const runtimeDir = path.join(instanceDir, 'runtime', 'java17');
  const zipPath = path.join(instanceDir, 'runtime', 'temurin-17-jre.zip');
  const downloadUrl = 'https://api.adoptium.net/v3/binary/latest/17/ga/windows/x64/jre/hotspot/normal/eclipse?project=jdk';

  onLog?.('[Java] ไม่พบ Java 17 ในเครื่อง — กำลังดาวน์โหลด Java 17 (Eclipse Temurin) ให้อัตโนมัติ (ทำแค่ครั้งแรกครั้งเดียว)...');
  onProgress?.({ stage: 'java', percent: 5, text: 'กำลังดาวน์โหลด Java 17 อัตโนมัติ...' });

  let lastPct = -1;
  await downloadFile(downloadUrl, zipPath, 0, (received, total) => {
    const pct = Math.round((received / total) * 75);
    if (pct !== lastPct) {
      lastPct = pct;
      const mbDone = (received / (1024 * 1024)).toFixed(1);
      const mbTotal = (total / (1024 * 1024)).toFixed(1);
      onProgress?.({ stage: 'java', percent: pct, text: `กำลังดาวน์โหลด Java 17 (${mbDone}/${mbTotal} MB)...` });
    }
  });

  if (!isValidZip(zipPath)) {
    try { fs.unlinkSync(zipPath); } catch (_) {}
    throw new Error('ไฟล์ Java 17 ที่ดาวน์โหลดมาไม่สมบูรณ์ กรุณากดเข้าเกมใหม่อีกครั้ง');
  }

  onLog?.('[Java] ดาวน์โหลดเสร็จแล้ว กำลังติดตั้ง Java 17 ลงในโฟลเดอร์รันเชอร์...');
  onProgress?.({ stage: 'java', percent: 85, text: 'กำลังแตกไฟล์และติดตั้ง Java 17...' });

  if (fs.existsSync(runtimeDir)) {
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
  await extractZipWindows(zipPath, runtimeDir);
  try { fs.unlinkSync(zipPath); } catch (_) {}

  const installedBin = findJavawRecursive(runtimeDir, 3);
  if (!installedBin) {
    throw new Error('ติดตั้ง Java 17 อัตโนมัติไม่สำเร็จ (ไม่พบไฟล์ javaw.exe หลังแตกไฟล์)');
  }

  onLog?.(`[Java] ติดตั้ง Java 17 อัตโนมัติสำเร็จ: ${installedBin}`);
  onProgress?.({ stage: 'java', percent: 100, text: 'ติดตั้ง Java 17 สำเร็จแล้ว' });
  return installedBin;
}

module.exports = { ensureJava17 };
