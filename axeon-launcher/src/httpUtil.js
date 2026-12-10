const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

function fetchBuffer(urlStr, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 8) return reject(new Error('Too many redirects'));
    const parsed = new URL(urlStr);
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(
      urlStr,
      { headers: { 'User-Agent': 'Axeon-Launcher/1.4' } },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const nextUrl = new URL(res.headers.location, urlStr).toString();
          return resolve(fetchBuffer(nextUrl, redirectCount + 1));
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode} while fetching ${urlStr}`));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => resolve(Buffer.concat(chunks)));
      }
    );
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error(`Timeout fetching ${urlStr}`)));
  });
}

async function fetchJson(urlStr) {
  const buf = await fetchBuffer(urlStr);
  return JSON.parse(buf.toString('utf8'));
}

function downloadFile(urlStr, destPath, redirectCount = 0, onDownloadProgress = null) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 8) return reject(new Error('Too many redirects'));
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const parsed = new URL(urlStr);
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(
      urlStr,
      { headers: { 'User-Agent': 'Axeon-Launcher/1.4' } },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const nextUrl = new URL(res.headers.location, urlStr).toString();
          return resolve(downloadFile(nextUrl, destPath, redirectCount + 1, onDownloadProgress));
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode} while downloading ${urlStr}`));
        }
        const totalBytes = Number(res.headers['content-length'] || 0);
        let receivedBytes = 0;
        const tmpPath = `${destPath}.tmp`;
        const file = fs.createWriteStream(tmpPath);
        let settled = false;
        const fail = (err) => {
          if (settled) return;
          settled = true;
          try { file.destroy(); } catch (_) {}
          try { fs.unlinkSync(tmpPath); } catch (_) {}
          reject(err);
        };
        res.on('data', (chunk) => {
          receivedBytes += chunk.length;
          if (onDownloadProgress && totalBytes > 0) {
            onDownloadProgress(receivedBytes, totalBytes);
          }
        });
        res.on('error', fail);
        file.on('error', fail);
        res.pipe(file);
        file.on('finish', () => {
          file.close((closeErr) => {
            if (closeErr) return fail(closeErr);
            if (settled) return;
            try {
              fs.renameSync(tmpPath, destPath);
              settled = true;
              resolve(destPath);
            } catch (renameErr) {
              fail(renameErr);
            }
          });
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(180000, () => req.destroy(new Error(`Timeout downloading ${urlStr}`)));
  });
}

module.exports = { fetchBuffer, fetchJson, downloadFile };
