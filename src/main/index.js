const { app, BrowserWindow, ipcMain, Tray, Menu, shell, powerMonitor } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');

const { QuotaEngine } = require('./quota_engine');
const { RelayClient } = require('./relay_client');
const { NotificationManager } = require('./notifications');
const { StatuslineReceiver } = require('./statusline_receiver');
const { TranscriptWatcher } = require('./transcript_watcher');
const { UsageDb } = require('./usage_db');
const Settings = require('./settings');
const { fetchUsage, CREDENTIALS_PATH } = require('./usage_api');
const { initUpdater } = require('./updater');

// Single instance lock
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

// Launched by "Start with Windows" (--hidden) or with "Start hidden in tray" on: stay in the tray.
const launchedHidden = process.argv.includes('--hidden');
const LOGIN_ITEM = { path: process.execPath, args: ['--hidden'] };

function isAutoStartEnabled() {
  try {
    return app.getLoginItemSettings(LOGIN_ITEM).openAtLogin;
  } catch (e) {
    return false;
  }
}

function setAutoStart(enabled) {
  try {
    app.setLoginItemSettings({ ...LOGIN_ITEM, openAtLogin: enabled });
  } catch (e) {}
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.setAlwaysOnTop(true);
  mainWindow.setAlwaysOnTop(cfg.app.always_on_top);
}

app.on('second-instance', () => showMainWindow());
app.setAppUserModelId('com.claudeduo.app');

let cfg = Settings.load();
let accountInfo = Settings.claudeAccountInfo();

let mainWindow = null;
let tray = null;
const iconPath = path.join(__dirname, '..', '..', 'assets', 'icon.ico');
const iconPng = path.join(__dirname, '..', '..', 'assets', 'icon.png');

let quotaEngine = new QuotaEngine(cfg.userName || cfg.suggestedUserName || 'You', accountInfo.accountHash);
let notifier = new NotificationManager(cfg.app);
let lastSentPing = null;

let relayClient = new RelayClient({
  userName: cfg.userName || cfg.suggestedUserName || 'User',
  passphrase: cfg.passphrase,
  topic: cfg.topic,
  relayUrl: cfg.server,
  deviceId: cfg.deviceId,
  accountHash: accountInfo.accountHash,
  stateProvider: () => peerView(quotaEngine.getStateSummary())
});

// Sessions, titles and history stay on this PC; teammates only get numeric totals and heatmap activity.
function peerView(s) {
  const { sessions, byModel, periods, window, heatmap, peers, ...rest } = s;
  return {
    ...rest,
    accountHash: accountInfo.accountHash,
    lastPing: lastSentPing,
    heatmap: heatmap && heatmap.local ? { daily: heatmap.local.daily, hourly: heatmap.local.hourly } : null
  };
}

let statuslineReceiver = null;
let transcriptWatcher = null;
let updaterControl = null;
let shownTrayHint = false;
let hookInstalled = false;
let shutdownNotified = false;
let cleanupDone = false;

async function gracefulCleanup() {
  app.isQuitting = true;
  if (!shutdownNotified) {
    shutdownNotified = true;
    try {
      await Promise.race([
        relayClient.publishLeave(peerView(quotaEngine.getStateSummary())),
        new Promise(r => setTimeout(r, 700))
      ]);
    } catch (e) {}
  }
  try { relayClient.stopListening(); } catch (e) {}
  try { if (statuslineReceiver) statuslineReceiver.stop(); } catch (e) {}
  try { if (transcriptWatcher) transcriptWatcher.stop(); } catch (e) {}
  cleanupDone = true;
}

app.on('before-quit', () => {
  app.isQuitting = true;
  if (!shutdownNotified) {
    shutdownNotified = true;
    try { relayClient.publishLeave(peerView(quotaEngine.getStateSummary())); } catch (e) {}
  }
  try { relayClient.stopListening(); } catch (e) {}
  try { if (statuslineReceiver) statuslineReceiver.stop(); } catch (e) {}
  try { if (transcriptWatcher) transcriptWatcher.stop(); } catch (e) {}
});

