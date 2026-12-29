const path = require('path');
const os = require('os');

const MODEL_WEIGHTS = {
  'opus': 5.0,
  'sonnet': 1.0,
  'haiku': 0.25
};

function getModelWeight(model) {
  if (!model) return 1.0;
  const m = model.toLowerCase();
  if (m.includes('opus')) return MODEL_WEIGHTS['opus'];
  if (m.includes('haiku')) return MODEL_WEIGHTS['haiku'];
  return MODEL_WEIGHTS['sonnet'];
}

function computeTurnQuota(turn) {
  const wm = getModelWeight(turn.model);
  const i = turn.inputTokens || 0;
  const cw = turn.cacheWriteTokens || 0;
  const cr = turn.cacheReadTokens || 0;
  // Claude Code transcripts already include thinking tokens inside output_tokens
  // (usage.output_tokens_details.thinking_tokens is a subset), so they are not added again.
  const o = turn.outputTokens || 0;
  return wm * (i + 1.25 * cw + 0.1 * cr + 5 * o);
}

function formatModelName(model) {
  if (!model) return 'Sonnet';
  const m = String(model).trim();
  const lower = m.toLowerCase();
  const families = ['opus', 'sonnet', 'haiku', 'fable'];

  for (const fam of families) {
    if (!lower.includes(fam)) continue;
    const capFam = fam.charAt(0).toUpperCase() + fam.slice(1);

    const beforeMatch = lower.match(new RegExp(`(\\d+[\\.-]\\d+|\\d+)[\\.-]${fam}`));
    if (beforeMatch) {
      const ver = beforeMatch[1].replace('-', '.');
      return `${capFam} ${ver}`;
    }

    // Minor is 1-2 digits so a date suffix (claude-opus-4-20250514) isn't read as a version.
    const afterMatch = lower.match(new RegExp(`${fam}[\\.-](\\d+(?:[\\.-]\\d{1,2})?)(?!\\d)`));
    if (afterMatch) {
      const ver = afterMatch[1].replace('-', '.');
      return `${capFam} ${ver}`;
    }

    return capFam;
  }

  return m;
}

// Peer is considered online if we heard from it recently. Peers publish a heartbeat
// at least every 10 minutes (5m on WS relay), so allow missed heartbeats.
const PEER_ONLINE_MS = 15 * 60 * 1000;
// A peer that reported "active" but then went silent (sleep/crash) is shown idle after this.
const PEER_ACTIVE_STALE_MS = 6 * 60 * 1000;
const ACTIVE_WINDOW_MS = 3 * 60 * 1000;

const WINDOW_MS = 5 * 3600 * 1000;
const PACE_WINDOW_MS = 30 * 60 * 1000;
const FACTS_TTL_MS = 10 * 1000;
const DAY_MS = 24 * 3600 * 1000;

// resets_at jitters by under a second between readings of the same window.
function sameWindow(a, b) {
  return Boolean(a && b) && Math.abs(a - b) < 120;
}

function turnTokens(turn) {
  return (turn.inputTokens || 0) + (turn.outputTokens || 0) + (turn.cacheWriteTokens || 0);
}

// Largest-remainder integer allocation so rounded shares sum cleanly to `targetTotal`.
function allocateIntegers(weights, targetTotal) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0 || targetTotal <= 0) return weights.map(() => 0);
  const raw = weights.map(w => (w / sum) * targetTotal);
  const floors = raw.map(v => Math.floor(v));
  let remainder = Math.round(targetTotal - floors.reduce((a, b) => a + b, 0));
  const order = raw
    .map((v, i) => ({ i, frac: v - floors[i] }))
    .sort((a, b) => b.frac - a.frac);
  for (let k = 0; k < order.length && remainder > 0; k++) {
    floors[order[k].i]++;
    remainder--;
  }
  return floors;
}

function colorIndexForId(deviceId) {
  let h = 0;
  const s = String(deviceId || '');
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h) % 8;
}

