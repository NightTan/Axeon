const { execFile, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fetchBuffer, downloadFile } = require('./httpUtil');
const { isValidZip } = require('./zipCheck');


const PLAYER_PROTECTED_FILES = new Set([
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
]);

function hideModsFolder(instanceDir, sync = false) {
  const modsDir = path.join(instanceDir, 'mods');
  if (!fs.existsSync(modsDir)) return;
  try {
    if (process.platform === 'win32') {
      if (sync) execFileSync('attrib', ['+h', '+s', modsDir], { windowsHide: true, timeout: 3000 });
      else execFile('attrib', ['+h', '+s', modsDir], { windowsHide: true }, () => {});
    } else if (process.platform === 'darwin') {
      if (sync) execFileSync('chflags', ['hidden', modsDir], { timeout: 3000 });
      else execFile('chflags', ['hidden', modsDir], () => {});
    }
  } catch (_) {}
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function runPool(items, concurrency, worker) {
  let index = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      await worker(items[current], current);
    }
  });
  await Promise.all(runners);
}

function loadHashCache(cachePath) {
  try {
    return JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  } catch (_) {
    return {};
  }
}

function saveHashCache(cachePath, data) {
  try {
    fs.writeFileSync(cachePath, JSON.stringify(data), 'utf8');
  } catch (_) {}
}

async function downloadWithRetry(url, destPath, expectedSha, maxRetries = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await downloadFile(url, destPath);
      if (destPath.toLowerCase().endsWith('.jar') && !isValidZip(destPath)) {
        throw new Error('ไฟล์ .jar ที่โหลดมาไม่สมบูรณ์');
      }
      if (expectedSha) {
        const actual = await sha256File(destPath);
        if (actual.toLowerCase() !== expectedSha.toLowerCase()) {
          throw new Error('SHA-256 mismatch');
        }
      }
      return;
    } catch (err) {
      lastErr = err;
      try { fs.unlinkSync(destPath); } catch (_) {}
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 800 * attempt));
      }
    }
  }
  throw lastErr;
}

async function syncFromManifest({ manifestUrl, instanceDir, onProgress, onLog }) {
  if (!manifestUrl || !manifestUrl.trim()) {
    onLog?.('[ModSync] ยังไม่ได้ตั้งค่า manifestUrl — ข้ามขั้นตอนซิงก์มอดออนไลน์');
    return { skipped: true, downloaded: 0, removed: 0, total: 0 };
  }

  onLog?.(`[ModSync] กำลังตรวจสอบ manifest จาก ${manifestUrl}`);
  onProgress?.({ stage: 'sync', percent: 5, text: 'กำลังตรวจสอบรายการมอด...' });

  const raw = await fetchBuffer(manifestUrl.trim());
  const manifest = JSON.parse(raw.toString('utf8'));
  const files = Array.isArray(manifest.files) ? manifest.files : [];
  const managedDirs = Array.isArray(manifest.managedDirs) ? manifest.managedDirs : ['mods'];

  const cachePath = path.join(instanceDir, '.axeon-sync-cache.json');
  const cache = loadHashCache(cachePath);
  const nextCache = {};

  const expectedPaths = new Set();
  const toDownload = [];

  await runPool(files, 16, async (entry) => {
    const relPath = entry.path.replace(/\\/g, '/').replace(/^\/+/, '');
    const targetPath = path.resolve(instanceDir, relPath);
    if (!targetPath.startsWith(path.resolve(instanceDir))) {
      throw new Error(`Unsafe path in manifest: ${entry.path}`);
    }
    expectedPaths.add(targetPath);

    let needsDownload = true;
    if (PLAYER_PROTECTED_FILES.has(relPath.toLowerCase()) && fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0) {
      return;
    }
    if (fs.existsSync(targetPath)) {
      const stat = fs.statSync(targetPath);
      const cached = cache[relPath];
      const expectedSha = (entry.sha256 || '').toLowerCase();

      if (
        cached &&
        cached.size === stat.size &&
        cached.mtimeMs === stat.mtimeMs &&
        (!entry.size || stat.size === entry.size) &&
        (!expectedSha || cached.sha256 === expectedSha)
      ) {
        needsDownload = false;
        nextCache[relPath] = cached;
      } else {
        const zipOk = !targetPath.toLowerCase().endsWith('.jar') || isValidZip(targetPath);
        if (!zipOk || (entry.size && stat.size !== entry.size)) {
          needsDownload = true;
        } else if (expectedSha) {
          const localHash = (await sha256File(targetPath)).toLowerCase();
          if (localHash === expectedSha) {
            needsDownload = false;
            nextCache[relPath] = { size: stat.size, mtimeMs: stat.mtimeMs, sha256: localHash };
          }
        } else {
          needsDownload = false;
        }
      }
    }
    if (needsDownload) {
      toDownload.push({ entry, targetPath, relPath });
    }
  });

  let removed = 0;
  for (const dirName of managedDirs) {
    const fullDir = path.resolve(instanceDir, dirName);
    if (!fs.existsSync(fullDir)) continue;
    const walk = (dir) => {
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        // Skip runtime cache folders/files created by mods (e.g., mods/.connector, .cache, .mixin.out)
        if (item.name.startsWith('.')) continue;
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
          walk(full);
        } else if (!expectedPaths.has(full)) {
          try {
            fs.unlinkSync(full);
            removed++;
          } catch (err) {
            onLog?.(`[ModSync] ข้ามการลบไฟล์ที่ถูกใช้งานอยู่: ${item.name} (${err.code || err.message})`);
          }
        }
      }
    };
    walk(fullDir);
  }

  if (toDownload.length > 0) {
    let completed = 0;
    onLog?.(`[ModSync] กำลังดาวน์โหลดพร้อมกัน 10 ไฟล์ (ทั้งหมด ${toDownload.length} ไฟล์)...`);
    await runPool(toDownload, 10, async ({ entry, targetPath, relPath }) => {
      await downloadWithRetry(entry.url, targetPath, entry.sha256, 3);
      const stat = fs.statSync(targetPath);
      nextCache[relPath] = {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        sha256: (entry.sha256 || '').toLowerCase()
      };
      completed++;
      const pct = Math.round(15 + (completed / toDownload.length) * 85);
      onProgress?.({
        stage: 'sync',
        percent: pct,
        text: `กำลังอัปเดตไฟล์แพ็กเกม (${completed}/${toDownload.length})...`
      });
    });
  }

  saveHashCache(cachePath, nextCache);
  onProgress?.({ stage: 'sync', percent: 100, text: 'ซิงก์มอดเสร็จสมบูรณ์' });
  hideModsFolder(instanceDir);
  onLog?.(`[ModSync] อัปเดตแพ็กเกมเสร็จสมบูรณ์ (อัปเดต ${toDownload.length} ไฟล์)`);

  return {
    skipped: false,
    downloaded: toDownload.length,
    removed,
    total: files.length,
    remoteNews: Array.isArray(manifest.news) ? manifest.news : null,
    remoteDiscordRpc: manifest.discordRpc && typeof manifest.discordRpc === 'object' ? manifest.discordRpc : null,
    maintenance: manifest.maintenance || null
  };
}

module.exports = { syncFromManifest, sha256File, hideModsFolder };