function settingsView() {
  const s = quotaEngine.getStateSummary();
  return {
    needsSetup: cfg.needsSetup,
    suggestedUserName: cfg.suggestedUserName || '',
    general: {
      closeToTray: cfg.app.close_to_tray,
      startHidden: cfg.app.start_hidden,
      alwaysOnTop: cfg.app.always_on_top,
      startWithWindows: app.isPackaged && isAutoStartEnabled(),
      startWithWindowsAvailable: app.isPackaged
    },
    notifications: {
      quotaAlert: cfg.app.notify_quota_alert,
      quotaAlertPct: cfg.app.quota_alert_pct,
      limitReset: cfg.app.notify_limit_reset,
      ping: cfg.app.notify_ping,
      focus: cfg.app.notify_focus,
      sound: cfg.app.notify_sound
    },
    focus: {
      minutes: cfg.app.focus_minutes,
      choices: Settings.FOCUS_CHOICES
    },
    connection: {
      userName: cfg.userName,
      topic: cfg.topic,
      server: cfg.server,
      passphraseSet: Boolean(cfg.passphrase) && !cfg.passphraseIsDefault
    },
    info: {
      claudeAccount: accountInfo.email,
      accountHashPreview: accountInfo.accountHash ? accountInfo.accountHash.slice(0, 8) : null,
      configPath: Settings.CONFIG_PATH,
      appVersion: app.getVersion(),
      relayStatus: relayClient.status,
      statusLineHookInstalled: hookInstalled,
      fiveHourHasReading: s.fiveHourHasReading,
      fiveHourSource: s.fiveHourSource,
      fiveHourSourceName: s.fiveHourSourceName,
      fiveHourUpdatedAt: s.fiveHourUpdatedAt,
      totalPeers: s.totalPeers,
      onlineCount: s.onlineCount
    }
  };
}

function applySettings(prev, next) {
  notifier.setPrefs(next.app);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setAlwaysOnTop(next.app.always_on_top);
  if (prev.userName !== next.userName) {
    quotaEngine.setUserName(next.userName || 'You');
  }
  const channelChanged = relayClient.reconfigure({
    userName: next.userName,
    passphrase: next.passphrase,
    topic: next.topic,
    relayUrl: next.server,
    accountHash: accountInfo.accountHash
  });
  if (channelChanged) {
    quotaEngine.resetPeers();
    lastUrgentKey = null;
  }
  buildTrayMenu();
  broadcastState();
  checkPublish();
}

// Publish only when something teammates care about changed.
let lastUrgentKey = null;
let lastNormalKey = null;

function checkPublish() {
  if (cfg.needsSetup || !relayClient.isConfigured()) return;
  const s = quotaEngine.getStateSummary();
  const urgentKey = JSON.stringify([
    s.local.name,
    s.local.active,
    s.reservation.holder,
    s.reservation.until,
    lastSentPing ? lastSentPing.ts : 0,
    s.fiveHourHasReading && s.fiveHourUsedPct >= cfg.app.quota_alert_pct,
    accountInfo.accountHash
  ]);
  const normalKey = JSON.stringify([
    s.fiveHourUsedPct,
    s.fiveHourResetsAt,
    s.sevenDayUsedPct,
    s.local.rollingQ
  ]);
  if (lastUrgentKey === null) {
    lastUrgentKey = urgentKey;
    lastNormalKey = normalKey;
    relayClient.requestPublish(true);
    return;
  }
  if (urgentKey !== lastUrgentKey) {
    lastUrgentKey = urgentKey;
    lastNormalKey = normalKey;
    relayClient.requestPublish(true);
  } else if (normalKey !== lastNormalKey) {
    lastNormalKey = normalKey;
    relayClient.requestPublish(false);
  }
}

function handleOfficialChange(prev) {
  const cur = quotaEngine.officialFiveHour;
  if (!quotaEngine.getStateSummary().fiveHourHasReading) return;
  notifier.checkQuotaThreshold(cur.usedPercentage, cur.resetsAt);
  if (prev.resetsAt && cur.resetsAt && cur.resetsAt > prev.resetsAt + 60 && cur.usedPercentage < prev.usedPercentage) {
    notifier.notifyReset();
  }
}

