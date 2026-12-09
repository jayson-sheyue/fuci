'use strict';

const { app, BrowserWindow, Menu, Tray, clipboard, dialog, globalShortcut, ipcMain, nativeImage, net, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const { explainGcpError } = require('./errors');
const { lookup, lookupLocal, testConnection, clearAuth, configureLookupCache, flushLookupCache } = require('./gcp');
const { checkForUpdate, applyUpdate } = require('./update');
const { normalizePair } = require('./classify');
const { synthesize } = require('./tts');
const geminiGateway = require('./gemini-gateway');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (IS_WIN) {
  app.commandLine.appendSwitch('no-sandbox');
  app.commandLine.appendSwitch('disable-gpu-sandbox');
}
const { alignSession, beginLogin, configureSession, sessionStatus } = require('./oauth');
const { setFetchImplementation } = require('./http');
const { orbHit } = require('./orb-hit');
const {
  WINDOW_WIDTH,
  ORB_WINDOW,
  DEFAULT_BAR_HEIGHT,
  clampBoundsToWorkArea,
  centerBoundsInWorkArea,
  clampDragOriginToDisplays,
  boundsVisible,
} = require('./window-bounds');
const { normalizeLocale, setLocale, tr } = require('../renderer/i18n');
const { adcExists, effectiveProjectId, engineMode, load, normalizeRoute, normalizeTheme, readGcloudProject, save, validateGeminiKey } = require('./settings');

setFetchImplementation((url, options = {}) => net.fetch(url, {
  method: options.method,
  headers: options.headers,
  body: options.body,
  signal: options.signal,
  redirect: options.redirect,
}));

app.setName(IS_WIN ? 'Fuci' : '浮词');

let windowMode = 'bar';
let lastBarHeight = DEFAULT_BAR_HEIGHT;
let recenterOnWakeUntil = 0;
const SHORTCUTS = [
  { accelerator: 'CommandOrControl+Shift+Space', label: IS_WIN ? 'Ctrl+Shift+Space' : '⌘⇧Space' },
  { accelerator: 'CommandOrControl+Shift+D', label: IS_WIN ? 'Ctrl+Shift+D' : '⌘⇧D' },
];

let win = null;
let tray = null;
let quitting = false;
let shortcutLabel = '';
let lookupJob = null;
let ignoreMouse = false;
let pressingWindow = false;
let draggingWindow = false;
let orbHovering = false;
let updateState = { available: false };
let updateTimer = null;

if (process.env.NODE_ENV === 'test' && process.env.FUCI_TEST_DATA) {
  app.setPath('userData', process.env.FUCI_TEST_DATA);
}
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();

function asset(name) {
  return path.join(__dirname, '../../assets', name);
}

function activeWorkArea() {
  try {
    const cursor = screen.getCursorScreenPoint();
    return screen.getDisplayNearestPoint(cursor).workArea;
  } catch {
    return screen.getPrimaryDisplay().workArea;
  }
}

function maxBoardHeight() {
  const area = activeWorkArea();
  return Math.max(220, Math.min(580, area.height - 180));
}

function defaultOrigin(area = activeWorkArea(), height = DEFAULT_BAR_HEIGHT) {
  return centerBoundsInWorkArea(area, WINDOW_WIDTH, height);
}

function applyWindowBounds(nextBounds, animate = false) {
  if (!win || win.isDestroyed()) return;
  const bounds = win.getBounds();
  if (
    bounds.x === nextBounds.x
    && bounds.y === nextBounds.y
    && bounds.width === nextBounds.width
    && bounds.height === nextBounds.height
  ) return;
  if (IS_WIN) win.setResizable(true);
  win.setBounds(nextBounds, Boolean(animate && !IS_WIN));
  if (IS_WIN) win.setResizable(false);
}

function initialBounds(savedBounds) {
  const area = activeWorkArea();
  if (savedBounds && boundsVisible(savedBounds, screen.getAllDisplays())) {
    const candidate = {
      x: Number(savedBounds.x),
      y: Number(savedBounds.y),
      width: WINDOW_WIDTH,
      height: DEFAULT_BAR_HEIGHT,
    };
    const matched = screen.getDisplayMatching(candidate).workArea;
    return clampBoundsToWorkArea(candidate, matched);
  }
  return defaultOrigin(area, DEFAULT_BAR_HEIGHT);
}

function pinWindowToAllSpaces() {
  if (!win || win.isDestroyed()) return;
  if (IS_MAC) {
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    win.setAlwaysOnTop(true, 'pop-up-menu', 1);
  } else {
    win.setAlwaysOnTop(true, 'pop-up-menu');
  }
}

function createWindow() {
  const settings = load(app.getPath('userData'));
  const origin = initialBounds(settings.bounds);
  win = new BrowserWindow({
    x: origin.x,
    y: origin.y,
    width: origin.width,
    height: origin.height,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: false,
    hasShadow: false,
    show: false,
    backgroundColor: '#00000000',
    roundedCorners: false,
    acceptFirstMouse: true,
    ...(IS_MAC ? { type: 'panel' } : {}),
    ...(IS_WIN ? { icon: asset('icon.png') } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: !IS_WIN,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  if (IS_MAC) pinWindowToAllSpaces();
  if (IS_WIN) win.setMenuBarVisibility(false);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  win.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    win.hide();
  });

  let moveTimer = null;
  win.on('moved', () => {
    clearTimeout(moveTimer);
    moveTimer = setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      const bounds = win.getBounds();
      save(app.getPath('userData'), { bounds: { x: bounds.x, y: bounds.y } });
    }, 250);
  });

  let shownOnce = false;
  const revealInitialWindow = () => {
    if (shownOnce || !win || win.isDestroyed()) return;
    shownOnce = true;
    if (IS_WIN) {
      showWindow();
    } else {
      pinWindowToAllSpaces();
      win.showInactive();
    }
  };
  win.once('ready-to-show', revealInitialWindow);
  win.webContents.once('did-finish-load', revealInitialWindow);

  win.loadFile(path.join(__dirname, '../renderer/index.html'));
}

