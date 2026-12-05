import {CodexRuntime} from './codex-runtime.js';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, powerMonitor, protocol, session, shell, WebContentsView } from 'electron';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { localSecrets } from './local-secrets.js';
import { dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { browserControl } from './browser-tool.js';
import { lockProfile } from './profile-lock.js';
import { createService } from './service.js';
import { readPreviewAsset } from './tools.js';
import { mimeTypes, playPage } from './play-page.js';

if (process.platform === 'darwin') {
  // Chromium has separate synchronous and asynchronous macOS credential providers.
  app.commandLine.appendSwitch('use-mock-keychain');
  const disabled = app.commandLine.getSwitchValue('disable-features');
  app.commandLine.appendSwitch('disable-features', [disabled, 'UseKeychainKeyProvider'].filter(Boolean).join(','));
}
app.setName('Super Agent');
protocol.registerSchemesAsPrivileged([{
  scheme: 'superagent-preview',
  privileges: { standard: true, secure: true, supportFetchAPI: true, allowServiceWorkers: false },
}]);
const here = dirname(fileURLToPath(import.meta.url));
const page = join(here, '..', 'public', 'index.html');
let window;
let service;
let profileLock;
let companion;
async function toggleCompanion() {
  if (companion) { companion.close(); return; }
  const bounds = window.getBounds();
  companion = new BrowserWindow({
    x: bounds.x + bounds.width - 195, y: bounds.y + bounds.height - 96,
    width: 162, height: 50, frame: false, alwaysOnTop: true, resizable: false,
    show: false, skipTaskbar: true, title: '智能伙伴',
    webPreferences: { preload: join(here, 'companion-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const panel = companion;
  panel.on('closed', () => { companion = null; });
  panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  panel.webContents.on('will-navigate', event => event.preventDefault());
  await panel.loadFile(join(here, '..', 'public', 'companion.html'));
  if (!panel.isDestroyed()) panel.showInactive();
}
const previewTabs = new Map();
let visiblePreview;
const previewRoots = new Map();
let previewBounds = { x: 0, y: 0, width: 0, height: 0, visible: false };



function validUiRequest(event) {
  return event.sender === window?.webContents && event.senderFrame === window?.webContents.mainFrame &&
    event.senderFrame.url === pathToFileURL(page).href;
}

function requireUiRequest(event) {
  if (!validUiRequest(event)) throw new Error('请求来源无效');
}

function safePreviewUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ||
      (url.protocol === 'superagent-preview:' && previewRoots.has(url.hostname));
  } catch { return false; }
}

function previewState(tab, error = '') {
  if (!window || !previewTabs.has(tab.id)) return;
  const contents = tab.view.webContents;
  let address = tab.address, relativePath = '';
  try {
    const url = new URL(contents.getURL());
    if (url.protocol === 'http:' || url.protocol === 'https:') address = url.href;
    if (url.protocol === 'superagent-preview:') address = relativePath = decodeURIComponent(url.pathname.slice(1));
  } catch {}
  window.webContents.send('agent:event', {
    method: 'preview/state',
    params: { id: tab.id, address, relative: relativePath, projectId: tab.projectId,
      canGoBack: contents.navigationHistory.canGoBack(), canGoForward: contents.navigationHistory.canGoForward(), error },
  });
}

function applyPreviewBounds() {
  const view = previewTabs.get(visiblePreview)?.view;
  if (!view || !window || window.isDestroyed()) return;
  const [contentWidth, contentHeight] = window.getContentSize();
  const x = Math.max(0, Math.min(contentWidth, Math.round(previewBounds.x)));
  const y = Math.max(0, Math.min(contentHeight, Math.round(previewBounds.y)));
  const width = Math.max(0, Math.min(contentWidth - x, Math.round(previewBounds.width)));
  const height = Math.max(0, Math.min(contentHeight - y, Math.round(previewBounds.height)));
  view.setBounds({ x, y, width, height });
  view.setVisible(previewBounds.visible && width > 0 && height > 0);
}

function installPreviewTab(id, projectId, address) {
  const view = new WebContentsView({ webPreferences: {
    session: previewSessionFor(projectId), contextIsolation: true, sandbox: true, nodeIntegration: false,
    webSecurity: true, allowRunningInsecureContent: false,
  } });
  const tab = { id, view, projectId, address };
  previewTabs.set(id, tab);
  window.contentView.addChildView(view);
  view.setBounds({x:0,y:0,width:1000,height:700});
  view.setVisible(false);
  const contents = view.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => { if (!safePreviewUrl(event.url)) event.preventDefault(); });
  contents.on('will-redirect', event => { if (!safePreviewUrl(event.url)) event.preventDefault(); });
  contents.on('will-frame-navigate', event => {
    try {
      const url = new URL(event.url);
      if (['file:', 'javascript:', 'electron:'].includes(url.protocol) ||
          (url.protocol === 'superagent-preview:' && url.hostname !== tab.token)) event.preventDefault();
    } catch { event.preventDefault(); }
  });
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('did-navigate', () => previewState(tab));
  contents.on('did-navigate-in-page', (_event, _url, isMainFrame) => { if (isMainFrame) previewState(tab); });
  contents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) previewState(tab, description || '页面加载失败');
  });
  applyPreviewBounds();
  return tab;
}