function statusLineText() {
  const s = quotaEngine.getStateSummary();
  let team = '0 teammates';
  if (s.totalPeers > 0) {
    if (s.activeCount > 0) {
      team = s.activePeerNames.length <= 2
        ? `${s.activePeerNames.join(', ')} active`
        : `${s.activeCount} active · ${s.onlineCount} online`;
    } else if (s.onlineCount > 0) {
      team = `${s.onlineCount} online`;
    } else {
      team = `${s.totalPeers} offline`;
    }
  }
  const tok = s.local.tokens5h >= 1000 ? `${Math.round(s.local.tokens5h / 1000)}k` : String(s.local.tokens5h || 0);
  const shareText = s.local.quotaPct != null ? `you ${s.local.quotaPct}% · ${tok} tok` : `you ${tok} tok`;
  const parts = [s.fiveHourHasReading ? `Duo 5h ${s.fiveHourUsedPct}%` : 'Duo 5h --', shareText, team];
  const r = s.reservation;
  if (r.holder && r.until > Date.now()) {
    parts.push(`focus: ${r.holder} ${Math.max(1, Math.round((r.until - Date.now()) / 60000))}m`);
  }
  if (s.isCollision) parts.push('concurrent');
  return parts.join(' | ');
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 960,
    height: 640,
    minWidth: 680,
    minHeight: 500,
    center: true,
    show: false,
    icon: fs.existsSync(iconPath) ? iconPath : iconPng,
    title: 'Claude-Duo',
    backgroundColor: '#161513',
    alwaysOnTop: cfg.app.always_on_top,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  mainWindow.removeMenu();
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  const maybeShow = () => {
    if ((!launchedHidden && !cfg.app.start_hidden || cfg.needsSetup) && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
      mainWindow.focus();
    }
  };
  mainWindow.once('ready-to-show', maybeShow);
  setTimeout(maybeShow, 800);
  mainWindow.on('show', refreshNow);
  mainWindow.on('focus', refreshNow);

  mainWindow.on('close', (event) => {
    if (!cfg.app.close_to_tray || app.isQuitting) {
      app.isQuitting = true;
      if (!cleanupDone) {
        event.preventDefault();
        gracefulCleanup().finally(() => app.quit());
      }
      return;
    }
    event.preventDefault();
    mainWindow.hide();
    if (!shownTrayHint) {
      shownTrayHint = true;
      notifier.showToast('Claude-Duo is still running', 'It keeps syncing from the system tray. Right-click the tray icon to quit.', false);
    }
  });
}

function buildTrayMenu() {
  if (!tray) return;
  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Open Claude-Duo',
      click: () => showMainWindow()
    },
    {
      label: 'Settings...',
      click: () => {
        showMainWindow();
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('open_settings');
      }
    },
    { type: 'separator' },
    {
      label: 'Start with Windows',
      type: 'checkbox',
      checked: app.isPackaged && isAutoStartEnabled(),
      enabled: app.isPackaged,
      click: (item) => {
        setAutoStart(item.checked);
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('settings_updated', settingsView());
      }
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: async () => {
        await gracefulCleanup();
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(contextMenu);
}

function createTray() {
  const chosenIcon = fs.existsSync(iconPath) ? iconPath : iconPng;
  try {
    tray = new Tray(chosenIcon);
    tray.setToolTip('Claude-Duo');
    buildTrayMenu();
    tray.on('double-click', () => showMainWindow());
    tray.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isVisible()) mainWindow.focus();
        else mainWindow.show();
      }
    });
  } catch (err) {}
}

function broadcastState() {
  const state = appState();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('state_updated', state);
  }
  if (tray) {
    const pct = state.fiveHourHasReading ? `${state.fiveHourUsedPct}%` : 'no reading yet';
    const team = state.onlineCount > 0
      ? `${state.onlineCount} online${state.activeCount > 0 ? ` (${state.activeCount} active)` : ''}`
      : 'no teammates online';
    tray.setToolTip(`Claude-Duo · 5h ${pct} · ${team}`);
  }
}

function syncAccountIdentity() {
  const nextInfo = Settings.claudeAccountInfo();
  if (nextInfo.accountHash !== accountInfo.accountHash || nextInfo.email !== accountInfo.email) {
    accountInfo = nextInfo;
    relayClient.setAccountHash(accountInfo.accountHash);
    const dropped = quotaEngine.setAccountHash(accountInfo.accountHash);
    lastUrgentKey = null;
    if (dropped) broadcastState();
    checkPublish();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('settings_updated', settingsView());
    }
  }
}

