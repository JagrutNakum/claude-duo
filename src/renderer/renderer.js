const { ipcRenderer } = require('electron');

let currentState = null;
let currentSettings = null;
let setupInitialized = false;
let currentHeatmapView = 'month';
let currentHeatmapFilter = 'all'; // 'all' | 'local' | 'peer:<deviceId>'
let pinnedHeatmapKey = null;
let hoveredHeatmapKey = null;
let lastFilterSignature = '';

const PEER_COLORS = [
  '#5d93b8', // steel blue
  '#4cc38a', // sage green
  '#c4a35a', // muted ochre
  '#a584c2', // soft plum
  '#4ea8a1', // muted teal
  '#c97a7e', // dusty rose
  '#8c9aa6', // slate
  '#7fb069'  // moss
];

function peerColor(peer) {
  const idx = typeof peer?.colorIndex === 'number' ? peer.colorIndex : 0;
  return PEER_COLORS[Math.abs(idx) % PEER_COLORS.length];
}

const TIMER_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`;
const EYE_OPEN_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
const EYE_OFF_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>`;

function formatCountdown(epochSeconds) {
  if (!epochSeconds) return 'Resets in --';
  const diffSec = Math.floor(epochSeconds - (Date.now() / 1000));
  if (diffSec <= 0) return 'Resetting now';
  const hours = Math.floor(diffSec / 3600);
  const minutes = Math.floor((diffSec % 3600) / 60);
  if (hours > 0) return `Resets in ${hours}h ${minutes}m`;
  return `Resets in ${minutes}m`;
}

function formatUpdated(ts) {
  if (!ts) return 'Waiting for update';
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return 'Updated just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `Updated ${mins}m ago`;
  const hours = Math.floor(mins / 60);
  return `Updated ${hours}h ago`;
}

function formatActivity(ts, isActive, isOnline) {
  if (isActive) return 'Active now';
  if (isOnline === false) {
    if (!ts) return 'Offline';
    const mins = Math.floor((Date.now() - ts) / 60000);
    if (mins < 60) return `Offline · ${Math.max(1, mins)}m ago`;
    return `Offline · ${Math.floor(mins / 60)}h ago`;
  }
  if (!ts) return 'No activity in 5h';
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return 'Active just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `Active ${mins}m ago`;
  const hours = Math.floor(mins / 60);
  return `Active ${hours}h ago`;
}

function formatTokens(t) {
  if (t == null) return '—';
  if (t === 0) return '0 tok';
  if (t >= 1000000) return `${(t / 1000000).toFixed(1)}M tok`;
  if (t >= 1000) return `${Math.round(t / 1000)}k tok`;
  return `${t} tok`;
}

function formatCompactTokens(t) {
  if (!t) return '0';
  if (t >= 1000000) return `${(t / 1000000).toFixed(1)}M`;
  if (t >= 1000) return `${Math.round(t / 1000)}k`;
  return String(t);
}

function formatTokenLoad(tokens5h, model, effort) {
  if (tokens5h == null && !model) return '—';
  const parts = [];
  if (tokens5h != null) parts.push(formatTokens(tokens5h));
  if (model) parts.push(model);
  if (effort) parts.push(effort);
  return parts.join(' · ') || '—';
}

function showActiveView(viewId) {
  const views = ['setup-view', 'dashboard-view', 'usage-view', 'settings-view'];
  for (const id of views) {
    const el = document.getElementById(id);
    if (el) el.style.display = id === viewId ? 'flex' : 'none';
  }
}

function renderSessions(sessions) {
  const panel = document.getElementById('sessions-panel');
  const listEl = document.getElementById('sessions-list');
  if (!panel || !listEl) return;

  if (!sessions || sessions.length === 0) {
    panel.style.display = 'none';
    listEl.replaceChildren();
    return;
  }

  panel.style.display = 'flex';
  listEl.replaceChildren();
  const rows = sessions.slice(0, 6);
  for (const s of rows) {
    const row = document.createElement('div');
    row.className = 'session-row';

    const titleEl = document.createElement('span');
    titleEl.className = 'session-title';
    titleEl.textContent = s.title || 'Untitled session';
    titleEl.title = titleEl.textContent;
    row.appendChild(titleEl);

    const parts = [];
    if (s.model) parts.push(s.model);
    if (s.effort) parts.push(s.effort);
    if (parts.length > 0) {
      const subEl = document.createElement('span');
      subEl.className = 'session-sub';
      subEl.textContent = parts.join(' · ');
      row.appendChild(subEl);
    }

    const tokensEl = document.createElement('span');
    tokensEl.className = 'session-tokens';
    const totalTok = s.tokens != null ? s.tokens : ((s.input || 0) + (s.output || 0) + (s.cacheWrite || 0));
    tokensEl.textContent = formatTokens(totalTok);
    row.appendChild(tokensEl);

    const pctEl = document.createElement('span');
    pctEl.className = 'session-pct';
    pctEl.textContent = s.costSharePct != null ? `${Number(s.costSharePct).toFixed(1)}%` : '—';
    pctEl.title = 'Share of this PC in 5h window';
    row.appendChild(pctEl);

    listEl.appendChild(row);
  }
}

function renderQuotaSegmentsAndLegend(state) {
  const fillNeutral = document.getElementById('quota-fill-neutral');
  const segmentsEl = document.getElementById('quota-segments');
  const breakdownSplit = document.getElementById('breakdown-split');
  const breakdownUnsplit = document.getElementById('breakdown-unsplit');
  const breakdownUnsplitLabel = document.getElementById('breakdown-unsplit-label');

  if (!segmentsEl || !breakdownSplit) return;

  const hasReading = Boolean(state.fiveHourHasReading);
  const pct = Math.min(Math.max(state.fiveHourUsedPct || 0, 0), 100);
  const canSplit = Boolean(state.canSplit);

  if (!hasReading || !canSplit) {
    segmentsEl.style.display = 'none';
    segmentsEl.replaceChildren();
    if (fillNeutral) {
      fillNeutral.style.display = 'block';
      fillNeutral.style.width = hasReading ? `${pct}%` : '0%';
    }
    breakdownSplit.style.display = 'none';
    breakdownSplit.replaceChildren();
    if (breakdownUnsplit) {
      breakdownUnsplit.style.display = 'flex';
      if (breakdownUnsplitLabel) {
        breakdownUnsplitLabel.innerText = 'Account total · split starts when teammates connect';
      }
    }
    return;
  }

  if (fillNeutral) {
    fillNeutral.style.display = 'none';
    fillNeutral.style.width = '0%';
  }
  segmentsEl.style.display = 'flex';
  segmentsEl.replaceChildren();
  breakdownSplit.style.display = 'flex';
  breakdownSplit.replaceChildren();
  if (breakdownUnsplit) breakdownUnsplit.style.display = 'none';

  const youPct = state.local?.quotaPct || 0;
  const contributors = (state.peers || [])
    .filter(p => (p.quotaPct || 0) > 0)
    .sort((a, b) => (b.quotaPct || 0) - (a.quotaPct || 0));

  const addSeg = (widthPct, color, title) => {
    if (widthPct <= 0) return;
    const seg = document.createElement('div');
    seg.className = 'progress-segment';
    seg.style.width = `${widthPct}%`;
    seg.style.background = color;
    seg.title = title;
    segmentsEl.appendChild(seg);
  };

  const addLegend = (label, color) => {
    const item = document.createElement('div');
    item.className = 'breakdown-item';
    const sw = document.createElement('span');
    sw.className = 'swatch';
    sw.style.background = color;
    item.appendChild(sw);
    const txt = document.createElement('span');
    txt.textContent = label;
    item.appendChild(txt);
    breakdownSplit.appendChild(item);
  };

  addSeg(youPct, 'var(--accent)', `${state.local?.name || 'You'}: ${youPct}%`);
  addLegend(`You: ${youPct}%`, 'var(--accent)');

  const maxNamed = 5;
  const topPeers = contributors.slice(0, maxNamed);
  const restPeers = contributors.slice(maxNamed);

  for (const p of topPeers) {
    const c = peerColor(p);
    addSeg(p.quotaPct, c, `${p.name}: ${p.quotaPct}%`);
    addLegend(`${p.name}: ${p.quotaPct}%`, c);
  }

  if (restPeers.length > 0) {
    const restPct = restPeers.reduce((s, p) => s + (p.quotaPct || 0), 0);
    addSeg(restPct, '#6c6a64', `${restPeers.length} others: ${restPct}%`);
    addLegend(`+${restPeers.length} others: ${restPct}%`, '#6c6a64');
  }
}

