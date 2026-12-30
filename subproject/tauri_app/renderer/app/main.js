import { $, $$, h, toast, fmtClock, shortPath } from './util.js';
import { fmtNum } from './format.js';
import { TerminalManager } from './terminal.js';
import { renderTimeline } from './timeline.js';
import { renderOverview, renderChat, renderWelcome, renderSuppliers, renderUsage, renderQuota } from './panels.js';
import { showNewSession, showSettings, showSupplierDialog, confirmDlg, promptDlg, showShortcuts, pickSubagent, showSubagentChat, showSchedules } from './dialog.js';
import { icon } from './icons.js';
import { syncList, resetList, countUp, flip } from './dom.js';
import { openPalette } from './palette.js';
import { setupSplitter, applySidebarWidth } from './splitter.js';

const api = window.api;

const state = {
  sessions: new Map(),
  order: [],
  activeId: null,
  view: 'sessions',
  tab: 'terminal',
  settings: {},
  projects: [],
  providers: [],
  suppliers: [],
  activeSupplierId: '',
  templates: [],
  pins: [],
  removedIds: new Set(),
  replayed: new Set(),
  usage: null,
  quota: null,
  quotaLoading: false,
  quotaError: '',
  quotaSupplierId: '',
  usageScanning: false,
  timelineSpan: 0,
  tools: {},
  info: null,
  ime: 'idle',
  chatCache: new Map(),
  /** 后台会话来了新输出但还没切过去：sessionId -> true */
  unread: new Set(),
  /** 后台会话这一轮做完了（Claude 的 Stop hook）但用户还没点开看：显示「✓ 完成」并提醒 */
  done: new Set(),
  /** CLI 还没起来时打进去的字：sessionId -> 攒着的字符 */
  pendingWrites: new Map(),
  /** 侧栏里折叠起来的工作区分组（纯界面偏好，存 localStorage） */
  collapsedGroups: loadCollapsedGroups(),
  /** 工作区别名 / 置顶：{ "<dirKey>": { alias, pinned } }（存 agenthub.json） */
  workspaces: {},
  /** 每个会话派生的子代理列表（Claude Code）：sessionId -> [subagent] */
  subagents: new Map(),
  subagentAt: new Map(),
  /** 概览页的「上下文用量 / 改动文件」缓存：`ov:${id}:${cliSessionId}` -> { usage, files } */
  overviewCache: new Map(),
};

const COLLAPSED_KEY = 'agenthub.collapsedGroups';
function loadCollapsedGroups() {
  try { return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]')); }
  catch { return new Set(); }
}
function saveCollapsedGroups() {
  try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...state.collapsedGroups])); }
  catch { /* localStorage 不可用时只是不记住折叠状态 */ }
}

const terms = new TerminalManager($('#term-wrap'), {
  onData: (id, data) => {
    // 会话刚恢复 / 刚启动时，CLI 进程还没起来，这时候写进去的字会被后端丢掉
    // （pty 还不存在）。先存着，等会话真的跑起来了再补发 ——
    // 不然用户「一点开就打字」，那几个字就凭空消失了。
    const s = state.sessions.get(id);
    if (s && s.status !== 'running') {
      state.pendingWrites.set(id, (state.pendingWrites.get(id) || '') + data);
      return;
    }
    api.sessions.write(id, data);
  },
  onIme: (s) => { state.ime = s; renderStatus(); },
  onPaste: (id, text) => {
    const lines = String(text).split(/\r?\n/).length;
    toast(`已粘贴 ${text.length} 个字符${lines > 1 ? `（${lines} 行）` : ''}`);
  },
  onZoom: (dir) => zoomTerminal(dir),
});
// 自测脚本要能触到内部（命令面板 / 终端搜索）
window.__agenthub = { terms, state, renderSidebar, openCommandPalette, switchView };

// 后端的诊断事件（崩溃 / 手机服务不可用）→ 界面提示
window.__agenthub_notify = (kind, payload) => {
  if (kind === 'panic') {
    toast(`出错了：${String(payload.message || '').slice(0, 160)}`);
    console.error('[agenthub] panic 日志:', payload.log);
  } else if (kind === 'remote:disabled') {
    toast(`手机联动服务未启动（端口 ${payload.port} 可能被占用）：${payload.reason}`);
  }
};

// 拖文件 / 目录进终端区域 → 把完整路径（带空格的加引号）插入当前会话的输入行
window.__agenthub_drop = (payload) => {
  const paths = Array.isArray(payload && payload.paths) ? payload.paths : [];
  if (!paths.length) return;
  if (state.view !== 'sessions' || state.tab !== 'terminal' || !state.activeId) {
    toast('请先切到会话的「终端」页签，再把文件拖进来');
    return;
  }
  // Tauri 的 drop position 是物理像素，换算成 CSS 像素再判断是不是落在终端区域
  const pos = (payload && payload.position) || {};
  const scale = window.devicePixelRatio || 1;
  const rect = $('#term-wrap').getBoundingClientRect();
  const px = (Number(pos.x) || 0) / scale;
  const py = (Number(pos.y) || 0) / scale;
  if (!(px >= rect.left && px <= rect.right && py >= rect.top && py <= rect.bottom)) return;
  const text = paths.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(' ');
  const s = state.sessions.get(state.activeId);
  if (s && s.status !== 'running') {
    state.pendingWrites.set(s.id, (state.pendingWrites.get(s.id) || '') + text);
  } else {
    api.sessions.write(state.activeId, text);
  }
  toast(`已插入 ${paths.length} 个路径`);
};

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

async function init() {
  // 启动要的几份数据互不依赖：并行拉，少等几轮 IPC
  const [settings, projects, suppliers, templates, pins, info, workspaces] = await Promise.all([
    api.settings.get(),
    api.projects.list(),
    api.suppliers.list(),
    api.templates.list(),
    api.pins.list(),
    api.info(),
    api.workspaces.get().catch(() => ({})),
  ]);
  state.settings = settings || {};
  state.workspaces = (workspaces && typeof workspaces === 'object') ? workspaces : {};
  state.projects = projects || [];
  state.suppliers = suppliers || [];
  state.activeSupplierId = (state.settings && state.settings.activeSupplierId) || (state.suppliers[0] && state.suppliers[0].id) || '';
  state.providers = state.suppliers;
  state.templates = templates || [];
  state.pins = pins || [];
  state.info = info || {};
  state.tools = state.info.tools || {};
  applyAccent(state.settings.accent);

  // 终端字号：设置里的 terminalFontSize（Ctrl+滚轮 / Ctrl+± 可改，改了会存回去）
  terms.setFontSize(Number(state.settings.terminalFontSize) || 13);

  // 侧栏宽度：先按设置恢复，再装拖拽条
  const savedW = Number(state.settings.sidebarWidth) || 0;
  if (savedW) applySidebarWidth(savedW);
  setupSplitter((w) => {
    // 存设置（节流：拖动过程中别写太多次）
    state.settings.sidebarWidth = w;
    clearTimeout(window.__sidebarSaveTimer);
    window.__sidebarSaveTimer = setTimeout(() => {
      api.settings.save({ sidebarWidth: w }).catch(() => {});
    }, 400);
  });

  // 填充图标
  $$('[data-icon]').forEach((el) => { el.innerHTML = icon(el.dataset.icon); });
  bootAnimation();

  api.sessions.onEvent(onSessionEvent);
  if (api.hooks && api.hooks.onEvent) api.hooks.onEvent(onHookEvent);
  api.push.onResult((r) => { if (r && !r.ok) toast(r.msg); });
  startWorkTicker();
  // 回到窗口：正在看的那个会话如果刚才被标了「完成」，清掉角标
  window.addEventListener('focus', () => {
    if (state.activeId && state.done.delete(state.activeId)) {
      updateTitleBadge();
      renderSidebar();
    }
  });

  // 有会话在跑时点关闭：后端会拦下来，这里确认后再放行
  api.app.onCloseRequested(async (p) => {
    const n = (p && p.running) || 0;
    const ok = await confirmDlg({
      title: '退出 AgentHub？',
      message: `还有 ${n} 个会话正在运行。\n\n退出后它们会被结束（下次打开 AgentHub 会自动恢复对话）。\n\n确定退出吗？`,
      okText: '退出',
      danger: true,
    });
    if (ok) api.app.exit();
  });

  // 上次运行留下的会话（含历史输出和对话记录）——启动时加载一次
  const existing = await api.sessions.list();
  for (const s of existing) {
    if (!state.sessions.has(s.id)) state.order.push(s.id);
    state.sessions.set(s.id, s);
  }

  // 恢复上次的视图 / 页签 / 选中会话（设置里的 ui 字段）
  const ui = (state.settings && state.settings.ui) || {};
  const VIEWS = ['sessions', 'projects', 'timeline', 'suppliers', 'usage', 'about'];
  const TABS = ['terminal', 'overview', 'chat', 'notes'];
  if (VIEWS.includes(ui.view)) state.view = ui.view;
  if (TABS.includes(ui.tab)) state.tab = ui.tab;
  const restoreId = ui.activeId && state.sessions.has(ui.activeId) ? ui.activeId : null;

  wireUi();
  $$('.activity .act').forEach((b) => b.classList.toggle('active', b.dataset.view === state.view));
  $$('.tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.tab));
  if (restoreId) selectSession(restoreId, { focus: false });
  renderSidebar();
  renderHead();
  renderStatus();
  renderMain();
  tickClock();
  setInterval(tickClock, 20_000);
}

function wireUi() {
  $('#btn-new').addEventListener('click', () => newSession());
  $('#btn-add-project').addEventListener('click', async () => {
    const dir = await api.dialog.pickDir();
    if (!dir) return;
    state.projects = await api.projects.add(dir);
    await newSession(dir);
  });
  $('#btn-settings').addEventListener('click', () => openSettings());
  $('#btn-palette').addEventListener('click', () => openCommandPalette());
  $('#tb-running').addEventListener('click', () => switchView('sessions'));

  $$('.activity .act').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  $$('.tabs .tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tab = btn.dataset.tab;
      $$('.tabs .tab').forEach((b) => b.classList.toggle('active', b === btn));
      renderMain();
      scheduleUiSave();
    });
  });

  // 页签栏右侧的搜索按钮：打开当前会话的终端搜索（等同 Ctrl+Shift+F）
  $('#tab-search').addEventListener('click', () => {
    const s = state.sessions.get(state.activeId);
    if (!s) return;
    if (state.tab !== 'terminal') {
      state.tab = 'terminal';
      $$('.tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'terminal'));
      renderMain();
      scheduleUiSave();
    }
    terms.openSearch(s.id);
  });

  const notes = $('#notes-input');
  let noteTimer = null;
  notes.addEventListener('input', () => {
    if (!state.activeId) return;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(async () => {
      const s = state.sessions.get(state.activeId);
      // 同时按「会话 ID」和「工作目录」存：重开会话后照样能看见
      await api.sessions.note(state.activeId, notes.value, s ? s.cwd : '');
      if (s) s.note = notes.value;
      renderSidebar();
      $('#notes-saved').textContent = `已保存 ${fmtClock(Date.now())}`;
    }, 500);
  });

  // 全局快捷键用捕获阶段：否则终端里的 xterm 会先把同一个按键发给 CLI
  // （以前 Ctrl+N 在终端聚焦时会同时「新建会话 + 给 CLI 发 ^N」）。
  document.addEventListener('keydown', (e) => {
    // 输入法组字时（打完拼音还没选词）不触发快捷键。
    // 注意：不要一看到 keyCode 229 就整体 return —— 中文输入法在「中文模式」下按 Ctrl+= / Ctrl+- 等
    // 也会带 229，但 e.key / e.code 仍然可用；一刀切会让放大字号这类快捷键在开着输入法时失效。
    if (e.isComposing) return;
    if (!e.ctrlKey || e.altKey) return;
    // 弹窗开着时不抢快捷键（弹窗自己处理 Esc / Enter）
    const mask = $('#mask');
    if (mask && mask.classList.contains('show')) return;
    const key = String(e.key || '').toLowerCase();
    const code = e.code || '';
    if (key === 'n') { e.preventDefault(); e.stopPropagation(); newSession(); return; }
    if (key === ',') { e.preventDefault(); e.stopPropagation(); openSettings(); return; }
    if (key === 'k') { e.preventDefault(); e.stopPropagation(); openCommandPalette(); return; }
    // Ctrl+= / Ctrl+- / Ctrl+0：终端字号放大 / 缩小 / 复位
    // e.key 认不出来时用 e.code 兜底（输入法 / 非美式键盘布局下 e.key 可能是 'Process' 或别的字符）
    const zoomIn = key === '=' || key === '+' || code === 'Equal' || code === 'NumpadAdd';
    const zoomOut = key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract';
    const zoomReset = key === '0' || code === 'Digit0' || code === 'Numpad0';
    if (zoomIn || zoomOut || zoomReset) {
      e.preventDefault(); e.stopPropagation();
      if (zoomReset) zoomTerminal(0);
      else zoomTerminal(zoomOut ? -1 : 1);
      return;
    }
    // Ctrl+1..6：切换左侧视图（顺序同活动栏）
    let digit = /^[1-6]$/.test(e.key) ? e.key : '';
    if (!digit) {
      const m = /^Digit([1-6])$/.exec(code);
      if (m) digit = m[1];
    }
    if (digit) {
      const views = $$('.activity .act').map((b) => b.dataset.view);
      const v = views[Number(digit) - 1];
      if (v) { e.preventDefault(); e.stopPropagation(); switchView(v); }
      return;
    }
    // Ctrl+Tab / Ctrl+Shift+Tab：在会话之间轮流切换
    if (e.key === 'Tab') {
      e.preventDefault(); e.stopPropagation();
      const list = state.order.map((id) => state.sessions.get(id)).filter(Boolean);
      if (list.length < 2) return;
      const i = list.findIndex((s) => s.id === state.activeId);
      const next = list[(i + (e.shiftKey ? -1 : 1) + list.length) % list.length];
      if (next && next.id !== state.activeId) selectSession(next.id, { focus: true });
    }
  }, true);

  window.addEventListener('resize', () => {
    const id = state.activeId;
    if (!id) return;
    const size = terms.fit(id);
    if (size) api.sessions.resize(id, size.cols, size.rows);
  });
}

