const net = require('net');
const crypto = require('crypto');

class DiscordRpcClient {
  constructor(config = {}, onLog = null) {
    this.config = config || {};
    this.onLog = onLog;
    this.socket = null;
    this.ready = false;
    this.buffer = Buffer.alloc(0);
    this.startTimestamp = Math.floor(Date.now() / 1000);
    this.currentState = this.config.launcherState || 'Using Axeon Launcher';
    this.playerName = '';
    this.reconnectTimer = null;
    this.destroyed = false;
  }

  isConfigured() {
    return Boolean(this.config?.enabled !== false && String(this.config?.clientId || '').trim());
  }

  start() {
    if (this.destroyed) return;
    if (!this.isConfigured()) {
      this.onLog?.('[Discord RPC] ยังไม่ได้ใส่ clientId ใน launcher.config.json (ใส่ Application ID เพื่อแสดงสถานะบนโปรไฟล์ Discord)');
      return;
    }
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
    if (process.platform === 'win32') return `\\\\?\\pipe\\discord-ipc-${id}`;
    const base = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || '/tmp';
    return `${base}/discord-ipc-${id}`;
  }

  tryConnect(pipeIndex) {
    if (this.destroyed || !this.isConfigured()) return;
    if (pipeIndex > 9) {
      this.scheduleReconnect();
      return;
    }

    const sock = net.createConnection(this.getPipePath(pipeIndex));
    let connected = false;

    sock.on('connect', () => {
      connected = true;
      this.socket = sock;
      this.buffer = Buffer.alloc(0);
      try {
        sock.write(this.encodeFrame(0, { v: 1, client_id: String(this.config.clientId).trim() }));
      } catch (_) {}
    });

    sock.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      while (this.buffer.length >= 8) {
        const op = this.buffer.readInt32LE(0);
        const len = this.buffer.readInt32LE(4);
        if (this.buffer.length < 8 + len) break;
        const body = this.buffer.subarray(8, 8 + len).toString('utf8');
        this.buffer = this.buffer.subarray(8 + len);
        try {
          const msg = JSON.parse(body);
          if (op === 1 && msg.evt === 'READY') {
            this.ready = true;
            this.onLog?.('[Discord RPC] เชื่อมต่อ Discord สำเร็จ — แสดงสถานะบนโปรไฟล์แล้ว');
            this.sendActivity();
          }
        } catch (_) {}
      }
    });

    sock.on('error', () => {
      if (!connected) {
        try { sock.destroy(); } catch (_) {}
        this.tryConnect(pipeIndex + 1);
      }
    });

    sock.on('close', () => {
      if (this.socket === sock) {
        this.socket = null;
        this.ready = false;
        this.scheduleReconnect();
      }
    });
  }

  scheduleReconnect() {
    if (this.destroyed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.tryConnect(0);
    }, 15000);
  }

  setPlayer(name) {
    this.playerName = name ? String(name) : '';
    this.sendActivity();
  }

  setMode(mode) {
    if (mode === 'game') {
      this.currentState = this.config.inGameState || 'Playing Avasan Project';
      this.startTimestamp = Math.floor(Date.now() / 1000);
    } else {
      this.currentState = this.config.launcherState || 'Using Axeon Launcher';
    }
    this.sendActivity();
  }

  sendActivity() {
    if (!this.ready || !this.socket || this.socket.destroyed) return;

    const assets = {};
    if (this.config.largeImageKey) {
      assets.large_image = this.config.largeImageKey;
      assets.large_text = this.config.largeImageText || 'AVASAN — AXEON SS2';
    }
    if (this.playerName) {
      assets.small_image = `https://mc-heads.net/avatar/${encodeURIComponent(this.playerName)}/128`;
      assets.small_text = this.playerName;
    }

    const activity = {
      details: this.config.details || 'Axeon Studio',
      state: this.currentState,
      timestamps: { start: this.startTimestamp },
      assets
    };

    const btnUrl = String(this.config.buttonUrl || '').trim();
    if (btnUrl && /^https?:\/\//i.test(btnUrl)) {
      activity.buttons = [
        {
          label: this.config.buttonLabel || 'Discord Axeon',
          url: btnUrl
        }
      ];
    }

    const payload = {
      cmd: 'SET_ACTIVITY',
      args: {
        pid: process.pid,
        activity
      },
      nonce: crypto.randomUUID()
    };

    try {
      this.socket.write(this.encodeFrame(1, payload));
    } catch (_) {}
  }

  destroy() {
    this.destroyed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      try { this.socket.end(); } catch (_) {}
      this.socket = null;
    }
    this.ready = false;
  }
}

module.exports = { DiscordRpcClient };