class QuotaEngine {
  constructor(localUserName, localAccountHash = null) {
    this.localUserName = localUserName || 'You';
    this.accountHash = localAccountHash || null;

    // Official rate limits from Claude Code statusline / usage API
    this.officialFiveHour = {
      usedPercentage: 0,
      resetsAt: null,
      source: null, // 'api' | 'statusline' | 'cache' | 'peer' | null
      sourcePeerName: null,
      lastUpdated: null
    };
    this.officialSevenDay = {
      usedPercentage: 0,
      resetsAt: null
    };

    // Local attribution & presence
    this.localRollingQ = 0;
    this.localSharePct = null;
    this.localQuotaPct = null;
    this.localActive = false;
    this.lastLocalPromptTime = 0;

    // Multi-peer map keyed by deviceId
    this.peers = new Map();

    // Reservation ("Request focus"). setAt drives last-writer-wins merging across machines.
    this.reservation = {
      holder: null,
      until: null,
      setAt: 0
    };

    // Transcript tailing state
    this.claudeProjectsDir = path.join(os.homedir(), '.claude', 'projects');
    this.localTurns = [];
    this.localTurnsById = new Map();

    this.officialHistory = [];
    this.db = null;
    this.factsCache = null;
  }

  attachDb(db) {
    this.db = db;
    this.factsCache = null;
  }

  setUserName(localUserName) {
    if (localUserName) this.localUserName = localUserName;
  }

  setAccountHash(accountHash) {
    const next = accountHash || null;
    if (next === this.accountHash) return false;
    this.accountHash = next;
    // Drop any peers that do not match the active account.
    for (const [id, peer] of this.peers.entries()) {
      if (!next || peer.accountHash !== next) {
        this.peers.delete(id);
      }
    }
    this.recalculateSplit();
    return true;
  }

  resetPeers() {
    this.peers.clear();
    if (this.officialFiveHour.source === 'peer') {
      this.officialFiveHour = { usedPercentage: 0, resetsAt: null, source: null, sourcePeerName: null, lastUpdated: null };
    }
    this.recalculateSplit();
  }

  markPeerOffline(deviceId, ts = Date.now()) {
    const peer = this.peers.get(deviceId);
    if (!peer) return false;
    peer.serverOffline = true;
    peer.reportedActive = false;
    peer.active = false;
    peer.online = false;
    if (ts && ts > peer.lastSeen) peer.lastSeen = ts;
    this.recalculateSplit();
    return true;
  }

  _recordReading(ts, pct, resetsAt, source) {
    if (!resetsAt || typeof pct !== 'number') return;
    if (this.db) {
      try { this.db.addReading(ts, pct, resetsAt, this.officialSevenDay.usedPercentage, source); } catch (e) {}
    }
    const h = this.officialHistory;
    if (h.length && ts <= h[h.length - 1].ts) return;
    h.push({ ts, pct, resetsAt });
    while (h.length && h[0].ts < Date.now() - 2 * PACE_WINDOW_MS) h.shift();
  }

  // Official % added to the account over (up to) the last 30 minutes of this window.
  _pace(now) {
    const resetsAt = this.officialFiveHour.resetsAt;
    const inWindow = this.officialHistory.filter(r => sameWindow(r.resetsAt, resetsAt));
    if (inWindow.length < 2) return null;
    const latest = inWindow[inWindow.length - 1];
    const base = [...inWindow].reverse().find(r => r.ts <= now - PACE_WINDOW_MS) || inWindow[0];
    const minutes = Math.round((latest.ts - base.ts) / 60000);
    if (minutes < 5) return null;
    return { pct: Math.max(0, latest.pct - base.pct), minutes };
  }

  _windowStart(now) {
    const r = this.officialFiveHour.resetsAt;
    return r && r * 1000 > now ? r * 1000 - WINDOW_MS : now - WINDOW_MS;
  }

  _windowUsage(from) {
    let q = 0;
    let tokens = 0;
    for (const t of this.localTurns) {
      if (t.ts > from) { q += t.q; tokens += t.tokens; }
    }
    return { q, tokens };
  }

  _facts(now) {
    const from = this._windowStart(now);
    if (this.factsCache && now - this.factsCache.at < FACTS_TTL_MS && this.factsCache.from === from) return this.factsCache.value;
    let value = { window: null, sessions: [], byModel: [], periods: null };
    if (this.db) {
      try {
        const midnight = new Date(now);
        midnight.setHours(0, 0, 0, 0);
        const sessions = this.db.sessions(from, now, 8);
        const sessionQ = sessions.map(s => computeTurnQuota({ model: s.model, inputTokens: s.input, outputTokens: s.output, cacheWriteTokens: s.cacheWrite, cacheReadTokens: s.cacheRead }));
        const totalQ = sessionQ.reduce((a, b) => a + b, 0);
        value = {
          window: { from, to: now, ...this.db.totals(from, now) },
          sessions: sessions.map((s, i) => ({
            ...s,
            model: s.model ? formatModelName(s.model) : null,
            costSharePct: totalQ > 0 ? Math.round(sessionQ[i] / totalQ * 1000) / 10 : null
          })),
          byModel: this.db.byModel(from, now).map(m => ({ ...m, model: m.model ? formatModelName(m.model) : null })),
          periods: {
            today: this.db.totals(midnight.getTime(), now),
            last7d: this.db.totals(now - 7 * DAY_MS, now),
            allTime: this.db.totals(0, now)
          }
        };
      } catch (e) {}
    }
    this.factsCache = { at: now, from, value };
    return value;
  }