function tickClock() {
  $('#sb-clock').textContent = fmtClock(Date.now());
}

/** 切换左侧活动栏的视图 */
function switchView(view) {
  state.view = view;
  $$('.activity .act').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  renderSidebar();
  renderHead();
  renderMain();
  scheduleUiSave();
}

/** 把「上次看的是哪个视图 / 页签 / 会话」存进设置，下次启动恢复 */
function scheduleUiSave() {
  clearTimeout(window.__uiSaveTimer);
  window.__uiSaveTimer = setTimeout(() => {
    api.settings.save({
      ui: { view: state.view, tab: state.tab, activeId: state.activeId || '' },
    }).catch(() => {});
  }, 300);
}

/** 应用终端字号（9–28px）并同步给 pty，改动存进 settings.terminalFontSize */
function applyTerminalFontSize(px, opts = {}) {
  const size = terms.setFontSize(px);
  state.settings.terminalFontSize = size;
  const id = state.activeId;
  if (id) {
    requestAnimationFrame(() => {
      const fit = terms.fit(id);
      if (fit) api.sessions.resize(id, fit.cols, fit.rows);
    });
  }
  if (opts.silent !== true) toast(`终端字号：${size}px`);
  if (opts.save !== false) {
    clearTimeout(window.__fontSaveTimer);
    window.__fontSaveTimer = setTimeout(() => {
      api.settings.save({ terminalFontSize: size }).catch(() => {});
    }, 400);
  }
  return size;
}

/** dir: +1 放大 / -1 缩小 / 0 恢复默认 13 */
function zoomTerminal(dir) {
  const cur = Number(state.settings.terminalFontSize) || terms.fontSize || 13;
  applyTerminalFontSize(dir === 0 ? 13 : cur + dir);
}

/** 模型名 → 颜色（来自供应商配置，甘特图和用量图共用） */
/**
 * 路径 → 父目录（工程目录视图用：主行已是项目名，副行给「它在哪儿」）
 */
function parentDirLabel(dir) {
  const parts = String(dir || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 1) return dir || '';
  const parent = parts.slice(0, -1).join('/');
  const tail = parts.slice(-2, -1).join('/');
  return tail ? '…/' + tail : parent;
}

/**
 * 路径 → 项目名（最后一个目录段）
 */
function projectName(dir) {
  const parts = String(dir || '').replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : (dir || '');
}

/** 应用强调色预设（blue 是默认值，不写 data-accent） */
function applyAccent(name) {
  const v = ['blue', 'violet', 'teal'].includes(name) ? name : 'blue';
  if (v === 'blue') delete document.documentElement.dataset.accent;
  else document.documentElement.dataset.accent = v;
}

/** 工作区分组键：同一个目录写成 C:\x 和 C:/x 要归到一起（小写 + `/` 分隔） */
function dirKeyOf(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
}

/** 工作区显示名：自定义别名优先，否则目录名 */
function workspaceLabel(dirKey) {
  const w = state.workspaces[dirKey];
  return (w && w.alias) ? w.alias : projectName(dirKey);
}

/** 工作区右键菜单：重命名 / 置顶 */
function workspaceMenuItems(dirKey) {
  const w = state.workspaces[dirKey] || {};
  return [
    {
      label: '重命名工作区…',
      run: async () => {
        const next = await promptDlg({
          title: '重命名工作区',
          label: '给这个工作区起个名字（留空恢复成目录名）：',
          value: w.alias || '',
          okText: '保存',
        });
        if (next == null) return;
        state.workspaces = await api.workspaces.set({ key: dirKey, alias: next.trim() });
        renderSidebar();
        toast(next.trim() ? `工作区已改名为「${next.trim()}」` : '已恢复成目录名');
      },
    },
    {
      label: w.pinned ? '取消置顶' : '置顶工作区',
      run: async () => {
        state.workspaces = await api.workspaces.set({ key: dirKey, pinned: !w.pinned });
        renderSidebar();
        toast(w.pinned ? '已取消置顶' : '已置顶到侧栏最上面');
      },
    },
  ];
}

/** 从此会话分叉（Claude Code：--resume <id> --fork-session） */
async function forkSession(s) {
  try {
    const view = await api.sessions.fork(s.id);
    if (view) {
      upsertSession(view);
      openSession(view.id);
      toast('已分叉：' + (view.customName || view.name));
    }
  } catch (err) {
    toast('分叉失败：' + String((err && err.message) || err));
  }
}

/**
 * 概览页的上下文用量 / 改动文件（来自 transcript，读一次缓存；有新输出时作废）。
 * 首次没有缓存时返回 null 并异步拉取，拿到后重绘。
 */
function overviewFor(s) {
  const key = `ov:${s.id}:${s.cliSessionId}`;
  if (state.overviewCache.has(key)) return state.overviewCache.get(key);
  if (s.tool !== 'claude' || !s.cliSessionId) {
    state.overviewCache.set(key, { usage: null, files: [] });
    return state.overviewCache.get(key);
  }
  api.sessions.history({ cwd: s.cwd, tool: s.tool, cliSessionId: s.cliSessionId, limit: 1 })
    .then((res) => {
      state.overviewCache.set(key, { usage: (res && res.usage) || null, files: (res && res.files) || [] });
      if (state.activeId === s.id && state.tab === 'overview') renderMain();
    })
    .catch(() => { state.overviewCache.set(key, { usage: null, files: [] }); });
  return null;
}

/** 刷新某个会话的子代理列表（最多 4 秒一次） */
function refreshSubagents(s, force = false) {
  if (!s || s.tool !== 'claude' || !s.cliSessionId) return;
  const at = state.subagentAt.get(s.id) || 0;
  if (!force && state.subagents.has(s.id) && Date.now() - at < 4000) return;
  state.subagentAt.set(s.id, Date.now());
  api.sessions.subagents(s.id).then((list) => {
    state.subagents.set(s.id, Array.isArray(list) ? list : []);
    if (state.activeId === s.id) renderHead();
  }).catch(() => { state.subagents.set(s.id, []); });
}

/** 点子代理胶囊：先看谱系列表，点一条只读看那条对话 */
async function openSubagentsFlow(s) {
  const list = await api.sessions.subagents(s.id).catch(() => []);
  state.subagents.set(s.id, Array.isArray(list) ? list : []);
  state.subagentAt.set(s.id, Date.now());
  if (!list || !list.length) { toast('这个会话没有子代理'); return; }
  const sub = await pickSubagent({ session: s, subs: list });
  if (!sub) return;
  const res = await api.sessions.subagentChat({
    cwd: s.cwd, cliSessionId: s.cliSessionId, agentId: sub.id, limit: 200,
  }).catch((err) => ({ messages: [], error: String((err && err.message) || err) }));
  await showSubagentChat({ session: s, sub, res });
}

