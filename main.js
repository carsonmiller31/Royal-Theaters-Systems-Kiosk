const { app, BrowserWindow, Menu, ipcMain, globalShortcut, session } = require('electron');
let autoUpdater; // lazily required after app context is ready
const SettingsManager = require('./settings');
const { createFastPrinter } = require('./fast-print');
const {
  AttemptLimiter,
  isAllowedMainNavigation,
  isAllowedStartupRedirect,
  isAllowedTimeclockNavigation,
  isIpcAllowed,
  resolveSenderRole
} = require('./kiosk-security');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');

let mainWindow;
let adminWindow;
let updateWindow;
let driverWindow;
let timeclockWindow;
let settings;
let fastPrinter;
let pendingUpdateInfo;
let isQuitting = false;
let updateReadyToInstall = false;
let promptedVersion = null;
const UPDATE_CHECK_MS = 30 * 60 * 1000;
// Local hours (the kiosk's clock) when a waiting update installs by itself.
const NIGHT_INSTALL_HOURS = [3, 4];
let appUrl = '';
// The saved URL plus wherever it redirected to when the app started.
const trustedAppUrls = [];
let appLoadInProgress = false;
let appRetryTimer = null;
let adminUnlocked = false;
const passwordAttempts = new AttemptLimiter();
const APP_RETRY_MS = 30000;

// Read once here: setupAutoUpdater() overrides app.isPackaged during development.
const IS_PACKAGED = app.isPackaged;
const WINDOWED_FOR_DEV = !IS_PACKAGED && process.env.KIOSK_WINDOWED === '1';

// Settings every window shares. DevTools exist only in development.
function secureWebPreferences(extra = {}) {
  return {
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    devTools: !IS_PACKAGED,
    ...extra
  };
}

// Keep a window on the pages it is meant for, including anything it opens.
function restrictNavigation(contents, isAllowed, allowRedirect = () => false) {
  contents.on('will-navigate', (event) => {
    if (!isAllowed(event.url)) {
      console.log('Blocked navigation to', event.url);
      event.preventDefault();
    }
  });
  contents.on('will-redirect', (event) => {
    if (!event.isMainFrame || isAllowed(event.url) || allowRedirect(event.url)) return;
    console.log('Blocked redirect to', event.url);
    event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (url === 'about:blank' || isAllowed(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: secureWebPreferences() }
      };
    }
    console.log('Blocked window.open to', url);
    return { action: 'deny' };
  });
  contents.on('did-create-window', (child) => restrictNavigation(child.webContents, isAllowed));
}

const stayOnLocalPage = () => false;

function installAppMenu() {
  // No menu means no reload, zoom or DevTools accelerators. macOS still needs an
  // Edit menu for typing shortcuts; the kiosks themselves run Windows.
  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([{ role: 'editMenu' }]) : null);
}

function roleOfSender(contentsId) {
  const windows = {
    main: mainWindow,
    admin: adminWindow,
    driver: driverWindow,
    update: updateWindow,
    timeclock: timeclockWindow
  };
  for (const [role, win] of Object.entries(windows)) {
    if (win && !win.isDestroyed() && win.webContents.id === contentsId) return role;
  }
  return null;
}

// Every IPC handler goes through here, so a page can only reach what its window may.
function guardedHandle(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    const frame = event.senderFrame;
    const senderRole = resolveSenderRole({
      role: roleOfSender(event.sender.id),
      frameUrl: frame ? frame.url : '',
      isMainFrame: !!frame && !frame.parent,
      appUrl: trustedAppUrls
    });
    if (!isIpcAllowed(channel, senderRole, adminUnlocked)) {
      console.log('Refused IPC', channel, 'from', frame ? frame.url : 'a closed frame');
      throw new Error('Not allowed');
    }
    return handler(event, ...args);
  });
}

function loadApp() {
  clearTimeout(appRetryTimer);
  appLoadInProgress = true;
  mainWindow.loadURL(appUrl).catch(() => {}); // did-fail-load handles failures
}