function renderTeammates(state) {
  const listEl = document.getElementById('team-list');
  const summaryEl = document.getElementById('team-summary');
  if (!listEl || !summaryEl) return;

  const peers = state.peers || [];
  const onlineCount = state.onlineCount || 0;
  const activeCount = state.activeCount || 0;

  if (peers.length === 0) {
    summaryEl.textContent = state.accountMatched === false ? 'Sign in required' : 'Waiting for teammates';
    listEl.replaceChildren();
    const empty = document.createElement('div');
    empty.className = 'team-empty';
    empty.textContent = state.accountMatched === false
      ? 'Sign in to Claude Code so Claude-Duo can verify your Claude account and display matching teammates.'
      : 'No teammates on this Claude account yet. Anyone using the same channel, passphrase, and Claude account appears here automatically.';
    listEl.appendChild(empty);
    return;
  }

  const summaryParts = [];
  if (activeCount > 0) summaryParts.push(`${activeCount} active`);
  summaryParts.push(`${onlineCount} online`);
  if (peers.length > onlineCount) summaryParts.push(`${peers.length} total`);
  summaryEl.textContent = summaryParts.join(' · ');

  const prevScrollTop = listEl.scrollTop;
  listEl.replaceChildren();
  for (const p of peers) {
    const row = document.createElement('div');
    row.className = 'peer-row' + (p.active ? ' is-active' : '') + (!p.online ? ' is-offline' : '');

    // Left: Status dot + color bar + Name + Activity
    const left = document.createElement('div');
    left.className = 'peer-row-left';

    const dot = document.createElement('span');
    dot.className = 'dot ' + (p.online ? (p.active ? 'connected' : 'idle') : 'offline');
    left.appendChild(dot);

    const swatch = document.createElement('span');
    swatch.className = 'peer-swatch';
    swatch.style.background = peerColor(p);
    left.appendChild(swatch);

    const identity = document.createElement('div');
    identity.className = 'peer-identity';

    const nameRow = document.createElement('div');
    nameRow.className = 'peer-name-row';
    const nameEl = document.createElement('span');
    nameEl.className = 'peer-name';
    nameEl.textContent = p.name;
    nameRow.appendChild(nameEl);

    if (p.active) {
      const tag = document.createElement('span');
      tag.className = 'peer-active-tag';
      tag.textContent = 'Prompting';
      nameRow.appendChild(tag);
    }
    identity.appendChild(nameRow);

    const meta = document.createElement('div');
    meta.className = 'peer-meta';
    const loadText = formatTokenLoad(p.tokens5h, p.model, p.effort);
    const actText = formatActivity(p.lastActiveTime || p.lastSeen, p.active, p.online);
    meta.textContent = loadText !== '—' ? `${loadText} · ${actText}` : actText;
    identity.appendChild(meta);

    left.appendChild(identity);
    row.appendChild(left);

    // Right: Share % + Mini proportional bar
    const right = document.createElement('div');
    right.className = 'peer-row-right';

    const shareVal = document.createElement('div');
    shareVal.className = 'peer-share-val';
    if (state.canSplit && p.quotaPct != null) {
      shareVal.textContent = `${p.quotaPct}% of limit`;
      const sub = document.createElement('div');
      sub.className = 'peer-share-sub';
      sub.textContent = `${p.sharePct ?? 0}% share`;
      right.appendChild(shareVal);
      right.appendChild(sub);

      const barWrap = document.createElement('div');
      barWrap.className = 'peer-mini-bar-wrap';
      const bar = document.createElement('div');
      bar.className = 'peer-mini-bar';
      bar.style.width = `${Math.min(100, Math.max(2, p.sharePct || 0))}%`;
      bar.style.background = peerColor(p);
      barWrap.appendChild(bar);
      right.appendChild(barWrap);
    } else {
      shareVal.textContent = p.online ? 'Connected' : 'Offline';
      shareVal.className += ' muted';
      right.appendChild(shareVal);
    }

    row.appendChild(right);
    listEl.appendChild(row);
  }
  listEl.scrollTop = prevScrollTop;
}