/** 终端页签顶部的「待审批」提示条（来自 Claude Code 的 PermissionRequest hook） */
function renderApprovalBar(s) {
  const bar = $('#approval-bar');
  if (!bar) return;
  const ap = s && s.pendingApproval;
  if (!ap) {
    if (bar.style.display !== 'none') { bar.style.display = 'none'; bar.innerHTML = ''; }
    return;
  }
  bar.style.display = '';
  bar.innerHTML = '';
  bar.append(
    h('span', { class: 'ap-dot' }),
    h('span', { class: 'ap-text', title: ap.summary || '' },
      `Claude 请求使用 ${ap.tool || '工具'}`, ap.summary ? `：${ap.summary}` : ''),
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn primary', onclick: () => answerApproval(s, true) }, '允许'),
    h('button', { class: 'btn', onclick: () => answerApproval(s, false) }, '拒绝'),
  );
}

/**
 * 回答审批：允许 = Enter（菜单默认高亮第 1 项 Yes）；
 * 拒绝 = Esc（Claude Code 的「No, and tell Claude what to do differently」）。
 */
function answerApproval(s, allow) {
  api.sessions.write(s.id, allow ? '\r' : '\x1b');
}

/* ------------------------------------------------------------------ */
/* 侧栏工作状态 / 完成提醒                                              */
/* ------------------------------------------------------------------ */

/** 最近 6 秒有输出 = 正在干活（hot）：整行扫光 + 指示条加速 */
function isHot(s) {
  return !!(s && s.status === 'running' && (Date.now() - (s.lastActivityAt || 0)) < 6000);
}

/** 行 class：选中 / 未读 / 完成 / 待确认 / 正在输出 */
function itemClass(s) {
  const done = state.done.has(s.id);
  return 'item'
    + (s.id === state.activeId ? ' active' : '')
    + (s.status === 'running' ? ' running' : '')
    + ((state.unread.has(s.id) && !done) ? ' unread' : '')
    + (done ? ' done' : '')
    + (s.pendingApproval ? ' needs' : '')
    + (isHot(s) ? ' hot' : '');
}

/** 行首「状态细轨」：运行中流光 / 待确认琥珀 / 已退出暗轨（取代原来的状态圆点） */
function railClass(s) {
  if (s.pendingApproval) return 'rail pending';
  return 'rail ' + (s.status === 'running' ? 'running' : 'exited');
}

/** 行内状态文字标签：待确认 > 完成 > 未读（运行中不加标签，只靠细轨流光；退出行无标签） */
function stateChip(s) {
  if (s.pendingApproval) {
    return h('span', { class: 'state-chip needs', title: 'Claude 在等你确认：' + (s.pendingApproval.tool || '') }, '待确认');
  }
  if (state.done.has(s.id)) {
    return h('span', { class: 'state-chip done', title: '这一轮已经做完，点开看看' }, '✓ 完成');
  }
  if (state.unread.has(s.id)) {
    return h('span', { class: 'state-chip unread', title: '后台有新输出，点开看看' }, '未读');
  }
  return null;
}

/** 更新时原地同步行内状态标签与状态细轨（不动其它内容） */
function syncRowIndicators(el, s) {
  const t1 = el.querySelector('.t1');
  if (!t1) return;
  const oldInd = t1.querySelector('.work-ind');
  if (oldInd) oldInd.remove();            // 兼容旧 DOM：清掉遗留的竖条
  const oldChip = t1.querySelector('.state-chip');
  if (oldChip) oldChip.remove();
  const anchor = t1.querySelector('.launch-row');
  const chip = stateChip(s);
  if (chip) t1.insertBefore(chip, anchor);
  const rail = el.querySelector('.rail');
  if (rail) rail.className = railClass(s);
}

/** 每 1.5 秒刷一遍「hot」（正在输出）状态：只改 class，不重建 DOM */
function startWorkTicker() {
  setInterval(() => {
    if (state.view !== 'sessions' && state.view !== 'projects') return;
    document.querySelectorAll('#sidebar-list .item[data-sid]').forEach((el) => {
      const s = state.sessions.get(el.dataset.sid);
      if (!s) return;
      const hot = isHot(s);
      if (el.classList.contains('hot') !== hot) el.classList.toggle('hot', hot);
    });
  }, 1500);
}

/** 标题角标：有「完成 / 待确认」没看的会话时显示在标题上（任务栏 hover 也能看到） */
function updateTitleBadge() {
  let total = state.done.size;
  for (const s of state.sessions.values()) {
    if (s.pendingApproval && s.id !== state.activeId) total += 1;
  }
  document.title = total > 0 ? `(${total}) AgentHub` : 'AgentHub';
}

let audioCtx = null;
/** 纯 WebAudio 合成提示音：完成 = 上行两音；待确认 = 短促两下（不依赖音频文件） */
function playAlertSound(kind) {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    const t0 = audioCtx.currentTime + 0.01;
    const notes = kind === 'done' ? [[880, 0], [1318.5, 0.12]] : [[659.3, 0], [659.3, 0.18]];
    for (const [freq, dt] of notes) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0 + dt);
      gain.gain.exponentialRampToValueAtTime(0.07, t0 + dt + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + 0.24);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(t0 + dt);
      osc.stop(t0 + dt + 0.26);
    }
  } catch (_) { /* 提示音失败不影响功能 */ }
}

/** 会话在后台完成 / 待确认：toast + 提示音 + 任务栏闪烁（设置里可关） */
function alertSession(s, kind, text) {
  const name = s.customName || s.name;
  toast(`「${name}」${text}`);
  if (state.settings.desktopAlerts !== false) {
    playAlertSound(kind);
    if (!document.hasFocus()) {
      try { api.app.attention(kind === 'needs' ? 1 : 2); } catch (_) { /* ignore */ }
    }
  }
  updateTitleBadge();
}

function findSessionForHook(evt) {
  if (evt && evt.sessionId) {
    const s = state.sessions.get(evt.sessionId);
    if (s) return s;
  }
  if (evt && evt.cliSessionId) {
    for (const s of state.sessions.values()) {
      if (s.cliSessionId && s.cliSessionId === evt.cliSessionId) return s;
    }
  }
  return null;
}

/** 后端 hook 事件（Claude Code 的 Stop / PermissionRequest / Notification）→ 桌面提醒 */
function onHookEvent(evt) {
  if (!evt) return;
  const kind = evt.kind || '';
  const s = findSessionForHook(evt);
  if (!s) return;
  const looking = s.id === state.activeId && document.hasFocus();
  if (kind === 'Stop') {
    if (looking) return;                 // 正看着它，不用提醒
    state.done.add(s.id);
    renderSidebar();
    alertSession(s, 'done', '完成了本轮');
    return;
  }
  if (kind === 'PermissionRequest') {
    if (looking) return;                 // 界面里已有终端顶部的审批条
    alertSession(s, 'needs', '在等你确认');
  }
}

/**
 * 十六进制颜色 → rgba（模型色点用淡色，不抢备注的暖色）
 */
function softColor(hex, alpha) {
  const s = String(hex || '').trim();
  const hit = s.match(/^#?([0-9a-f]{6})$/i) || s.match(/^#?([0-9a-f]{3})$/i);
  if (!hit) return '';
  let h = hit[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16);
  return 'rgba(' + ((n >> 16) & 255) + ', ' + ((n >> 8) & 255) + ', ' + (n & 255) + ', ' + alpha + ')';
}

function modelColors() {
  const map = {};
  for (const s of state.suppliers) {
    for (const m of s.models || []) {
      if (m && m.name && m.color) map[m.name] = m.color;
    }
  }
  return map;
}

/**
 * 开屏动画：闭环标记先描出来，工作区再错峰淡入（参考 Antigravity 的启动节奏）。
 * 点一下可以跳过。
 */
function bootAnimation() {
  const splash = $('#splash');
  const app = $('#app');
  if (!$('#splash-mark')) return;

  $('#splash-mark').innerHTML = icon('logo');
  const brand = $('#brand-logo');
  if (brand) brand.innerHTML = icon('logo');

  app.classList.add('booting');

  // 完整开屏动画只放一次（之后启动只闪一下），别让老用户每次都要等 1.9 秒
  let seenBefore = false;
  try { seenBefore = localStorage.getItem('agenthub.splashSeen') === '1'; } catch { /* ignore */ }

  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    try { localStorage.setItem('agenthub.splashSeen', '1'); } catch { /* ignore */ }
    splash.classList.add('leaving');
    setTimeout(() => splash.remove(), 480);
    setTimeout(() => app.classList.remove('booting'), 2400);
  };

  splash.addEventListener('click', finish);
  // 参考 Antigravity 的节奏：标记描线 → 字标 → 扫描线 → 工作区错峰入场
  setTimeout(finish, seenBefore ? 260 : 1900);
}

/* ------------------------------------------------------------------ */
/* 会话事件                                                            */
/* ------------------------------------------------------------------ */

function onSessionEvent(evt) {
  if (!evt) return;
  if (evt.type === 'data') {
    terms.write(evt.id, evt.data);
    terms.notifyData(evt.id);      // 画完之后检查光标位置
    // 这个会话有新输出 → 「对话」页签的缓存作废（切到对话时重新读 transcript）；
    // 没有新输出的会话缓存保留，切来切去不用重复读盘/重建 DOM
    const sd = state.sessions.get(evt.id);
    if (sd) {
      state.chatCache.delete(`${evt.id}:${sd.cliSessionId}`);
      state.overviewCache.delete(`ov:${evt.id}:${sd.cliSessionId}`);
      // 本地更新「最后活动时间」：侧栏的工作动效（整行扫光 / 指示条加快）靠它判断「正在输出」
      sd.lastActivityAt = Date.now();
      // 又出输出了 → 之前「完成」的状态作废
      if (state.done.delete(evt.id)) updateTitleBadge();
    }
    // 后台会话来了输出 → 侧栏标一个「未读」，切过去才消
    // （多开几个会话时，没有这个提示根本不知道后台那个跑完了）
    // 不再只在 sessions 视图才记：在看用量/供应商页时后台跑完了，回会话列表也能看到未读。
    if (evt.id !== state.activeId) {
      if (!state.unread.has(evt.id)) {
        state.unread.add(evt.id);
        if (state.view === 'sessions') renderSidebar();
      }
    }
    return;
  }
  if (evt.type === 'update') {
    upsertSession(evt.session);
    return;
  }
  if (evt.type === 'exit') {
    const s = state.sessions.get(evt.id);
    if (!s) return;              // 已经删掉了，别再写回来
    s.status = 'exited';
    s.exitCode = evt.exitCode;
    upsertSession(s);
    toast(`会话 ${s.name} 已退出`);
    return;
  }
  if (evt.type === 'removed') {
    const s = state.sessions.get(evt.id);
    state.removedIds.add(evt.id);
    state.sessions.delete(evt.id);
    state.order = state.order.filter((x) => x !== evt.id);
    state.chatCache.delete(`${evt.id}:${s ? s.cliSessionId : ''}`);
    state.overviewCache.delete(`ov:${evt.id}:${s ? s.cliSessionId : ''}`);
    state.subagents.delete(evt.id);
    state.subagentAt.delete(evt.id);
    state.done.delete(evt.id);
    updateTitleBadge();
    terms.dispose(evt.id);
    if (state.activeId === evt.id) {
      state.activeId = state.order[state.order.length - 1] || null;
      renderMain();
    }
    renderSidebar();
    renderHead();
    renderStatus();
  }
}

