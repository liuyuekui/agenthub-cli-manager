'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, clipboard } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const store = require('./src/store');
const { SessionManager } = require('./src/sessions');
const { buildCommand, detectTools, resolveTools } = require('./src/commands');
const history = require('./src/history');
const migrate = require('./src/migrate');
const quota = require('./src/quota');
const usage = require('./src/usage');
const suppliers2 = require('./src/suppliers');
const { RemoteServer } = require('./src/remote');
const notify = require('./src/notify');

/** @type {BrowserWindow|null} */
let win = null;
/** @type {SessionManager|null} */
let manager = null;

// 单实例：重复启动只聚焦已有窗口
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/** 显示窗口：不管它是以什么状态启动的，都恢复成正常可见并居中 */
function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 950,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    backgroundColor: '#0b0d12',
    title: 'AgentHub',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0b0d12', symbolColor: '#8b93a7', height: 40 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // 窗口 / 任务栏图标（闭环控制标记）
  const iconPng = path.join(__dirname, 'build', 'icon.png');
  if (fs.existsSync(iconPng)) {
    try { win.setIcon(iconPng); } catch { /* 忽略 */ }
  }

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // 渲染进程的报错也落到日志里，方便排查（Electron 45 起事件参数变成一个对象）
  win.webContents.on('console-message', (...args) => {
    const e = args[0] || {};
    const level = typeof e.level === 'number' ? e.level : args[1];
    const message = e.message ?? args[2] ?? '';
    const line = e.lineNumber ?? args[3] ?? '';
    if (level === 0 && !String(message).startsWith('[agenthub]')) return;   // 0 = verbose
    console.log(`[renderer] ${message}${line ? ` (:${line})` : ''}`);
  });
  win.once('ready-to-show', () => {
    console.log('[agenthub] ready-to-show, minimized =', win.isMinimized());
    showWindow();
  });
  // 兜底：从某些宿主（最小化的控制台、被继承的启动显示状态）启动时，
  // 窗口可能以「最小化」出现（坐标跑到 -32000），这里强制恢复。
  setTimeout(() => {
    if (win && !win.isDestroyed() && win.isMinimized()) {
      console.log('[agenthub] window started minimized, restoring');
      win.restore();
      win.center();
      win.show();
      win.focus();
    }
  }, 1200);

  // 外部链接交给系统浏览器
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('closed', () => { win = null; });
}

