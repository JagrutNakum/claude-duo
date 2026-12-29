const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// All settings live in ~/.claude-duo/config.json. Connection keys keep their existing names
// (user_name, channels_config.ntfy.*, e2ee_passphrase) so older configs remain readable.
// App preferences live under "app_settings". Keys this app does not know are preserved on save.
const CONFIG_PATH = path.join(os.homedir(), '.claude-duo', 'config.json');
const DEFAULT_PASSPHRASE = 'claude-pro-shared-pass';
const DEFAULT_SERVER = 'https://ntfy.sh';
const FOCUS_CHOICES = [10, 20, 30, 60];
const MIN_PASSPHRASE_LEN = 8;

const APP_DEFAULTS = {
  close_to_tray: true,
  start_hidden: false,
  always_on_top: false,
  notify_quota_alert: true,
  quota_alert_pct: 85,
  notify_limit_reset: true,
  notify_ping: true,
  notify_focus: true,
  notify_sound: true,
  focus_minutes: 20
};

function readRaw() {
  try {
    if (fs.existsSync(CONFIG_PATH)) return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {}
  return {};
}

function getDefaultUserName() {
  try {
    const u = os.userInfo && os.userInfo().username;
    if (u && /^[A-Za-z0-9_.-]{1,32}$/.test(u)) return u;
  } catch (e) {}
  return '';
}

function makeDeviceId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return crypto.randomBytes(16).toString('hex');
}

function load() {
  const hasFile = fs.existsSync(CONFIG_PATH);
  const raw = readRaw();
  const ntfy = (raw.channels_config && raw.channels_config.ntfy) || {};
  const userName = raw.user_name ? String(raw.user_name).trim() : '';
  const topic = ntfy.topic ? String(ntfy.topic).trim() : '';
  const server = ntfy.server ? String(ntfy.server).trim() : DEFAULT_SERVER;
  const hasPassphrase = Boolean(raw.e2ee_passphrase && String(raw.e2ee_passphrase).trim().length > 0);
  // Existing pre-multiuser configs with user_name + topic keep legacy fallback passphrase if unset.
  const legacyOk = hasFile && Boolean(userName) && Boolean(topic);
  const passphrase = hasPassphrase ? String(raw.e2ee_passphrase).trim() : (legacyOk ? DEFAULT_PASSPHRASE : '');
  let deviceId = raw.device_id ? String(raw.device_id).trim() : '';
  if (!deviceId) {
    deviceId = makeDeviceId();
    if (hasFile) {
      try {
        raw.device_id = deviceId;
        const tmp = CONFIG_PATH + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), 'utf8');
        fs.renameSync(tmp, CONFIG_PATH);
      } catch (e) {}
    }
  }

  return {
    raw,
    deviceId,
    needsSetup: !hasFile || !userName || !topic || (!hasPassphrase && !legacyOk),
    userName,
    suggestedUserName: getDefaultUserName(),
    topic,
    server,
    passphrase,
    passphraseIsDefault: !hasPassphrase,
    app: { ...APP_DEFAULTS, ...(raw.app_settings || {}) }
  };
}