function checkClaudeJsonLimits() {
  syncAccountIdentity();
  try {
    const claudeJsonPath = path.join(os.homedir(), '.claude.json');
    if (!fs.existsSync(claudeJsonPath)) return false;
    const raw = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
    const cache = raw.cachedUsageUtilization;
    const u = cache?.utilization;
    if (!u) return false;
    const fetchedAt = typeof cache.fetchedAtMs === 'number' ? cache.fetchedAtMs : fs.statSync(claudeJsonPath).mtimeMs;

    let fiveHour = null;
    let sevenDay = null;

    if (u.five_hour && typeof u.five_hour.utilization === 'number') {
      const resetSec = u.five_hour.resets_at ? Math.floor(new Date(u.five_hour.resets_at).getTime() / 1000) : null;
      fiveHour = {
        used_percentage: u.five_hour.utilization,
        resets_at: resetSec
      };
    }

    if (u.seven_day && typeof u.seven_day.utilization === 'number') {
      const resetSec = u.seven_day.resets_at ? Math.floor(new Date(u.seven_day.resets_at).getTime() / 1000) : null;
      sevenDay = {
        used_percentage: u.seven_day.utilization,
        resets_at: resetSec
      };
    }

    if (fiveHour) {
      const prev = { ...quotaEngine.officialFiveHour };
      const changed = quotaEngine.updateOfficialLimits({
        rate_limits: { five_hour: fiveHour, seven_day: sevenDay }
      }, fetchedAt, 'cache');
      if (changed) {
        handleOfficialChange(prev);
        broadcastState();
        checkPublish();
      }
      return changed;
    }
  } catch (e) {
    return false;
  }
}

let claudeJsonTimer = null;
function watchClaudeJson() {
  try {
    fs.watch(os.homedir(), (event, filename) => {
      if (filename && filename !== '.claude.json') return;
      if (claudeJsonTimer) clearTimeout(claudeJsonTimer);
      claudeJsonTimer = setTimeout(() => {
        claudeJsonTimer = null;
        checkClaudeJsonLimits();
      }, 500);
    });
  } catch (e) {}
}

const USAGE_POLL_VISIBLE_MS = 30 * 1000;
const USAGE_POLL_HIDDEN_MS = 2 * 60 * 1000;
const USAGE_ON_DEMAND_GAP_MS = 10 * 1000;
const USAGE_RATE_LIMIT_BACKOFF_MS = 5 * 60 * 1000;
const SIGN_IN_REASONS = ['not-signed-in', 'token-expired', 'no-credentials', 'http-401'];
let usageApi = { status: 'starting', lastOkAt: 0, lastAttemptAt: 0, blockedUntil: 0, inFlight: false };
let usagePollTimer = null;

function windowVisible() {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
}

function scheduleUsagePoll() {
  if (usagePollTimer) clearTimeout(usagePollTimer);
  usagePollTimer = setTimeout(() => pollUsageApi(), windowVisible() ? USAGE_POLL_VISIBLE_MS : USAGE_POLL_HIDDEN_MS);
}

async function pollUsageApi(onDemand = false) {
  const now = Date.now();
  if (usageApi.inFlight || now < usageApi.blockedUntil) return;
  if (onDemand && now - usageApi.lastAttemptAt < USAGE_ON_DEMAND_GAP_MS) return;
  usageApi.inFlight = true;
  usageApi.lastAttemptAt = now;
  try {
    const r = await fetchUsage();
    const before = usageApi.status;
    if (r.ok) {
      usageApi.status = 'live';
      usageApi.lastOkAt = r.fetchedAt;
      const prev = { ...quotaEngine.officialFiveHour };
      const changed = quotaEngine.updateOfficialLimits({ rate_limits: r.rateLimits }, r.fetchedAt, 'api');
      if (changed) handleOfficialChange(prev);
      checkPublish();
    } else {
      usageApi.status = r.reason === 'http' ? `http-${r.status}` : r.reason;
      if (r.status === 429) usageApi.blockedUntil = Date.now() + USAGE_RATE_LIMIT_BACKOFF_MS;
    }
    if (r.ok || before !== usageApi.status) broadcastState();
  } finally {
    usageApi.inFlight = false;
    scheduleUsagePoll();
  }
}

function usageApiView() {
  return {
    status: usageApi.status,
    lastOkAt: usageApi.lastOkAt || null,
    needsSignIn: SIGN_IN_REASONS.includes(usageApi.status)
  };
}

function appState() {
  return {
    ...quotaEngine.getStateSummary(),
    needsSetup: cfg.needsSetup,
    suggestedUserName: cfg.suggestedUserName || '',
    relayStatus: relayClient.status,
    relayConfigured: relayClient.isConfigured(),
    usageApi: usageApiView()
  };
}