function showWindow() {
  if (!win || win.isDestroyed()) return;
  ignoreMouse = false;
  pressingWindow = false;
  draggingWindow = false;
  orbHovering = false;
  win.setIgnoreMouseEvents(false);
  pinWindowToAllSpaces();
  const area = activeWorkArea();
  const targetHeight = windowMode === 'orb'
    ? lastBarHeight
    : Math.max(96, win.getBounds().height || lastBarHeight);
  windowMode = 'bar';
  recenterOnWakeUntil = Date.now() + 250;
  applyWindowBounds(centerBoundsInWorkArea(area, WINDOW_WIDTH, targetHeight), false);
  win.show();
  win.focus();
  if (IS_WIN) app.focus({ steal: true });
  win.webContents.send('focus-search');
}

function hideWindow() {
  if (!win || win.isDestroyed()) return;
  pressingWindow = false;
  draggingWindow = false;
  win.hide();
}

function toggleWindow() {
  if (!win || win.isDestroyed()) return;
  if (windowMode !== 'orb' && win.isVisible() && win.isFocused()) hideWindow();
  else showWindow();
}

function registerShortcut() {
  globalShortcut.unregisterAll();
  for (const item of SHORTCUTS) {
    if (globalShortcut.register(item.accelerator, toggleWindow)) {
      shortcutLabel = item.label;
      return;
    }
  }
  shortcutLabel = '';
}

