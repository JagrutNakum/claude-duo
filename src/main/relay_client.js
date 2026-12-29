const EventEmitter = require('events');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { deriveKey, encryptPayload, decryptPayload } = require('./crypto_e2ee');

// ntfy.sh public limits (docs.ntfy.sh/publish, "Limitations"): 60-request burst refilled at
// one request per 5s, and 250 messages per day per visitor. Publishing is change-driven:
//  - urgent changes (ping, reservation, active/idle flip): at most one publish per 10s
//  - other changes (quota %, shares): coalesced, at most one publish per 5 min
//  - heartbeat: one publish after 10 min of silence, so teammates know we are online
// Receiving uses one long-lived streaming subscription instead of polling.
const URGENT_GAP_MS = 10 * 1000;
const NORMAL_GAP_MS = 5 * 60 * 1000;
const HEARTBEAT_MS = 10 * 60 * 1000;
const RATE_LIMIT_BACKOFF_MS = 15 * 60 * 1000;
const STREAM_STALL_MS = 2 * 60 * 1000; // ntfy sends keepalives every ~45s
const CONNECT_TIMEOUT_MS = 20 * 1000;
const INITIAL_SINCE = '30m';

// Own relay (server/cloudflare-relay), selected by a ws:// or wss:// server URL. No message caps,
// so only coalesce enough to stay well inside the free plan's 100k SQLite writes per day.
const WS_URGENT_GAP_MS = 1000;
const WS_NORMAL_GAP_MS = 5000;
const WS_HEARTBEAT_MS = 5 * 60 * 1000;
const WS_PING_MS = 30 * 1000;
const WS_STALL_MS = 75 * 1000;
const WS_CONNECT_TIMEOUT_MS = 15 * 1000;

function isWsUrl(u) {
  return /^wss?:\/\//i.test(u || '');
}

class RelayClient extends EventEmitter {
  constructor(config = {}) {
    super();
    this.serverUrl = config.relayUrl || 'https://ntfy.sh';
    this.roomTopic = config.topic || '';
    this.passphrase = config.passphrase || '';
    this.key = this.passphrase ? deriveKey(this.passphrase) : null;
    this.deviceId = config.deviceId || 'device-' + Math.random().toString(36).substring(2, 10);
    this.userName = config.userName || 'User';
    this.accountHash = config.accountHash || null;
    this.stateProvider = config.stateProvider || null;

    this.seq = 0;
    this.lastPeerSeen = 0;
    this.status = this.isConfigured() ? 'connecting' : 'offline'; // connecting | connected | offline | rate-limited

    // Publish scheduling
    this.lastPublishAt = 0;
    this.publishTimer = null;
    this.publishDueAt = 0;
    this.publishBlockedUntil = 0;
    this.heartbeatTimer = null;
    this.pendingPublish = false;

    // Subscription
    this.stopped = true;
    this.req = null;
    this.lastEventId = null;
    this.lastDataAt = 0;
    this.connectStartedAt = 0;
    this.retryDelay = 5000;
    this.reconnectTimer = null;
    this.watchdog = null;
    this.lastTsByDevice = new Map();
    this.lastSeqByDevice = new Map();
    this.relayHashToDevice = new Map();
    this.ws = null;
    this.wsCloseTimeout = null;
    this.pingTimer = null;
  }

  isConfigured() {
    return Boolean(this.key && this.roomTopic && this.serverUrl);
  }

  get usesOwnRelay() {
    return isWsUrl(this.serverUrl);
  }

  // Unguessable room name; the key cannot be recovered from it.
  _roomId() {
    return crypto.createHash('sha256').update('claude-duo-room-v1').update(this.key).update(this.roomTopic).digest('hex');
  }

  setCredentials(userName, passphrase, topic) {
    if (userName) this.userName = userName;
    if (passphrase !== undefined) {
      this.passphrase = passphrase || '';
      this.key = this.passphrase ? deriveKey(this.passphrase) : null;
    }
    if (topic !== undefined) this.roomTopic = topic || '';
  }

  setAccountHash(accountHash) {
    this.accountHash = accountHash || null;
  }

