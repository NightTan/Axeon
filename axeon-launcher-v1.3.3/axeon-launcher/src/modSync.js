const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fetchBuffer, downloadFile } = require('./httpUtil');

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function syncFromManifest({ manifestUrl, instanceDir, onProgress, onLog }) {
  if (!manifestUrl || !manifestUrl.trim()) {
    onLog?.('[ModSync] ยังไม่ได้ตั้งค่า manifestUrl — ข้ามขั้นตอนซิงก์มอดออนไลน์');
    return { skipped: true, downloaded: 0, removed: 0, total: 0 };
  }

  onLog?.(`[ModSync] กำลังตรวจสอบ manifest จาก ${manifestUrl}`);
  onProgress?.({ stage: 'sync', percent: 8, text: 'กำลังตรวจสอบรายการมอด...' });

  const raw = await fetchBuffer(manifestUrl.trim());
  const manifest = JSON.parse(raw.toString('utf8'));
  const files = Array.isArray(manifest.files) ? manifest.files : [];
  const managedDirs = Array.isArray(manifest.managedDirs) ? manifest.managedDirs : ['mods'];

  const expectedPaths = new Set();
  const toDownload = [];

  for (let i = 0; i < files.length; i++) {
    const entry = files[i];
    const relPath = entry.path.replace(/\\/g, '/').replace(/^\/+/, '');
    const targetPath = path.resolve(instanceDir, relPath);
    if (!targetPath.startsWith(path.resolve(instanceDir))) {
      throw new Error(`Unsafe path in manifest: ${entry.path}`);
    }
    expectedPaths.add(targetPath);

    let needsDownload = true;
    if (fs.existsSync(targetPath)) {
      if (entry.sha256) {
        const localHash = await sha256File(targetPath);
        if (localHash.toLowerCase() === entry.sha256.toLowerCase()) {
          needsDownload = false;
        }
      } else {
        needsDownload = false;
      }
    }
    if (needsDownload) {
      toDownload.push({ entry, targetPath, relPath });
    }
  }

  let removed = 0;
  for (const dirName of managedDirs) {
    const fullDir = path.resolve(instanceDir, dirName);
    if (!fs.existsSync(fullDir)) continue;
    const walk = (dir) => {
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
          walk(full);
        } else if (!expectedPaths.has(full)) {
          fs.unlinkSync(full);
          removed++;
          onLog?.(`[ModSync] ลบไฟล์เก่าที่ไม่ได้ใช้งาน: ${path.relative(instanceDir, full)}`);
        }
      }
    };
    walk(fullDir);
  }

  for (let i = 0; i < toDownload.length; i++) {
    const { entry, targetPath, relPath } = toDownload[i];
    const pct = Math.round(15 + ((i + 1) / Math.max(toDownload.length, 1)) * 85);
    onProgress?.({
      stage: 'sync',
      percent: pct,
      text: `กำลังดาวน์โหลด (${i + 1}/${toDownload.length}): ${path.basename(relPath)}`
    });
    onLog?.(`[ModSync] ดาวน์โหลด ${relPath}`);
    await downloadFile(entry.url, targetPath);
    if (entry.sha256) {
      const actual = await sha256File(targetPath);
      if (actual.toLowerCase() !== entry.sha256.toLowerCase()) {
        fs.unlinkSync(targetPath);
        throw new Error(`SHA-256 mismatch for ${relPath}`);
      }
    }
  }

  onProgress?.({ stage: 'sync', percent: 100, text: 'ซิงก์มอดเสร็จสมบูรณ์' });
  onLog?.(`[ModSync] เสร็จสิ้น: โหลดใหม่ ${toDownload.length} ไฟล์, ลบไฟล์เก่า ${removed} ไฟล์ (ทั้งหมด ${files.length} ไฟล์)`);

  return { skipped: false, downloaded: toDownload.length, removed, total: files.length };
}

module.exports = { syncFromManifest, sha256File };