// A blank window has no way back to the admin panel on a touch-only kiosk, so a page
// that can't load is replaced by one with buttons, and the kiosk keeps retrying.
function showLoadError() {
  mainWindow.loadFile('load-error.html').catch(() => {});
  clearTimeout(appRetryTimer);
  appRetryTimer = setTimeout(loadApp, APP_RETRY_MS);
}

function createWindow() {
  settings = new SettingsManager();
  installAppMenu();
  
  // Version info for testing
  console.log('🚀 Royal Theaters Systems v' + app.getVersion() + ' - Auto-update test version!');
  
  // Set app to launch at startup
  if (IS_PACKAGED) {
    app.setLoginItemSettings({
      openAtLogin: true,
      openAsHidden: false
    });
  }
  
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    kiosk: !WINDOWED_FOR_DEV,
    autoHideMenuBar: true,
    webPreferences: secureWebPreferences({ preload: path.join(__dirname, 'preload.js') })
  });

  appUrl = process.env.APP_URL || settings.get('appUrl');
  trustedAppUrls.push(appUrl);
  restrictNavigation(
    mainWindow.webContents,
    (url) => isAllowedMainNavigation(url, trustedAppUrls),
    (url) => {
      if (!isAllowedStartupRedirect(url, appLoadInProgress)) return false;
      trustedAppUrls.push(url);
      return true;
    }
  );
  mainWindow.webContents.on('did-stop-loading', () => {
    appLoadInProgress = false;
  });
  mainWindow.webContents.on('did-fail-load', (_, errorCode, __, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || String(validatedURL).startsWith('file:')) return;
    console.log('App failed to load:', errorCode, validatedURL);
    showLoadError();
  });
  loadApp();
  
  // Windows-only: show driver setup on first run
  if (process.platform === 'win32') {
    maybeShowDriverSetup();
  }

  fastPrinter = createFastPrinter({ BrowserWindow, webPreferences: secureWebPreferences() });
  if (fastPrinter.supported && settings.get('printMode') !== 'driver') fastPrinter.warmUp();
  
  // Handle window close event
  mainWindow.on('close', (event) => {
    if (!isQuitting && updateReadyToInstall) {
      event.preventDefault();
      gracefulShutdown();
    }
  });
  // The fast printer's hidden window must not keep the app alive on its own.
  mainWindow.on('closed', () => fastPrinter.stop());
  
  registerAdminShortcut();
  setupAutoUpdater();
}

function getDriverInstallerPath() {
  // In packaged app, extraResources are placed under process.resourcesPath
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'drivers', 'AURES Elite Printer Driver 4.64.exe');
  }
  // In dev, use project root file
  return path.join(__dirname, 'AURES Elite Printer Driver 4.64.exe');
}

function maybeShowDriverSetup() {
  try {
    // Only relevant on Windows and only show once
    if (process.platform !== 'win32') return;
    const hasSeen = !!settings.get('hasSeenDriverPrompt');
    if (hasSeen) return;
    showDriverSetupWindow();
  } catch (e) {
    console.log('Driver prompt check failed:', e);
  }
}

function showDriverSetupWindow() {
  if (driverWindow) {
    driverWindow.focus();
    return;
  }

  driverWindow = new BrowserWindow({
    width: 560,
    height: 420,
    modal: true,
    parent: mainWindow,
    autoHideMenuBar: true,
    resizable: false,
    alwaysOnTop: true,
    webPreferences: secureWebPreferences({ preload: path.join(__dirname, 'preload.js') })
  });
  restrictNavigation(driverWindow.webContents, stayOnLocalPage);

  // Mark as seen so this prompt only shows once on first run
  try { settings.set('hasSeenDriverPrompt', true); } catch (e) {}

  driverWindow.loadFile('driver-setup.html');

  driverWindow.on('closed', () => {
    driverWindow = null;
  });
}
 