function updateUI(state) {
  if (!state) return;
  currentState = state;

  // Show onboarding view when first installed / unconfigured
  if (state.needsSetup) {
    showActiveView('setup-view');
    if (!setupInitialized) {
      setupInitialized = true;
      const nameInput = document.getElementById('setup-userName');
      if (nameInput && !nameInput.value && state.suggestedUserName) {
        nameInput.value = state.suggestedUserName;
      }
    }
    return;
  }

  // Ensure setup view hides once configured
  const setupView = document.getElementById('setup-view');
  if (setupView && setupView.style.display !== 'none') {
    showActiveView('dashboard-view');
  }

  const acctBanner = document.getElementById('account-banner');
  if (acctBanner) {
    acctBanner.style.display = state.accountMatched === false ? 'flex' : 'none';
  }

  const hasReading = Boolean(state.fiveHourHasReading);
  const numEl = document.getElementById('quota-number');
  const relayStatus = document.getElementById('relay-status');
  const paceBadge = document.getElementById('pace-badge');
  const paceLabel = document.getElementById('pace-label');

  if (!hasReading) {
    numEl.innerText = '—';
    numEl.className = 'hero-number';
    if (paceBadge) paceBadge.style.display = 'none';
    if (relayStatus) {
      relayStatus.innerText = 'No reading yet. Run claude in a terminal on any machine to start the meter.';
    }
  } else {
    const pct = Math.min(Math.max(state.fiveHourUsedPct || 0, 0), 100);
    numEl.innerText = `${pct}%`;
    numEl.className = pct >= 85 ? 'hero-number critical' : 'hero-number';

    if (paceBadge && paceLabel) {
      const pace = state.fiveHourPace;
      if (pace && pace.pct != null && pace.minutes) {
        paceBadge.style.display = 'inline-flex';
        paceLabel.innerText = `+${pace.pct}% in last ${pace.minutes}m`;
      } else {
        paceBadge.style.display = 'none';
      }
    }

    if (relayStatus) {
      if (state.fiveHourSource === 'peer') {
        const via = state.fiveHourSourceName || 'teammate';
        relayStatus.innerText = `${formatUpdated(state.fiveHourUpdatedAt)} via ${via}`;
      } else {
        relayStatus.innerText = formatUpdated(state.fiveHourUpdatedAt);
      }
    }
  }

  renderQuotaSegmentsAndLegend(state);

  const needsSignIn = Boolean(state.usageApi && state.usageApi.needsSignIn);
  const signinBtn = document.getElementById('usage-signin');
  if (signinBtn) signinBtn.style.display = needsSignIn ? '' : 'none';
  if (relayStatus && needsSignIn) relayStatus.innerText += ' · Live usage paused';

  document.getElementById('reset-countdown').innerText = formatCountdown(state.fiveHourResetsAt);
  if (state.fiveHourResetsAt) {
    const d = new Date(state.fiveHourResetsAt * 1000);
    document.getElementById('reset-clock').innerText = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } else {
    document.getElementById('reset-clock').innerText = '--:--';
  }

  const collisionAlert = document.getElementById('collision-alert');
  const collisionText = document.getElementById('collision-text');
  if (state.isCollision) {
    if (relayStatus) relayStatus.style.display = 'none';
    if (collisionAlert) collisionAlert.classList.add('active');
    if (collisionText) {
      const names = state.activePeerNames || [];
      collisionText.textContent = names.length === 1
        ? `Concurrency: you + ${names[0]} prompting`
        : `Concurrency: you + ${names.length} teammates prompting`;
    }
  } else {
    if (relayStatus) relayStatus.style.display = '';
    if (collisionAlert) collisionAlert.classList.remove('active');
  }

  if (!hasReading) {
    document.getElementById('weekly-ceiling').innerText = 'Weekly allowance: —';
  } else {
    const weeklyPct = Math.round(state.sevenDayUsedPct || 0);
    document.getElementById('weekly-ceiling').innerText = `Weekly allowance: ${weeklyPct}%`;
  }

  // Header Relay Status
  const headerLabels = {
    connecting: 'Connecting…',
    connected: 'Sync live',
    offline: 'Offline · retry',
    'rate-limited': 'Rate-limited'
  };

  const statusKey = state.relayStatus || 'connecting';
  const relayTopicEl = document.getElementById('relay-topic');
  const relayDot = document.getElementById('relay-dot');
  const relayBadge = document.getElementById('relay-badge');

  if (statusKey === 'connected') {
    const onlineCount = state.onlineCount || 0;
    if (onlineCount > 0) {
      relayTopicEl.innerText = `Sync live · ${onlineCount} online`;
      relayDot.className = 'dot connected';
      if (relayBadge) relayBadge.className = 'status-badge status-badge-btn connected';
    } else {
      relayTopicEl.innerText = 'Sync live · waiting for team';
      relayDot.className = 'dot peer-offline';
      if (relayBadge) relayBadge.className = 'status-badge status-badge-btn peer-offline';
    }
  } else {
    relayTopicEl.innerText = headerLabels[statusKey] || headerLabels.connecting;
    relayDot.className = `dot ${statusKey}`;
    if (relayBadge) relayBadge.className = `status-badge status-badge-btn ${statusKey}`;
  }

  // Local Card
  document.getElementById('local-name').innerText = state.local?.name || 'You';
  const localShareEl = document.getElementById('local-share');
  if (state.canSplit && state.local?.quotaPct != null) {
    const shareText = state.local.sharePct !== null ? ` (${state.local.sharePct}% share)` : '';
    localShareEl.innerText = `${state.local.quotaPct}% of limit${shareText}`;
  } else {
    localShareEl.innerText = 'Not split';
  }
  const localTokensEl = document.getElementById('local-tokens');
  if (localTokensEl) {
    localTokensEl.innerText = formatTokenLoad(
      state.local?.tokens5h != null ? state.local.tokens5h : null,
      state.local?.model,
      state.local?.effort
    );
  }

  const localDot = document.getElementById('local-dot');
  const localStatus = document.getElementById('local-status');
  if (state.local?.active) {
    localDot.className = 'dot connected';
    localStatus.innerText = 'Active now';
  } else {
    localDot.className = 'dot offline';
    localStatus.innerText = 'Idle';
  }
  document.getElementById('local-activity').innerText = formatActivity(state.local?.lastActiveTime || state.local?.lastPromptTime, state.local?.active, true);

  // Teammates roster
  renderTeammates(state);

  // Priority Button
  const btn = document.getElementById('priority-btn');
  const icon = document.getElementById('priority-icon');
  const text = document.getElementById('priority-text');
  const res = state.reservation || {};
  const focusMins = currentSettings?.focus?.minutes || 20;

  if (res.holder === state.local.name && res.until > Date.now()) {
    const minsLeft = Math.max(1, Math.round((res.until - Date.now()) / 60000));
    btn.className = 'btn btn-priority active';
    icon.innerHTML = TIMER_ICON;
    text.innerText = `Release focus (${minsLeft}m left)`;
  } else if (res.holder && res.until > Date.now()) {
    const minsLeft = Math.max(1, Math.round((res.until - Date.now()) / 60000));
    btn.className = 'btn btn-priority';
    icon.innerHTML = TIMER_ICON;
    text.innerText = `${res.holder} has focus (${minsLeft}m)`;
  } else {
    btn.className = 'btn btn-priority';
    icon.innerHTML = TIMER_ICON;
    text.innerText = `Request ${focusMins}m focus`;
  }

  renderSessions(state.sessions);

  const usageView = document.getElementById('usage-view');
  if (usageView && usageView.style.display !== 'none') {
    renderUsageDetails(state);
  }
}

async function sendPing() {
  const input = document.getElementById('ping-input');
  const msg = input.value.trim();
  if (!msg) return;
  input.value = '';
  await ipcRenderer.invoke('send_ping', msg);
}

async function togglePriority() {
  if (!currentState) return;
  const res = currentState.reservation || {};
  if (res.holder === currentState.local.name && res.until > Date.now()) {
    const newState = await ipcRenderer.invoke('release_priority');
    updateUI(newState);
  } else if (!res.holder || res.until <= Date.now()) {
    const newState = await ipcRenderer.invoke('take_priority');
    updateUI(newState);
  }
}

async function reconnectRelay() {
  const badge = document.getElementById('relay-topic');
  if (badge) badge.innerText = 'Syncing…';
  try {
    const newState = await ipcRenderer.invoke('reconnect_relay');
    updateUI(newState);
  } catch (e) {}
}

function openClaudeSignin() {
  ipcRenderer.invoke('open_claude_signin');
}

// ---- Usage Details Navigation & Redesigned Heatmap ----

function openUsage() {
  showActiveView('usage-view');
  if (currentState) renderUsageDetails(currentState);
}

function closeUsage() {
  showActiveView('dashboard-view');
}

function switchHeatmapTab(view) {
  currentHeatmapView = view;
  pinnedHeatmapKey = null;
  hoveredHeatmapKey = null;
  document.querySelectorAll('.heatmap-tab').forEach(t => {
    t.classList.toggle('active', t.dataset.view === view);
  });
  if (currentState) renderHeatmap(currentState);
}
window.switchHeatmapTab = switchHeatmapTab;

function onHeatmapFilterChange(val) {
  currentHeatmapFilter = val || 'all';
  if (currentState) renderHeatmap(currentState);
}
window.onHeatmapFilterChange = onHeatmapFilterChange;