function upsertSession(session) {
  if (!session) return;
  if (state.removedIds.has(session.id)) return;   // 已删除的会话不再复活
  const isNew = !state.sessions.has(session.id);
  if (isNew) state.order.push(session.id);
  state.sessions.set(session.id, session);

  // CLI 起来了：把之前攒着的字补发进去
  if (session.status === 'running') flushPendingWrites(session.id);

  // 还没有选中会话时，自动选上最新的一个（并把焦点给终端，光标才会落在输入框）
  if (!state.activeId) {
    selectSession(session.id, { focus: true });
    return;
  }

  renderSidebar();
  renderHead();
  renderStatus();
  updateTitleBadge();
  if (session.id === state.activeId) {
    if (state.view === 'timeline') renderMain();
    else if (state.tab === 'overview') renderMain();
    else if (state.view === 'sessions' || state.view === 'projects') renderApprovalBar(session);
  }
}

/* ------------------------------------------------------------------ */
/* 侧边栏                                                              */
/* ------------------------------------------------------------------ */

/**
 * 侧栏空状态：走 syncList 的固定 key「empty」——
 * 以前是 list.append 直接塞，每重绘一次就多一行，有会话了也不消失。
 */
function sidebarEmpty(list, text, action) {
  const el = h('div', { class: 'empty-hint' }, h('span', {}, text), action || null);
  syncList(list, [{ key: 'empty', el }]);
}

function renderSidebar() {
  const list = $('#sidebar-list');
  const title = $('#sidebar-title');
  // 换视图时整棵子树换掉（复用表也要清）
  if (list.dataset.view !== state.view) {
    resetList(list);
    list.dataset.view = state.view;
  }
  // 顶部固定区：点图标直接启动（独立于下面各视图，整块替换即可）
  const pinned = list.querySelector('.pin-bar');
  if (!pinned) list.prepend(pinnedBar());
  else pinned.replaceWith(pinnedBar());

  if (state.view === 'sessions') {
    title.textContent = '会话';
    const sessions = state.order.map((id) => state.sessions.get(id)).filter(Boolean);
    setCount($('#sidebar-count'), sessions.length);
    if (!sessions.length) {
      sidebarEmpty(list, '还没有会话', h('button', { class: 'btn primary', onclick: () => newSession() }, '新建会话'));
      return;
    }
    // 按工作目录分组。
    // 分组键要归一化：同一个目录写成 "C:\\Users\\..." 和 "C:/Users/..." 是同一个地方，
    // 不归一的话会分成两组，看着像两批会话。
    const groups = new Map();
    for (const s of sessions) {
      const key = dirKeyOf(s.cwd) || '未知目录';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(s);
    }
    // 置顶的工作区排前面（其余保持原有顺序）
    const pinnedOf = (k) => !!(state.workspaces[k] && state.workspaces[k].pinned);
    const groupEntries = [...groups.entries()].sort((a, b) => (pinnedOf(b[0]) ? 1 : 0) - (pinnedOf(a[0]) ? 1 : 0));
    const items = [];
    for (const [dir, group] of groupEntries) {
      const gkey = 'g:' + dir;
      // 同目录的会话按启动时间排序：老的在上，新的在下
      const ordered = group.slice().sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
      const collapsed = state.collapsedGroups.has(dir);
      const hasUnread = ordered.some((s) => state.unread.has(s.id));
      // 组标题（可点击折叠 / 展开）
      const label = h('div', {
        class: 'group-label' + (collapsed ? ' collapsed' : ''),
        dataset: { flipKey: gkey },
        role: 'button',
        tabindex: '0',
        'aria-expanded': collapsed ? 'false' : 'true',
        title: dir,
      },
        h('span', { class: 'gl-arrow', html: icon('chevron') }),
        // 组标题用工作区名（自定义别名优先，否则目录 basename），不是一长串路径
        h('span', { class: 'gl-name' }, workspaceLabel(dir)),
        pinnedOf(dir) ? h('span', { class: 'gl-pin', title: '已置顶' }, '★') : null,
        // 折叠的组里有未读 → 计数 pill 变蓝（不再单独点一颗蓝点）
        h('span', { class: 'gl-count' + (collapsed && hasUnread ? ' has-unread' : ''), title: collapsed && hasUnread ? '折叠的组里有未读输出' : '' }, String(ordered.length)));
      const toggle = () => {
        if (state.collapsedGroups.has(dir)) state.collapsedGroups.delete(dir);
        else state.collapsedGroups.add(dir);
        saveCollapsedGroups();
        renderSidebar();
      };
      label.addEventListener('click', toggle);
      label.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); toggle(); }
      });
      // 工作区的别名 / 置顶：组标题上右键
      label.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openMenu(e.clientX, e.clientY, workspaceMenuItems(dir));
      });
      items.push({ key: gkey, el: label });
      if (collapsed) continue;
      // iOS 风格：同组的会话装进一个圆角容器，行与行之间是内缩的分隔线
      const groupBox = h('div', { class: 'ios-group' });
      ordered.forEach((s, idx) => {
        const entry = sessionEntry(s);
        if (idx > 0) entry.el.classList.add('sep-top');
        groupBox.append(entry.el);
      });
      items.push({ key: gkey + ':box', el: groupBox });
    }
    syncList(list, items);
    return;
  }
  if (state.view === 'projects') {
    title.textContent = '工程目录';
    setCount($('#sidebar-count'), state.projects.length);
    if (!state.projects.length) {
      sidebarEmpty(list, '还没有常用目录', h('button', { class: 'btn', onclick: () => $('#btn-add-project').click() }, '打开目录'));
      return;
    }
    // 和会话视图一致：圆角容器 + 内缩分隔线
    const box = h('div', { class: 'ios-group' });
    state.projects.forEach((p, idx) => {
      const key = 'p:' + p.path;
      const item = h('button', { class: 'item' + (idx > 0 ? ' sep-top' : ''), title: p.path, dataset: { flipKey: key } },
        h('span', { class: 'body-txt' },
          h('span', { class: 't1' },
            h('span', { class: 't1-name' }, workspaceLabel(dirKeyOf(p.path))),
            launchIcons(p.path, state.activeSupplierId, '')),
          h('span', { class: 't2 is-path', title: p.path },
            h('span', { class: 't2-main' }, parentDirLabel(p.path)),
            h('span', { class: 't2-dot', style: { background: 'var(--accent)', opacity: .7 } }))),
        h('span', { class: 'tool-dot cmd' }));
      item.addEventListener('click', () => newSession(p.path));
      item.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openMenu(e.clientX, e.clientY, [
          { label: '在资源管理器中打开', run: () => api.shell.openPath(p.path) },
          {
            label: '从列表移除',
            danger: true,
            run: async () => {
              const ok = await confirmDlg({
                title: '移除工程目录',
                message: `从列表移除「${p.name}」？\n\n只移出常用目录列表，不会删除磁盘上的文件夹，也不会删除该目录下的会话。`,
                okText: '移除',
                danger: true,
              });
              if (!ok) return;
              state.projects = await api.projects.remove(p.path);
              renderSidebar();
            },
          },
        ]);
      });
      box.append(item);
    });
    syncList(list, [{ key: 'p:box', el: box }]);
    return;
  }
  if (state.view === 'suppliers') {
    title.textContent = '模型供应商';
    setCount($('#sidebar-count'), state.suppliers.length);
    if (!state.suppliers.length) {
      sidebarEmpty(list, '还没有供应商。右侧点「新增供应商」，或在设置里导入。');
      return;
    }
    const box = h('div', { class: 'ios-group' });
    state.suppliers.forEach((s, idx) => {
      const key = 's:' + s.id;
      const active = s.id === state.activeSupplierId ? ' active' : '';
      const models = (s.models || []).filter((m) => m.name);
      const item = h('button', {
        class: 'item' + active + (idx > 0 ? ' sep-top' : ''),
        title: s.name,
        dataset: { flipKey: key },
      },
        h('span', { class: 'dot ' + (s.enabled === false ? 'exited' : 'running') }),
        h('span', { class: 'body-txt' },
          h('span', { class: 't1' },
            h('span', { class: 't1-name' }, s.name),
            s.score != null ? h('span', { class: 't1-score' }, '★' + s.score) : null),
          h('span', { class: 't2 is-path' },
            h('span', { class: 't2-main' }, models.map((m) => m.name).join(' · ') || '（无模型）'),
            h('span', {
              class: 't2-dot',
              style: { background: models[0] && models[0].color ? softColor(models[0].color, .85) : 'var(--fg-3)' },
            })),
        h('span', { class: 'tool-dot ' + (s.enabled === false ? 'off' : 'cmd') })));
      item.addEventListener('click', async () => {
        state.activeSupplierId = s.id;
        await api.suppliers.setActive(s.id);
        renderSidebar();
        renderMain();
      });
      box.append(item);
    });
    syncList(list, [{ key: 's:box', el: box }]);
    return;
  }
  if (state.view === 'usage') {
    title.textContent = 'API 用量';
    const u = state.usage || {};
    const models = Object.keys(u.byModel || {});
    setCount($('#sidebar-count'), models.length);
    // 按模型列（用量页的视角），而不是供应商
    const rows = Object.entries(u.byModel || {})
      .sort((a, b) => (b[1].input + b[1].output + b[1].cacheRead) - (a[1].input + a[1].output + a[1].cacheRead));
    if (!rows.length) {
      sidebarEmpty(list, '还没统计到用量', h('button', { class: 'btn', onclick: () => scanUsage() }, '重新扫描'));
      return;
    }
    const box = h('div', { class: 'ios-group' });
    rows.forEach(([model, u2], idx) => {
      const total = (u2.input || 0) + (u2.output || 0) + (u2.cacheRead || 0);
      const color = modelColors()[model] || 'var(--fg-3)';
      const item = h('button', { class: 'item' + (idx > 0 ? ' sep-top' : ''), title: model, dataset: { flipKey: 'u:' + model } },
        h('span', { class: 'body-txt' },
          h('span', { class: 't1' },
            h('span', { class: 't1-name' }, model)),
          h('span', { class: 't2 is-path' },
            h('span', { class: 't2-main' }, fmtNum(total) + ' tokens'),
            h('span', { class: 't2-dot', style: { background: softColor(color, .85) } }))),
        h('span', { class: 'tool-dot cmd' }));
      item.addEventListener('click', () => { state.view = 'suppliers'; renderSidebar(); renderHead(); renderMain(); });
      box.append(item);
    });
    syncList(list, [{ key: 'u:box', el: box }]);
    return;
  }
  title.textContent = state.view === 'timeline' ? '时间线' : '关于';
  setCount($('#sidebar-count'), '');
  sidebarEmpty(list,
    state.view === 'timeline' ? '右侧查看所有会话的活动时间线' : 'AgentHub · 多会话 AI CLI 管理器');
}