  // Apply new connection settings. Returns true when the channel itself changed (topic, server or
  // key), in which case history from the old channel is dropped and the stream reconnects.
  reconfigure({ userName, passphrase, topic, relayUrl, accountHash }) {
    if (userName) this.userName = userName;
    if (accountHash !== undefined) this.accountHash = accountHash || null;
    const nextPass = passphrase !== undefined ? passphrase : this.passphrase;
    const nextTopic = topic !== undefined ? topic : this.roomTopic;
    const nextServer = relayUrl !== undefined ? relayUrl : this.serverUrl;
    const channelChanged = nextPass !== this.passphrase || nextTopic !== this.roomTopic || nextServer !== this.serverUrl;
    if (!channelChanged) return false;
    this.passphrase = nextPass || '';
    this.key = this.passphrase ? deriveKey(this.passphrase) : null;
    this.roomTopic = nextTopic || '';
    this.serverUrl = nextServer || 'https://ntfy.sh';
    this.lastEventId = null;
    this.lastTsByDevice.clear();
    this.lastSeqByDevice.clear();
    this.relayHashToDevice.clear();
    this.lastPeerSeen = 0;
    this.publishBlockedUntil = 0;
    this.pendingPublish = false;
    if (this.isConfigured()) {
      this._setStatus('connecting');
      this.startListening();
    } else {
      this.stopListening();
      this._setStatus('offline');
    }
    return true;
  }

