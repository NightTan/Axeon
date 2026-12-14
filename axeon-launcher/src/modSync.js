const { execFile, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fetchConditional, downloadFile, makeAbortError } = require('./httpUtil');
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

const MANIFEST_CACHE_FILE = '.axeon-manifest-cache.json';
const HASH_CACHE_FILE = '.axeon-sync-cache.json';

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

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw makeAbortError();
}

async function runPool(items, concurrency, worker, signal = null) {
  let index = 0;
  let firstError = null;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length && !firstError) {
      if (signal && signal.aborted) {
        firstError = firstError || makeAbortError();
        return;
      }
      const current = index++;
      try {
        await worker(items[current], current);
      } catch (err) {
        firstError = firstError || err;
      }
    }
  });
  await Promise.all(runners);
  if (firstError) throw firstError;
}

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJsonSafe(filePath, data) {
  try {
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (_) {}
}

async function downloadWithRetry(url, destPath, expectedSha, maxRetries, signal) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    throwIfAborted(signal);
    try {
      await downloadFile(url, destPath, 0, null, { signal });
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
      if (err && err.name === 'AbortError') throw err;
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 800 * attempt));
      }
    }
  }
  throw lastErr;
}

/**
 * Fetch manifest.json with HTTP ETag / If-Modified-Since caching.
 * Unchanged manifests return HTTP 304 and the cached copy is reused (no re-download).
 * If the network is unreachable but a cached manifest exists, it is used as an offline fallback.
 */
async function loadManifest(manifestUrl, instanceDir, onLog, signal) {
  const cachePath = path.join(instanceDir, MANIFEST_CACHE_FILE);
  const cached = readJsonSafe(cachePath, null);
  const cacheUsable = cached && cached.url === manifestUrl && cached.manifest && typeof cached.manifest === 'object';
  const t0 = Date.now();

  try {
    const res = await fetchConditional(manifestUrl, {
      etag: cacheUsable ? cached.etag : '',
      lastModified: cacheUsable ? cached.lastModified : '',
      signal
    });
    if (res.notModified && cacheUsable) {
      onLog?.(`[ModSync] Manifest ไม่มีการเปลี่ยนแปลง (HTTP 304) ใช้แคชเดิม • ${Date.now() - t0} ms`);
      if (res.etag !== cached.etag || res.lastModified !== cached.lastModified) {
        writeJsonSafe(cachePath, { ...cached, etag: res.etag, lastModified: res.lastModified });
      }
      return { manifest: cached.manifest, unchanged: true, lastCompleteAt: cached.lastCompleteAt || 0 };
    }
    if (res.notModified) {
      // Server says 304 but our cache is gone: refetch unconditionally
      const fresh = await fetchConditional(manifestUrl, { signal });
      return finishFresh(fresh);
    }
    return finishFresh(res);
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    if (cacheUsable) {
      onLog?.(`[ModSync] โหลด manifest ไม่สำเร็จ (${err.message}) — ใช้ manifest ที่แคชไว้แทน`);
      return { manifest: cached.manifest, unchanged: true, lastCompleteAt: cached.lastCompleteAt || 0, offline: true };
    }
    throw err;
  }

  function finishFresh(res) {
    const manifest = JSON.parse(res.body.toString('utf8'));
    writeJsonSafe(cachePath, {
      url: manifestUrl,
      etag: res.etag,
      lastModified: res.lastModified,
      fetchedAt: Date.now(),
      lastCompleteAt: 0,
      manifest
    });
    onLog?.(`[ModSync] ดาวน์โหลด manifest ใหม่แล้ว • ${Date.now() - t0} ms`);
    return { manifest, unchanged: false, lastCompleteAt: 0 };
  }
}

function markManifestComplete(instanceDir) {
  const cachePath = path.join(instanceDir, MANIFEST_CACHE_FILE);
  const cached = readJsonSafe(cachePath, null);
  if (cached) writeJsonSafe(cachePath, { ...cached, lastCompleteAt: Date.now() });
}