  updateOfficialLimits(statuslineData, observedAt = Date.now(), source = 'statusline') {
    if (!statuslineData || !statuslineData.rate_limits) return false;
    const rl = statuslineData.rate_limits;
    let changed = false;
    const readingAt = Math.min(observedAt || Date.now(), Date.now());
    const newWindowMovedForward = rl.five_hour && rl.five_hour.resets_at && this.officialFiveHour.resetsAt && rl.five_hour.resets_at > this.officialFiveHour.resetsAt + 60;
    if (rl.five_hour && !newWindowMovedForward && readingAt <= (this.officialFiveHour.lastUpdated || 0)) return false;

    if (rl.five_hour) {
      const newPct = Math.round(rl.five_hour.used_percentage || 0);
      const newReset = rl.five_hour.resets_at || null;
      if (newPct !== this.officialFiveHour.usedPercentage || newReset !== this.officialFiveHour.resetsAt) {
        this.officialFiveHour.usedPercentage = newPct;
        this.officialFiveHour.resetsAt = newReset;
        changed = true;
      }
      this.officialFiveHour.lastUpdated = readingAt;
      this.officialFiveHour.source = source;
      this.officialFiveHour.sourcePeerName = null;
      this._recordReading(readingAt, newPct, newReset, source);
    }

    if (rl.seven_day) {
      this.officialSevenDay.usedPercentage = Math.round(rl.seven_day.used_percentage || 0);
      this.officialSevenDay.resetsAt = rl.seven_day.resets_at || null;
    }

    if (changed) {
      this.recalculateSplit();
    }
    return changed;
  }

  recordStatuslineTelemetry(data) {
    if (!data) return;
    if (data.model && typeof data.model === 'object' && data.model.display_name) {
      this.lastStatuslineModel = data.model.display_name;
    } else if (typeof data.model === 'string') {
      this.lastStatuslineModel = data.model;
    }
  }

  recordLocalTurn(turn) {
    const q = computeTurnQuota(turn);
    const ts = turn.timestamp || Date.now();
    if (turn.id) {
      const existing = this.localTurnsById.get(turn.id);
      if (existing) {
        existing.q = Math.max(existing.q, q);
        existing.tokens = Math.max(existing.tokens, turnTokens(turn));
        return existing.q;
      }
    }
    const rec = {
      id: turn.id || null,
      q,
      ts,
      model: turn.model,
      tokens: turnTokens(turn),
      sessionId: turn.sessionId || null,
      effort: turn.effort || null,
      thinking: turn.thinking || null,
      speed: turn.speed || null
    };
    this.localTurns.push(rec);
    if (turn.id) this.localTurnsById.set(turn.id, rec);
    if (ts > this.lastLocalPromptTime) this.lastLocalPromptTime = ts;
    return q;
  }