app.whenReady().then(async () => {
  nativeTheme.themeSource = 'dark';
  store.init(app.getPath('userData'));
  await resolveTools();
  manager = new SessionManager((event) => {
    send('session:event', event);
    onManagerEvent(event);
  }, { saveFile: path.join(app.getPath('userData'), 'sessions.json') });
  startRemote();
  createWindow();

  // 再次启动时聚焦已有窗口，而不是开第二个实例
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.center();
    win.show();
    win.focus();
  });

  // 开发用：AGENTHUB_AUTOSTART="目录|工具" 启动时自动开一个会话
  if (process.env.AGENTHUB_AUTOSTART) {
    const [dir, tool = 'cmd'] = process.env.AGENTHUB_AUTOSTART.split('|');
    setTimeout(() => {
      try {
        manager.start({ cwd: dir || process.cwd(), tool, cols: 100, rows: 30 });
      } catch (err) {
        console.error('[agenthub] autostart failed', err);
      }
    }, 1200);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

/* ------------------------------------------------------------------ */
/* 手机联动                                                            */
/* ------------------------------------------------------------------ */

let remote = null;

/** 启动本机的 HTTP 服务（手机控制台 + 命令入口 + hook 接收） */
function startRemote() {
  const cfg = store.getSettings().mobile || {};
  // 控制台服务和推送是两回事：服务默认开着，推送默认关
  if (cfg.service === false) return;
  try {
    remote = new RemoteServer({
      port: cfg.port,
      host: cfg.host,
      manager,
      store,
      // 推送失败时在界面上说一声（成功就不打扰）
      onPushResult: ({ what, res }) => {
        if (!res || res.ok) return;
        send('push:result', {
          ok: false,
          msg: `${what}：推送失败（${(res && (res.error || res.text)) || '未知原因'}）`,
        });
      },
    });
    remote.start();
  } catch (err) {
    console.error('[agenthub] 手机联动服务启动失败', err);
  }
}

/** 会话事件 → 手机推送 / 控制台广播 */
function onManagerEvent(event) {
  if (!remote) return;
  if (event.type === 'data') {
    remote.broadcast('data', { id: event.id, data: event.data });
    return;
  }
  if (event.type === 'exit') {
    const cfg = store.getSettings().mobile || {};
    const s = manager.get(event.id);
    // 任务级：整个会话跑完（进程退出）才推；而且只有开了推送的会话才推
    const taskLevel = (cfg.granularity || 'task') !== 'turn';
    const allow = store.pushEnabledFor(event.id);
    if (cfg.notifyExit && allow && taskLevel) {
      remote.pushToPhone({
        title: '任务完成',
        body: `${s ? s.name : ''}（${s ? s.model || s.tool : ''}）整个任务已结束`,
        group: 'AgentHub',
      });
    }
    remote.broadcast('exit', { id: event.id });
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// 开发模式才开远程调试端口（打包后被排除，见 build.files）
if (!app.isPackaged) {
  app.commandLine.appendSwitch('remote-debugging-port', '9222');
}

/* ------------------------------------------------------------------ */
/* IPC                                                                 */
/* ------------------------------------------------------------------ */

ipcMain.handle('app:info', async () => ({
  version: app.getVersion(),
  electron: process.versions.electron,
  node: process.versions.node,
  platform: process.platform,
  home: os.homedir(),
  tools: await detectTools(),
}));

ipcMain.handle('sessions:list', () => manager.list());

/* 剪贴板：xterm 里 Ctrl+V 会被当成 ^V 发给 CLI，所以粘贴/复制走主进程 */
ipcMain.handle('clipboard:read', () => clipboard.readText());
ipcMain.handle('clipboard:write', (_e, text) => { clipboard.writeText(String(text || '')); return true; });
ipcMain.handle('sessions:snapshot', (_e, id) => manager.snapshot(id));
/* 原地恢复已退出的会话：同一个 id、保留历史、进程接回上次的对话 */
ipcMain.handle('sessions:resume', (_e, { id, supplierId, model }) => manager.resume(id, { supplierId, model }));
ipcMain.handle('sessions:start', (_e, payload) => manager.start(payload));
ipcMain.handle('sessions:stop', (_e, id) => manager.stop(id));
ipcMain.handle('sessions:remove', (_e, id) => manager.remove(id));
ipcMain.handle('sessions:write', (_e, { id, data }) => manager.write(id, data));
ipcMain.handle('sessions:resize', (_e, { id, cols, rows }) => manager.resize(id, cols, rows));
ipcMain.handle('sessions:note', (_e, { id, note, cwd }) => {
  const text = store.setNote(id, note, cwd);
  manager.notifyNote(id);   // 让左侧列表立刻刷新备注
  return text;
});
ipcMain.handle('sessions:setModel', (_e, { id, supplierId, model }) =>
  manager.setModel(id, { supplierId, model }));
ipcMain.handle('sessions:openConsole', (_e, url) => {
  if (/^https?:\/\//.test(url || '')) shell.openExternal(url);
  return true;
});

ipcMain.handle('sessions:history', async (_e, { cwd, tool, cliSessionId }) => {
  try {
    return await history.readConversation({ cwd, tool, cliSessionId, limit: 60 });
  } catch (err) {
    return { messages: [], error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle('sessions:openExternal', async (_e, session) => {
  const spec = buildCommand(session);
  // Windows Terminal：wt.exe new-tab -d <dir> <exe> <args...>
  const wt = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wt.exe');
  if (!fs.existsSync(wt)) {
    await shell.openPath(session.cwd);
    return { ok: false, reason: '未找到 Windows Terminal（wt.exe），已改为在资源管理器中打开目录' };
  }
  const { spawn } = require('node:child_process');
  const child = spawn(wt, ['new-tab', '-d', session.cwd, spec.file, ...spec.args], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
  return { ok: true };
});

ipcMain.handle('dialog:pickDir', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: '选择工作目录',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  return res.filePaths[0];
});

ipcMain.handle('shell:openPath', async (_e, p) => {
  if (!p) return false;
  const err = await shell.openPath(p);
  return !err;
});

ipcMain.handle('shell:showItem', (_e, p) => {
  if (p) shell.showItemInFolder(p);
});

ipcMain.handle('settings:get', () => store.getSettings());
ipcMain.handle('settings:save', (_e, patch) => {
  const saved = store.saveSettings(patch);
  // 手机联动的开关/端口变了就重启服务
  if (remote) { remote.stop(); remote = null; }
  startRemote();
  return saved;
});

ipcMain.handle('providers:list', () => store.listSuppliers());
ipcMain.handle('providers:active', () => store.getActiveSupplier());
ipcMain.handle('providers:setActive', (_e, id) => store.setActiveSupplier(id));
ipcMain.handle('templates:list', () => store.listTemplates());

/* 固定启动项：点图标直接起会话 */
ipcMain.handle('pins:list', () => store.listPinned());
ipcMain.handle('pins:add', (_e, spec) => store.addPinned(spec || {}));

/* 单个会话的推送开关（默认关） */
ipcMain.handle('push:set', (_e, { sessionId, on }) => {
  const enabled = store.setSessionPush(sessionId, !!on);
  const s = manager.list().find((x) => x.id === sessionId);
  if (s) manager.onEvent({ type: 'update', session: s });
  return enabled;
});
ipcMain.handle('push:list', () => store.listSessionPush());
/* 测试推送（设置里的「测试推送」按钮） */
ipcMain.handle('notify:test', async (_e, payload) => {
  const cfg = store.getSettings().mobile || {};
  const res = await notify.push(cfg, {
    title: 'AgentHub 测试推送',
    body: '推送通道正常 ✓  （这是测试消息）',
    group: 'AgentHub',
    level: 'active',
    url: (cfg.publicUrl || `http://${cfg.host || '127.0.0.1'}:${cfg.port || 8777}/`),
    ...(payload || {}),
  });
  return res;
});

ipcMain.handle('pins:remove', (_e, id) => store.removePinned(id));

/* 多家 API 供应商 */
ipcMain.handle('suppliers:list', () => store.listSuppliers());
ipcMain.handle('suppliers:active', () => store.getActiveSupplier());
ipcMain.handle('suppliers:setActive', (_e, id) => store.setActiveSupplier(id));
ipcMain.handle('suppliers:upsert', (_e, s) => store.upsertSupplier(s));
ipcMain.handle('suppliers:remove', (_e, id) => store.removeSupplier(id));

/* 套餐余量 */
ipcMain.handle('quota:fetch', async (_e, supplierId) => {
  const sup = store.getSupplier(supplierId) || store.getActiveSupplier();
  if (!sup) return { ok: false, error: '还没有配置供应商' };
  const cfg = (sup.companyConfigs || []).find((c) => c.tool === 'claude-code' || c.tool === 'claude');
  return quota.fetchQuota({ token: sup.token, baseUrl: (cfg && cfg.baseUrl) || sup.baseUrl || '' });
});

/* API Token 用量 */
ipcMain.handle('usage:scan', (_e, days) => {
  const res = usage.scanUsage({ days: days || 30 });
  // 把扫描结果并进持久化账本（按模型 / 按天）
  for (const e of res.entries.slice(-5000)) {
    store.recordUsage({
      model: e.model,
      supplierId: '',
      at: e.at,
      input: e.input,
      output: e.output,
      cacheRead: e.cacheRead,
      cacheWrite: e.cacheWrite,
      day: e.day,
    });
  }
  return { ...res, ledger: store.getUsage() };
});
ipcMain.handle('usage:get', () => store.getUsage());
ipcMain.handle('usage:reset', () => store.resetUsage());

/* cmd manager 数据迁移 */
ipcMain.handle('migrate:scan', (_e, root) => migrate.scan(root));

/** 单独导入「模型供应商」工作簿（llm_supplier.xlsx） */
ipcMain.handle('migrate:suppliers', (_e, file) => {
  const target = file || suppliers2.findWorkbook(migrate.detectCmdManagerDir());
  if (!target) return { ok: false, error: '没找到 llm_supplier.xlsx' };
  const wb = suppliers2.readWorkbook(target);
  if (!wb.ok) return wb;
  const res = store.applyImport({ suppliers: wb.suppliers, agents: wb.agents, schedules: wb.schedules });
  console.log('[agenthub] suppliers import ->', JSON.stringify(res));
  return { ok: true, source: target, suppliers: wb.suppliers.length, agents: wb.agents.length, schedules: wb.schedules.length, res };
});
ipcMain.handle('migrate:apply', (_e, payload) => {
  const res = store.applyImport(payload || {});
  console.log('[agenthub] migrate:apply ->', JSON.stringify(res));
  return res;
});

ipcMain.handle('projects:list', () => store.listProjects());
ipcMain.handle('projects:add', (_e, dir) => store.addProject(dir));
ipcMain.handle('projects:remove', (_e, dir) => store.removeProject(dir));
