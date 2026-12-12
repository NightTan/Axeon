const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const USER_AGENT = 'Axeon-Launcher/1.9';

// Shared keep-alive agents: reuse TLS sessions between many small mod downloads (big win on GitHub/CDN)
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });

// Global byte counter so the main process can compute real-time download speed (MB/s)
let totalBytesReceived = 0;
function addReceivedBytes(n) {
  if (n > 0) totalBytesReceived += n;
}
function getTotalBytesReceived() {
  return totalBytesReceived;
}

function makeAbortError() {
  const err = new Error('ยกเลิกการดาวน์โหลดแล้ว');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function clientFor(parsed) {
  return parsed.protocol === 'https:'
    ? { mod: https, agent: httpsAgent }
    : { mod: http, agent: httpAgent };
}

/**
 * Low-level GET that follows redirects and returns { status, headers, body }.
 * Supports conditional headers (ETag / Last-Modified) and AbortSignal.
 */
function request(urlStr, { headers = {}, signal = null, timeoutMs = 30000, redirectCount = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(makeAbortError());
    if (redirectCount > 8) return reject(new Error('Too many redirects'));
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      return reject(err);
    }
    const { mod, agent } = clientFor(parsed);
    const req = mod.get(
      urlStr,
      { agent, headers: { 'User-Agent': USER_AGENT, ...headers } },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.statusCode !== 304 && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, urlStr).toString();
          return resolve(request(nextUrl, { headers, signal, timeoutMs, redirectCount: redirectCount + 1 }));
        }
        if (res.statusCode === 304) {
          res.resume();
          return resolve({ status: 304, headers: res.headers, body: null });
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} while fetching ${urlStr}`));
        }
        const chunks = [];
        res.on('data', (c) => {
          addReceivedBytes(c.length);
          chunks.push(c);
        });
        res.on('error', reject);
        res.on('end', () => resolve({ status: 200, headers: res.headers, body: Buffer.concat(chunks) }));
      }
    );
    const onAbort = () => req.destroy(makeAbortError());
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Timeout fetching ${urlStr}`)));
  });
}

async function fetchBuffer(urlStr, opts = {}) {
  // Backward compatible: older callers passed a redirect counter as the 2nd argument
  const options = typeof opts === 'object' && opts !== null ? opts : {};
  const res = await request(urlStr, options);
  return res.body;
}

async function fetchJson(urlStr, opts = {}) {
  const buf = await fetchBuffer(urlStr, opts);
  return JSON.parse(buf.toString('utf8'));
}

/**
 * Conditional GET: returns { notModified: true } on HTTP 304, otherwise { body, etag, lastModified }.
 */
async function fetchConditional(urlStr, { etag = '', lastModified = '', signal = null, timeoutMs = 20000 } = {}) {
  const headers = {};
  if (etag) headers['If-None-Match'] = etag;
  if (lastModified) headers['If-Modified-Since'] = lastModified;
  const res = await request(urlStr, { headers, signal, timeoutMs });
  if (res.status === 304) {
    return { notModified: true, etag: res.headers.etag || etag, lastModified: res.headers['last-modified'] || lastModified };
  }
  return {
    notModified: false,
    body: res.body,
    etag: res.headers.etag || '',
    lastModified: res.headers['last-modified'] || ''
  };
}

function downloadFile(urlStr, destPath, redirectCount = 0, onDownloadProgress = null, opts = {}) {
  const signal = opts.signal || null;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(makeAbortError());
    if (redirectCount > 8) return reject(new Error('Too many redirects'));
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      return reject(err);
    }
    const { mod, agent } = clientFor(parsed);
    const tmpPath = `${destPath}.tmp`;
    let file = null;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (file) {
        try { file.destroy(); } catch (_) {}
      }
      try { fs.unlinkSync(tmpPath); } catch (_) {}
      reject(err);
    };

    const req = mod.get(
      urlStr,
      { agent, headers: { 'User-Agent': USER_AGENT } },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          settled = true;
          const nextUrl = new URL(res.headers.location, urlStr).toString();
          return resolve(downloadFile(nextUrl, destPath, redirectCount + 1, onDownloadProgress, opts));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return fail(new Error(`HTTP ${res.statusCode} while downloading ${urlStr}`));
        }
        const totalBytes = Number(res.headers['content-length'] || 0);
        let receivedBytes = 0;
        file = fs.createWriteStream(tmpPath);
        res.on('data', (chunk) => {
          receivedBytes += chunk.length;
          addReceivedBytes(chunk.length);
          if (onDownloadProgress && totalBytes > 0) {
            onDownloadProgress(receivedBytes, totalBytes);
          }
        });
        res.on('error', fail);
        res.on('aborted', () => fail(new Error(`Connection aborted while downloading ${urlStr}`)));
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
    const onAbort = () => req.destroy(makeAbortError());
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    });
    req.on('error', fail);
    req.setTimeout(180000, () => req.destroy(new Error(`Timeout downloading ${urlStr}`)));
  });
}

module.exports = {
  fetchBuffer,
  fetchJson,
  fetchConditional,
  downloadFile,
  getTotalBytesReceived,
  addReceivedBytes,
  makeAbortError
};