/** 侧栏计数：数字滚动 */
function setCount(el, n) {
  if (!el) return;
  if (n === '' || n == null) { el.textContent = ''; el.dataset.countValue = ''; return; }
  countUp(el, n);
}

/**
 * 会话行条目（可复用）：同一个 key 时原地更新内容，不重建 DOM。
 * 之前每次都重建，导致滚动位置归零、hover 丢失、动画无从播放。
 */
/**
 * 模型名 → 侧栏上的短标签。
 *
 * 「MiniMax-M3.1-Flash」在 74px 里塞不下，
 * 去掉厂商前缀（MiniMax- / deepseek-ai/）后短一截。
 */
function shortModelLabel(model) {
  if (!model) return '';
  let m = String(model);
  m = m.replace(/^[a-z0-9-]+\/[^/]+\//i, '');   // deepseek-ai/DeepSeek-V3.2 → DeepSeek-V3.2
  m = m.replace(/^(minimax|anthropic|openai|google|meta|mistral)-/i, '');
  return m;
}


/**
 * 路径 → 侧栏上的短标签。
 *
 * 关键点：**省略号在左边**，保留路径尾部 —— 尾部才是有辨识度的部分
 * （「…/myprojects/agenthub」比「C:/Users/Admini… 」有用得多）。
 * 另外把 home 目录换成「~」，省地方。
 */
function pathTailLabel(cwd) {
  if (!cwd) return '';
  let p = String(cwd).replace(/\\/g, '/');
  const home = String((window.api && window.api.userHome) || '').replace(/\\/g, '/');
  if (home && p.toLowerCase().startsWith(home.toLowerCase())) {
    p = '~' + p.slice(home.length);
  }
  const parts = p.split('/').filter(Boolean);
  const drive = parts[0] && /^[A-Za-z]:$/.test(parts[0]) ? parts.shift() + '/' : '';
  if (!parts.length) return drive || p;
  if (parts.length <= 2) return drive + parts.join('/');
  return drive + '…/' + parts.slice(-2).join('/');
}

/**
 * 给会话改名：弹个输入框，改完立刻生效。
 *
 * 自定义名比目录名有辨识度得多 —— 同一个目录下开好几个会话时靠它区分。
 */
async function renameSession(s) {
  const cur = s.customName || s.name || '';
  const next = await promptDlg({
    title: '重命名会话',
    label: '给这个会话起个名字（留空恢复成项目名）：',
    value: cur,
    okText: '保存',
  });
  if (next == null) return;
  api.sessions.rename(s.id, next).then((view) => {
    if (!view) return;
    upsertSession(view);
    toast(next.trim() ? '已重命名为「' + next.trim() + '」' : '已恢复成项目名');
  }).catch((err) => toast('重命名失败：' + (err.message || err)));
}

/**
 * 会话行。
 *
 * 显示策略（参考 Antigravity / VS Code / Warp）：
 *   主行 = 会话标题（自定义名优先，否则项目名）—— 唯一标识，完整显示不截断
 *   副行 = 备注（用户自己写的，最有辨识度）优先；没有备注才显示相对路径
 *   模型标签放副行右侧（Antigravity：主行留给标题，副行放元信息）
 *   完整路径 / 模型 / 备注 / 启动时间 → 放 tooltip（VS Code / JetBrains 的做法）
 */
function sessionEntry(s, ctx = {}) {
  const note = String(s.note || '').trim();
  const pathTail = pathTailLabel(s.cwd);
  const item = h('button', {
    class: itemClass(s),
    title: [
      s.cwd,
      '工具：' + (TOOL_META[s.tool] ? TOOL_META[s.tool].label : s.tool),
      s.model ? '模型：' + s.model : '',
      note ? '备注：' + note : '',
      '启动：' + (s.startedAt ? new Date(s.startedAt).toLocaleString('zh-CN') : '—'),
      s.pendingApproval ? '待确认：' + (s.pendingApproval.tool || '工具') : '',
      state.done.has(s.id) ? '这一轮已完成，点开查看' : '',
    ].filter(Boolean).join('\n'),
    dataset: { sid: s.id, flipKey: 's:' + s.id },
  },
    h('span', { class: railClass(s) }),
    h('span', { class: 'body-txt' },
      h('span', { class: 't1' },
        h('span', { class: 't1-name' }, s.customName || s.name),
        // 「✓ 完成 / 待确认」角标（「正在工作」靠状态点旋转光环 + 行底色呼吸 + 活跃扫光表达）
        stateChip(s),
        // 启动图标：悬停才显现（平时右侧留白，主行更干净）
        launchIcons(s.cwd, s.supplierId, s.model)),
      // 副行：备注优先（最有辨识度）；没有备注才显示相对路径
      // 模型 / 工具不放小圆点（两个点挤在一起不美观）—— 都放进 tooltip
      note
        ? h('span', { class: 't2 is-note', title: note }, h('span', { class: 't2-main' }, note))
        : h('span', { class: 't2 is-path', title: s.cwd }, h('span', { class: 't2-main' }, pathTail))),
    pushBell(s));
  item.addEventListener('click', () => openSession(s.id));
  item.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openMenu(e.clientX, e.clientY, [
      { label: '重命名…', run: () => renameSession(s) },
      { label: '定时任务…', run: () => showSchedules({ session: s, api }) },
      ...(s.tool === 'claude' && s.cliSessionId ? [{ label: '从此会话分叉', run: () => forkSession(s) }] : []),
      { label: '复制全部终端输出', run: () => copySessionOutput(s) },
      { label: '导出终端输出…', run: () => exportSessionOutput(s) },
      { label: '删除会话', danger: true, run: async () => {
        const ok = await confirmDlg({
          title: '删除会话',
          message: `删除会话「${s.name}」？`,
          okText: '删除',
          danger: true,
        });
        if (ok) await api.sessions.remove(s.id);
      } },
    ]);
  });
  return {
    key: 's:' + s.id,
    el: item,
    // 本次渲染的数据（syncList 会把它传给 update，保证内容是最新的）
    data: s,
    update: (el, fresh) => {
      // 用最新的会话数据（闭包里的 s 是渲染时的旧对象，改名/换模型后要跟上）
      const s = fresh || cur;
      // 状态 / 选中 / 未读 / 完成 / 待确认 / 正在输出：只改 class，不动内容
      el.className = itemClass(s);
      const rail = el.querySelector('.rail');
      if (rail) rail.className = railClass(s);
      // 状态细轨 + 状态文字标签（运行状态、待确认、完成、未读 变了要同步）
      syncRowIndicators(el, s);
      // 自定义名（重命名后即时生效）
      const nm = el.querySelector('.t1-name');
      if (nm) nm.textContent = s.customName || s.name;
      // 副行：备注优先，没有就退回路径（会话可能被改名/改备注）
      const t2 = el.querySelector('.t2');
      if (t2) {
        t2.className = note ? 't2 is-note' : 't2 is-path';
        t2.title = note;
        const main2 = t2.querySelector('.t2-main');
        if (main2) main2.textContent = note ? note : pathTail;
        const m2 = t2.querySelector('.t2-model');
        if (m2) {
          m2.textContent = shortModelLabel(s.model);
          m2.title = s.model || '';
          // 没备注时副行是路径，不显示模型标签（给路径让空间）
          m2.style.display = note ? '' : 'none';
        }
      }
      // 推送铃铛状态
      const bell = el.querySelector('.push-btn');
      if (bell) bell.className = 'push-btn' + (s.push ? ' on' : '');
    },
  };
}

/* ------------------------------------------------------------------ */
/* 固定启动区：点图标直接起会话                                          */
/* ------------------------------------------------------------------ */

const TOOL_META = {
  claude: { label: 'Claude Code', cls: 'claude' },
  codex: { label: 'Codex', cls: 'codex' },
  cmd: { label: '命令窗口', cls: 'cmd' },
};

/** 固定区：一排图标，点一下直接按固定配置启动 */
function pinnedBar() {
  const bar = h('div', { class: 'pin-bar' });
  const pins = state.pins || [];
  if (!pins.length) {
    bar.append(h('div', { class: 'pin-hint' },
      '把常用组合固定在这里，点图标就能直接启动'));
    return bar;
  }
  for (const p of pins) {
    const meta = TOOL_META[p.tool] || TOOL_META.cmd;
    const btn = h('button', {
      class: `pin-btn ${meta.cls}`,
      title: `${p.name || p.cwd}\n${meta.label}${p.model ? ' · ' + p.model : ''}\n点击直接启动`,
      onclick: (e) => { e.stopPropagation(); quickLaunch(p); },
      oncontextmenu: (e) => {
        e.preventDefault(); e.stopPropagation();
        state.pins = state.pins.filter((x) => x.id !== p.id);
        api.pins.remove(p.id);
        renderSidebar();
      },
    });
    btn.append(h('span', { class: 'pin-ico', html: icon('launch') }));
    btn.append(h('span', { class: 'pin-label' }, p.name || shortPath(p.cwd, 1)));
    bar.append(btn);
  }
  return bar;
}

/** 一行快捷启动图标（每个工具一个），点一下按该目录 + 默认供应商直接起 */
function launchIcons(cwd, supplierId, model) {
  const row = h('span', { class: 'launch-row' });
  const tools = ['claude', 'codex', 'cmd'];
  for (const tool of tools) {
    const meta = TOOL_META[tool];
    const btn = h('button', {
      class: `launch-btn ${meta.cls}`,
      title: `以 ${meta.label} 启动${model ? ' · ' + model : ''}`,
      onclick: (e) => {
        e.stopPropagation();
        quickLaunch({ cwd, tool, supplierId, model });
      },
    });
    btn.append(h('span', { html: icon('launch') }));
    row.append(btn);
  }
  return row;
}