function buildMenu() {
  if (IS_WIN) {
    Menu.setApplicationMenu(null);
    return;
  }
  const template = [
    {
      label: '浮词',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          label: tr('menuSettings'),
          accelerator: 'Command+,',
          click: () => {
            showWindow();
            win.webContents.send('open-settings');
          },
        },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: tr('menuWindow'),
      submenu: [
        { label: shortcutLabel ? tr('menuShowSearch', { shortcut: shortcutLabel }) : tr('menuShow'), click: showWindow },
        { label: tr('menuHide'), click: hideWindow },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function buildTray() {
  const image = IS_WIN
    ? nativeImage.createFromPath(asset('icon.png')).resize({ width: 16, height: 16 })
    : nativeImage.createFromPath(asset('trayTemplate.png'));
  if (!IS_WIN) image.setTemplateImage(true);
  tray = new Tray(image);
  tray.setToolTip('浮词');
  const refresh = () => {
    const settings = load(app.getPath('userData'));
    const projectLabel = engineMode(settings) === 'gemini'
      ? tr('trayKeyMode')
      : tr('trayProject', { project: effectiveProjectId(settings) || tr('trayUnset') });
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: tr('trayShow'), click: showWindow },
      { label: projectLabel, enabled: false },
      { type: 'separator' },
      {
        label: tr('trayLogin'),
        type: 'checkbox',
        checked: settings.openAtLogin,
        click: (item) => {
          const next = save(app.getPath('userData'), { openAtLogin: item.checked });
          applyLogin(next.openAtLogin);
          refresh();
        },
      },
      { type: 'separator' },
      { label: tr('trayQuit'), click: () => app.quit() },
    ]));
  };
  refresh();
  tray.on('click', toggleWindow);
  tray.refreshMenu = refresh;
}

function applyLogin(openAtLogin) {
  app.setLoginItemSettings({ openAtLogin: !!openAtLogin, openAsHidden: false });
}

function refreshLocaleChrome() {
  setLocale(load(app.getPath('userData')).uiLocale);
  if (IS_MAC) {
    app.setAboutPanelOptions({
      applicationName: '浮词',
      applicationVersion: clientVersion(),
      credits: tr('aboutCredits'),
    });
  }
  buildMenu();
  tray?.refreshMenu?.();
}

function currentSettings() {
  const stored = load(app.getPath('userData'));
  const engine = engineMode(stored);
  return {
    ...stored,
    engine,
    route: normalizeRoute(stored.route),
    geminiProvider: geminiGateway.provider(stored.geminiProvider),
    geminiApiKey: String(stored.geminiApiKey || '').trim(),
    projectId: engine === 'gemini' ? '' : effectiveProjectId(stored),
  };
}

function normalizeForm(input) {
  const projectId = String(input?.projectId || '').trim();
  const location = String(input?.location || 'global').trim() || 'global';
  const model = modelId(input?.model, 'gemini-3.8-flash');
  const ttsModel = modelId(input?.ttsModel, 'gemini-3.1-flash-tts-preview');
  const target = input?.target === 'zh-TW' ? 'zh-TW' : 'zh-CN';
  const openAtLogin = !!input?.openAtLogin;
  const panelOpacity = clampPanelOpacity(input?.panelOpacity);
  const theme = normalizeTheme(input?.theme);
  const uiLocale = normalizeLocale(input?.uiLocale);
  let geminiApiKey = '';
  try {
    geminiApiKey = validateGeminiKey(input?.geminiApiKey);
  } catch {
    throw new Error(tr('errBadKeyFormat'));
  }
  if (/\s/.test(projectId)) throw new Error(tr('errProjectSpace'));
  if (!/^[a-z0-9-]{1,40}$/i.test(location)) throw new Error(tr('errLocation'));
  const route = normalizeRoute(input?.route);
  const geminiProvider = geminiGateway.provider(input?.geminiProvider);
  return { projectId, geminiApiKey, geminiProvider, location, model, ttsModel, route, oauthClientId: '', oauthClientSecret: '', target, openAtLogin, panelOpacity, theme, uiLocale };
}

function modelId(value, fallback) {
  const model = String(value || fallback).trim().replace(/^models\//, '') || fallback;
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(model)) throw new Error(tr('errModel'));
  return model;
}

function clampPanelOpacity(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0.88;
  return Math.min(1, Math.max(0.4, Math.round(number * 100) / 100));
}