function formatLocalDate(d) {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function formatFriendlyDate(dStr) {
  try {
    const parts = dStr.split('-');
    const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  } catch (e) {
    return dStr;
  }
}

function syncHeatmapFilterOptions(state) {
  const select = document.getElementById('heatmap-filter');
  if (!select) return;
  const peers = state.heatmap?.peers || [];
  const validValues = new Set(['all', 'local', ...peers.map(p => `peer:${p.deviceId}`)]);
  if (!validValues.has(currentHeatmapFilter)) currentHeatmapFilter = 'all';

  const opts = [
    ['all', peers.length > 0 ? `You + Team (${peers.length})` : 'You + Team'],
    ['local', `Only ${state.local?.name || 'you'}`],
    ...peers.map(p => [`peer:${p.deviceId}`, p.name])
  ];
  const sig = JSON.stringify(opts);
  if (sig === lastFilterSignature) {
    if (select.value !== currentHeatmapFilter) select.value = currentHeatmapFilter;
    return;
  }
  lastFilterSignature = sig;

  select.replaceChildren();
  for (const [value, text] of opts) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = text;
    select.appendChild(opt);
  }
  select.value = currentHeatmapFilter;
}

function updateHeatmapInspector(labelText, loc, contributors, totalTok, totalTurns) {
  const infoEl = document.getElementById('heatmap-info-text');
  const contribEl = document.getElementById('heatmap-info-contributors');
  if (!infoEl || !contribEl) return;

  infoEl.replaceChildren();
  const titleSpan = document.createElement('span');
  titleSpan.className = 'inspector-title';
  titleSpan.textContent = labelText;
  infoEl.appendChild(titleSpan);

  const statsSpan = document.createElement('span');
  statsSpan.className = 'inspector-stats';
  const locTok = loc.tokens || 0;
  const teamTok = contributors.reduce((s, c) => s + (c.tokens || 0), 0);

  if (currentHeatmapFilter === 'local') {
    statsSpan.textContent = `${formatTokens(locTok)} · ${loc.turns || 0} turns`;
  } else if (currentHeatmapFilter.startsWith('peer:')) {
    statsSpan.textContent = `${formatTokens(teamTok)} · ${totalTurns} turns`;
  } else {
    statsSpan.textContent = `You ${formatTokens(locTok)} · Team ${formatTokens(teamTok)} · Total ${formatTokens(totalTok)}`;
  }
  infoEl.appendChild(statsSpan);

  contribEl.replaceChildren();
  if (currentHeatmapFilter === 'local') return;

  const activeContributors = contributors.filter(c => c.tokens > 0).sort((a, b) => b.tokens - a.tokens);
  if (activeContributors.length === 0) return;

  const maxChips = 6;
  const shown = activeContributors.slice(0, maxChips);
  const rest = activeContributors.slice(maxChips);

  for (const c of shown) {
    const chip = document.createElement('span');
    chip.className = 'contrib-chip';
    const dot = document.createElement('span');
    dot.className = 'contrib-dot';
    dot.style.background = c.color;
    chip.appendChild(dot);
    const txt = document.createElement('span');
    txt.textContent = `${c.name} ${formatCompactTokens(c.tokens)}`;
    chip.appendChild(txt);
    contribEl.appendChild(chip);
  }
  if (rest.length > 0) {
    const restTok = rest.reduce((s, c) => s + c.tokens, 0);
    const chip = document.createElement('span');
    chip.className = 'contrib-chip muted';
    chip.textContent = `+${rest.length} more ${formatCompactTokens(restTok)}`;
    contribEl.appendChild(chip);
  }
}

function buildDailyBuckets(state, numDays) {
  const hm = state.heatmap || {};
  const localMap = new Map();
  for (const d of (hm.local?.daily || [])) localMap.set(d.day, d);

  const peers = hm.peers || [];
  const selectedPeerId = currentHeatmapFilter.startsWith('peer:') ? currentHeatmapFilter.slice(5) : null;
  const activePeers = selectedPeerId ? peers.filter(p => p.deviceId === selectedPeerId) : (currentHeatmapFilter === 'local' ? [] : peers);

  const peerMaps = activePeers.map(p => {
    const m = new Map();
    for (const d of (p.daily || [])) m.set(d.day, d);
    return { peer: p, map: m };
  });

  const now = new Date();
  const todayStr = formatLocalDate(now);
  const buckets = [];

  for (let i = numDays - 1; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 24 * 3600 * 1000);
    const dayStr = formatLocalDate(d);
    const loc = currentHeatmapFilter.startsWith('peer:')
      ? { tokens: 0, turns: 0 }
      : (localMap.get(dayStr) || { tokens: 0, turns: 0 });
    const contributors = [];
    let teamTokens = 0;
    let teamTurns = 0;
    for (const pm of peerMaps) {
      const rec = pm.map.get(dayStr);
      if (rec && (rec.tokens > 0 || rec.turns > 0)) {
        teamTokens += rec.tokens || 0;
        teamTurns += rec.turns || 0;
        contributors.push({
          deviceId: pm.peer.deviceId,
          name: pm.peer.name,
          color: peerColor(pm.peer),
          tokens: rec.tokens || 0,
          turns: rec.turns || 0
        });
      }
    }
    buckets.push({
      key: dayStr,
      isToday: dayStr === todayStr,
      locTokens: loc.tokens || 0,
      locTurns: loc.turns || 0,
      teamTokens,
      teamTurns,
      totalTokens: (loc.tokens || 0) + teamTokens,
      totalTurns: (loc.turns || 0) + teamTurns,
      contributors
    });
  }
  return buckets;
}

function buildHourlyBuckets(state) {
  const hm = state.heatmap || {};
  const now = new Date();
  const todayStr = formatLocalDate(now);
  const currentHour = now.getHours();

  const localHourMap = new Map();
  for (const h of (hm.local?.hourly || [])) {
    if (h.slot && h.slot.startsWith(todayStr)) {
      localHourMap.set(parseInt(h.hour || h.slot.slice(11, 13), 10), h);
    }
  }

  const peers = hm.peers || [];
  const selectedPeerId = currentHeatmapFilter.startsWith('peer:') ? currentHeatmapFilter.slice(5) : null;
  const activePeers = selectedPeerId ? peers.filter(p => p.deviceId === selectedPeerId) : (currentHeatmapFilter === 'local' ? [] : peers);

  const peerHourMaps = activePeers.map(p => {
    const m = new Map();
    for (const h of (p.hourly || [])) {
      if (h.slot && h.slot.startsWith(todayStr)) {
        m.set(parseInt(h.hour || h.slot.slice(11, 13), 10), h);
      }
    }
    return { peer: p, map: m };
  });

  const buckets = [];
  for (let hour = 0; hour < 24; hour++) {
    const loc = currentHeatmapFilter.startsWith('peer:')
      ? { tokens: 0, turns: 0 }
      : (localHourMap.get(hour) || { tokens: 0, turns: 0 });
    const contributors = [];
    let teamTokens = 0;
    let teamTurns = 0;
    for (const pm of peerHourMaps) {
      const rec = pm.map.get(hour);
      if (rec && (rec.tokens > 0 || rec.turns > 0)) {
        teamTokens += rec.tokens || 0;
        teamTurns += rec.turns || 0;
        contributors.push({
          deviceId: pm.peer.deviceId,
          name: pm.peer.name,
          color: peerColor(pm.peer),
          tokens: rec.tokens || 0,
          turns: rec.turns || 0
        });
      }
    }
    buckets.push({
      key: String(hour),
      hour,
      isCurrent: hour === currentHour,
      locTokens: loc.tokens || 0,
      locTurns: loc.turns || 0,
      teamTokens,
      teamTurns,
      totalTokens: (loc.tokens || 0) + teamTokens,
      totalTurns: (loc.turns || 0) + teamTurns,
      contributors
    });
  }
  return buckets;
}