/** 按固定配置直接启动一个会话 */
async function quickLaunch(spec) {
  try {
    const session = await api.sessions.start({
      cwd: spec.cwd,
      tool: spec.tool || 'claude',
      supplierId: spec.supplierId || state.activeSupplierId || '',
      model: spec.model || '',
      effort: spec.effort || '',
      skipPermissions: true,
      name: spec.name,
      ...terms.size(),          // 按终端实际尺寸启动，避免 CLI 排版错位
    });
    state.projects = await api.projects.add(spec.cwd);
    upsertSession(session);
    selectSession(session.id, { focus: true });
    state.view = 'sessions';
    $$('.activity .act').forEach((b) => b.classList.toggle('active', b.dataset.view === 'sessions'));
    renderSidebar();
    renderMain();
    toast(`已启动 ${session.name}（${TOOL_META[session.tool]?.label || session.tool}）`);
  } catch (err) {
    toast(`启动失败：${err.message || err}`);
  }
}

/**
 * 会话行的「推送开关」小铃铛：默认关，点一下才给这个会话推手机。
 */
function pushBell(s) {
  const on = !!s.push;
  const bell = h('button', {
    class: `push-btn${on ? ' on' : ''}`,
    title: on ? '这个会话会推送到手机（点一下关闭）' : '这个会话不推送（点一下打开）',
    html: icon(on ? 'bell' : 'bellOff'),
  });
  bell.addEventListener('click', async (e) => {
    e.stopPropagation();
    let needMaster = false;
    if (!on && !(state.settings.mobile && state.settings.mobile.enabled)) {
      // 总开关是关的：这次点铃铛顺手把它打开，并说明一下
      needMaster = true;
      state.settings = await api.settings.save({
        ...state.settings,
        mobile: { ...(state.settings.mobile || {}), enabled: true },
      });
    }
    const next = await api.push.set(s.id, !on);
    s.push = next;
    toast(next
      ? `已开启推送：${s.name}（${granularityLabel()}${needMaster ? '，同时打开了总开关' : ''}）`
      : `已关闭推送：${s.name}`);
    renderSidebar();
    renderHead();
  });
  return bell;
}

function granularityLabel() {
  const g = (state.settings.mobile && state.settings.mobile.granularity) || 'task';
  return g === 'turn' ? '对话级' : '任务级';
}


/* ------------------------------------------------------------------ */
/* 头部 / 状态栏                                                        */
/* ------------------------------------------------------------------ */

function renderHead() {
  const head = $('#session-head');
  const s = state.sessions.get(state.activeId);
  head.innerHTML = '';

  if (state.view !== 'sessions' && state.view !== 'projects') {
    const titles = { timeline: '会话活动时间线', about: '关于 AgentHub', suppliers: '模型供应商', usage: 'API Token 用量' };
    head.append(h('div', { class: 'title' }, h('b', {}, titles[state.view] || '')));
    head.append(h('div', { class: 'spacer' }));
    return;
  }

  if (!s) {
    head.append(h('div', { class: 'title' }, h('b', {}, '未选择会话')));
    head.append(h('div', { class: 'spacer' }));
    return;
  }

  head.append(h('div', { class: 'title' },
    h('b', {}, s.customName || s.name),   // 重命名过的会话，标题也要跟着变
    h('span', {}, s.cwd)));
  head.append(h('div', { class: 'spacer' }));

  // 模型切换：同一会话里直接换（Claude Code 会收到 /model xxx）
  head.append(modelSwitchControl(s));

  // 子代理胶囊（Claude Code 的 Task 派生）：有才显示；还有在跑的时候呼吸
  if (s.tool === 'claude' && s.cliSessionId) {
    const subs = state.subagents.get(s.id);
    if (subs === undefined) refreshSubagents(s);
    else if (subs.length) {
      const busy = subs.some((x) => !x.finished);
      if (busy) refreshSubagents(s);
      head.append(h('button', {
        class: 'subagent-pill' + (busy ? ' breathing' : ''),
        title: '查看这个会话派生的子代理（只读）',
        onclick: () => openSubagentsFlow(s),
      },
        h('span', { class: 'dot ' + (busy ? 'running' : 'exited') }),
        `子代理 ${subs.length}`));
    }
  }

  const pill = h('span', { class: `pill ${s.status}` },
    h('span', { class: 'dot' }),
    h('span', {}, s.status === 'running' ? '运行中' : '已退出'));
  head.append(pill);

  head.append(h('div', { class: 'actions' },
    h('button', {
      class: `push-btn big${s.push ? ' on' : ''}`,
      title: s.push
        ? `这个会话会推送到手机（${granularityLabel()}）`
        : '这个会话不推送，点一下打开',
      html: icon(s.push ? 'bell' : 'bellOff'),
      onclick: () => pushBell(s).click(),
    }),
    iconBtn('external', '独立窗口', () => openInTerminal(s)),
    iconBtn('folder', '打开目录', () => api.shell.openPath(s.cwd)),
    s.status === 'running'
      ? iconBtn('stop', '结束', () => api.sessions.stop(s.id), 'danger')
      : iconBtn('restart', '继续', () => restartSession(s)),
    h('button', { class: 'btn icon', title: '更多', onclick: (e) => showSessionMenu(e, s), html: icon('more') })));
}

/**
 * 会话头部的模型切换器：列出所有启用的供应商 × 模型。
 * 同一供应商内换模型 → 往终端敲 /model（不打断）；
 * 换到另一家供应商 → 原地重启并续上会话。
 */
function modelSwitchControl(s) {
  const wrap = h('div', { class: 'model-switch' });
  const sel = h('select', { title: '在当前会话里切换模型' });

  for (const sup of state.suppliers) {
    if (sup.enabled === false) continue;
    const models = (sup.models || []).filter((m) => m.name && m.enabled !== false);
    const group = h('optgroup', { label: sup.name });
    for (const m of models) {
      group.append(h('option', {
        value: `${sup.id}::${m.name}`,
        selected: (s.supplierId ? s.supplierId === sup.id : state.activeSupplierId === sup.id) && s.model === m.name,
      }, m.name));
    }
    if (!models.length) continue;
    sel.append(group);
  }

  // 当前模型不在列表里（比如手填的），补一个
  if (s.model && !sel.querySelector(`option[value="${CSS.escape(`${s.supplierId}::${s.model}`)}"]`)) {
    sel.append(h('option', { value: `${s.supplierId}::${s.model}`, selected: true }, s.model));
  }

  sel.addEventListener('change', async () => {
    const [supplierId, model] = sel.value.split('::');
    const sameSupplier = supplierId === s.supplierId;
    if (!sameSupplier) {
      const ok = await confirmDlg({
        title: '切换供应商',
        message: `「${s.model || '当前模型'}」→「${model}」\n\n` +
          `这属于换供应商，运行中的终端没法改环境变量，会原地重启这个会话` +
          `（尽量用会话 ID 续上之前的对话）。继续吗？`,
        okText: '继续',
      });
      if (!ok) { renderHead(); return; }
    }
    const updated = await api.sessions.setModel(s.id, { supplierId, model });
    if (updated) {
      upsertSession(updated);
      const last = (updated.modelSwitchLog || []).slice(-1)[0] || {};
      if (sameSupplier) {
        toast(`已切换到 ${model}（已发送 /model 给终端）`);
      } else if (last.restarted && last.resumed) {
        toast(`已换到 ${model}，会话已重启并继承上文`);
      } else if (last.restarted) {
        toast(`已换到 ${model}（这个会话还没有上文，已重新启动）`);
      } else {
        toast(`已换到 ${model}`);
      }
    }
  });

  wrap.append(h('span', { class: 'ms-dot', style: { background: s.modelColor || 'var(--accent)' } }), sel);
  return wrap;
}

/** 带图标的按钮 */
function iconBtn(name, title, onclick, extra = '') {
  const b = h('button', { class: `btn ${extra}`.trim(), title, onclick });
  b.append(h('span', { html: icon(name) }));
  b.append(h('span', {}, title));
  return b;
}

function renderStatus() {
  const all = state.order.map((id) => state.sessions.get(id)).filter(Boolean);
  const running = all.filter((s) => s.status === 'running').length;
  $('#sb-sessions').textContent = `${running} 运行 / ${all.length} 个会话`;
  const sbSum = $('#sb-sum');
  if (sbSum) sbSum.classList.toggle('on', running > 0);
  const s = state.sessions.get(state.activeId);
  // 没选中会话时工具 / 目录两枚 chip 直接不显示（一排「—」胶囊没意义）
  $('#sb-tool').style.display = s ? '' : 'none';
  $('#sb-cwd').style.display = s ? '' : 'none';
  $('#sb-tool').textContent = s ? `${s.tool}${s.model ? ' · ' + s.model : ''}` : '—';
  $('#sb-cwd').textContent = s ? s.cwd : '—';
  // 标题栏的运行状态胶囊
  const tb = $('#tb-running');
  if (tb) {
    tb.classList.toggle('on', running > 0);
    const t = $('#tb-running-text');
    if (t) t.textContent = running > 0 ? `${running} 运行中` : '空闲';
  }

  const ime = $('#sb-ime');
  const composing = state.ime === 'composing';
  // 常态不占位置，只在输入法组字中显示
  ime.style.display = composing ? '' : 'none';
  ime.querySelector('.dot').className = `dot ${composing ? 'ime' : 'ok'}`;
  ime.querySelector('span:last-child').textContent = composing ? '输入法组字中' : '';
}

function showSessionMenu(e, s) {
  e.stopPropagation();
  const items = [
    { label: '复制工作目录', run: () => navigator.clipboard.writeText(s.cwd) },
    { label: '在资源管理器中打开', run: () => api.shell.openPath(s.cwd) },
    { label: '在独立终端窗口打开', run: () => openInTerminal(s) },
    { label: '复制会话 ID', run: () => navigator.clipboard.writeText(s.cliSessionId || '') },
    { label: '定时任务…', run: () => showSchedules({ session: s, api }) },
    ...(s.tool === 'claude' && s.cliSessionId ? [{ label: '从此会话分叉', run: () => forkSession(s) }] : []),
    { label: '复制全部终端输出', run: () => copySessionOutput(s) },
    { label: '导出终端输出…', run: () => exportSessionOutput(s) },
    {
      label: '固定这个组合（点图标直接启动）',
      run: async () => {
        state.pins = await api.pins.add({
          name: s.name,
          cwd: s.cwd,
          tool: s.tool,
          supplierId: s.supplierId || state.activeSupplierId || '',
          model: s.model || '',
          effort: s.effort || '',
        });
        renderSidebar();
        toast('已固定到侧栏顶部，点图标即可启动');
      },
    },
    { label: '结束会话（保留在列表里）', run: () => api.sessions.stop(s.id) },
    {
      label: '删除会话',
      danger: true,
      run: async () => {
        const running = s.status === 'running';
        const ok = await confirmDlg({
          title: '删除会话',
          message: `删除会话「${s.name}」？` +
            (running ? '\n\n会先结束正在运行的进程。' : '') +
            '\n\n备注按目录保留，不会丢。',
          okText: '删除',
          danger: true,
        });
        if (ok) await api.sessions.remove(s.id);
      },
    },
  ];
  openMenu(e.clientX, e.clientY, items);
}