  // Accepts an encrypted relay envelope { sender, deviceId, accountHash, state, ts }.
  // Only peers signed into the same Claude account (matching accountHash) are accepted.
  updatePeerState(envelope, meta = {}) {
    const result = {
      officialChanged: false,
      reservationChanged: false,
      prevReservation: { ...this.reservation },
      ignoredAccountMismatch: false
    };
    if (!envelope || !envelope.state) return result;
    const peerState = envelope.state;
    const pl = peerState.local || {};
    const peerName = envelope.sender || pl.name || 'Teammate';
    const deviceId = envelope.deviceId || peerName;
    const peerAccountHash = envelope.accountHash || peerState.accountHash || null;

    if (!this.accountHash || !peerAccountHash || peerAccountHash !== this.accountHash) {
      this.peers.delete(deviceId);
      result.ignoredAccountMismatch = true;
      this.recalculateSplit();
      return result;
    }

    const now = Date.now();
    const sentAt = Math.min(envelope.ts || now, now);
    let peer = this.peers.get(deviceId);
    if (!peer) {
      peer = {
        deviceId,
        name: peerName,
        accountHash: peerAccountHash,
        colorIndex: colorIndexForId(deviceId),
        lastSeen: 0,
        serverOffline: false,
        online: false,
        reportedActive: false,
        active: false,
        rollingQ: 0,
        model: null,
        effort: null,
        lastPromptTime: 0,
        window: null,
        daily: [],
        hourly: [],
        sharePct: null,
        quotaPct: null
      };
      this.peers.set(deviceId, peer);
    }

    peer.name = peerName;
    peer.accountHash = peerAccountHash;

    const isOfflineMsg = Boolean(peerState.offline) || meta.online === false;
    if (isOfflineMsg) {
      peer.serverOffline = true;
      peer.reportedActive = false;
    } else {
      peer.serverOffline = false;
      if (sentAt > peer.lastSeen) peer.lastSeen = sentAt;
      peer.reportedActive = Boolean(pl.active);
    }

    if (typeof pl.rollingQ === 'number') peer.rollingQ = pl.rollingQ;
    if (pl.model) peer.model = pl.model;
    if (pl.effort !== undefined) peer.effort = pl.effort;

    const peerTime = pl.lastActiveTime || pl.lastPromptTime;
    if (typeof peerTime === 'number' && peerTime > peer.lastPromptTime) {
      peer.lastPromptTime = peerTime;
    }
    if (pl.window && typeof pl.window.q === 'number') {
      peer.window = {
        resetsAt: pl.window.resetsAt || null,
        q: pl.window.q,
        tokens: typeof pl.window.tokens === 'number' ? pl.window.tokens : null
      };
    }

    if (peerState.heatmap) {
      if (Array.isArray(peerState.heatmap.daily)) {
        peer.daily = peerState.heatmap.daily;
        if (this.db) {
          try {
            for (const d of peer.daily) {
              this.db.upsertPeerDailyV2(deviceId, peerName, peerAccountHash, d.day, d.turns, d.tokens, d.output);
            }
          } catch (e) {}
        }
      }
      if (Array.isArray(peerState.heatmap.hourly)) {
        peer.hourly = peerState.heatmap.hourly;
      }
    }

    // Adopt the peer's official reading when newer than ours.
    const rawPeerUpdatedAt = peerState.fiveHourUpdatedAt || 0;
    const peerResetsAt = peerState.fiveHourResetsAt || 0;
    const peerReadingValid = peerResetsAt * 1000 > now && rawPeerUpdatedAt > 0 && rawPeerUpdatedAt <= now + 60000;
    const peerUpdatedAt = Math.min(rawPeerUpdatedAt, now);
    if (peerReadingValid && !peerState.fiveHourIsEstimated && peerUpdatedAt > (this.officialFiveHour.lastUpdated || 0) && typeof peerState.fiveHourUsedPct === 'number') {
      if (peerState.fiveHourUsedPct !== this.officialFiveHour.usedPercentage || (peerState.fiveHourResetsAt || null) !== this.officialFiveHour.resetsAt) {
        result.officialChanged = true;
      }
      this.officialFiveHour.usedPercentage = peerState.fiveHourUsedPct;
      this.officialFiveHour.resetsAt = peerState.fiveHourResetsAt || null;
      this.officialFiveHour.lastUpdated = peerUpdatedAt;
      this.officialFiveHour.source = 'peer';
      this.officialFiveHour.sourcePeerName = peerName;
      this._recordReading(peerUpdatedAt, peerState.fiveHourUsedPct, peerState.fiveHourResetsAt, 'peer');
      if (typeof peerState.sevenDayUsedPct === 'number') {
        this.officialSevenDay.usedPercentage = peerState.sevenDayUsedPct;
      }
    }

    const r = peerState.reservation;
    if (r) {
      let adopt = null;
      if (typeof r.setAt === 'number') {
        if (r.setAt > (this.reservation.setAt || 0)) adopt = { holder: r.holder || null, until: r.until || null, setAt: r.setAt };
      } else if (r.holder && r.until > now) {
        if (r.holder !== this.reservation.holder || r.until !== this.reservation.until) {
          adopt = { holder: r.holder, until: r.until, setAt: envelope.ts || now };
        }
      }
      if (adopt) {
        result.reservationChanged = adopt.holder !== this.reservation.holder || adopt.until !== this.reservation.until;
        this.reservation = adopt;
      }
    }

    this.recalculateSplit();
    return result;
  }