function setupAutoUpdater() {
  // Lazy-load electron-updater only when running in Electron main context
  if (!autoUpdater) {
    try {
      const { autoUpdater: au } = require('electron-updater');
      autoUpdater = au;
    } catch (e) {
      console.log('Failed to load electron-updater:', e);
      return; // Skip updater in environments where it cannot load
    }
  }
  // Force updates in development for testing
  if (!app.isPackaged) {
    Object.defineProperty(app, 'isPackaged', {
      get() {
        return true;
      }
    });
  }
  
  // Updates download on their own in the background. Once one is ready the kiosk
  // asks "Restart now?"; if staff say Later it installs at the next restart, or by
  // itself overnight. The installer runs silently: no wizard, no questions.
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = process.env.ALLOW_PRERELEASE === 'true';
  autoUpdater.allowDowngrade = false;

  // Set the update server URL
  const UPDATE_PROVIDER = (process.env.UPDATE_PROVIDER || '').toLowerCase();
  const UPDATE_URL = process.env.UPDATE_URL;
  if (UPDATE_PROVIDER === 'generic' && UPDATE_URL) {
    console.log('Using GENERIC update provider:', UPDATE_URL);
    autoUpdater.setFeedURL({ provider: 'generic', url: UPDATE_URL });
  } else {
    autoUpdater.setFeedURL({ provider: 'github', owner: 'carsonmiller31', repo: 'Royal-Theaters-Systems-Kiosk' });
  }

  const checkNow = () => {
    // Once an update is downloaded there is nothing more to fetch until it installs.
    if (updateReadyToInstall) return;
    autoUpdater.checkForUpdates().catch((err) => console.log('Update check failed:', err && err.message));
  };
  setTimeout(checkNow, 3000);
  setInterval(checkNow, UPDATE_CHECK_MS);

  // Kiosks stay on for days. A downloaded update that nobody restarted for goes in
  // overnight, when the theaters are closed.
  setInterval(() => {
    const hour = new Date().getHours();
    if (updateReadyToInstall && !isQuitting && NIGHT_INSTALL_HOURS.includes(hour)) {
      console.log('Installing the downloaded update overnight');
      gracefulShutdown();
    }
  }, 5 * 60 * 1000);

  const tellAdmin = (payload) => {
    if (adminWindow) adminWindow.webContents.send('update-status', payload);
  };

  autoUpdater.on('checking-for-update', () => {
    console.log('Checking for update. Current version:', app.getVersion());
    tellAdmin({ type: 'checking' });
  });

  autoUpdater.on('update-available', (info) => {
    console.log('Update available, downloading in the background:', info.version);
    tellAdmin({ type: 'available', version: info.version });
  });

  autoUpdater.on('update-not-available', (info) => {
    console.log('No update. Current:', app.getVersion(), 'latest:', info ? info.version : 'unknown');
    tellAdmin({ type: 'no-update', current: app.getVersion(), latest: info ? info.version : undefined });
  });

  autoUpdater.on('error', (err) => {
    console.log('Auto-updater error:', err && err.message);
    tellAdmin({
      type: 'error',
      message: (err && err.message) ? err.message : String(err),
      statusCode: err && err.statusCode,
      code: err && err.code
    });
  });

  autoUpdater.on('download-progress', (progressObj) => {
    tellAdmin({ type: 'downloading', percent: Math.round(progressObj.percent) });
  });

  autoUpdater.on('update-downloaded', (info) => {
    console.log('Update downloaded:', info && info.version);
    updateReadyToInstall = true;
    pendingUpdateInfo = info;
    tellAdmin({ type: 'downloaded', version: info && info.version });
    // Ask once per version; Later means "next restart or tonight".
    if (info && promptedVersion !== info.version) {
      promptedVersion = info.version;
      showUpdateWindow();
    }
  });
}