async function syncFromManifest({ manifestUrl, instanceDir, onProgress, onLog, signal = null }) {
  if (!manifestUrl || !manifestUrl.trim()) {
    onLog?.('[ModSync] ยังไม่ได้ตั้งค่า manifestUrl — ข้ามขั้นตอนซิงก์มอดออนไลน์');
    return { skipped: true, downloaded: 0, removed: 0, total: 0 };
  }

  const tStart = Date.now();
  fs.mkdirSync(instanceDir, { recursive: true });
  onLog?.(`[ModSync] กำลังตรวจสอบ manifest จาก ${manifestUrl}`);
  onProgress?.({ stage: 'sync', percent: 5, text: 'กำลังตรวจสอบรายการมอด...' });

  const { manifest, unchanged } = await loadManifest(manifestUrl.trim(), instanceDir, onLog, signal);
  throwIfAborted(signal);

  const files = Array.isArray(manifest.files) ? manifest.files : [];
  const managedDirs = Array.isArray(manifest.managedDirs) ? manifest.managedDirs : ['mods'];

  const hashCachePath = path.join(instanceDir, HASH_CACHE_FILE);
  const cache = readJsonSafe(hashCachePath, {});
  const nextCache = {};

  const resolvedInstance = path.resolve(instanceDir);
  const expectedPaths = new Set();
  const toDownload = [];

  onProgress?.({ stage: 'sync', percent: 10, text: unchanged ? 'Manifest ไม่เปลี่ยน • ตรวจไฟล์ด่วน...' : 'กำลังตรวจไฟล์มอดในเครื่อง...' });

  await runPool(files, 16, async (entry) => {
    if (!entry || typeof entry.path !== 'string' || !entry.path) return;
    const relPath = entry.path.replace(/\\/g, '/').replace(/^\/+/, '');
    const targetPath = path.resolve(instanceDir, relPath);
    if (!targetPath.startsWith(resolvedInstance + path.sep)) {
      throw new Error(`Unsafe path in manifest: ${entry.path}`);
    }
    expectedPaths.add(targetPath);

    let stat = null;
    try {
      stat = fs.statSync(targetPath);
    } catch (_) {
      stat = null;
    }

    if (PLAYER_PROTECTED_FILES.has(relPath.toLowerCase()) && stat && stat.size > 0) {
      return;
    }

    let needsDownload = true;
    if (stat) {
      const cached = cache[relPath];
      const expectedSha = (entry.sha256 || '').toLowerCase();

      if (
        cached &&
        cached.size === stat.size &&
        cached.mtimeMs === stat.mtimeMs &&
        (!entry.size || stat.size === entry.size) &&
        (!expectedSha || cached.sha256 === expectedSha)
      ) {
        // Fast path: stat matches cache -> no hashing, no zip check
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
  }, signal);

  throwIfAborted(signal);

  let removed = 0;
  for (const dirName of managedDirs) {
    const fullDir = path.resolve(instanceDir, dirName);
    if (!fullDir.startsWith(resolvedInstance) || !fs.existsSync(fullDir)) continue;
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
    try {
      await runPool(toDownload, 10, async ({ entry, targetPath, relPath }) => {
        await downloadWithRetry(entry.url, targetPath, entry.sha256, 3, signal);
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
      }, signal);
    } catch (err) {
      // Keep hashes of everything verified so far, so the next attempt resumes instantly
      writeJsonSafe(hashCachePath, { ...cache, ...nextCache });
      throw err;
    }
  }

  writeJsonSafe(hashCachePath, nextCache);
  markManifestComplete(instanceDir);
  onProgress?.({ stage: 'sync', percent: 100, text: 'ซิงก์มอดเสร็จสมบูรณ์' });
  hideModsFolder(instanceDir);
  onLog?.(`[ModSync] อัปเดตแพ็กเกมเสร็จสมบูรณ์ (อัปเดต ${toDownload.length} ไฟล์, ลบ ${removed} ไฟล์) • ${Date.now() - tStart} ms`);

  return {
    skipped: false,
    unchanged,
    downloaded: toDownload.length,
    removed,
    total: files.length,
    remoteNews: Array.isArray(manifest.news) ? manifest.news : null,
    remoteDiscordRpc: manifest.discordRpc && typeof manifest.discordRpc === 'object' ? manifest.discordRpc : null,
    maintenance: manifest.maintenance || null,
    remoteLauncher: manifest.launcher && typeof manifest.launcher === 'object' ? manifest.launcher : null,
    manifestMeta: { access: manifest.access || null, instance: manifest.instance || null, discordRpc: manifest.discordRpc || null }
  };
}

module.exports = { syncFromManifest, sha256File, hideModsFolder };