  recalculateSplit() {
    const now = Date.now();
    const cutoff = now - WINDOW_MS;

    this.localTurns = this.localTurns.filter(t => {
      if (t.ts >= cutoff) return true;
      if (t.id) this.localTurnsById.delete(t.id);
      return false;
    });
    this.localRollingQ = this.localTurns.reduce((acc, t) => acc + t.q, 0);
    this.localActive = (now - this.lastLocalPromptTime) < ACTIVE_WINDOW_MS;

    for (const peer of this.peers.values()) {
      peer.online = !peer.serverOffline && peer.lastSeen > 0 && (now - peer.lastSeen) < PEER_ONLINE_MS;
      peer.active = peer.online && peer.reportedActive && (now - peer.lastSeen) < PEER_ACTIVE_STALE_MS;
      peer.sharePct = null;
      peer.quotaPct = null;
    }

    if (this.reservation.until && now > this.reservation.until) {
      this.reservation = { holder: null, until: null, setAt: this.reservation.setAt || 0 };
    }

    const officialPct = Math.min(Math.max(this.officialFiveHour.usedPercentage || 0, 0), 100);
    const mine = this._windowUsage(this._windowStart(now)).q;
    const resetsAt = this.officialFiveHour.resetsAt;
    const peersInWindow = [];
    for (const peer of this.peers.values()) {
      if (peer.window && sameWindow(peer.window.resetsAt, resetsAt) && (peer.online || peer.window.q > 0)) {
        peersInWindow.push(peer);
      }
    }

    const totalQ = mine + peersInWindow.reduce((sum, p) => sum + (p.window.q || 0), 0);
    if (officialPct > 0 && peersInWindow.length > 0 && totalQ > 0) {
      const weights = [mine, ...peersInWindow.map(p => p.window.q || 0)];
      const shares = allocateIntegers(weights, 100);
      const quotas = allocateIntegers(weights, officialPct);
      this.localSharePct = shares[0];
      this.localQuotaPct = quotas[0];
      for (let i = 0; i < peersInWindow.length; i++) {
        peersInWindow[i].sharePct = shares[i + 1];
        peersInWindow[i].quotaPct = quotas[i + 1];
      }
    } else {
      this.localSharePct = null;
      this.localQuotaPct = null;
    }
  }

  reservePriority(userName, durationMinutes = 20) {
    const now = Date.now();
    this.reservation = {
      holder: userName,
      until: now + (durationMinutes * 60 * 1000),
      setAt: now
    };
    return this.reservation;
  }

  takeTheWheel(userName, durationMinutes = 20) {
    return this.reservePriority(userName, durationMinutes);
  }

  releasePriority() {
    this.reservation = { holder: null, until: null, setAt: Date.now() };
    return this.reservation;
  }

  releaseTheWheel() {
    return this.releasePriority();
  }