// Validates a partial update from the renderer. Returns { errors, next } where next is the merged settings.
function validate(current, patch) {
  const errors = {};
  const next = { ...current, app: { ...current.app } };
  const c = patch.connection || {};
  const a = { ...(patch.general || {}), ...(patch.notifications || {}), ...(patch.focus || {}) };
  const requireSetupFields = Boolean(patch.isSetup || current.needsSetup);

  if (c.userName !== undefined || requireSetupFields) {
    const v = String(c.userName !== undefined ? c.userName : current.userName).trim();
    if (!/^[A-Za-z0-9_.-]{1,32}$/.test(v)) errors.userName = 'Use 1-32 letters, digits, dot, dash or underscore.';
    else next.userName = v;
  }
  if (c.topic !== undefined || requireSetupFields) {
    const v = String(c.topic !== undefined ? c.topic : current.topic).trim();
    // ntfy topic rules: up to 64 chars of letters, digits, dash and underscore.
    if (!/^[-_A-Za-z0-9]{1,64}$/.test(v)) errors.topic = 'Use 1-64 letters, digits, dash or underscore.';
    else next.topic = v;
  }
  if (c.server !== undefined) {
    const v = String(c.server).trim().replace(/\/+$/, '');
    let ok = false;
    try { ok = ['https:', 'http:', 'wss:', 'ws:'].includes(new URL(v).protocol); } catch (e) {}
    if (!ok) errors.server = 'Enter a full URL, like https://ntfy.sh or wss://your-relay.workers.dev';
    else next.server = v;
  }
  // Empty or missing passphrase means "keep the current one" in Settings, unless initial setup requires one.
  if (c.passphrase !== undefined && String(c.passphrase).trim().length > 0) {
    const v = String(c.passphrase).trim();
    if (v.length < MIN_PASSPHRASE_LEN) errors.passphrase = `Use at least ${MIN_PASSPHRASE_LEN} characters.`;
    else { next.passphrase = v; next.passphraseIsDefault = false; }
  } else if (requireSetupFields && (!next.passphrase || next.passphraseIsDefault)) {
    errors.passphrase = `Enter a shared passphrase (at least ${MIN_PASSPHRASE_LEN} characters).`;
  }

  if (!Object.keys(errors).length && next.userName && next.topic && next.passphrase) {
    next.needsSetup = false;
  }

  const bools = ['close_to_tray', 'start_hidden', 'always_on_top', 'notify_quota_alert', 'notify_limit_reset', 'notify_ping', 'notify_focus', 'notify_sound'];
  const camel = { close_to_tray: 'closeToTray', start_hidden: 'startHidden', always_on_top: 'alwaysOnTop', notify_quota_alert: 'quotaAlert', notify_limit_reset: 'limitReset', notify_ping: 'ping', notify_focus: 'focus', notify_sound: 'sound' };
  for (const key of bools) {
    const v = a[camel[key]];
    if (v !== undefined) next.app[key] = Boolean(v);
  }
  if (a.quotaAlertPct !== undefined) {
    const v = Number(a.quotaAlertPct);
    if (!Number.isInteger(v) || v < 50 || v > 95) errors.quotaAlertPct = 'Pick a whole number from 50 to 95.';
    else next.app.quota_alert_pct = v;
  }
  if (a.minutes !== undefined) {
    const v = Number(a.minutes);
    if (!FOCUS_CHOICES.includes(v)) errors.minutes = `Pick one of ${FOCUS_CHOICES.join(', ')}.`;
    else next.app.focus_minutes = v;
  }
  return { errors, next };
}

function save(next) {
  const raw = readRaw();
  raw.device_id = next.deviceId || raw.device_id || makeDeviceId();
  raw.user_name = next.userName;
  delete raw.peer_name;
  raw.channels_config = raw.channels_config || {};
  raw.channels_config.ntfy = { ...(raw.channels_config.ntfy || {}), topic: next.topic, server: next.server || DEFAULT_SERVER };
  if (!next.passphraseIsDefault && next.passphrase) raw.e2ee_passphrase = next.passphrase;
  raw.app_settings = { ...next.app };
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const tmp = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), 'utf8');
  fs.renameSync(tmp, CONFIG_PATH);
}

function claudeAccountInfo() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
    const oa = j && j.oauthAccount;
    if (!oa) return { email: null, accountHash: null };
    const email = oa.emailAddress ? String(oa.emailAddress).trim().toLowerCase() : null;
    const identity = email || (oa.accountUuid ? String(oa.accountUuid).trim().toLowerCase() : null);
    if (!identity) return { email: null, accountHash: null };
    const accountHash = crypto.createHash('sha256').update('claude-duo-acct-v1').update(identity).digest('hex').slice(0, 32);
    return { email: oa.emailAddress || null, accountHash };
  } catch (e) {
    return { email: null, accountHash: null };
  }
}

function claudeAccount() {
  return claudeAccountInfo().email;
}

module.exports = {
  CONFIG_PATH,
  DEFAULT_PASSPHRASE,
  DEFAULT_SERVER,
  FOCUS_CHOICES,
  APP_DEFAULTS,
  load,
  validate,
  save,
  claudeAccount,
  claudeAccountInfo
};