function renderHeatmap(state) {
  if (!state) return;
  const container = document.getElementById('heatmap-content');
  if (!container) return;

  syncHeatmapFilterOptions(state);

  const youName = state.local?.name || 'You';
  const legendYouWrap = document.getElementById('heatmap-legend-you-wrap');
  const legendPeerWrap = document.getElementById('heatmap-legend-peer-wrap');
  const legendYou = document.getElementById('heatmap-legend-you');
  const legendPeer = document.getElementById('heatmap-legend-peer');

  if (currentHeatmapFilter === 'local') {
    if (legendYouWrap) legendYouWrap.style.display = 'inline-flex';
    if (legendYou) legendYou.textContent = youName;
    if (legendPeerWrap) legendPeerWrap.style.display = 'none';
  } else if (currentHeatmapFilter.startsWith('peer:')) {
    const p = (state.heatmap?.peers || []).find(x => x.deviceId === currentHeatmapFilter.slice(5));
    if (legendYouWrap) legendYouWrap.style.display = 'none';
    if (legendPeerWrap) legendPeerWrap.style.display = 'inline-flex';
    if (legendPeer) legendPeer.textContent = p ? p.name : 'Teammate';
  } else {
    if (legendYouWrap) legendYouWrap.style.display = 'inline-flex';
    if (legendYou) legendYou.textContent = youName;
    if (legendPeerWrap) legendPeerWrap.style.display = 'inline-flex';
    if (legendPeer) legendPeer.textContent = 'Team';
  }

  container.replaceChildren();

  if (currentHeatmapView === 'month') {
    const buckets = buildDailyBuckets(state, 30);
    renderColumnChart(container, buckets, {
      mode: 'month',
      formatTitle: (b) => `${formatFriendlyDate(b.key)}${b.isToday ? ' · Today' : ''}`,
      formatTick: (b, idx, len) => {
        if (idx === len - 1) return 'Today';
        if (idx % 5 === 0) {
          const [, m, d] = b.key.split('-');
          return `${Number(m)}/${Number(d)}`;
        }
        return '';
      }
    });
  } else if (currentHeatmapView === 'week') {
    const buckets = buildDailyBuckets(state, 7);
    renderWeekColumns(container, buckets);
  } else {
    const buckets = buildHourlyBuckets(state);
    renderColumnChart(container, buckets, {
      mode: 'day',
      formatTitle: (b) => `${String(b.hour).padStart(2, '0')}:00 – ${String(b.hour).padStart(2, '0')}:59 Today`,
      formatTick: (b) => (b.hour % 3 === 0 ? String(b.hour).padStart(2, '0') : '')
    });
  }
}

function renderColumnChart(container, buckets, opts) {
  const maxVal = Math.max(1, ...buckets.map(b => b.totalTokens));
  const peerColorHex = currentHeatmapFilter.startsWith('peer:')
    ? peerColor((currentState?.heatmap?.peers || []).find(x => x.deviceId === currentHeatmapFilter.slice(5)))
    : null;

  const shell = document.createElement('div');
  shell.className = 'chart-shell';

  const yAxis = document.createElement('div');
  yAxis.className = 'chart-yaxis';
  const yMax = document.createElement('span');
  yMax.textContent = formatCompactTokens(maxVal);
  const yMid = document.createElement('span');
  yMid.textContent = formatCompactTokens(Math.round(maxVal / 2));
  const yZero = document.createElement('span');
  yZero.textContent = '0';
  yAxis.appendChild(yMax);
  yAxis.appendChild(yMid);
  yAxis.appendChild(yZero);
  shell.appendChild(yAxis);

  const plot = document.createElement('div');
  plot.className = 'chart-plot';

  const guides = document.createElement('div');
  guides.className = 'chart-guides';
  guides.innerHTML = '<div class="chart-guide-line"></div><div class="chart-guide-line"></div><div class="chart-guide-line base"></div>';
  plot.appendChild(guides);

  const barsRow = document.createElement('div');
  barsRow.className = `chart-bars-row mode-${opts.mode}`;

  const defaultBucket = [...buckets].reverse().find(b => b.totalTokens > 0) || buckets[buckets.length - 1];
  const activeKey = (pinnedHeatmapKey && buckets.some(b => b.key === pinnedHeatmapKey)) ? pinnedHeatmapKey : defaultBucket.key;
  const displayKey = (hoveredHeatmapKey && buckets.some(b => b.key === hoveredHeatmapKey)) ? hoveredHeatmapKey : activeKey;

  const showBucket = (b) => {
    updateHeatmapInspector(
      opts.formatTitle(b),
      { tokens: b.locTokens, turns: b.locTurns },
      b.contributors,
      b.totalTokens,
      b.totalTurns
    );
  };

  buckets.forEach((b, idx) => {
    const col = document.createElement('div');
    col.className = 'chart-col' + (b.key === activeKey ? ' is-selected' : '') + (b.key === hoveredHeatmapKey ? ' is-hovered' : '') + (b.isToday || b.isCurrent ? ' is-current' : '');

    const barTrack = document.createElement('div');
    barTrack.className = 'chart-col-track';

    if (b.totalTokens > 0) {
      const stack = document.createElement('div');
      stack.className = 'chart-col-stack';
      const totalH = Math.max(3, Math.round((b.totalTokens / maxVal) * 100));
      stack.style.height = `${totalH}%`;

      if (b.teamTokens > 0) {
        const teamSeg = document.createElement('div');
        teamSeg.className = 'chart-seg-team';
        teamSeg.style.flex = String(b.teamTokens);
        if (peerColorHex) teamSeg.style.background = peerColorHex;
        stack.appendChild(teamSeg);
      }
      if (b.locTokens > 0) {
        const youSeg = document.createElement('div');
        youSeg.className = 'chart-seg-you';
        youSeg.style.flex = String(b.locTokens);
        stack.appendChild(youSeg);
      }
      barTrack.appendChild(stack);
    }

    col.appendChild(barTrack);

    const tick = document.createElement('div');
    tick.className = 'chart-xtick';
    tick.textContent = opts.formatTick(b, idx, buckets.length);
    col.appendChild(tick);

    col.onmouseenter = () => {
      hoveredHeatmapKey = b.key;
      barsRow.querySelectorAll('.chart-col').forEach(c => c.classList.remove('is-hovered'));
      col.classList.add('is-hovered');
      showBucket(b);
    };
    col.onclick = () => {
      pinnedHeatmapKey = b.key;
      barsRow.querySelectorAll('.chart-col').forEach(c => c.classList.remove('is-selected'));
      col.classList.add('is-selected');
      showBucket(b);
    };

    barsRow.appendChild(col);
  });

  barsRow.onmouseleave = () => {
    hoveredHeatmapKey = null;
    barsRow.querySelectorAll('.chart-col').forEach(c => c.classList.remove('is-hovered'));
    const sel = buckets.find(b => b.key === (pinnedHeatmapKey || activeKey)) || defaultBucket;
    showBucket(sel);
  };

  plot.appendChild(barsRow);
  shell.appendChild(plot);
  container.appendChild(shell);

  const initialBucket = buckets.find(b => b.key === displayKey) || defaultBucket;
  showBucket(initialBucket);
}