/** 轻量浮动菜单 */
let menuEl = null;
function openMenu(x, y, items) {
  closeMenu();
  menuEl = h('div', { class: 'menu' });
  for (const it of items) {
    const row = h('div', { class: `menu-item${it.danger ? ' danger' : ''}` }, it.label);
    row.addEventListener('click', () => { closeMenu(); it.run(); });
    menuEl.append(row);
  }
  document.body.append(menuEl);
  const box = menuEl.getBoundingClientRect();
  menuEl.style.left = `${Math.min(x, window.innerWidth - box.width - 8)}px`;
  menuEl.style.top = `${Math.min(y, window.innerHeight - box.height - 8)}px`;
  setTimeout(() => document.addEventListener('click', closeMenu, { once: true }), 0);
}

function closeMenu() {
  if (menuEl) { menuEl.remove(); menuEl = null; }
}

/* ------------------------------------------------------------------ */
/* 主区域                                                              */
/* ------------------------------------------------------------------ */

function renderMain() {
  const isSpecial = state.view !== 'sessions' && state.view !== 'projects';
  const activeSession = state.sessions.get(state.activeId);
  $$('.panel').forEach((p) => p.classList.remove('active'));
  // 特殊视图、或者还没选中会话（欢迎页）时都不显示页签
  $$('.tabs').forEach((t) => t.style.display = (isSpecial || !activeSession) ? 'none' : '');

  if (state.view === 'suppliers') {
    $('.panel[data-panel="overview"]').classList.add('active');
    renderSuppliers($('#ov'), {
      suppliers: state.suppliers,
      activeId: state.activeSupplierId,
      onActivate: async (sup) => {
        state.activeSupplierId = sup.id;
        await api.suppliers.setActive(sup.id);
        state.settings = { ...state.settings, activeSupplierId: sup.id };
        renderSidebar();
        renderMain();
        toast(`当前供应商：${sup.name}`);
      },
      onToggle: async (sup) => {
        await api.suppliers.upsert({ ...sup, enabled: sup.enabled === false });
        state.suppliers = await api.suppliers.list();
        state.providers = state.suppliers;
        renderSidebar();
        renderMain();
      },
      onEdit: (sup) => showSupplierEditor(sup),
      onAdd: () => showSupplierEditor(null),
      onRemove: async (sup) => {
        const ok = await confirmDlg({
          title: '删除供应商',
          message: `删除供应商「${sup.name}」？\n\n只删本机这份配置，不会动你的 API 账户。`,
          okText: '删除',
          danger: true,
        });
        if (!ok) return;
        state.suppliers = await api.suppliers.remove(sup.id);
        state.providers = state.suppliers;
        state.settings = await api.settings.get();
        state.activeSupplierId = state.settings.activeSupplierId || (state.suppliers[0] && state.suppliers[0].id) || '';
        renderSidebar();
        renderMain();
        toast(`已删除供应商：${sup.name}`);
      },
      onOpenConsole: (url) => api.sessions.openConsole(url),
      onCopyToken: async (token) => {
        await navigator.clipboard.writeText(token || '');
        toast(token ? 'Token 已复制' : '这家还没有 Token');
      },
    });
    return;
  }

  if (state.view === 'usage') {
    $('.panel[data-panel="overview"]').classList.add('active');
    const u = state.usage || { byModel: {}, byDay: {}, totals: {} };
    renderUsage($('#ov'), {
      byModel: u.byModel,
      byDay: u.byDay,
      totals: u.totals,
      days: 30,
      colors: modelColors(),
      scanning: !!state.usageScanning,
      onScan: () => scanUsage(),
      onReset: async () => {
        const ok = await confirmDlg({
          title: '清零用量账本',
          message: '清零本地用量账本吗？\n\n不会删 CLI 的会话记录，重新扫描还会算回来。',
          okText: '清零',
          danger: true,
        });
        if (!ok) return;
        await api.usage.reset();
        await scanUsage();
      },
    });

    // 套餐余量（MiniMax 之类）
    const qHost = h('div', { class: 'q-host' });
    $('#ov').append(qHost);
    renderQuota(qHost, {
      quota: state.quota,
      loading: state.quotaLoading,
      error: state.quotaError,
      supplier: state.suppliers.find((x) => x.id === state.quotaSupplierId) || null,
      suppliers: state.suppliers.filter((x) => x.enabled !== false && x.token),
      onRefresh: () => loadQuota(state.quotaSupplierId),
      onPick: (id) => { state.quotaSupplierId = id; loadQuota(id); },
    });

    // 第一次进来自动查一次余量、扫一次用量
    if (!state.quota && !state.quotaLoading && !state.quotaError) {
      loadQuota(state.quotaSupplierId || state.activeSupplierId);
    }
    if (!state.usage && !state.usageScanning) {
      state.usageScanning = true;
      api.usage.scan(30).then((r) => { state.usage = r; }).finally(() => {
        state.usageScanning = false;
        if (state.view === 'usage') renderMain();
      });
    }
    return;
  }

  if (state.view === 'timeline') {
    $('.panel[data-panel="overview"]').classList.add('active');
    const host = $('#ov');
    host.innerHTML = '';
    renderTimeline(host, state.order.map((id) => state.sessions.get(id)).filter(Boolean), Date.now(), modelColors(), {
      spanMs: state.timelineSpan || 0,
      onScale: (ms) => {
        state.timelineSpan = ms;
        renderMain();
      },
      onRefresh: () => renderMain(),
      onSelect: (id) => openSession(id),
    });
    return;
  }

  if (state.view === 'about') {
    $('.panel[data-panel="overview"]').classList.add('active');
    const host = $('#ov');
    host.innerHTML = '';
    host.append(h('h3', {}, 'AgentHub'));
    const dl = h('dl', { class: 'kv' });
    const info = state.info || {};
    for (const [k, v] of [
      ['版本', info.version || '—'],
      ['Tauri', info.tauri || '—'],
      ['后端', info.rust || '—'],
      ['终端', 'xterm.js + portable-pty（ConPTY）'],
      ['输入法', 'xterm.js 原生处理组字，中文输入正常'],
      ['配置', `${info.home || ''}\\agenthub.json`],
    ]) dl.append(h('dt', {}, k), h('dd', {}, String(v)));
    host.append(dl);

    host.append(h('h3', {}, '可用命令行工具'));
    const dl2 = h('dl', { class: 'kv' });
    for (const t of Object.values(state.tools)) {
      dl2.append(h('dt', {}, t.label), h('dd', {}, t.path || '未安装'));
    }
    host.append(dl2);
    return;
  }

  const s = state.sessions.get(state.activeId);
  if (!s) {
    $('.panel[data-panel="overview"]').classList.add('active');
    renderWelcome($('#ov'), {
      onNew: () => newSession(),
      onOpenDir: async (dir) => {
        const target = dir || await api.dialog.pickDir();
        if (target) newSession(target);
      },
      projects: state.projects,
    });
    return;
  }

  if (state.tab === 'terminal') {
    $('.panel[data-panel="terminal"]').classList.add('active');
    // 待审批提示条（hook 触发的 pendingApproval）
    renderApprovalBar(s);
    const freshTerminal = !terms.has(s.id);
    terms.ensure(s.id);
    // 重启应用后恢复的历史输出：只补一次
    if (s.outputSize && !state.replayed.has(s.id)) {
      state.replayed.add(s.id);
      api.sessions.snapshot(s.id).then((text) => {
        if (text) terms.preload(s.id, text);
      }).catch(() => {});
    }
    terms.show(s.id);
    requestAnimationFrame(() => {
      const size = terms.fit(s.id);
      if (size) api.sessions.resize(s.id, size.cols, size.rows);
    });
    // 终端是刚建出来的（之前在别的页签上，现在才切回来）：
    // CLI 可能早就打开了焦点上报，但没人告诉过它「终端有焦点」——补一次
    if (freshTerminal && s.status === 'running') terms.handshake(s.id);
  } else if (state.tab === 'overview') {
    $('.panel[data-panel="overview"]').classList.add('active');
    const sup = state.suppliers.find((x) => x.id === (s.supplierId || state.activeSupplierId));
    const limit = Number(sup && sup.contextLimit) || 200000;
    const ov = overviewFor(s);
    renderOverview($('#ov'), s, state.order.map((id) => state.sessions.get(id)).filter(Boolean), ov ? { ...ov, limit } : null);
  } else if (state.tab === 'chat') {
    $('.panel[data-panel="chat"]').classList.add('active');
    loadChat(s);
  } else if (state.tab === 'notes') {
    $('.panel[data-panel="notes"]').classList.add('active');
    $('#notes-input').value = s.note || '';
    $('#notes-saved').textContent = '';
  }
}

async function loadQuota(supplierId) {
  state.quotaSupplierId = supplierId || state.quotaSupplierId || state.activeSupplierId || '';
  state.quotaLoading = true;
  state.quotaError = '';
  if (state.view === 'usage') renderMain();
  try {
    state.quota = await api.quota.fetch(state.quotaSupplierId);
    state.quotaError = state.quota && state.quota.ok ? '' : (state.quota && state.quota.error) || '查询失败';
  } catch (err) {
    state.quota = null;
    state.quotaError = String((err && err.message) || err);
  }
  state.quotaLoading = false;
  if (state.view === 'usage') renderMain();
}

async function scanUsage() {
  // 扫描要几秒：用骨架屏占位，别让页面空着
  state.usageScanning = true;
  if (state.view === 'usage') renderMain();
  toast('正在扫描 Claude / Codex 的会话记录…');
  try {
    state.usage = await api.usage.scan(30);
    renderSidebar();
    if (state.view === 'usage') renderMain();
    toast(`已统计 ${state.usage.totals.requests} 次模型调用`);
  } finally {
    state.usageScanning = false;
    if (state.view === 'usage') renderMain();
  }
}

async function showSupplierEditor(sup) {
  const res = await showSupplierDialog({ supplier: sup });
  if (!res) return;
  await api.suppliers.upsert(res);
  state.suppliers = await api.suppliers.list();
  state.providers = state.suppliers;
  renderSidebar();
  renderMain();
  toast(sup ? '供应商已更新' : '供应商已添加');
}

async function loadChat(s) {
  const key = `${s.id}:${s.cliSessionId}`;
  const cached = state.chatCache.get(key);
  if (cached) { renderChat($('#chat'), cached.messages, cached.error); return; }
  renderChat($('#chat'), [], null);
  const res = await api.sessions.history({ cwd: s.cwd, tool: s.tool, cliSessionId: s.cliSessionId });
  state.chatCache.set(key, res);
  if (state.activeId === s.id && state.tab === 'chat') {
    renderChat($('#chat'), res.messages, res.error);
  }
}