function clientVersion() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8'));
    if (raw.version) return String(raw.version);
  } catch {
    /* The bundle version still covers a packaged app whose package.json cannot be read. */
  }
  return app.getVersion();
}

function publicSettings(settings) {
  return {
    projectId: settings.projectId || '',
    geminiApiKey: String(settings.geminiApiKey || '').trim(),
    engine: engineMode(settings),
    route: normalizeRoute(settings.route),
    geminiProvider: geminiGateway.provider(settings.geminiProvider),
    location: settings.location || 'global',
    model: settings.model || 'gemini-3.8-flash',
    ttsModel: settings.ttsModel || 'gemini-3.1-flash-tts-preview',
    target: settings.target === 'zh-TW' ? 'zh-TW' : 'zh-CN',
    pair: normalizePair(settings.pair, settings),
    openAtLogin: !!settings.openAtLogin,
    panelOpacity: clampPanelOpacity(settings.panelOpacity),
    theme: normalizeTheme(settings.theme),
    uiLocale: normalizeLocale(settings.uiLocale),
  };
}

function publishUpdate(status) {
  updateState = { available: !!status?.available };
  if (win && !win.isDestroyed()) win.webContents.send('update-status', updateState);
}

async function refreshUpdate() {
  try {
    publishUpdate(await checkForUpdate(app.getAppPath()));
  } catch {
    publishUpdate({ available: false });
  }
}