function renderWeekColumns(container, buckets) {
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const maxVal = Math.max(1, ...buckets.map(b => Math.max(b.locTokens, b.teamTokens, b.totalTokens)));
  const peerColorHex = currentHeatmapFilter.startsWith('peer:')
    ? peerColor((currentState?.heatmap?.peers || []).find(x => x.deviceId === currentHeatmapFilter.slice(5)))
    : null;

  const grid = document.createElement('div');
  grid.className = 'week-chart-grid';

  const defaultBucket = buckets[buckets.length - 1];
  const activeKey = (pinnedHeatmapKey && buckets.some(b => b.key === pinnedHeatmapKey)) ? pinnedHeatmapKey : defaultBucket.key;
  const displayKey = (hoveredHeatmapKey && buckets.some(b => b.key === hoveredHeatmapKey)) ? hoveredHeatmapKey : activeKey;

  const showBucket = (b) => {
    updateHeatmapInspector(
      `${formatFriendlyDate(b.key)}${b.isToday ? ' · Today' : ''}`,
      { tokens: b.locTokens, turns: b.locTurns },
      b.contributors,
      b.totalTokens,
      b.totalTurns
    );
  };

  for (const b of buckets) {
    const dObj = new Date(b.key + 'T12:00:00');
    const dayName = b.isToday ? 'Today' : dayNames[dObj.getDay()];
    const [, m, d] = b.key.split('-');

    const col = document.createElement('div');
    col.className = 'week-chart-col' + (b.key === activeKey ? ' is-selected' : '') + (b.isToday ? ' is-today' : '');

    const totalLbl = document.createElement('div');
    totalLbl.className = 'week-col-total';
    totalLbl.textContent = b.totalTokens > 0 ? formatCompactTokens(b.totalTokens) : '—';
    col.appendChild(totalLbl);

    const bars = document.createElement('div');
    bars.className = 'week-col-bars';

    if (!currentHeatmapFilter.startsWith('peer:')) {
      const wrapYou = document.createElement('div');
      wrapYou.className = 'week-bar-slot';
      const barYou = document.createElement('div');
      barYou.className = 'week-bar-fill you';
      barYou.style.height = b.locTokens > 0 ? `${Math.max(4, Math.round((b.locTokens / maxVal) * 100))}%` : '0%';
      wrapYou.appendChild(barYou);
      bars.appendChild(wrapYou);
    }

    if (currentHeatmapFilter !== 'local') {
      const wrapTeam = document.createElement('div');
      wrapTeam.className = 'week-bar-slot';
      const barTeam = document.createElement('div');
      barTeam.className = 'week-bar-fill team';
      if (peerColorHex) barTeam.style.background = peerColorHex;
      barTeam.style.height = b.teamTokens > 0 ? `${Math.max(4, Math.round((b.teamTokens / maxVal) * 100))}%` : '0%';
      wrapTeam.appendChild(barTeam);
      bars.appendChild(wrapTeam);
    }

    col.appendChild(bars);

    const dayLbl = document.createElement('div');
    dayLbl.className = 'week-col-day';
    dayLbl.textContent = dayName;
    col.appendChild(dayLbl);

    const dateLbl = document.createElement('div');
    dateLbl.className = 'week-col-date';
    dateLbl.textContent = `${Number(m)}/${Number(d)}`;
    col.appendChild(dateLbl);

    col.onmouseenter = () => {
      hoveredHeatmapKey = b.key;
      showBucket(b);
    };
    col.onclick = () => {
      pinnedHeatmapKey = b.key;
      grid.querySelectorAll('.week-chart-col').forEach(c => c.classList.remove('is-selected'));
      col.classList.add('is-selected');
      showBucket(b);
    };

    grid.appendChild(col);
  }

  grid.onmouseleave = () => {
    hoveredHeatmapKey = null;
    const sel = buckets.find(b => b.key === (pinnedHeatmapKey || activeKey)) || defaultBucket;
    showBucket(sel);
  };

  container.appendChild(grid);
  showBucket(buckets.find(b => b.key === displayKey) || defaultBucket);
}

function renderUsageDetails(state) {
  if (!state) return;

  const winGrid = document.getElementById('usage-window-grid');
  if (winGrid) {
    winGrid.replaceChildren();
    const w = state.window || {};
    const winMetrics = [
      { label: 'Turns', val: String(w.turns || 0) },
      { label: 'Input', val: formatTokens(w.input || 0) },
      {
        label: 'Output',
        val: formatTokens(w.output || 0),
        sub: w.thinking ? `incl. ${formatTokens(w.thinking)} thinking` : null
      },
      { label: 'Cache writes', val: formatTokens(w.cacheWrite || 0) },
      { label: 'Cache reads', val: formatTokens(w.cacheRead || 0) }
    ];

    for (const m of winMetrics) {
      const card = document.createElement('div');
      card.className = 'usage-metric-card';

      const lbl = document.createElement('div');
      lbl.className = 'usage-metric-label';
      lbl.textContent = m.label;
      card.appendChild(lbl);

      const val = document.createElement('div');
      val.className = 'usage-metric-val';
      val.textContent = m.val;
      card.appendChild(val);

      if (m.sub) {
        const sub = document.createElement('div');
        sub.className = 'usage-metric-sub';
        sub.textContent = m.sub;
        card.appendChild(sub);
      }

      winGrid.appendChild(card);
    }
  }

  renderHeatmap(state);

  const sessionsList = document.getElementById('usage-sessions-list');
  if (sessionsList) {
    sessionsList.replaceChildren();
    const sessions = state.sessions || [];
    if (sessions.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'usage-empty-note';
      empty.textContent = 'No sessions recorded in this 5-hour window.';
      sessionsList.appendChild(empty);
    } else {
      for (const s of sessions) {
        const row = document.createElement('div');
        row.className = 'usage-table-row';

        const colTitle = document.createElement('div');
        colTitle.className = 'col-title session-title-wrap';
        const nameEl = document.createElement('span');
        nameEl.className = 'session-name';
        nameEl.textContent = s.title || 'Untitled session';
        nameEl.title = nameEl.textContent;
        colTitle.appendChild(nameEl);

        if (s.project) {
          const projEl = document.createElement('span');
          projEl.className = 'session-project';
          projEl.textContent = s.project;
          projEl.title = s.project;
          colTitle.appendChild(projEl);
        }
        row.appendChild(colTitle);

        const colModel = document.createElement('div');
        colModel.className = 'col-model';
        const modelParts = [];
        if (s.model) modelParts.push(s.model);
        if (s.effort) modelParts.push(s.effort);
        colModel.textContent = modelParts.length > 0 ? modelParts.join(' · ') : '—';
        colModel.title = colModel.textContent;
        row.appendChild(colModel);

        const colOut = document.createElement('div');
        colOut.className = 'col-output';
        colOut.textContent = formatTokens(s.output != null ? s.output : 0);
        row.appendChild(colOut);

        const colCache = document.createElement('div');
        colCache.className = 'col-cache';
        colCache.textContent = formatTokens(s.cacheRead != null ? s.cacheRead : 0);
        row.appendChild(colCache);

        const colCost = document.createElement('div');
        colCost.className = 'col-cost';
        colCost.textContent = s.costSharePct != null ? `${Number(s.costSharePct).toFixed(1)}%` : '—';
        row.appendChild(colCost);

        sessionsList.appendChild(row);
      }
    }
  }

  const modelsList = document.getElementById('usage-models-list');
  if (modelsList) {
    modelsList.replaceChildren();
    const byModel = state.byModel || [];
    if (byModel.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'usage-empty-note';
      empty.textContent = 'No model activity recorded in this window.';
      modelsList.appendChild(empty);
    } else {
      for (const m of byModel) {
        const row = document.createElement('div');
        row.className = 'usage-table-row';

        const nameEl = document.createElement('div');
        nameEl.className = 'col-model-name';
        nameEl.textContent = m.model || 'Unknown';
        row.appendChild(nameEl);

        const turnsEl = document.createElement('div');
        turnsEl.className = 'col-model-turns';
        turnsEl.textContent = String(m.turns || 0);
        row.appendChild(turnsEl);

        const inEl = document.createElement('div');
        inEl.className = 'col-model-in';
        inEl.textContent = formatTokens(m.input || 0);
        row.appendChild(inEl);

        const outEl = document.createElement('div');
        outEl.className = 'col-model-out';
        outEl.textContent = formatTokens(m.output || 0);
        row.appendChild(outEl);

        const cwEl = document.createElement('div');
        cwEl.className = 'col-model-cw';
        cwEl.textContent = formatTokens(m.cacheWrite || 0);
        row.appendChild(cwEl);

        const crEl = document.createElement('div');
        crEl.className = 'col-model-cr';
        crEl.textContent = formatTokens(m.cacheRead || 0);
        row.appendChild(crEl);

        modelsList.appendChild(row);
      }
    }
  }

  const periodsGrid = document.getElementById('usage-periods-grid');
  if (periodsGrid) {
    periodsGrid.replaceChildren();
    const p = state.periods || {};
    const periodDefs = [
      { key: 'today', title: 'Today' },
      { key: 'last7d', title: 'Last 7 days' },
      { key: 'allTime', title: 'All time' }
    ];

    for (const def of periodDefs) {
      const data = p[def.key] || {};
      const card = document.createElement('div');
      card.className = 'period-card';

      const hdr = document.createElement('div');
      hdr.className = 'period-header';
      hdr.textContent = def.title;
      card.appendChild(hdr);

      const stats = [
        { key: 'Turns', val: String(data.turns || 0) },
        { key: 'Output', val: formatTokens(data.output || 0) },
        { key: 'Cache writes', val: formatTokens(data.cacheWrite || 0) },
        { key: 'Cache reads', val: formatTokens(data.cacheRead || 0) }
      ];

      for (const st of stats) {
        const row = document.createElement('div');
        row.className = 'period-stat';
        const k = document.createElement('span');
        k.className = 'period-stat-key';
        k.textContent = st.key;
        row.appendChild(k);
        const v = document.createElement('span');
        v.className = 'period-stat-val';
        v.textContent = st.val;
        row.appendChild(v);
        card.appendChild(row);
      }

      periodsGrid.appendChild(card);
    }
  }
}