async function navigatePreview(id, projectId, address) {
  if (typeof id !== 'string' || id.length > 100 || typeof address !== 'string' || !address.trim() || address.length > 4000) throw new Error('地址无效');
  const tab = previewTabs.get(id) ?? installPreviewTab(id, projectId, address);
  if (projectId !== tab.projectId) throw new Error('此标签属于其他项目');
  let url = address.trim();
  if (!/^https?:\/\//i.test(url)) {
    const file = await service.request('project/preview', { id: projectId, path: url });
    if (!previewTabs.has(id)) return;
    tab.token ??= randomUUID();
    previewRoots.set(tab.token, { cwd: file.cwd, projectId });
    url = 'superagent-preview://' + tab.token + '/' + file.relative.split('/').map(encodeURIComponent).join('/');
  }
  await tab.view.webContents.loadURL(url);
  previewState(tab);
}

const initializedSessions = new WeakSet();
function previewSessionFor(projectId) {
  const previewSession = session.fromPartition('super-agent-preview-' + projectId);
  if (initializedSessions.has(previewSession)) return previewSession;
  initializedSessions.add(previewSession);
  previewSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  previewSession.setPermissionCheckHandler(() => false);
  previewSession.on('will-download', (_event, download) => download.cancel());
  previewSession.protocol.handle('superagent-preview', async request => {
    const url = new URL(request.url);
    const root = previewRoots.get(url.hostname);
    const cwd = root?.projectId === projectId && root.cwd;
    const headers = { 'content-type': mimeTypes[extname(url.pathname).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
    if (!cwd || !['GET', 'HEAD'].includes(request.method)) return new Response('Not found', { status: 404 });
    try {
      const path = decodeURIComponent(url.pathname.slice(1));
      const content = await readPreviewAsset(cwd, path);
      return new Response(request.method === 'HEAD' ? null : content, { headers });
    } catch {
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
    }
  });
  return previewSession;
}

function closePreviewTab(id) {
  const tab = previewTabs.get(id);
  if (!tab) return;
  previewTabs.delete(id);
  previewRoots.delete(tab.token);
  if (visiblePreview === id) visiblePreview = null;
  if (window && !window.isDestroyed()) window.contentView.removeChildView(tab.view);
  if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
}

function closePreview() {
  for (const id of previewTabs.keys()) closePreviewTab(id);
}

function createWindow() {
  if (window) {
    window.focus();
    return;
  }
  window = new BrowserWindow({
    width: 1440, height: 925, minWidth: 860, minHeight: 620,
    titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 20, y: 20 },
    backgroundColor: '#f8f9fc', title: 'Super Agent',
    webPreferences: {
      preload: join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false,
      devTools: !app.isPackaged,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.webContents.session.setPermissionCheckHandler(() => false);
  window.webContents.on('render-process-gone',()=>service?.closeChatWindows());
  window.on('closed', () => {
    companion?.close();
    service?.closeChatWindows();
    service?.closeTerminals();
    window = null;
    closePreview();
  });
  void window.loadFile(page);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', createWindow);
  app.whenReady().then(() => {
    profileLock = lockProfile(app.getPath('userData'));
    service = createService({
      directory: app.getPath('userData'), codexRuntime:new CodexRuntime(join(app.getPath('userData'),'codex-runtime')), playPage,
      controlBrowser:browserControl({tabs:previewTabs,navigate:navigatePreview,close:closePreviewTab,
        present:params=>window?.webContents.send('agent:event',{method:'preview/agentTab',params})}),
      workspacePath: join(app.getPath('home'), 'Super Agent 工作区'),
      emit: (method, params) => window?.webContents.send('agent:event', { method, params }),
      chooseFolder: async () => {
        const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'], title: '打开项目文件夹' });
        return result.filePaths[0];
      },
      choosePlugin: async () => {
        const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'], title: '选择插件文件夹' });
        return result.filePaths[0];
      },
      revealFolder: async cwd => {
        const error = await shell.openPath(cwd);
        if (error) throw new Error(error);
      },
      ...localSecrets(app.getPath('userData')), copyText: value => clipboard.writeText(value),
    });
    powerMonitor.on('resume', service.resume);
    ipcMain.on('companion:action', (event, action) => {
      if (event.sender !== companion?.webContents || event.senderFrame !== event.sender.mainFrame) return;
      if (action === 'hide') companion.close();
      if (action === 'chat') {
        if (window.isMinimized()) window.restore();
        window.show(); window.focus();
        window.webContents.send('agent:event', { method: 'ui/focus' });
      }
    });
    ipcMain.handle('agent:request', async (event, method, params) => {
      requireUiRequest(event);
      if (method === 'companion/toggle') return toggleCompanion();
      if (method === 'feedback/export') {
        if (!params || typeof params.text !== 'string' || !params.text.trim() || params.text.length > 8000) throw new Error('请输入反馈内容');
        const result = await dialog.showSaveDialog(window, { title: '导出聊天反馈', defaultPath: 'Super Agent 反馈.txt' });
        if (result.canceled) return false;
        await writeFile(result.filePath, ['Super Agent ' + app.getVersion(), '聊天 ID ' + (params.id || '草稿'), '', params.text].join('\n'), { mode: 0o600 });
        return true;
      }
      return service.request(method, params);
    });
    ipcMain.handle('file:pick', async (event, projectId) => {
      requireUiRequest(event);
      const { cwd } = await service.request('project/previewRoot', { id: projectId });
      const result = await dialog.showOpenDialog(window, { title: '打开项目文件', defaultPath: cwd, properties: ['openFile'] });
      return result.canceled ? null : result.filePaths[0];
    });
    ipcMain.handle('file:action', async (event, id, relativePath, action) => {
      requireUiRequest(event);
      const { path } = await service.request('file/read', { id, path: relativePath });
      if (action === 'reveal') return shell.showItemInFolder(path);
      if (action === 'copy') return clipboard.writeText(path);
      const editors = { vscode: 'com.microsoft.VSCode', textedit: 'com.apple.TextEdit' };
      if (!Object.hasOwn(editors, action)) throw new Error('未知的文件操作');
      await promisify(execFile)('/usr/bin/open', ['-b', editors[action], path]).catch(() => {
        throw new Error('无法打开编辑器，请从下拉菜单选择其他编辑器');
      });
    });
    ipcMain.handle('preview:pick', async (event, projectId) => {
      requireUiRequest(event);
      const root = await service.request('project/previewRoot', { id: projectId });
      const result = await dialog.showOpenDialog(window, {
        title: '预览 HTML 文件', defaultPath: root.cwd, properties: ['openFile'],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      return relative(root.cwd, result.filePaths[0]).split(sep).join('/');
    });
    ipcMain.handle('preview:navigate', (event, id, projectId, address) => {
      requireUiRequest(event);
      return navigatePreview(id, projectId, address);
    });
    ipcMain.handle('preview:close', (event, id) => {
      requireUiRequest(event);
      closePreviewTab(id);
    });
    for (const action of ['back', 'forward', 'reload']) {
      ipcMain.handle('preview:' + action, (event, id) => {
        requireUiRequest(event);
        const contents = previewTabs.get(id)?.view.webContents;
        if (!contents) return;
        if (action === 'back' && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
        if (action === 'forward' && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
        if (action === 'reload') contents.reload();
      });
    }
    ipcMain.on('preview:bounds', (event, bounds) => {
      if (!validUiRequest(event) || !bounds || typeof bounds !== 'object') return;
      if (visiblePreview !== bounds.id) previewTabs.get(visiblePreview)?.view.setVisible(false);
      visiblePreview = bounds.id;
      previewBounds = {
        x: Number.isFinite(bounds.x) ? bounds.x : 0,
        y: Number.isFinite(bounds.y) ? bounds.y : 0,
        width: Number.isFinite(bounds.width) ? bounds.width : 0,
        height: Number.isFinite(bounds.height) ? bounds.height : 0,
        visible: bounds.visible === true,
      };
      applyPreviewBounds();
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' },
      { label: '文件', submenu: [
        { label: '新会话', accelerator: 'CommandOrControl+N', click: () => window?.webContents.send('agent:event', { method: 'ui/new' }) },
        { label: '打开文件夹…', accelerator: 'CommandOrControl+O', click: () => window?.webContents.send('agent:event', { method: 'ui/open' }) },
        { role: 'close' },
      ] },
      { role: 'editMenu' }, { role: 'windowMenu' },
    ]));
    createWindow();
    app.on('activate', createWindow);
  }).catch(error => {
    dialog.showErrorBox('Super Agent 无法启动', error.message);
    app.exit(1);
  });
  app.on('will-quit', () => profileLock?.close());
  app.on('before-quit', () => { closePreview(); service?.stop(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
