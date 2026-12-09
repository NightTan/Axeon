const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

function fetchBuffer(urlStr, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 6) return reject(new Error('Too many redirects'));
    const parsed = new URL(urlStr);
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(
      urlStr,
      { headers: { 'User-Agent': 'Custom-MC-Launcher/1.2' } },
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

function downloadFile(urlStr, destPath, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 6) return reject(new Error('Too many redirects'));
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const parsed = new URL(urlStr);
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(
      urlStr,
      { headers: { 'User-Agent': 'Custom-MC-Launcher/1.2' } },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const nextUrl = new URL(res.headers.location, urlStr).toString();
          return resolve(downloadFile(nextUrl, destPath, redirectCount + 1));
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode} while downloading ${urlStr}`));
        }
        const tmpPath = `${destPath}.tmp`;
        const file = fs.createWriteStream(tmpPath);
        res.pipe(file);
        file.on('finish', () => {
          file.close(() => {
            fs.renameSync(tmpPath, destPath);
            resolve(destPath);
          });
        });
        file.on('error', (err) => {
          try { fs.unlinkSync(tmpPath); } catch (_) {}
          reject(err);
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(90000, () => req.destroy(new Error(`Timeout downloading ${urlStr}`)));
  });
}

module.exports = { fetchBuffer, fetchJson, downloadFile };
