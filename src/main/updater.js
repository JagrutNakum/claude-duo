const { app, ipcMain } = require('electron');
const { autoUpdater } = require('electron-updater');
const fs = require('fs');
const path = require('path');

let updateState = {
  state: 'idle', // 'idle' | 'checking' | 'downloading' | 'ready' | 'error' | 'unavailable'
  version: null,
  error: null,
  available: false
};

let lastCheckAt = 0;
let retryTimer = null;
let retryCount = 0;
const MAX_ERROR_RETRIES = 3;
const RETRY_DELAY_MS = 5 * 60 * 1000;

function hasUpdaterConfig() {
  if (!app.isPackaged) return false;
  try {
    return fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'));
  } catch (e) {
    return false;
  }
}

function initUpdater(getMainWindow, onBeforeInstallQuit) {
  const canUpdate = hasUpdaterConfig();
  updateState.available = canUpdate;

  function broadcastUpdateState() {
    const win = getMainWindow && getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('update_status', updateState);
    }
  }

  ipcMain.handle('get_update_status', () => updateState);

  if (!canUpdate) {
    updateState.state = app.isPackaged ? 'unavailable' : 'idle';
    ipcMain.handle('check_for_updates', async () => ({
      ok: false,
      reason: app.isPackaged ? 'no-update-config' : 'dev-mode'
    }));
    ipcMain.handle('install_update', () => ({ ok: false, reason: 'unavailable' }));
    return { checkIfStale: () => {} };
  }

  // Automatic background downloads; install staged seamlessly when user quits
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  function runCheck() {
    if (updateState.state === 'checking' || updateState.state === 'downloading' || updateState.state === 'ready') {
      return Promise.resolve({ ok: true, state: updateState.state });
    }
    lastCheckAt = Date.now();
    return autoUpdater.checkForUpdates().then(() => ({ ok: true })).catch((e) => ({ ok: false, error: e?.message || 'Check failed' }));
  }

  autoUpdater.on('checking-for-update', () => {
    updateState = { ...updateState, state: 'checking', version: null, error: null };
    broadcastUpdateState();
  });

  autoUpdater.on('update-available', (info) => {
    retryCount = 0;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    updateState = { ...updateState, state: 'downloading', version: info.version, percent: 0, error: null };
    broadcastUpdateState();
  });

  autoUpdater.on('update-not-available', () => {
    retryCount = 0;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    updateState = { ...updateState, state: 'idle', version: null, error: null };
    broadcastUpdateState();
  });

  autoUpdater.on('error', (err) => {
    updateState = { ...updateState, state: 'error', version: null, error: err?.message || 'Update check failed' };
    broadcastUpdateState();
    // Retry after 5 minutes if startup check failed before Wi-Fi/network came up.
    if (retryCount < MAX_ERROR_RETRIES && !retryTimer) {
      retryCount++;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        runCheck();
      }, RETRY_DELAY_MS);
    }
  });

  autoUpdater.on('download-progress', (progressObj) => {
    if (updateState.state === 'downloading') {
      updateState.percent = Math.round(progressObj.percent || 0);
      broadcastUpdateState();
    }
  });

  autoUpdater.on('update-downloaded', (info) => {
    retryCount = 0;
    updateState = { ...updateState, state: 'ready', version: info.version, percent: 100, error: null };
    broadcastUpdateState();
  });

  ipcMain.handle('check_for_updates', async () => {
    retryCount = 0;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    return runCheck();
  });

  ipcMain.handle('install_update', async () => {
    if (updateState.state === 'ready') {
      app.isQuitting = true;
      if (onBeforeInstallQuit) {
        try { await onBeforeInstallQuit(); } catch (e) {}
      }
      setImmediate(() => autoUpdater.quitAndInstall(false, true));
      return { ok: true };
    }
    return { ok: false, reason: 'not-ready' };
  });

  // Delay first check by 15s to ensure zero impact on cold startup
  setTimeout(() => {
    runCheck();
  }, 15000);

  // Periodic background check every 4 hours
  setInterval(() => {
    runCheck();
  }, 4 * 3600 * 1000);

  return {
    checkIfStale: () => {
      if (updateState.state === 'error' || Date.now() - lastCheckAt > 30 * 60 * 1000) {
        runCheck();
      }
    }
  };
}

module.exports = { initUpdater };
