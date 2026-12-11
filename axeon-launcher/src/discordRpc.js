const net = require('net');
const crypto = require('crypto');

const OP_HANDSHAKE = 0;
const OP_FRAME = 1;
const OP_CLOSE = 2;
const OP_PING = 3;
const OP_PONG = 4;

class DiscordRpcClient {
  constructor(config = {}, onLog = null, onStatusChange = null) {
    this.config = { ...(config || {}) };
    this.onLog = onLog;
    this.onStatusChange = onStatusChange;
    this.socket = null;
    this.ready = false;
    this.buffer = Buffer.alloc(0);
    this.startTimestamp = Math.floor(Date.now() / 1000);
    this.currentState = this.config.launcherState || 'Using Axeon Launcher';
    this.playerName = '';
    this.reconnectTimer = null;
    this.destroyed = false;
    this.lastActivityNonce = null;
    this.usedMinimalFallback = false;
    this.lastErrorCode = null;
    this.status = {
      state: 'idle',
      label: 'กำลังเตรียมการ',
      detail: '',
      clientId: '',
      connectedUser: ''
    };
  }

  getClientId() {
    return String(this.config?.clientId || '').trim();
  }

  isValidClientId(id) {
    return /^\d{17,21}$/.test(String(id || '').trim());
  }

  isConfigured() {
    return Boolean(this.config?.enabled !== false && this.isValidClientId(this.getClientId()));
  }

  setStatus(state, label, detail = '', connectedUser = '') {
    this.status = {
      state,
      label,
      detail,
      clientId: this.getClientId(),
      connectedUser: connectedUser || this.status.connectedUser || ''
    };
    if (state !== 'connected') {
      this.status.connectedUser = '';
    }
    try {
      this.onStatusChange?.({ ...this.status });
    } catch (_) {}
  }

  getStatus() {
    return { ...this.status };
  }

  updateConfig(nextConfig = {}) {
    this.config = { ...this.config, ...(nextConfig || {}) };
    this.currentState = this.currentState || this.config.launcherState || 'Using Axeon Launcher';
    this.reconnectNow();
  }

