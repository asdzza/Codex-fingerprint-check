import { app, BrowserWindow, dialog, Menu, screen, session, shell } from 'electron';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDashboardServer } from '../src/dashboard.mjs';
import { loadConfig, resolveDataDir } from '../src/config.mjs';
import { createBackendRegistry } from '../src/backends/registry.mjs';
import { FingerprintStore } from '../src/store.mjs';

const smoke = process.argv.includes('--smoke-test');
const temporary = smoke ? await mkdtemp(path.join(os.tmpdir(), 'codex-fingerprint-desktop-')) : null;
if (temporary) {
  const profile = path.join(temporary, 'browser-profile');
  await mkdir(profile, { recursive: true });
  app.setPath('userData', profile);
}
app.setName('Codex Fingerprint');
app.setAppUserModelId('com.asdzza.codex-fingerprint');

let server;
let window;
let quitting = false;
let desktopSession;
let exitInProgress = false;
const token = randomBytes(32).toString('hex');
const env = { ...process.env };

const lock = app.requestSingleInstanceLock();
if (!lock) app.quit();
else {
  app.on('second-instance', () => {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !smoke) app.quit();
  });
  app.on('activate', () => {
    if (!quitting && server && !window) createWindow().catch(fail);
  });
  app.on('before-quit', event => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    Promise.resolve(server?.close()).finally(() => app.quit());
  });
  app.whenReady().then(start).catch(fail);
}

function belongsToApp(url) {
  try { return new URL(url).origin === server.url; }
  catch { return false; }
}

function configureSession() {
  desktopSession = session.fromPartition(smoke ? 'codex-fingerprint-smoke' : 'persist:codex-fingerprint', { cache: false });
  // The credential remains in the main process and is attached only to this
  // instance's loopback origin. It is never included in a URL or localStorage.
  desktopSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !belongsToApp(details.url) });
  });
  desktopSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const requestHeaders = { ...details.requestHeaders };
    for (const name of Object.keys(requestHeaders)) {
      if (name.toLowerCase() === 'x-codex-fp-token') delete requestHeaders[name];
    }
    if (belongsToApp(details.url)) requestHeaders['X-Codex-FP-Token'] = token;
    callback({ requestHeaders });
  });
  const canWriteClipboard = (contents, permission, origin) => permission === 'clipboard-sanitized-write'
    && contents?.id === window?.webContents.id && belongsToApp(origin || contents.getURL());
  desktopSession.setPermissionCheckHandler((contents, permission, origin) => canWriteClipboard(contents, permission, origin));
  desktopSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(canWriteClipboard(contents, permission, details.requestingUrl));
  });
  desktopSession.on('will-download', (event, item, contents) => {
    if (contents?.id !== window?.webContents.id || !belongsToApp(item.getURL()) || item.getMimeType() !== 'application/json') {
      event.preventDefault();
      return;
    }
    const name = path.basename(item.getFilename()).replace(/[^\w.\-]/g, '_');
    if (smoke) item.setSavePath(path.join(temporary, name));
    else item.setSaveDialogOptions({
      title: '导出核验报告',
      defaultPath: path.join(app.getPath('downloads'), name),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    item.once('done', (_event, state) => {
      if (!smoke && state === 'interrupted' && window && !window.isDestroyed()) {
        dialog.showMessageBox(window, { type: 'error', message: '报告未能保存，请重新导出。' });
      }
    });
  });
}

async function createWindow() {
  const area = screen.getPrimaryDisplay().workAreaSize;
  const iconPath = fileURLToPath(new URL('./icons/icon.png', import.meta.url));
  window = new BrowserWindow({
    title: 'Codex Fingerprint',
    width: Math.min(1400, area.width),
    height: Math.min(920, area.height),
    minWidth: Math.min(720, area.width),
    minHeight: Math.min(540, area.height),
    show: false,
    backgroundColor: '#f6f8fc',
    autoHideMenuBar: process.platform !== 'darwin',
    icon: iconPath,
    webPreferences: {
      session: desktopSession,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
      spellcheck: false,
    },
  });
  const contents = window.webContents;
  contents.setWindowOpenHandler(({ url }) => {
    if (url === 'https://developers.openai.com/codex/cli/') {
      shell.openExternal(url).catch(() => dialog.showErrorBox('无法打开系统浏览器', url));
    }
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (!belongsToApp(url)) event.preventDefault();
  });
  contents.on('will-frame-navigate', event => {
    if (!event.isMainFrame || !belongsToApp(event.url)) event.preventDefault();
  });
  contents.on('will-redirect', (event, url) => {
    if (!belongsToApp(url)) event.preventDefault();
  });
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('render-process-gone', (_event, details) => {
    if (!quitting) fail(new Error('客户端页面进程已退出 (' + details.reason + ')。请重新打开应用。'));
  });
  window.once('closed', () => { window = null; });
  await window.loadURL(server.url);
  window.show();
  return window;
}

function configureMenu() {
  const items = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : [{ label: '文件', submenu: [{ role: 'quit' }] }]),
    { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: '显示', submenu: [{ role: 'reload' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(items));
}

async function start() {
  if (!lock) return;
  const dataDir = smoke ? path.join(temporary, 'fingerprint-data') : resolveDataDir(null, env);
  const config = await loadConfig(dataDir);
  if (smoke) {
    config.codexPath = path.join(temporary, 'absent-codex');
    config.codexHome = path.join(temporary, 'empty-codex-home');
    env.CODEX_HOME = config.codexHome;
    delete env.CODEX_FP_CODEX_PATH;
    delete env.CODEX_PATH;
    config.backends = { dubias: { enabled: false }, modeltrace: { enabled: false }, localBaseline: { enabled: true }, remoteHttp: { enabled: false } };
  }
  if (!env.CODEX_HOME && config.codexHome) env.CODEX_HOME = config.codexHome;
  server = await startDashboardServer({ config, registry: createBackendRegistry(config), store: new FingerprintStore(dataDir), port: 0, host: '127.0.0.1', env, accessToken: token });
  configureSession();
  configureMenu();
  const win = await createWindow();
  if (smoke) {
    const { runDesktopSmoke } = await import('./smoke.mjs');
    const result = await runDesktopSmoke({ window: win, session: desktopSession, url: server.url, directory: temporary });
    const report = JSON.stringify({ platform: process.platform, arch: process.arch, ...result });
    console.log('DESKTOP_SMOKE_OK ' + report);
    // A packaged Windows GUI process may not be connected to stdout.
    if (env.CODEX_FP_SMOKE_RESULT) await writeFile(env.CODEX_FP_SMOKE_RESULT, report, { flag: 'wx' });
    await finishSmoke(0);
  }
}

async function finishSmoke(code) {
  if (exitInProgress) return;
  exitInProgress = true;
  quitting = true;
  window?.destroy();
  await server?.close().catch(() => {});
  await rm(temporary, { recursive: true, force: true }).catch(() => {});
  app.exit(code);
}

function fail(error) {
  console.error('Codex Fingerprint desktop startup failed:', error?.stack || error);
  if (smoke) finishSmoke(1).catch(() => app.exit(1));
  else {
    dialog.showErrorBox('Codex Fingerprint 启动失败', String(error?.message || error));
    quitting = true;
    Promise.resolve(server?.close()).finally(() => app.exit(1));
  }
}

if (smoke) setTimeout(() => fail(new Error('Desktop smoke test exceeded 45 seconds')), 45000).unref();