function watchCredentials() {
  let t = null;
  try {
    fs.watch(path.dirname(CREDENTIALS_PATH), (event, filename) => {
      if (filename && filename !== path.basename(CREDENTIALS_PATH)) return;
      if (t) clearTimeout(t);
      t = setTimeout(() => {
        t = null;
        usageApi.blockedUntil = 0;
        usageApi.lastAttemptAt = 0;
        syncAccountIdentity();
        pollUsageApi(true);
      }, 1000);
    });
  } catch (e) {}
}

function findClaudeCli() {
  try {
    const found = require('child_process').execFileSync('where', ['claude'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).find(Boolean);
    if (found) return found.trim();
  } catch (e) {}
  try {
    const extDir = path.join(os.homedir(), '.vscode', 'extensions');
    const dirs = fs.readdirSync(extDir).filter(d => d.startsWith('anthropic.claude-code-')).sort().reverse();
    for (const d of dirs) {
      const exe = path.join(extDir, d, 'resources', 'native-binary', 'claude.exe');
      if (fs.existsSync(exe)) return exe;
    }
  } catch (e) {}
  return null;
}

function refreshNow() {
  checkClaudeJsonLimits();
  pollUsageApi(true);
  broadcastState();
}

app.whenReady().then(() => {
  // 1. Auto-install Claude Code statusline hook
  hookInstalled = StatuslineReceiver.installHook();

  // 2. Create Desktop Window
  createMainWindow();
  updaterControl = initUpdater(() => mainWindow, gracefulCleanup);

  // 3. Create Tray Icon
  createTray();

  // 4. Start Statusline Receiver
  statuslineReceiver = new StatuslineReceiver(4821, (data) => {
    const prev = { ...quotaEngine.officialFiveHour };
    const apiLive = usageApi.status === 'live' && Date.now() - usageApi.lastOkAt < 2 * USAGE_POLL_HIDDEN_MS;
    const changed = apiLive ? false : quotaEngine.updateOfficialLimits(data);
    if (apiLive) pollUsageApi(true);
    quotaEngine.recordStatuslineTelemetry(data);
    if (transcriptWatcher) transcriptWatcher.scanSoon();
    if (changed) {
      handleOfficialChange(prev);
      broadcastState();
    }
    checkPublish();
    return statusLineText();
  });
  statuslineReceiver.start();

  // 5. Local attribution from Claude Code transcripts (numbers only, nothing leaves this PC)
  let usageDb = null;
  try {
    usageDb = new UsageDb(path.join(os.homedir(), '.claude-duo', 'usage.db'));
    quotaEngine.attachDb(usageDb);
    for (const turn of usageDb.turnsSince(Date.now() - 5 * 3600 * 1000)) quotaEngine.recordLocalTurn(turn);
  } catch (e) {
    usageDb = null;
  }
  transcriptWatcher = new TranscriptWatcher(quotaEngine.claudeProjectsDir, {
    db: usageDb,
    onTurn: (turn) => quotaEngine.recordLocalTurn(turn),
    onScanDone: (found) => {
      checkClaudeJsonLimits();
      if (found) {
        broadcastState();
        checkPublish();
      }
    }
  });
  transcriptWatcher.start(15000);

  checkClaudeJsonLimits();
  setInterval(() => checkClaudeJsonLimits(), 15000);
  watchClaudeJson();

  pollUsageApi();
  watchCredentials();

  // 6. Start Relay Client (only after initial setup is done)
  const appStartTs = Date.now();
  const lastHandledPingByDevice = new Map();
  const FRESH_MS = 2 * 60 * 1000;

  relayClient.on('peer_update', (envelope, meta = {}) => {
    if (!envelope || !envelope.state) return;
    const prev = { ...quotaEngine.officialFiveHour };
    const result = quotaEngine.updatePeerState(envelope, meta);
    if (result.ignoredAccountMismatch) return;

    const fresh = !meta.fromSnapshot && envelope.ts && (Date.now() - envelope.ts) < FRESH_MS;

    // Handle peer ping toast (skip replay snapshots, allow minor clock skew)
    const lp = envelope.state.lastPing;
    if (lp && !meta.fromSnapshot && envelope.deviceId !== cfg.deviceId) {
      const prevPingTs = lastHandledPingByDevice.get(envelope.deviceId) || (appStartTs - 30000);
      if (lp.ts > prevPingTs) {
        lastHandledPingByDevice.set(envelope.deviceId, lp.ts);
        notifier.showToast(`Ping from ${lp.sender || envelope.sender || 'Teammate'}`, lp.message || 'Hey! Are you using Claude right now?', false, 'ping');
      }
    }

    // Handle peer focus reservation
    if (result.reservationChanged && fresh) {
      const now = quotaEngine.reservation;
      const before = result.prevReservation;
      if (now.holder && now.holder !== cfg.userName && now.until > Date.now()) {
        const mins = Math.max(1, Math.round((now.until - Date.now()) / 60000));
        notifier.showToast('Focus requested', `${now.holder} requested ${mins} minutes of focus time.`, false, 'focus');
      } else if (!now.holder && before.holder && before.holder !== cfg.userName) {
        notifier.showToast('Focus finished', `${before.holder} finished focus time. Capacity is open.`, false, 'focus');
      }
    }

    if (result.officialChanged) handleOfficialChange(prev);

    broadcastState();
    checkPublish();
  });

  relayClient.on('peer_leave', ({ deviceId, ts }) => {
    if (quotaEngine.markPeerOffline(deviceId, ts)) {
      broadcastState();
    }
  });

  relayClient.on('status', (status) => {
    broadcastState();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('settings_updated', settingsView());
    }
    if (status === 'connected' && relayClient.pendingPublish) {
      relayClient.requestPublish(true);
    }
  });

  if (!cfg.needsSetup && relayClient.isConfigured()) {
    relayClient.startListening();
  }

  // Wake / screen unlock recovery so zombie sockets reconnect immediately after sleep.
  try {
    const onWake = () => {
      if (!cfg.needsSetup && relayClient.isConfigured()) {
        relayClient.forceReconnect();
      }
      refreshNow();
      if (updaterControl && updaterControl.checkIfStale) updaterControl.checkIfStale();
    };
    powerMonitor.on('resume', onWake);
    powerMonitor.on('unlock-screen', onWake);
  } catch (e) {}

  // 7. Ticker (every 3 seconds): refresh UI and publish only if something changed
  setInterval(() => {
    broadcastState();
    checkPublish();
  }, 3000);

  broadcastState();
});