// ---- First-Run Setup Logic ----

async function saveSetup() {
  const errFields = ['userName', 'topic', 'passphrase', 'server', '_form'];
  errFields.forEach(f => {
    const el = document.getElementById(`err-setup-${f}`);
    if (el) el.innerText = '';
  });

  const userName = document.getElementById('setup-userName').value.trim();
  const topic = document.getElementById('setup-topic').value.trim();
  const passphrase = document.getElementById('setup-passphrase').value;
  const server = (document.getElementById('setup-server').value || '').trim() || 'https://ntfy.sh';

  const res = await ipcRenderer.invoke('save_settings', {
    isSetup: true,
    connection: { userName, topic, passphrase, server }
  });

  if (!res.ok) {
    if (res.errors) {
      Object.entries(res.errors).forEach(([k, msg]) => {
        const el = document.getElementById(`err-setup-${k}`);
        if (el) el.innerText = msg;
      });
    }
    return;
  }

  currentSettings = res.settings;
  showActiveView('dashboard-view');
  if (res.state) updateUI(res.state);
}

// ---- Settings Navigation & Logic ----

function openSettings(tab = 'general') {
  showActiveView('settings-view');
  switchSettingsTab(tab);
  loadSettings();
}

function closeSettings() {
  showActiveView('dashboard-view');
}

function switchSettingsTab(tabName) {
  document.querySelectorAll('.sidebar-tab').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === tabName);
  });
  document.querySelectorAll('.settings-pane').forEach(pane => {
    pane.style.display = pane.id === `pane-${tabName}` ? 'flex' : 'none';
  });
}

function renderSettings(settings) {
  if (!settings) return;
  currentSettings = settings;

  const g = settings.general || {};
  document.getElementById('set-gen-closeToTray').checked = Boolean(g.closeToTray);
  const winAuto = document.getElementById('set-gen-startWithWindows');
  winAuto.checked = Boolean(g.startWithWindows);
  winAuto.disabled = !g.startWithWindowsAvailable;
  const hintWin = document.getElementById('hint-startWithWindows');
  if (hintWin) {
    hintWin.innerText = g.startWithWindowsAvailable
      ? 'Launch automatically when Windows starts.'
      : 'Only in the installed app';
  }
  document.getElementById('set-gen-startHidden').checked = Boolean(g.startHidden);
  document.getElementById('set-gen-alwaysOnTop').checked = Boolean(g.alwaysOnTop);

  const n = settings.notifications || {};
  document.getElementById('set-notif-quotaAlert').checked = Boolean(n.quotaAlert);
  document.getElementById('set-notif-quotaAlertPct').value = n.quotaAlertPct || 85;
  document.getElementById('set-notif-limitReset').checked = Boolean(n.limitReset);
  document.getElementById('set-notif-ping').checked = Boolean(n.ping);
  document.getElementById('set-notif-focus').checked = Boolean(n.focus);
  document.getElementById('set-notif-sound').checked = Boolean(n.sound);

  const f = settings.focus || {};
  const currentMins = f.minutes || 20;
  document.querySelectorAll('#focus-segmented .segment-btn').forEach(btn => {
    btn.classList.toggle('active', Number(btn.getAttribute('data-minutes')) === currentMins);
  });

  if (currentState) updateUI(currentState);

  const c = settings.connection || {};
  document.getElementById('conn-userName').value = c.userName || '';
  document.getElementById('conn-topic').value = c.topic || '';
  document.getElementById('conn-server').value = c.server || '';
  document.getElementById('conn-passphrase').value = '';

  const badge = document.getElementById('passphrase-status-badge');
  const warn = document.getElementById('passphrase-warning');
  if (c.passphraseSet) {
    badge.innerText = 'Set';
    badge.className = 'badge set';
    warn.style.display = 'none';
  } else {
    badge.innerText = 'Not set';
    badge.className = 'badge warning';
    warn.style.display = 'flex';
  }

  const inf = settings.info || {};
  const acctEl = document.getElementById('info-account');
  if (acctEl) {
    acctEl.innerText = inf.claudeAccount
      ? (inf.accountHashPreview ? `${inf.claudeAccount} (${inf.accountHashPreview})` : inf.claudeAccount)
      : 'Not signed in';
  }
  const peersEl = document.getElementById('info-peers');
  if (peersEl) {
    peersEl.innerText = `${inf.onlineCount || 0} online · ${inf.totalPeers || 0} known`;
  }
  document.getElementById('info-config-path').innerText = inf.configPath || '-';
  document.getElementById('info-version').innerText = `Claude-Duo v${inf.appVersion || '1.0.1'}`;
  document.getElementById('info-relay').innerText = inf.relayStatus || '-';

  const quotaSrc = document.getElementById('info-quota-source');
  if (inf.fiveHourHasReading) {
    const src = {
      peer: inf.fiveHourSourceName ? `via ${inf.fiveHourSourceName}` : 'teammate',
      cache: 'Claude Code usage cache',
      api: 'live usage'
    }[inf.fiveHourSource] || 'local status line';
    quotaSrc.innerText = `Active (${src}, ${formatUpdated(inf.fiveHourUpdatedAt)})`;
  } else {
    quotaSrc.innerText = 'No reading yet (waiting for claude terminal CLI)';
  }

  const hookWarn = document.getElementById('hook-warning');
  if (hookWarn) {
    hookWarn.style.display = inf.statusLineHookInstalled === false ? 'flex' : 'none';
  }
}