/* ------------------------------------------------------------------ */
/* 操作                                                                */
/* ------------------------------------------------------------------ */

/**
 * 让 CLI 把光标放回输入框。
 *
 * TUI（Claude Code / Codex）只有在收到「焦点变化」时才会把光标从状态行末尾
 * （屏幕最右侧）放回输入框；光标不在输入框，输入法的候选窗就跑到最右边。
 * CLI 首帧渲染会把光标又挪走，所以启动后按时间点补几次「重新聚焦」。
 */
function nudgeFocus(sessionId) {
  // 只在启动后检查一次：光标真被甩到最右才拉回来（maybeRefocus 内部有冷却）
  [1500, 4000].forEach((ms) => {
    setTimeout(() => {
      const s = state.sessions.get(sessionId);
      if (!s || s.status !== 'running') return;
      if (state.activeId !== sessionId) return;
      if (state.ime === 'composing') return;      // 用户正在组字，别打断
      terms.maybeRefocus(sessionId);
    }, ms);
  });
}

/**
 * 把攒着的输入补发给刚起来的 CLI。
 *
 * 场景：刚点开一个恢复的会话，CLI 进程还没起来（要 1~3 秒），
 * 这时候打的字会被后端丢掉（pty 还不存在）。这里等它跑起来再补回去。
 */
function flushPendingWrites(sessionId) {
  const data = state.pendingWrites.get(sessionId);
  if (!data) return;
  state.pendingWrites.delete(sessionId);
  api.sessions.write(sessionId, data);
}

function selectSession(id, opts = {}) {
  state.activeId = id;
  // 切到哪个会话，哪个会话的「未读 / 完成」就清掉
  state.unread.delete(id);
  state.done.delete(id);
  updateTitleBadge();
  renderSidebar();
  renderHead();
  renderStatus();
  renderMain();
  scheduleUiSave();
  // 切到会话时把焦点给终端：CLI 收到焦点序列才会把光标放回输入框，
  // 否则输入法候选窗会停在屏幕最右侧
  if (opts.focus !== false) {
    setTimeout(() => {
      terms.focus(id);
      nudgeFocus(id);
    }, 60);
  }
}

async function newSession(cwd) {
  if (typeof cwd !== 'string') cwd = '';
  // 供应商/模型可能刚在「模型供应商」里改过：每次打开弹窗前重新拉一份，避免用启动时的旧列表
  state.providers = await api.suppliers.list();
  state.suppliers = state.providers;
  const payload = await showNewSession({
    settings: state.settings, projects: state.projects, cwd, api,
    providers: state.providers, templates: state.templates,
  });
  if (!payload) return;
  try {
    const session = await api.sessions.start({
      ...payload,
      ...terms.size(),          // 按终端实际尺寸启动，避免 CLI 排版错位
    });
    state.projects = await api.projects.add(payload.cwd);
    upsertSession(session);
    selectSession(session.id, { focus: true });
    // CLI 起来后补一次「焦点进入」序列（见 TerminalManager.handshake 的说明）
    terms.handshake(session.id);
    state.view = 'sessions';
    $$('.activity .act').forEach((b) => b.classList.toggle('active', b.dataset.view === 'sessions'));
    renderSidebar();
    renderMain();
    toast(`已启动 ${session.name}`);
  } catch (err) {
    toast(`启动失败：${err.message || err}`);
  }
}

async function restartSession(s) {
  try {
    // 原地恢复：会话 ID 不变、历史输出留着、CLI 用 --resume 接回上次的对话
    const session = await api.sessions.resume(s.id);
    if (!session) throw new Error('会话不存在');
    upsertSession(session);
    selectSession(s.id, { focus: true });
    // CLI 是新起的进程：等它打开焦点上报后，补一次「焦点进入」序列，
    // 否则它的输入框不收字（恢复会话必现的坑）
    terms.handshake(s.id);
    toast(`已接着上次的会话继续：${session.name}`);
  } catch (err) {
    toast(`启动失败：${err.message || err}`);
  }
}

/**
 * 点开一个会话。
 *  - 运行中：只是切过去看
 *  - 已退出（含重启 App 之后恢复的）：原地把它接着跑起来 ——
 *    同一个会话 ID、同一份历史输出，CLI 用 --resume 接回上次的对话，
 *    不是另开一个新会话。
 */
async function openSession(id) {
  const s = state.sessions.get(id);
  if (!s) return;
  selectSession(id);
  if (s.status === 'running') return;
  try {
    const session = await api.sessions.resume(id);
    if (!session) return;
    upsertSession(session);
    selectSession(id, { focus: true });
    // CLI 是新起的进程：等它打开焦点上报后，补一次「焦点进入」序列，
    // 否则它的输入框不收字（恢复会话必现的坑）
    terms.handshake(id);
    toast(`已接着上次的会话继续：${session.name}`);
  } catch (err) {
    toast(`启动失败：${err.message || err}`);
  }
}

async function openInTerminal(s) {
  const res = await api.sessions.openExternal(s);
  if (res && res.ok) toast('已在独立 Windows Terminal 窗口打开');
  else if (res && res.reason) toast(res.reason);
}

/** 某个会话当前能拿到的终端输出文字（优先 xterm 缓冲区，其次后端留的尾部输出） */
function sessionOutputText(s) {
  if (!s) return '';
  return terms.bufferText(s.id) || s.output || '';
}

async function copySessionOutput(s) {
  const text = sessionOutputText(s);
  if (!text) { toast('这个会话还没有输出'); return; }
  try {
    await api.clipboard.write(text);
    toast(`已复制全部输出（${text.length} 个字符）`);
  } catch {
    toast('复制失败');
  }
}

async function exportSessionOutput(s) {
  const text = sessionOutputText(s);
  if (!text) { toast('这个会话还没有输出'); return; }
  const res = await api.sessions.export({ name: `${s.customName || s.name || 'session'}.txt`, text });
  if (res && res.ok) toast(`已导出到 ${res.path}`);
  else if (res && !res.canceled) toast('导出失败：' + ((res && res.error) || '未知错误'));
}

/**
 * 命令面板：把「会话 / 供应商 / 模型 / 动作」都放进一个模糊搜索框。
 * 这个项目里「供应商 × 模型」的组合很多，用面板比点三层菜单快得多。
 */
function openCommandPalette() {
  const cmds = [];
  // 会话
  for (const s of state.order.map((id) => state.sessions.get(id)).filter(Boolean)) {
    cmds.push({
      title: s.name,
      sub: `${s.tool}${s.model ? ' · ' + s.model : ''} · ${shortPath(s.cwd, 2)}`,
      hint: s.status === 'running' ? '运行中' : '已退出',
      run: () => openSession(s.id),
    });
  }
  // 供应商
  for (const sup of state.suppliers) {
    cmds.push({
      title: `供应商：${sup.name}`,
      sub: (sup.models || []).filter((m) => m.name).map((m) => m.name).join(' · '),
      hint: sup.id === state.activeSupplierId ? '当前' : '设为当前',
      run: async () => {
        state.activeSupplierId = sup.id;
        await api.suppliers.setActive(sup.id);
        renderSidebar();
        renderMain();
        toast(`当前供应商：${sup.name}`);
      },
    });
  }
  // 模型（换当前会话的模型）
  const cur = state.sessions.get(state.activeId);
  if (cur) {
    for (const sup of state.suppliers) {
      for (const m of (sup.models || []).filter((x) => x.name)) {
        cmds.push({
          title: `模型：${m.name}`,
          sub: `${sup.name} · 用于会话「${cur.name}」`,
          hint: cur.model === m.name ? '当前' : '切换',
          run: async () => {
            const res = await api.sessions.setModel(cur.id, { supplierId: sup.id, model: m.name });
            if (res) {
              upsertSession(res);
              selectSession(cur.id);
              toast(`已切换到 ${m.name}`);
            }
          },
        });
      }
    }
  }
  // 动作
  cmds.push({ title: '新建会话', sub: 'Ctrl+N', run: () => newSession() });
  cmds.push({ title: '打开设置', sub: 'Ctrl+,', run: () => openSettings() });
  cmds.push({ title: '键盘快捷键', sub: '速查表', run: () => showShortcuts() });
  cmds.push({ title: '切换到：会话', sub: 'Ctrl+1', run: () => switchView('sessions') });
  cmds.push({ title: '切换到：工程目录', sub: 'Ctrl+2', run: () => switchView('projects') });
  cmds.push({ title: '切换到：活动时间线', sub: 'Ctrl+3', run: () => switchView('timeline') });
  cmds.push({ title: '切换到：模型供应商', sub: 'Ctrl+4', run: () => switchView('suppliers') });
  cmds.push({ title: '切换到：API 用量', sub: 'Ctrl+5', run: () => switchView('usage') });
  cmds.push({
    title: '重新扫描用量',
    run: () => scanUsage(),
  });
  if (cur) {
    cmds.push({
      title: '在独立终端窗口打开当前会话',
      run: () => openInTerminal(cur),
    });
    cmds.push({
      title: '复制当前会话的全部终端输出',
      run: () => copySessionOutput(cur),
    });
    cmds.push({
      title: '导出当前会话的终端输出…',
      run: () => exportSessionOutput(cur),
    });
    cmds.push({
      title: '放大终端字号',
      sub: 'Ctrl+= / Ctrl+滚轮',
      run: () => zoomTerminal(1),
    });
    cmds.push({
      title: '缩小终端字号',
      sub: 'Ctrl+- / Ctrl+滚轮',
      run: () => zoomTerminal(-1),
    });
    cmds.push({
      title: '终端字号恢复默认',
      sub: 'Ctrl+0',
      run: () => zoomTerminal(0),
    });
    cmds.push({
      title: '结束当前会话',
      run: async () => { await api.sessions.stop(cur.id); },
    });
  }
  openPalette(cmds);
}

async function openSettings() {
  const patch = await showSettings({
    settings: state.settings, providers: state.providers, api,
  });
  if (!patch) return;
  state.settings = await api.settings.save(patch);
  // 保存后重新拉一份：settings.save 是浅合并，但 state 里可能有旧值
  state.settings = await api.settings.get();
  state.providers = await api.providers.list();
  state.suppliers = state.providers;
  state.settings = await api.settings.get();
  state.activeSupplierId = state.settings.activeSupplierId || (state.suppliers[0] && state.suppliers[0].id) || '';
  applyAccent(state.settings.accent);
  toast('设置已保存');
}

init();