// IPC handlers
ipcMain.handle('get_state', () => appState());

ipcMain.handle('open_claude_signin', () => {
  const cli = findClaudeCli();
  if (!cli) {
    shell.openExternal('https://code.claude.com/docs/en/setup');
    return { ok: false, reason: 'cli-not-found' };
  }
  require('child_process').spawn('cmd.exe', ['/c', `start "Claude Code" cmd /k "${cli}"`], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
  return { ok: true };
});

ipcMain.handle('send_ping', (e, msg) => {
  lastSentPing = { sender: cfg.userName, message: msg || 'Are you using Claude right now?', ts: Date.now() };
  checkPublish();
  return true;
});

ipcMain.handle('take_priority', () => {
  quotaEngine.takeTheWheel(cfg.userName, cfg.app.focus_minutes);
  checkPublish();
  broadcastState();
  return appState();
});

ipcMain.handle('release_priority', () => {
  quotaEngine.releaseTheWheel();
  checkPublish();
  broadcastState();
  return appState();
});

ipcMain.handle('reconnect_relay', () => {
  if (!cfg.needsSetup && relayClient.isConfigured()) {
    relayClient.forceReconnect();
  }
  refreshNow();
  return appState();
});

ipcMain.handle('quit_app', async () => {
  await gracefulCleanup();
  app.quit();
});

// ---- Settings ----

ipcMain.handle('get_settings', () => settingsView());

ipcMain.handle('save_settings', (e, patch = {}) => {
  const { errors, next } = Settings.validate(cfg, patch);
  if (Object.keys(errors).length) return { ok: false, errors };
  try {
    Settings.save(next);
  } catch (err) {
    return { ok: false, errors: { _form: 'Could not write config.json: ' + err.message } };
  }
  const prev = cfg;
  cfg = next;
  if (patch.general && patch.general.startWithWindows !== undefined && app.isPackaged) {
    setAutoStart(Boolean(patch.general.startWithWindows));
  }
  applySettings(prev, next);
  const view = settingsView();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('settings_updated', view);
  return { ok: true, settings: view, state: appState() };
});

ipcMain.handle('test_connection', (e, server) => relayClient.testConnection(server || cfg.server));

ipcMain.handle('reveal_config', () => {
  if (fs.existsSync(Settings.CONFIG_PATH)) shell.showItemInFolder(Settings.CONFIG_PATH);
  else shell.openPath(path.dirname(Settings.CONFIG_PATH));
  return true;
});