function registerIpc() {
  ipcMain.handle('bootstrap', () => {
    const stored = load(app.getPath('userData'));
    return {
      settings: publicSettings(stored),
      auth: sessionStatus(),
      gcloudProject: readGcloudProject(),
      adcFound: adcExists(),
      shortcutLabel,
      version: clientVersion(),
      maxBoardHeight: maxBoardHeight(),
      update: updateState,
    };
  });

  ipcMain.handle('update:status', () => updateState);

  ipcMain.handle('update:apply', async () => {
    try {
      await applyUpdate(app.getAppPath());
      setImmediate(() => {
        app.relaunch();
        app.quit();
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error.message || tr('errUpdate') };
    }
  });

  ipcMain.handle('settings:save', (_event, input) => {
    try {
      const next = save(app.getPath('userData'), normalizeForm(input));
      applyLogin(next.openAtLogin);
      alignSession(next);
      clearAuth();
      refreshLocaleChrome();
      return { ok: true, settings: publicSettings(next), auth: sessionStatus() };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  });

  ipcMain.handle('settings:test', async (_event, input) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const next = save(app.getPath('userData'), normalizeForm(input));
      applyLogin(next.openAtLogin);
      alignSession(next);
      clearAuth();
      refreshLocaleChrome();
      const message = await testConnection(currentSettings(), controller.signal);
      return { ok: true, message, settings: publicSettings(next) };
    } catch (error) {
      if (error.name === 'AbortError') {
        return { ok: false, message: tr('errTestTimeout'), detail: '' };
      }
      const explained = explainGcpError(error);
      const prefix = error.phase === 'dictionary' ? tr('errDictPrefix') : '';
      return {
        ok: false,
        message: prefix ? `${prefix}${explained.message}` : explained.message,
        detail: explained.detail,
        needsSetup: explained.needsSetup,
        settings: publicSettings(load(app.getPath('userData'))),
      };
    } finally {
      clearTimeout(timer);
    }
  });

  ipcMain.handle('auth:status', () => sessionStatus());

  ipcMain.handle('auth:connect', async (_event, input) => {
    try {
      const next = save(app.getPath('userData'), normalizeForm(input));
      applyLogin(next.openAtLogin);
      alignSession(next);
      refreshLocaleChrome();
      const auth = await beginLogin(next, {
        onProgress: (payload) => {
          if (win && !win.isDestroyed()) win.webContents.send('auth-progress', payload);
        },
      });
      return { ok: true, auth, settings: publicSettings(next) };
    } catch (error) {
      return { ok: false, message: error.message || tr('errLogin'), auth: sessionStatus() };
    }
  });

  ipcMain.handle('settings:pick-key', async () => {
    if (win && !win.isDestroyed()) {
      ignoreMouse = false;
      win.setIgnoreMouseEvents(false);
    }
    const result = await dialog.showOpenDialog(win, {
      title: tr('pickKey'),
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePaths[0]) return '';
    return result.filePaths[0];
  });

  ipcMain.handle('speak', async (_event, payload) => {
    try {
      const audio = await synthesize(payload?.text, payload?.lang, currentSettings());
      return { ok: true, audio };
    } catch (error) {
      if (error.name === 'AbortError') return { ok: false, message: tr('errPlayCancel') };
      const explained = explainGcpError(error);
      return { ok: false, message: explained.message };
    }
  });

  ipcMain.handle('settings:pair', (_event, pair) => {
    const next = save(app.getPath('userData'), { pair: normalizePair(pair) });
    return { ok: true, settings: publicSettings(next) };
  });

  ipcMain.handle('lookup:local', (_event, payload) => {
    const text = typeof payload?.text === 'string' ? payload.text : '';
    return lookupLocal(text, currentSettings());
  });

  ipcMain.handle('lookup', async (event, payload) => {
    const text = typeof payload?.text === 'string' ? payload.text : '';
    const id = payload?.id;
    if (lookupJob) {
      lookupJob.reason = 'replace';
      lookupJob.controller.abort();
    }
    const controller = new AbortController();
    lookupJob = { id, controller, reason: '' };
    const timer = setTimeout(() => {
      if (lookupJob?.id !== id) return;
      lookupJob.reason = 'timeout';
      lookupJob.controller.abort();
    }, 45000);
    try {
      return await lookup(text, currentSettings(), {
        forceCloud: payload?.forceCloud === true,
        signal: controller.signal,
        onProgress: (result) => {
          if (lookupJob?.id !== id || !win || win.isDestroyed()) return;
          event.sender.send('lookup-progress', { id, result });
        },
      });
    } catch (error) {
      if (error.name === 'AbortError') {
        if (lookupJob?.id === id && lookupJob.reason === 'timeout') {
          return { kind: 'error', message: tr('errLookupTimeout') };
        }
        return { kind: 'aborted' };
      }
      const explained = explainGcpError(error);
      return { kind: 'error', ...explained };
    } finally {
      clearTimeout(timer);
      if (lookupJob?.id === id) lookupJob = null;
    }
  });

  ipcMain.handle('copy', (_event, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });

  function placeWindow(width, height, animate) {
    if (!win || win.isDestroyed()) return;
    const bounds = win.getBounds();
    const display = screen.getDisplayMatching(bounds).workArea;
    const nextBounds = clampBoundsToWorkArea({
      x: bounds.x,
      y: bounds.y,
      width,
      height,
    }, display);
    applyWindowBounds(nextBounds, animate);
  }

  ipcMain.on('window:mode', (_event, mode) => {
    const next = mode === 'orb' ? 'orb' : 'bar';
    if (next === windowMode) return;
    windowMode = next;
    if (next === 'orb') {
      recenterOnWakeUntil = 0;
      placeWindow(ORB_WINDOW, ORB_WINDOW, true);
      if (win && !win.isDestroyed() && win.isFocused()) win.blur();
    } else if (win && !win.isDestroyed() && !win.isFocused()) {
      pinWindowToAllSpaces();
      win.focus();
    }
  });

  ipcMain.on('window:height', (_event, height) => {
    if (windowMode === 'orb') return;
    const requested = Math.round(Number(height) || DEFAULT_BAR_HEIGHT);
    const nextHeight = Math.max(requested, 80);
    lastBarHeight = nextHeight;
    if (!draggingWindow && recenterOnWakeUntil > Date.now()) {
      recenterOnWakeUntil = 0;
      applyWindowBounds(centerBoundsInWorkArea(activeWorkArea(), WINDOW_WIDTH, nextHeight), false);
      return;
    }
    recenterOnWakeUntil = 0;
    placeWindow(WINDOW_WIDTH, nextHeight, false);
  });

  function cursorHitsWidget() {
    if (!win || win.isDestroyed() || !win.isVisible()) {
      orbHovering = false;
      return false;
    }
    const cursor = screen.getCursorScreenPoint();
    const bounds = win.getBounds();
    const x = cursor.x - bounds.x;
    const y = cursor.y - bounds.y;
    if (windowMode === 'orb') {
      orbHovering = orbHit(x, y, bounds.width, bounds.height, orbHovering);
      return orbHovering;
    }
    orbHovering = false;
    const onCapsule = x >= 12 && x <= bounds.width - 12 && y >= 16 && y <= 82;
    const onBoard = bounds.height > 110 && x >= 12 && x <= bounds.width - 12 && y >= 76 && y <= bounds.height - 10;
    return onCapsule || onBoard;
  }

  function syncMousePassthrough() {
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    if (IS_WIN && windowMode !== 'orb') {
      if (ignoreMouse) {
        ignoreMouse = false;
        win.setIgnoreMouseEvents(false);
      }
      return;
    }
    const ignore = (draggingWindow || pressingWindow) ? false : !cursorHitsWidget();
    if (ignore === ignoreMouse) return;
    ignoreMouse = ignore;
    win.setIgnoreMouseEvents(ignore);
  }

  ipcMain.on('window:ignore-mouse', () => {
    syncMousePassthrough();
  });

  ipcMain.on('window:pressing', (_event, active) => {
    pressingWindow = !!active;
    syncMousePassthrough();
  });

  ipcMain.on('window:move-by', (_event, dx, dy) => {
    if (!win || win.isDestroyed()) return;
    recenterOnWakeUntil = 0;
    const bounds = win.getBounds();
    const dxNum = Number(dx);
    const dyNum = Number(dy);
    const next = clampDragOriginToDisplays(
      bounds.x + (Number.isFinite(dxNum) ? dxNum : 0),
      bounds.y + (Number.isFinite(dyNum) ? dyNum : 0),
      bounds.width,
      bounds.height,
      screen.getAllDisplays(),
    );
    win.setPosition(next.x, next.y);
  });

  ipcMain.on('window:dragging', (_event, active) => {
    const wasDragging = draggingWindow;
    draggingWindow = !!active;
    if (draggingWindow) {
      recenterOnWakeUntil = 0;
    } else if (wasDragging && win && !win.isDestroyed()) {
      const bounds = win.getBounds();
      const display = screen.getDisplayMatching(bounds).workArea;
      applyWindowBounds(clampBoundsToWorkArea(bounds, display), false);
    }
    syncMousePassthrough();
  });

  ipcMain.on('window:hide', () => hideWindow());

  ipcMain.on('app:quit', () => app.quit());

  ipcMain.on('app:restart', () => {
    app.relaunch();
    app.quit();
  });

  ipcMain.on('lookup:cancel', () => {
    if (!lookupJob) return;
    lookupJob.reason = 'cancel';
    lookupJob.controller.abort();
  });

  setInterval(() => {
    if (quitting) return;
    syncMousePassthrough();
  }, 32);
}

app.on('second-instance', () => showWindow());
app.on('activate', () => showWindow());
app.on('before-quit', () => {
  quitting = true;
  flushLookupCache();
});
app.on('will-quit', () => globalShortcut.unregisterAll());
if (gotLock) app.whenReady().then(() => {
  if (IS_MAC && app.dock) app.dock.hide();
  refreshLocaleChrome();
  configureSession(app.getPath('userData'));
  configureLookupCache(app.getPath('userData'));
  alignSession(load(app.getPath('userData')));
  createWindow();
  registerShortcut();
  buildMenu();
  buildTray();
  registerIpc();
  refreshUpdate();
  updateTimer = setInterval(() => {
    if (!quitting) refreshUpdate();
  }, 6 * 60 * 60 * 1000);
  if (updateTimer.unref) updateTimer.unref();
  const stored = load(app.getPath('userData'));
  if (stored.openAtLogin) applyLogin(true);
});