function gracefulShutdown() {
  console.log('Starting graceful shutdown...');
  isQuitting = true;
  
  // Close all child windows first
  if (adminWindow) {
    adminWindow.close();
  }
  if (updateWindow) {
    updateWindow.close();
  }
  
  // Save any pending data (if needed)
  if (settings) {
    settings.save();
  }
  
  // Force quit handler as backup
  const forceQuitTimer = setTimeout(() => {
    console.log('Force quitting application for update...');
    app.exit(0);
  }, 5000);
  
  // Wait a moment for cleanup, then quit and install
  setTimeout(() => {
    clearTimeout(forceQuitTimer);
    console.log('Performing graceful shutdown and installing update...');
    if (autoUpdater && typeof autoUpdater.quitAndInstall === 'function') {
      // Silent install (no wizard), then start the kiosk again.
      autoUpdater.quitAndInstall(true, true);
    } else {
      app.quit();
    }
  }, 500);
}

function forceKillProcess() {
  console.log('Force killing any remaining application processes...');
  const { exec } = require('child_process');
  const appName = 'Royal Theaters Systems';
  
  // Windows
  if (process.platform === 'win32') {
    exec(`taskkill /f /im "${appName}.exe"`, (error) => {
      if (error) console.log('Process kill command completed');
    });
  }
  // macOS
  else if (process.platform === 'darwin') {
    exec(`pkill -f "${appName}"`, (error) => {
      if (error) console.log('Process kill command completed');
    });
  }
  // Linux
  else {
    exec(`pkill -f "${appName}"`, (error) => {
      if (error) console.log('Process kill command completed');
    });
  }
}

function registerAdminShortcut() {
  globalShortcut.register('CommandOrControl+Shift+Alt+A', openAdminWindow);
}

function openAdminWindow() {
  if (adminWindow) {
    adminWindow.focus();
    return;
  }

  adminWindow = new BrowserWindow({
    width: 780,
    height: 700,
    minWidth: 680,
    minHeight: 620,
    modal: true,
    parent: mainWindow,
    autoHideMenuBar: true,
    resizable: true,
    alwaysOnTop: true,
    webPreferences: secureWebPreferences({ preload: path.join(__dirname, 'preload.js') })
  });
  restrictNavigation(adminWindow.webContents, stayOnLocalPage);

  adminWindow.loadFile('admin-panel.html');

  adminWindow.on('closed', () => {
    adminWindow = null;
    adminUnlocked = false;
  });
}

function showUpdateWindow() {
  if (updateWindow) {
    updateWindow.focus();
    return;
  }
  
  updateWindow = new BrowserWindow({
    width: 500,
    height: 400,
    modal: true,
    parent: mainWindow,
    autoHideMenuBar: true,
    resizable: false,
    alwaysOnTop: true,
    webPreferences: secureWebPreferences({ preload: path.join(__dirname, 'preload.js') })
  });
  restrictNavigation(updateWindow.webContents, stayOnLocalPage);

  updateWindow.loadFile('update-notification.html');
  
  updateWindow.on('closed', () => {
    updateWindow = null;
  });
}

app.on('web-contents-created', (_, contents) => {
  contents.on('will-attach-webview', (event) => event.preventDefault());
});

app.whenReady().then(createWindow);

// PRINTING
// Receipts get the same page wrapper on both paths.
function receiptPage(htmlContent) {
  return `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <style>
          * { box-sizing: border-box; }
          body {
            font-family: 'Courier New', monospace;
            font-size: 12px;
            margin: 0;
            padding: 0;
            width: 100%;
          }
          @media print {
            body { margin: 0; padding: 0; }
            @page { margin: 0; }
          }
        </style>
      </head>
      <body>
        ${htmlContent}
      </body>
      </html>
    `;
}