  // Reachability check that does not spend the daily message budget (ntfy's health endpoint).
  testConnection(relayUrl) {
    const base = (relayUrl || this.serverUrl).replace(/^ws(s?):\/\//i, 'http$1://');
    return new Promise((resolve) => {
      let url;
      try { url = new URL('/v1/health', base); } catch (e) { return resolve({ ok: false, error: 'Invalid server URL' }); }
      const client = url.protocol === 'https:' ? https : http;
      const started = Date.now();
      const req = client.request(url, { method: 'GET', headers: { 'User-Agent': 'ClaudeDuo/1.1' }, timeout: 5000 }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', c => { if (body.length < 4096) body += c; });
        res.on('end', () => {
          const ms = Date.now() - started;
          if (res.statusCode === 429) return resolve({ ok: false, ms, error: 'Rate-limited by the relay' });
          let healthy = res.statusCode === 200;
          try { healthy = healthy && JSON.parse(body).healthy !== false; } catch (e) {}
          resolve(healthy ? { ok: true, ms } : { ok: false, ms, error: `Relay answered HTTP ${res.statusCode}` });
        });
      });
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'No answer within 5 seconds' }); });
      req.on('error', (e) => resolve({ ok: false, error: e.code === 'ENOTFOUND' ? 'Server not found' : 'Could not connect' }));
      req.end();
    });
  }

  _setStatus(status) {
    if (this.status !== status) {
      this.status = status;
      this.emit('status', status);
    }
  }

  // Ask for the current state (from stateProvider) to be published, respecting the rate budget.
  requestPublish(urgent = false) {
    if (!this.isConfigured()) return;
    this.pendingPublish = true;
    const now = Date.now();
    const gap = this.usesOwnRelay ? (urgent ? WS_URGENT_GAP_MS : WS_NORMAL_GAP_MS) : (urgent ? URGENT_GAP_MS : NORMAL_GAP_MS);
    const dueAt = Math.max(now, this.lastPublishAt + gap, this.publishBlockedUntil);
    if (this.publishTimer && this.publishDueAt <= dueAt) return; // an earlier publish is already queued
    if (this.publishTimer) clearTimeout(this.publishTimer);
    this.publishDueAt = dueAt;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      this.publishDueAt = 0;
      if (this.stateProvider) this.publishState(this.stateProvider());
    }, dueAt - now);
  }

  _scheduleHeartbeat() {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    if (!this.isConfigured() || this.stopped) return;
    this.heartbeatTimer = setTimeout(() => this.requestPublish(false), this.usesOwnRelay ? WS_HEARTBEAT_MS : HEARTBEAT_MS);
  }

  _buildEnvelopeText(stateObj) {
    if (!this.key || !this.roomTopic) return null;
    this.seq++;
    const payload = {
      v: 2,
      sender: this.userName,
      deviceId: this.deviceId,
      accountHash: this.accountHash,
      state: stateObj,
      ts: Date.now(),
      seq: this.seq
    };
    const envelope = encryptPayload(payload, this.key, this.seq);
    if (!envelope) return null;
    return JSON.stringify(envelope);
  }

  publishState(stateObj) {
    const data = this._buildEnvelopeText(stateObj);
    if (!data) return false;

    if (this.usesOwnRelay) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ t: 'state', env: data }));
          this.lastPublishAt = Date.now();
          this.pendingPublish = false;
          this._scheduleHeartbeat();
          return true;
        } catch (e) {
          this.pendingPublish = true;
          return false;
        }
      }
      // Socket is offline/connecting: keep pendingPublish so the open handler sends immediately.
      this.pendingPublish = true;
      return false;
    }

    let url;
    try {
      url = new URL(`/${this.roomTopic}`, this.serverUrl);
    } catch (e) {
      this.pendingPublish = true;
      return false;
    }
    const client = url.protocol === 'https:' ? https : http;
    let settled = false;
    const retrySoon = () => {
      if (settled) return;
      settled = true;
      this.pendingPublish = true;
      this._scheduleHeartbeat();
      if (!this.stopped) {
        setTimeout(() => {
          if (this.pendingPublish && !this.stopped && Date.now() >= this.publishBlockedUntil) {
            this.requestPublish(false);
          }
        }, 10000);
      }
    };

    const req = client.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        'Title': 'sync'
      },
      timeout: 5000
    }, res => {
      res.resume();
      if (res.statusCode === 429) {
        settled = true;
        this.pendingPublish = true;
        this.publishBlockedUntil = Date.now() + RATE_LIMIT_BACKOFF_MS;
        this._scheduleHeartbeat();
        this._setStatus('rate-limited');
      } else if (res.statusCode >= 200 && res.statusCode < 300) {
        settled = true;
        this.lastPublishAt = Date.now();
        this.pendingPublish = false;
        this._scheduleHeartbeat();
        if (this.status === 'rate-limited') {
          this._setStatus(this.req ? 'connected' : 'connecting');
        }
      } else {
        retrySoon();
      }
    });

    req.on('timeout', () => { req.destroy(); retrySoon(); });
    req.on('error', () => retrySoon());
    req.write(data);
    req.end();
    return true;
  }

  // Best-effort offline notice when quitting so teammates see us go offline immediately.
  publishLeave(stateObj) {
    if (!this.isConfigured()) return Promise.resolve();
    const offlineState = { ...(stateObj || {}), offline: true };
    const data = this._buildEnvelopeText(offlineState);
    if (!data) return Promise.resolve();

    if (this.usesOwnRelay) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ t: 'leave', env: data }));
          return new Promise((resolve) => setTimeout(resolve, 60));
        } catch (e) {}
      }
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      let url;
      try { url = new URL(`/${this.roomTopic}`, this.serverUrl); } catch (e) { return finish(); }
      const client = url.protocol === 'https:' ? https : http;
      const req = client.request(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          'Title': 'sync'
        },
        timeout: 1500
      }, res => { res.resume(); finish(); });
      req.on('timeout', () => { req.destroy(); finish(); });
      req.on('error', finish);
      req.write(data);
      req.end();
      setTimeout(finish, 1600);
    });
  }

  startListening() {
    this.stopListening();
    if (!this.isConfigured()) {
      this._setStatus('offline');
      return;
    }
    this.stopped = false;
    this.retryDelay = 5000;
    this._connect();
    this._scheduleHeartbeat();
    this.watchdog = setInterval(() => {
      if (this.stopped) return;
      const now = Date.now();
      if (this.ws) {
        if (this.ws.readyState === WebSocket.OPEN) {
          const stalledFor = this.lastDataAt ? now - this.lastDataAt : (now - this.connectStartedAt);
          if (stalledFor > WS_STALL_MS) {
            this._teardownStaleWs();
          }
        } else if (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.CLOSING) {
          if (this.connectStartedAt && now - this.connectStartedAt > WS_CONNECT_TIMEOUT_MS) {
            this._teardownStaleWs();
          }
        }
      } else if (this.req) {
        const refTs = this.lastDataAt || this.connectStartedAt;
        const limit = this.lastDataAt ? STREAM_STALL_MS : CONNECT_TIMEOUT_MS;
        if (refTs && now - refTs > limit) {
          const r = this.req;
          this.req = null;
          try { r.destroy(); } catch (e) {}
          this._setStatus('offline');
          this._reconnect();
        }
      } else if (!this.reconnectTimer) {
        this._reconnect(1000);
      }
    }, 10000);
  }

  forceReconnect() {
    if (!this.isConfigured()) return;
    this.retryDelay = 5000;
    this.publishBlockedUntil = 0;
    this.lastEventId = null;
    this.pendingPublish = true;
    this._setStatus('connecting');
    this.startListening();
  }

  _teardownStaleWs() {
    const stale = this.ws;
    this.ws = null;
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.wsCloseTimeout) { clearTimeout(this.wsCloseTimeout); this.wsCloseTimeout = null; }
    if (stale) {
      try {
        if (typeof stale.terminate === 'function') stale.terminate();
        else stale.close();
      } catch (e) {}
    }
    this._setStatus('offline');
    this._reconnect(1000);
  }

  _connectWs() {
    let url;
    let ws;
    try {
      url = new URL(`/v1/rooms/${this._roomId()}`, this.serverUrl);
      url.searchParams.set('device', crypto.createHash('sha256').update(this.key).update(this.deviceId).digest('hex').slice(0, 32));
      this.connectStartedAt = Date.now();
      this.lastDataAt = 0;
      ws = new WebSocket(url.toString());
    } catch (e) {
      this._setStatus('offline');
      return;
    }
    this.ws = ws;
    const current = () => this.ws === ws;

    ws.addEventListener('open', () => {
      if (!current()) return;
      this.retryDelay = 5000;
      this.lastDataAt = Date.now();
      this._setStatus('connected');
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          try { ws.send('ping'); } catch (e) {}
        }
      }, WS_PING_MS);
      if (this.stateProvider) this.publishState(this.stateProvider());
    });
    ws.addEventListener('message', (ev) => {
      if (!current()) return;
      this.lastDataAt = Date.now();
      if (ev.data === 'pong' || typeof ev.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.t === 'snapshot' && Array.isArray(msg.states)) {
        for (const s of msg.states) {
          this._handleEnvelopeText(s.env, { fromSnapshot: true, online: s.online !== 0, relayDevice: s.device });
        }
      } else if (msg.t === 'state') {
        this._handleEnvelopeText(msg.env, { fromSnapshot: false, online: msg.online !== 0, relayDevice: msg.device });
      } else if (msg.t === 'leave' && msg.device) {
        const mappedDeviceId = this.relayHashToDevice.get(msg.device);
        if (mappedDeviceId) {
          this.emit('peer_leave', { deviceId: mappedDeviceId, ts: msg.ts || Date.now() });
        }
      }
    });
    ws.addEventListener('close', (ev) => {
      if (!current()) return;
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = null;
      this.ws = null;
      if (ev.code === 4029) {
        this._setStatus('rate-limited');
        this._reconnect(60000);
      } else {
        this._setStatus('offline');
        this._reconnect();
      }
    });
    ws.addEventListener('error', () => {}); // close follows
  }

  _connect() {
    if (this.stopped || !this.isConfigured()) return;
    if (this.usesOwnRelay) return this._connectWs();
    // Drop stale event IDs after long gaps so expired ntfy IDs don't return empty streams.
    if (this.lastDataAt && Date.now() - this.lastDataAt > 6 * 3600 * 1000) {
      this.lastEventId = null;
    }
    const since = this.lastEventId || INITIAL_SINCE;
    let url;
    try {
      url = new URL(`/${this.roomTopic}/json?since=${encodeURIComponent(since)}`, this.serverUrl);
    } catch (e) {
      this._setStatus('offline');
      return;
    }
    const client = url.protocol === 'https:' ? https : http;
    this.connectStartedAt = Date.now();
    this.lastDataAt = 0;

    // Late events from an old request must not spawn a second stream.
    let req = null;
    const drop = (delayMs) => {
      if (this.req !== req) return;
      this.req = null;
      this._reconnect(delayMs);
    };

    req = client.request(url, {
      method: 'GET',
      headers: { 'User-Agent': 'ClaudeDuo/1.1' },
      timeout: CONNECT_TIMEOUT_MS
    }, res => {
      if (this.req !== req) { res.resume(); return; }
      if (res.statusCode !== 200) {
        res.resume();
        if (res.statusCode === 429) {
          this._setStatus('rate-limited');
          drop(RATE_LIMIT_BACKOFF_MS);
        } else {
          this._setStatus('offline');
          drop();
        }
        return;
      }

      this.retryDelay = 5000;
      this.lastDataAt = Date.now();
      if (Date.now() >= this.publishBlockedUntil) this._setStatus('connected');
      if (this.pendingPublish && this.stateProvider) this.requestPublish(false);
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', chunk => {
        if (this.req !== req) return;
        this.lastDataAt = Date.now();
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          this._handleLine(line);
        }
      });
      res.on('end', () => {
        if (this.req === req && this.status !== 'rate-limited') this._setStatus('offline');
        drop();
      });
      res.on('error', () => {
        if (this.req === req && this.status !== 'rate-limited') this._setStatus('offline');
        drop();
      });
      res.on('close', () => {
        if (this.req === req && this.status !== 'rate-limited') this._setStatus('offline');
        drop();
      });
    });

    req.on('timeout', () => {
      if (this.req !== req) return;
      req.destroy();
      this._setStatus('offline');
      drop();
    });
    req.on('error', () => {
      if (this.req === req && this.status !== 'rate-limited') this._setStatus('offline');
      drop();
    });
    req.end();
    this.req = req;
  }

  _reconnect(delayMs) {
    this.req = null;
    if (this.stopped || this.reconnectTimer) return;
    const delay = delayMs || this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, 60000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect();
    }, delay);
  }

  _handleLine(line) {
    if (!line) return;
    try {
      const raw = JSON.parse(line);
      if (raw.event !== 'message' || !raw.message) return;
      if (raw.id) this.lastEventId = raw.id;
      this._handleEnvelopeText(raw.message, { fromSnapshot: false, online: true });
    } catch (e) {}
  }

  _handleEnvelopeText(text, meta = {}) {
    try {
      const envelope = JSON.parse(text);
      const decrypted = decryptPayload(envelope, this.key);
      if (!decrypted) return;

      // Discard our own machine events
      if (decrypted.deviceId === this.deviceId) return;

      if (meta.relayDevice && decrypted.deviceId) {
        this.relayHashToDevice.set(meta.relayDevice, decrypted.deviceId);
      }

      // Drop duplicates and out-of-order replays while allowing same-ms seq increments & small clock skew.
      const prevTs = this.lastTsByDevice.get(decrypted.deviceId) || 0;
      const prevSeq = this.lastSeqByDevice.get(decrypted.deviceId) || 0;
      const msgTs = decrypted.ts || 0;
      const msgSeq = decrypted.seq || 0;
      const isLeave = Boolean(decrypted.state && decrypted.state.offline);
      if (msgTs) {
        if (msgTs < prevTs - 5000) return;
        if (msgTs === prevTs && msgSeq <= prevSeq && !isLeave) return;
        if (msgTs > prevTs) {
          this.lastTsByDevice.set(decrypted.deviceId, msgTs);
          this.lastSeqByDevice.set(decrypted.deviceId, msgSeq);
        } else if (msgTs === prevTs && msgSeq > prevSeq) {
          this.lastSeqByDevice.set(decrypted.deviceId, msgSeq);
        }
      }

      this.lastPeerSeen = Date.now();
      this.emit('peer_update', decrypted, meta);
    } catch (e) {}
  }

  isPeerOnline() {
    return (Date.now() - this.lastPeerSeen) < (25 * 60 * 1000);
  }

  stopListening() {
    this.stopped = true;
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.publishTimer) clearTimeout(this.publishTimer);
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    if (this.wsCloseTimeout) clearTimeout(this.wsCloseTimeout);
    this.watchdog = null;
    this.reconnectTimer = null;
    this.publishTimer = null;
    this.publishDueAt = 0;
    this.heartbeatTimer = null;
    this.wsCloseTimeout = null;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.ws) {
      const w = this.ws;
      this.ws = null;
      try { w.close(); } catch (e) {}
    }
    if (this.req) {
      const r = this.req;
      this.req = null;
      try { r.destroy(); } catch (e) {}
    }
  }
}

module.exports = {
  RelayClient
};