  _sortedPeers(resetsAt) {
    return [...this.peers.values()].sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      if (a.online !== b.online) return a.online ? -1 : 1;
      const aq = a.window && sameWindow(a.window.resetsAt, resetsAt) ? a.window.q : a.rollingQ;
      const bq = b.window && sameWindow(b.window.resetsAt, resetsAt) ? b.window.q : b.rollingQ;
      if (bq !== aq) return bq - aq;
      if (b.lastSeen !== a.lastSeen) return b.lastSeen - a.lastSeen;
      return a.name.localeCompare(b.name);
    });
  }

  getStateSummary() {
    this.recalculateSplit();
    const now = Date.now();
    const hasOfficialReading = Boolean(this.officialFiveHour.source && this.officialFiveHour.resetsAt && this.officialFiveHour.resetsAt * 1000 > now);
    const fiveHourUsedPct = this.officialFiveHour.usedPercentage;
    const fiveHourResetsAt = this.officialFiveHour.resetsAt;
    const fiveHourSource = hasOfficialReading ? this.officialFiveHour.source : null;

    const latestTurn = this.localTurns.length > 0 ? this.localTurns[this.localTurns.length - 1] : null;
    const localModel = latestTurn ? formatModelName(latestTurn.model) : null;
    const facts = this._facts(now);
    const usage = this._windowUsage(this._windowStart(now));
    const thirtyDaysAgo = now - 30 * DAY_MS;
    const thirtyDaysAgoStr = new Date(thirtyDaysAgo).toISOString().slice(0, 10);

    const sortedPeers = this._sortedPeers(this.officialFiveHour.resetsAt);
    const onlinePeers = sortedPeers.filter(p => p.online);
    const activePeers = sortedPeers.filter(p => p.active);
    const isCollision = this.localActive && activePeers.length > 0;

    // Combine persisted peer daily history with live in-memory peer updates for the 30-day chart.
    const peerHeatmapMap = new Map();
    if (this.db && this.accountHash) {
      try {
        for (const row of this.db.allPeerDaily(this.accountHash, thirtyDaysAgoStr)) {
          let entry = peerHeatmapMap.get(row.deviceId);
          if (!entry) {
            entry = { deviceId: row.deviceId, name: row.name, colorIndex: colorIndexForId(row.deviceId), dailyMap: new Map(), hourly: [] };
            peerHeatmapMap.set(row.deviceId, entry);
          }
          entry.name = row.name;
          entry.dailyMap.set(row.day, { day: row.day, turns: row.turns, tokens: row.tokens, output: row.output });
        }
      } catch (e) {}
    }
    for (const p of sortedPeers) {
      let entry = peerHeatmapMap.get(p.deviceId);
      if (!entry) {
        entry = { deviceId: p.deviceId, name: p.name, colorIndex: p.colorIndex, dailyMap: new Map(), hourly: [] };
        peerHeatmapMap.set(p.deviceId, entry);
      }
      entry.name = p.name;
      for (const d of (p.daily || [])) {
        entry.dailyMap.set(d.day, d);
      }
      entry.hourly = p.hourly || [];
    }

    const peerList = sortedPeers.map(p => ({
      deviceId: p.deviceId,
      name: p.name,
      colorIndex: p.colorIndex,
      active: p.active,
      online: p.online,
      sharePct: p.sharePct,
      quotaPct: p.quotaPct,
      rollingQ: Math.round(p.rollingQ),
      tokens5h: p.window ? p.window.tokens : null,
      model: p.model || null,
      effort: p.effort || null,
      lastActiveTime: p.lastPromptTime || null,
      lastSeen: p.lastSeen || null
    }));

    return {
      fiveHourUsedPct,
      fiveHourResetsAt,
      fiveHourUpdatedAt: this.officialFiveHour.lastUpdated,
      fiveHourHasReading: hasOfficialReading,
      fiveHourIsEstimated: false,
      fiveHourSource,
      fiveHourSourceName: this.officialFiveHour.sourcePeerName || null,
      sevenDayUsedPct: this.officialSevenDay.usedPercentage,
      fiveHourPace: hasOfficialReading ? this._pace(now) : null,
      canSplit: this.localQuotaPct !== null,
      accountMatched: Boolean(this.accountHash),
      local: {
        name: this.localUserName,
        active: this.localActive,
        sharePct: this.localSharePct,
        quotaPct: this.localQuotaPct,
        rollingQ: Math.round(this.localRollingQ),
        tokens5h: usage.tokens,
        window: { resetsAt: this.officialFiveHour.resetsAt, q: Math.round(usage.q), tokens: usage.tokens },
        model: localModel,
        effort: latestTurn ? latestTurn.effort : null,
        thinking: latestTurn ? latestTurn.thinking : null,
        lastActiveTime: this.lastLocalPromptTime || null,
        lastPromptTime: this.lastLocalPromptTime || null
      },
      peers: peerList,
      onlineCount: onlinePeers.length,
      activeCount: activePeers.length,
      totalPeers: sortedPeers.length,
      activePeerNames: activePeers.map(p => p.name),
      isCollision,
      window: facts.window,
      sessions: facts.sessions,
      byModel: facts.byModel,
      periods: facts.periods,
      heatmap: {
        local: {
          daily: this.db ? this.db.dailyUsage(thirtyDaysAgo, now) : [],
          hourly: this.db ? this.db.hourlyUsage(now - 24 * 3600 * 1000, now) : []
        },
        peers: [...peerHeatmapMap.values()].map(e => ({
          deviceId: e.deviceId,
          name: e.name,
          colorIndex: e.colorIndex,
          daily: [...e.dailyMap.values()],
          hourly: e.hourly
        }))
      },
      reservation: { ...this.reservation }
    };
  }
}

module.exports = {
  QuotaEngine,
  computeTurnQuota
};