// Fast path: render it ourselves and send raw ESC/POS (fast-print.js).
// Driver path: Chromium's silent print through the Windows driver. Slow (seconds),
// but it is the fallback for anything the fast path can't do.
async function driverPrint(printHTML) {
  // Receipts carry no scripts, so nothing in one gets to run.
  const printWin = new BrowserWindow({
    show: false,
    webPreferences: secureWebPreferences({ javascript: false })
  });
  restrictNavigation(printWin.webContents, stayOnLocalPage);
  try {
    // Load the HTML content
    await printWin.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(printHTML)}`);
    
    // Print to default printer, silent, with receipt-sized margins
    return await new Promise((resolve, reject) => {
      printWin.webContents.print({
        silent: true,
        margins: { marginType: 'none' },
        // 3 1/8" (80mm) paper has only ~72mm of printable width — the printhead
        // doesn't cover the full paper, so the page must be sized to 72mm or the
        // right edge (e.g. the amount column) gets clipped.
        pageSize: { width: 72000, height: 297000 },  // 72mm printable x 297mm in microns
      }, (success, errorType) => {
        printWin.close();
        if (success) {
          console.log('✅ PRINT SUCCESS');
          resolve(true);
        } else {
          console.log('❌ PRINT FAILED:', errorType);
          reject(new Error(errorType || 'Print failed'));
        }
      });
    });
  } catch (error) {
    if (!printWin.isDestroyed()) printWin.close();
    throw error;
  }
}

async function printReceipt(htmlContent, { mode = settings.get('printMode') } = {}) {
  const page = receiptPage(htmlContent);
  if (mode !== 'driver' && fastPrinter && fastPrinter.supported) {
    try {
      await fastPrinter.print(page);
      return true;
    } catch (error) {
      console.log('Fast print failed:', error.message);
      // A job the printer may already have would come out twice through the driver.
      if (mode === 'fast-only' || error.maybePrinted) throw error;
      console.log('Using the printer driver instead');
    }
  }
  return driverPrint(page);
}

guardedHandle('print', async (event, htmlContent) => {
  if (typeof htmlContent !== 'string') throw new Error('Nothing to print');
  return printReceipt(htmlContent);
});

const TEST_RECEIPT = `
  <div style="text-align:center;font-size:18px;font-weight:bold">ROYAL THEATERS</div>
  <div style="text-align:center">Printer test</div>
  <hr style="border:0;border-top:1px dashed #000">
  <div style="display:flex;justify-content:space-between"><span>Large Popcorn</span><span>$9.50</span></div>
  <div style="display:flex;justify-content:space-between"><span>Medium Pop</span><span>$6.25</span></div>
  <hr style="border:0;border-top:1px dashed #000">
  <div style="text-align:center">If this printed fast and reads cleanly,<br>fast printing works on this kiosk.</div>
`;

// Admin "Test print": prints one sample through the chosen path, and says how long it took.
guardedHandle('test-print', async (_, mode) => {
  const chosen = mode === 'driver' ? 'driver' : 'fast-only';
  const started = Date.now();
  try {
    await printReceipt(TEST_RECEIPT, { mode: chosen });
    return { ok: true, ms: Date.now() - started };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
});

// ADMIN HANDLERS
function adminSettingsView() {
  return {
    appUrl: settings.get('appUrl'),
    printMode: settings.get('printMode')
  };
}

guardedHandle('get-admin-state', async () => ({ passwordSet: settings.hasPassword() }));

guardedHandle('validate-password', async (_, password) => {
  const gate = passwordAttempts.check(Date.now());
  if (!gate.allowed) return { valid: false, retryAfterMs: gate.retryAfterMs };
  if (settings.validatePassword(password)) {
    passwordAttempts.success();
    adminUnlocked = true;
    return { valid: true, settings: adminSettingsView() };
  }
  passwordAttempts.failure(Date.now());
  return { valid: false, retryAfterMs: passwordAttempts.check(Date.now()).retryAfterMs };
});

// First use of a kiosk with no saved password: whoever opens the panel sets one.
guardedHandle('set-initial-password', async (_, password) => {
  if (settings.hasPassword()) return { ok: false, error: 'A password is already set.' };
  const result = settings.setPassword(password);
  if (!result.ok) return result;
  adminUnlocked = true;
  return { ok: true, settings: adminSettingsView() };
});

// TIMECLOCK WINDOW
function openTimeclockWindow() {
  if (timeclockWindow && !timeclockWindow.isDestroyed()) {
    timeclockWindow.focus();
    return;
  }

  // Use a separate persistent partition so cookies/session persist across app restarts
  const partitionName = 'persist:timeclock';
  session.fromPartition(partitionName);

  timeclockWindow = new BrowserWindow({
    width: 1100,
    height: 800,
    parent: mainWindow,
    modal: false,
    autoHideMenuBar: true,
    resizable: true,
    alwaysOnTop: true,
    webPreferences: secureWebPreferences({
      preload: path.join(__dirname, 'preload.js'),
      partition: partitionName
    })
  });
  restrictNavigation(timeclockWindow.webContents, isAllowedTimeclockNavigation);

  timeclockWindow.loadURL('https://timeclock.scheduley.net/timeclock');

  timeclockWindow.on('closed', () => {
    timeclockWindow = null;
  });
}

guardedHandle('open-timeclock', async () => {
  openTimeclockWindow();
  return true;
});

guardedHandle('close-timeclock', async () => {
  if (timeclockWindow && !timeclockWindow.isDestroyed()) {
    timeclockWindow.close();
    timeclockWindow = null;
    return true;
  }
  return false;
});

guardedHandle('save-settings', async (_, newSettings) => {
  return settings.updateSettings(newSettings);
});

guardedHandle('close-admin', async () => {
  if (adminWindow) {
    adminWindow.close();
  }
});

// AUTO-UPDATER HANDLERS
guardedHandle('download-update', async () => {
  try {
    await autoUpdater.downloadUpdate();
    return true;
  } catch (error) {
    console.log('Download update error:', error);
    return false;
  }
});

guardedHandle('install-update', async () => {
  if (updateReadyToInstall) {
    gracefulShutdown();
  } else {
    console.log('Update not ready to install');
    return false;
  }
});

guardedHandle('check-for-updates', async () => {
  if (updateReadyToInstall) {
    showUpdateWindow();
    return { ok: true };
  }
  try {
    console.log('🔍 Manual update check requested...');
    console.log('Current app version:', app.getVersion());
    console.log('Repository: carsonmiller31/Royal-Theaters-Systems-Kiosk');
    if (adminWindow) {
      adminWindow.webContents.send('update-status', { type: 'checking' });
    }
    const result = await autoUpdater.checkForUpdates();
    console.log('Update check result:', result);
    return { ok: true };
  } catch (error) {
    console.log('💥 Check for updates error:', error);
    console.log('Error details:', JSON.stringify(error, null, 2));
    return { 
      ok: false, 
      error: {
        message: (error && error.message) ? error.message : String(error),
        statusCode: error && error.statusCode,
        code: error && error.code
      }
    };
  }
});

guardedHandle('get-update-info', async () => {
  return pendingUpdateInfo;
});

guardedHandle('close-update', async () => {
  if (updateWindow) {
    updateWindow.close();
  }
});

// DRIVER SETUP IPC
guardedHandle('get-driver-status', async () => {
  return {
    platform: process.platform,
    hasSeenDriverPrompt: !!settings.get('hasSeenDriverPrompt'),
    driverInstalled: !!settings.get('driverInstalled'),
    installerPathExists: fs.existsSync(getDriverInstallerPath())
  };
});

guardedHandle('mark-driver-installed', async () => {
  settings.set('driverInstalled', true);
  settings.set('hasSeenDriverPrompt', true);
  return {
    hasSeenDriverPrompt: !!settings.get('hasSeenDriverPrompt'),
    driverInstalled: !!settings.get('driverInstalled')
  };
});

guardedHandle('mark-driver-prompt-seen', async () => {
  settings.set('hasSeenDriverPrompt', true);
  return {
    hasSeenDriverPrompt: !!settings.get('hasSeenDriverPrompt'),
    driverInstalled: !!settings.get('driverInstalled')
  };
});

guardedHandle('install-printer-driver', async () => {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Printer driver installer is only available on Windows.' };
  }
  const installerPath = getDriverInstallerPath();
  if (!fs.existsSync(installerPath)) {
    return { ok: false, error: 'Installer not found.' };
  }
  try {
    // Launch the installer (interactive). Detached so it continues if app closes
    const child = execFile(installerPath, [], { detached: true }, (error) => {
      if (error) {
        console.log('Driver installer exited with error:', error);
      } else {
        console.log('Driver installer launched successfully');
      }
    });
    if (child && child.pid) {
      child.unref?.();
    }
    return { ok: true };
  } catch (error) {
    console.log('Failed to launch driver installer:', error);
    return { ok: false, error: String(error && error.message ? error.message : error) };
  }
});

guardedHandle('close-driver-setup', async () => {
  if (driverWindow) {
    driverWindow.close();
  }
});

guardedHandle('open-driver-setup', async () => {
  showDriverSetupWindow();
  return true;
});

guardedHandle('force-kill-app', async () => {
  console.log('Force kill requested via IPC');
  forceKillProcess();
  setTimeout(() => app.exit(0), 1000);
});

// App control handlers
guardedHandle('app-exit', async () => {
  console.log('App exit requested via IPC');
  if (updateReadyToInstall) {
    // If an update is ready, follow the graceful shutdown path to install it
    gracefulShutdown();
  } else {
    isQuitting = true;
    // Attempt graceful quit
    app.quit();
    // Fallback exit in case quit hangs
    setTimeout(() => app.exit(0), 2000);
  }
});

guardedHandle('app-restart', async () => {
  console.log('App restart requested via IPC');
  isQuitting = true;
  app.relaunch();
  app.exit(0);
  return true;
});

guardedHandle('hard-refresh', async () => {
  console.log('Hard refresh requested via IPC');
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      await mainWindow.webContents.session.clearCache();
    } catch (e) {
      // ignore cache clear errors
    }
    mainWindow.webContents.reloadIgnoringCache();
    return true;
  }
  return false;
});

guardedHandle('deep-refresh', async () => {
  console.log('Deep refresh requested via IPC');
  if (mainWindow && !mainWindow.isDestroyed()) {
    const ses = mainWindow.webContents.session;
    try {
      // 1) Clear HTTP cache
      await ses.clearCache();
    } catch {}
    try {
      // 2) Clear storage data including cookies and service worker caches
      await ses.clearStorageData({
        storages: [
          'appcache',
          'serviceworkers',
          'cachestorage',
          'localstorage',
          'indexeddb',
          'filesystem',
          'websql',
          'cookies'
        ]
      });
    } catch (e) {
      console.log('clearStorageData error:', e);
    }
    try {
      // 3) Best-effort unregister service workers in the page
      await mainWindow.webContents.executeJavaScript(
        "(async () => { try { const regs = await navigator.serviceWorker?.getRegistrations?.(); if (regs) { await Promise.all(regs.map(r => r.unregister())); } return true; } catch { return false; } })()",
        true
      );
    } catch {}
    // 4) Reload ignoring cache
    mainWindow.webContents.reloadIgnoringCache();
    return true;
  }
  return false;
});

guardedHandle('retry-app-load', async () => {
  loadApp();
  return true;
});

// Open admin panel from web POS
guardedHandle('open-admin-panel', async () => {
  openAdminWindow();
});

app.on('window-all-closed', () => {
  if (!isQuitting) {
    app.quit();
  }
});

app.on('before-quit', (event) => {
  if (updateReadyToInstall && !isQuitting) {
    event.preventDefault();
    gracefulShutdown();
  }
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (fastPrinter) fastPrinter.stop();
});

// Handle app activation (macOS)
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