  reconnectNow() {
    if (this.destroyed) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      const old = this.socket;
      this.socket = null;
      this.ready = false;
      try { old.destroy(); } catch (_) {}
    }
    this.usedMinimalFallback = false;
    this.start();
  }

  start() {
    if (this.destroyed) return;
    const rawId = this.getClientId();
    if (this.config?.enabled === false) {
      this.setStatus('disabled', 'ปิดใช้งาน', 'ปิดการใช้งาน Discord Rich Presence ไว้ในตั้งค่า');
      return;
    }
    if (!rawId) {
      const msg = 'ยังไม่ได้ใส่ Discord Application ID (ไปที่แท็บ ตั้งค่า → Discord Rich Presence หรือใส่ใน launcher.config.json)';
      this.setStatus('unconfigured', 'ยังไม่ใส่ App ID', msg);
      this.onLog?.(`[Discord RPC] ${msg}`);
      return;
    }
    if (!this.isValidClientId(rawId)) {
      const msg = `Application ID "${rawId}" ไม่ถูกต้อง (ต้องเป็นตัวเลข 17–21 หลักจาก Discord Developer Portal)`;
      this.setStatus('error', 'App ID ไม่ถูกต้อง', msg);
      this.onLog?.(`[Discord RPC] ${msg}`);
      return;
    }

    this.setStatus('connecting', 'กำลังเชื่อมต่อ...', 'กำลังค้นหาแอป Discord Desktop บนเครื่อง...');
    this.lastErrorCode = null;
    this.tryConnect(0);
  }

  encodeFrame(op, payload) {
    const data = Buffer.from(JSON.stringify(payload), 'utf8');
    const header = Buffer.alloc(8);
    header.writeInt32LE(op, 0);
    header.writeInt32LE(data.length, 4);
    return Buffer.concat([header, data]);
  }

  getPipePath(id) {
    if (this.config._customPipePath) return this.config._customPipePath;
    if (process.platform === 'win32') return `\\\\?\\pipe\\discord-ipc-${id}`;
    const base = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || process.env.TEMP || '/tmp';
    return `${base.replace(/\/+$/, '')}/discord-ipc-${id}`;
  }

  tryConnect(pipeIndex) {
    if (this.destroyed || !this.isConfigured()) return;
    const maxPipes = this.config._customPipePath ? 0 : 9;
    if (pipeIndex > maxPipes) {
      if (this.lastErrorCode === 'EACCES') {
        const msg = 'เข้าถึง Discord ไม่ได้ (EACCES) — Discord อาจรันแบบ Run as Administrator อยู่ ให้ปิดโหมด Admin ของ Discord หรือรัน Launcher แบบ Administrator';
        this.setStatus('admin_mismatch', 'สิทธิ์ไม่ตรงกับ Discord', msg);
        this.onLog?.(`[Discord RPC] ${msg}`);
      } else {
        const msg = 'ไม่พบโปรแกรม Discord Desktop ที่เปิดอยู่ (ต้องเปิดแอป Discord บนคอม ไม่ใช่บนเว็บเบราว์เซอร์)';
        this.setStatus('no_discord', 'ไม่พบแอป Discord', msg);
        this.onLog?.(`[Discord RPC] ${msg}`);
      }
      this.scheduleReconnect();
      return;
    }

    const pipePath = this.getPipePath(pipeIndex);
    const sock = net.createConnection(pipePath);
    let connected = false;
    let settled = false;

    const connectTimeout = setTimeout(() => {
      if (!connected && !settled) {
        settled = true;
        try { sock.destroy(); } catch (_) {}
        this.tryConnect(pipeIndex + 1);
      }
    }, 2000);

    sock.on('connect', () => {
      clearTimeout(connectTimeout);
      if (settled || this.destroyed) {
        try { sock.destroy(); } catch (_) {}
        return;
      }
      connected = true;
      settled = true;
      this.socket = sock;
      this.buffer = Buffer.alloc(0);
      this.usedMinimalFallback = false;
      try {
        sock.write(this.encodeFrame(OP_HANDSHAKE, { v: 1, client_id: this.getClientId() }));
      } catch (err) {
        this.onLog?.(`[Discord RPC] ส่ง Handshake ไม่สำเร็จ: ${err.message}`);
      }
    });

    sock.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      while (this.buffer.length >= 8) {
        const op = this.buffer.readInt32LE(0);
        const len = this.buffer.readInt32LE(4);
        if (len < 0 || len > 4 * 1024 * 1024) {
          this.buffer = Buffer.alloc(0);
          break;
        }
        if (this.buffer.length < 8 + len) break;
        const body = this.buffer.subarray(8, 8 + len).toString('utf8');
        this.buffer = this.buffer.subarray(8 + len);
        this.handlePacket(op, body);
      }
    });

    sock.on('error', (err) => {
      clearTimeout(connectTimeout);
      if (err && err.code) this.lastErrorCode = err.code;
      if (!connected && !settled) {
        settled = true;
        try { sock.destroy(); } catch (_) {}
        this.tryConnect(pipeIndex + 1);
      } else if (connected && this.socket === sock) {
        this.onLog?.(`[Discord RPC] การเชื่อมต่อขาดหาย: ${err?.message || err}`);
      }
    });

    sock.on('close', () => {
      clearTimeout(connectTimeout);
      if (this.socket === sock) {
        this.socket = null;
        this.ready = false;
        if (!this.destroyed) {
          this.scheduleReconnect();
        }
      }
    });
  }

  handlePacket(op, body) {
    let msg = null;
    try {
      msg = JSON.parse(body);
    } catch (_) {
      return;
    }

    if (op === OP_PING) {
      try {
        this.socket?.write(this.encodeFrame(OP_PONG, msg));
      } catch (_) {}
      return;
    }

    if (op === OP_CLOSE) {
      const reason = msg?.message || `code ${msg?.code || 'unknown'}`;
      const detail = `Discord ปิดการเชื่อมต่อ (${reason}) — เช็กว่า Application ID ถูกต้อง`;
      this.setStatus('error', 'Discord ปฏิเสธ App ID', detail);
      this.onLog?.(`[Discord RPC] ${detail}`);
      try { this.socket?.destroy(); } catch (_) {}
      return;
    }

    if (op === OP_FRAME) {
      if (msg.evt === 'READY') {
        this.ready = true;
        const user = msg?.data?.user;
        const uname = user ? (user.global_name || user.username || '') : '';
        const detail = uname
          ? `เชื่อมต่อกับ Discord (${uname}) สำเร็จ — แสดงสถานะบนโปรไฟล์แล้ว`
          : 'เชื่อมต่อกับ Discord สำเร็จ — แสดงสถานะบนโปรไฟล์แล้ว';
        this.setStatus('connected', 'เชื่อมต่อแล้ว', detail, uname);
        this.onLog?.(`[Discord RPC] ${detail}`);
        this.sendActivity(false);
        return;
      }

      if (msg.evt === 'ERROR') {
        const errText = msg?.data?.message || `error code ${msg?.data?.code || 'unknown'}`;
        this.onLog?.(`[Discord RPC] Discord แจ้งเตือนจาก SET_ACTIVITY: ${errText}`);
        if (msg.nonce && msg.nonce === this.lastActivityNonce && !this.usedMinimalFallback) {
          this.usedMinimalFallback = true;
          this.onLog?.('[Discord RPC] ลองส่งสถานะแบบพื้นฐาน (ไม่แนบไอคอนภายนอก/ปุ่ม) อัตโนมัติ...');
          this.sendActivity(true);
        } else {
          this.setStatus('error', 'ส่งสถานะไม่สำเร็จ', `Discord ปฏิเสธสถานะ: ${errText}`);
        }
      }
    }
  }

  scheduleReconnect() {
    if (this.destroyed || this.reconnectTimer || !this.isConfigured()) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.tryConnect(0);
    }, 12000);
  }

  setPlayer(name) {
    this.playerName = name ? String(name).trim() : '';
    if (this.ready) this.sendActivity(this.usedMinimalFallback);
  }

  setMode(mode) {
    if (mode === 'game') {
      this.currentState = this.config.inGameState || 'Playing Avasan Project';
      this.startTimestamp = Math.floor(Date.now() / 1000);
    } else {
      this.currentState = this.config.launcherState || 'Using Axeon Launcher';
    }
    if (this.ready) this.sendActivity(this.usedMinimalFallback);
  }

  clampStr(str, fallback, minLen = 2, maxLen = 128) {
    let s = String(str || fallback || '').trim();
    if (s.length < minLen) s = String(fallback || 'Axeon Launcher').trim();
    if (s.length > maxLen) s = s.slice(0, maxLen);
    return s;
  }

  sendActivity(minimal = false) {
    if (!this.ready || !this.socket || this.socket.destroyed) return;

    const activity = {
      type: 0,
      details: this.clampStr(this.config.details, 'AVASAN — AXEON SS2'),
      state: this.clampStr(this.currentState, 'Using Axeon Launcher'),
      timestamps: { start: this.startTimestamp },
      instance: false
    };

    if (!minimal) {
      const assets = {};
      const largeKey = String(this.config.largeImageKey || '').trim();
      if (largeKey && largeKey.length <= 256) {
        assets.large_image = largeKey;
        assets.large_text = this.clampStr(this.config.largeImageText, 'AVASAN — AXEON SS2');
      }
      if (this.playerName) {
        assets.small_image = `https://mc-heads.net/avatar/${encodeURIComponent(this.playerName)}/128`;
        assets.small_text = this.clampStr(this.playerName, 'Player');
      }
      if (Object.keys(assets).length > 0) {
        activity.assets = assets;
      }

      const btnUrl = String(this.config.buttonUrl || '').trim();
      if (btnUrl && /^https?:\/\//i.test(btnUrl) && btnUrl.length <= 512) {
        activity.buttons = [
          {
            label: this.clampStr(this.config.buttonLabel, 'Discord Axeon', 1, 32),
            url: btnUrl
          }
        ];
      }
    }

    const nonce = crypto.randomUUID();
    this.lastActivityNonce = nonce;

    const payload = {
      cmd: 'SET_ACTIVITY',
      args: {
        pid: process.pid,
        activity
      },
      nonce
    };

    try {
      this.socket.write(this.encodeFrame(OP_FRAME, payload));
    } catch (err) {
      this.onLog?.(`[Discord RPC] เขียนข้อมูลสถานะไม่สำเร็จ: ${err.message}`);
    }
  }

  destroy() {
    this.destroyed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      try { this.socket.destroy(); } catch (_) {}
      this.socket = null;
    }
    this.ready = false;
  }
}

module.exports = { DiscordRpcClient };