async function loadSettings() {
  try {
    const s = await ipcRenderer.invoke('get_settings');
    renderSettings(s);
  } catch (e) {}
}

async function saveGeneralField(key, val) {
  try {
    await ipcRenderer.invoke('save_settings', { general: { [key]: val } });
  } catch (e) {}
}

async function saveNotifField(key, val) {
  try {
    await ipcRenderer.invoke('save_settings', { notifications: { [key]: val } });
  } catch (e) {}
}

async function saveNotifAlertPct(val) {
  const num = parseInt(val, 10);
  const errEl = document.getElementById('err-quotaAlertPct');
  if (errEl) errEl.innerText = '';
  if (isNaN(num)) return;
  const res = await ipcRenderer.invoke('save_settings', { notifications: { quotaAlertPct: num } });
  if (!res.ok && res.errors?.quotaAlertPct && errEl) {
    errEl.innerText = res.errors.quotaAlertPct;
  }
}

async function saveFocusMinutes(mins) {
  document.querySelectorAll('#focus-segmented .segment-btn').forEach(btn => {
    btn.classList.toggle('active', Number(btn.getAttribute('data-minutes')) === mins);
  });
  if (currentSettings?.focus) currentSettings.focus.minutes = mins;
  if (currentState) updateUI(currentState);
  try {
    await ipcRenderer.invoke('save_settings', { focus: { minutes: mins } });
  } catch (e) {}
}

async function saveConnection() {
  const errFields = ['userName', 'topic', 'server', 'passphrase', '_form'];
  errFields.forEach(f => {
    const el = document.getElementById(`err-${f}`);
    if (el) el.innerText = '';
  });

  const userName = document.getElementById('conn-userName').value.trim();
  const topic = document.getElementById('conn-topic').value.trim();
  const server = document.getElementById('conn-server').value.trim();
  const passphrase = document.getElementById('conn-passphrase').value;

  const patch = {
    connection: { userName, topic, server }
  };
  if (passphrase && passphrase.length > 0) {
    patch.connection.passphrase = passphrase;
  }

  const res = await ipcRenderer.invoke('save_settings', patch);
  if (!res.ok) {
    if (res.errors) {
      Object.entries(res.errors).forEach(([k, msg]) => {
        const el = document.getElementById(`err-${k}`);
        if (el) el.innerText = msg;
      });
    }
  } else {
    const passInput = document.getElementById('conn-passphrase');
    if (passInput) {
      passInput.value = '';
      passInput.type = 'password';
      const eyeIcon = document.getElementById('pass-eye-icon');
      if (eyeIcon) eyeIcon.innerHTML = EYE_OPEN_ICON;
    }
    renderSettings(res.settings);
    if (res.state) updateUI(res.state);
    const btnSpan = document.querySelector('#save-conn-btn span');
    if (btnSpan) {
      const orig = btnSpan.innerText;
      btnSpan.innerText = 'Saved';
      setTimeout(() => { btnSpan.innerText = orig; }, 1500);
    }
  }
}

function toggleInputVisibility(inputId, iconId) {
  const input = document.getElementById(inputId);
  const iconSpan = document.getElementById(iconId);
  if (!input || !iconSpan) return;
  if (input.type === 'password') {
    input.type = 'text';
    iconSpan.innerHTML = EYE_OFF_ICON;
  } else {
    input.type = 'password';
    iconSpan.innerHTML = EYE_OPEN_ICON;
  }
}

async function testConnection() {
  const resEl = document.getElementById('test-conn-result');
  if (!resEl) return;
  resEl.innerText = 'Testing…';
  resEl.className = 'test-result';

  const server = document.getElementById('conn-server').value.trim();
  try {
    const res = await ipcRenderer.invoke('test_connection', server);
    if (res.ok) {
      resEl.innerText = `OK (${res.ms}ms)`;
      resEl.className = 'test-result ok';
    } else {
      resEl.innerText = `Failed: ${res.error || 'Connection error'}`;
      resEl.className = 'test-result error';
    }
  } catch (e) {
    resEl.innerText = 'Test failed';
    resEl.className = 'test-result error';
  }
}

async function revealConfig() {
  try {
    await ipcRenderer.invoke('reveal_config');
  } catch (e) {}
}

function applyUpdateStatus(status) {
  if (!status) return;
  const updateBtn = document.getElementById('update-btn');
  if (updateBtn) {
    if (status.state === 'ready') {
      updateBtn.style.display = 'inline-flex';
      updateBtn.textContent = `Restart to update (v${status.version || ''})`;
      updateBtn.disabled = false;
    } else if (status.state === 'downloading') {
      updateBtn.style.display = 'inline-flex';
      updateBtn.textContent = status.percent ? `Downloading update (${status.percent}%)` : 'Downloading update…';
      updateBtn.disabled = true;
    } else {
      updateBtn.style.display = 'none';
    }
  }

  const infoUpdateEl = document.getElementById('info-update-status');
  const checkBtn = document.getElementById('check-updates-btn');
  if (infoUpdateEl) {
    if (status.state === 'checking') infoUpdateEl.textContent = 'Checking for updates…';
    else if (status.state === 'downloading') infoUpdateEl.textContent = `Downloading v${status.version || ''} (${status.percent || 0}%)…`;
    else if (status.state === 'ready') infoUpdateEl.textContent = `Update v${status.version || ''} ready — click "Restart to update" to install.`;
    else if (status.state === 'error') infoUpdateEl.textContent = `Update check error: ${status.error || 'network error'}`;
    else if (status.state === 'unavailable') infoUpdateEl.textContent = 'Auto-update is available in the installed setup build.';
    else infoUpdateEl.textContent = '';
  }
  if (checkBtn) {
    checkBtn.disabled = status.state === 'checking' || status.state === 'downloading';
  }
}

async function checkForUpdates() {
  const infoUpdateEl = document.getElementById('info-update-status');
  if (infoUpdateEl) infoUpdateEl.textContent = 'Checking for updates…';
  try {
    const res = await ipcRenderer.invoke('check_for_updates');
    if (res && !res.ok && res.reason === 'dev-mode' && infoUpdateEl) {
      infoUpdateEl.textContent = 'Running from source (dev mode).';
    } else if (res && !res.ok && res.reason === 'no-update-config' && infoUpdateEl) {
      infoUpdateEl.textContent = 'Auto-update requires the installed NSIS build.';
    }
    const status = await ipcRenderer.invoke('get_update_status');
    applyUpdateStatus(status);
  } catch (e) {}
}

async function installUpdate() {
  await ipcRenderer.invoke('install_update');
}

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const settingsView = document.getElementById('settings-view');
    if (settingsView && settingsView.style.display !== 'none') {
      closeSettings();
      return;
    }
    const usageView = document.getElementById('usage-view');
    if (usageView && usageView.style.display !== 'none') {
      closeUsage();
    }
  }
});

ipcRenderer.on('open_settings', () => {
  if (currentState && currentState.needsSetup) return;
  openSettings();
});
ipcRenderer.on('settings_updated', (e, settings) => renderSettings(settings));
ipcRenderer.on('state_updated', (e, state) => updateUI(state));
ipcRenderer.on('update_status', (e, status) => applyUpdateStatus(status));

document.getElementById('usage-signin')?.addEventListener('click', () => openClaudeSignin());

// Initial load
ipcRenderer.invoke('get_state').then(updateUI);
loadSettings();
ipcRenderer.invoke('get_update_status').then(applyUpdateStatus).catch(() => {});

setInterval(() => {
  if (currentState && !currentState.needsSetup) updateUI(currentState);
}, 5000);
