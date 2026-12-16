import { $, $$, h, toast, fmtClock, shortPath } from './util.js';
import { TerminalManager } from './terminal.js';
import { renderTimeline } from './timeline.js';
import { renderOverview, renderChat, renderWelcome, renderSuppliers, renderUsage, renderQuota } from './panels.js';
import { showNewSession, showSettings, showSupplierDialog } from './dialog.js';
import { icon } from './icons.js';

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
};

const terms = new TerminalManager($('#term-wrap'), {
  onData: (id, data) => api.sessions.write(id, data),
  onIme: (s) => { state.ime = s; renderStatus(); },
  onPaste: (id, text) => {
    const lines = String(text).split(/\r?\n/).length;
    toast(`已粘贴 ${text.length} 个字符${lines > 1 ? `（${lines} 行）` : ''}`);
  },
});

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

async function init() {
  state.settings = await api.settings.get();
  state.projects = await api.projects.list();
  state.suppliers = await api.suppliers.list();
  state.activeSupplierId = (state.settings && state.settings.activeSupplierId) || (state.suppliers[0] && state.suppliers[0].id) || '';
  state.providers = state.suppliers;
  state.templates = await api.templates.list();
  state.pins = await api.pins.list();
  state.info = await api.info();
  state.tools = state.info.tools || {};

  // 填充图标
  $$('[data-icon]').forEach((el) => { el.innerHTML = icon(el.dataset.icon); });
  bootAnimation();

  api.sessions.onEvent(onSessionEvent);
  api.push.onResult((r) => { if (r && !r.ok) toast(r.msg); });

  // 上次运行留下的会话（含历史输出和对话记录）——启动时加载一次
  const existing = await api.sessions.list();
  for (const s of existing) {
    if (!state.sessions.has(s.id)) state.order.push(s.id);
    state.sessions.set(s.id, s);
  }

  wireUi();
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

  $$('.activity .act').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.view = btn.dataset.view;
      $$('.activity .act').forEach((b) => b.classList.toggle('active', b === btn));
      renderSidebar();
      renderHead();
      renderMain();
    });
  });

  $$('.tabs .tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tab = btn.dataset.tab;
      $$('.tabs .tab').forEach((b) => b.classList.toggle('active', b === btn));
      renderMain();
    });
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

  document.addEventListener('keydown', (e) => {
    // 输入法组字时（打完拼音还没选词）不触发快捷键
    if (e.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); newSession(); }
    if (e.ctrlKey && e.key === ',') { e.preventDefault(); openSettings(); }
  });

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

/** 模型名 → 颜色（来自供应商配置，甘特图和用量图共用） */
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

  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    splash.classList.add('leaving');
    setTimeout(() => splash.remove(), 480);
    setTimeout(() => app.classList.remove('booting'), 2400);
  };

  splash.addEventListener('click', finish);
  // 参考 Antigravity 的节奏：标记描线 → 字标 → 扫描线 → 工作区错峰入场
  setTimeout(finish, 1900);
}

/* ------------------------------------------------------------------ */
/* 会话事件                                                            */
/* ------------------------------------------------------------------ */

function onSessionEvent(evt) {
  if (!evt) return;
  if (evt.type === 'data') {
    terms.write(evt.id, evt.data);
    terms.notifyData(evt.id);      // 画完之后检查光标位置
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

  // 还没有选中会话时，自动选上最新的一个（并把焦点给终端，光标才会落在输入框）
  if (!state.activeId) {
    selectSession(session.id, { focus: true });
    return;
  }

  renderSidebar();
  renderHead();
  renderStatus();
  if (session.id === state.activeId) {
    if (state.view === 'timeline') renderMain();
    else if (state.tab === 'overview') renderMain();
  }
}

/* ------------------------------------------------------------------ */
/* 侧边栏                                                              */
/* ------------------------------------------------------------------ */

function renderSidebar() {
  const list = $('#sidebar-list');
  const title = $('#sidebar-title');
  list.innerHTML = '';

  // 顶部固定区：点图标直接启动
  list.append(pinnedBar());

  if (state.view === 'sessions') {
    title.textContent = '会话';
    const sessions = state.order.map((id) => state.sessions.get(id)).filter(Boolean);
    $('#sidebar-count').textContent = String(sessions.length);
    if (!sessions.length) {
      list.append(h('div', { class: 'empty-hint' }, '还没有会话。点右上角「新建会话」。'));
      return;
    }
    // 按工作目录分组
    const groups = new Map();
    for (const s of sessions) {
      const key = s.cwd || '未知目录';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(s);
    }
    for (const [dir, items] of groups) {
      list.append(h('div', { class: 'group-label' }, h('span', {}, shortPath(dir, 2))));
      for (const s of items) list.append(sessionItem(s));
    }
    return;
  }

  if (state.view === 'projects') {
    title.textContent = '工程目录';
    $('#sidebar-count').textContent = String(state.projects.length);
    if (!state.projects.length) {
      list.append(h('div', { class: 'empty-hint' }, '还没有常用目录。点右上角「打开目录」。'));
      return;
    }
    for (const p of state.projects) {
      const item = h('button', { class: 'item', title: p.path },
        h('span', { class: 'dot running' }),
        h('span', { class: 'body-txt' },
          h('span', { class: 't1' }, p.name),
          h('span', { class: 't2' }, p.path)),
        launchIcons(p.path, state.activeSupplierId, ''));
      item.addEventListener('click', () => newSession(p.path));
      item.addEventListener('contextmenu', async (e) => {
        e.preventDefault();
        state.projects = await api.projects.remove(p.path);
        renderSidebar();
      });
      list.append(item);
    }
    return;
  }

  if (state.view === 'suppliers') {
    title.textContent = '模型供应商';
    $('#sidebar-count').textContent = String(state.suppliers.length);
    if (!state.suppliers.length) {
      list.append(h('div', { class: 'empty-hint' }, '还没有供应商。右侧点「新增供应商」，或在设置里导入。'));
      return;
    }
    for (const s of state.suppliers) {
      const isActive = s.id === state.activeSupplierId;
      const item = h('button', { class: `item${isActive ? ' active' : ''}`, title: s.name },
        h('span', { class: `dot ${s.enabled === false ? 'exited' : 'running'}` }),
        h('span', { class: 'body-txt' },
          h('span', { class: 't1' }, s.name),
          h('span', { class: 't2' }, (s.models || []).filter((m) => m.name).map((m) => m.name).join(' · '))),
        s.score != null ? h('span', { class: 'badge' }, `★${s.score}`) : null);
      item.addEventListener('click', async () => {
        state.activeSupplierId = s.id;
        await api.suppliers.setActive(s.id);
        renderSidebar();
        renderMain();
      });
      list.append(item);
    }
    return;
  }

  if (state.view === 'usage') {
    title.textContent = 'API 用量';
    const u = state.usage || {};
    const models = Object.keys(u.byModel || {});
    $('#sidebar-count').textContent = String(models.length);
    state.suppliers.slice(0, 12).forEach((sup) => {
      const own = (sup.models || []).filter((m) => m.name);
      if (!own.length) return;
      const item = h('button', { class: 'item', title: sup.name },
        h('span', { class: 'dot running' }),
        h('span', { class: 'body-txt' },
          h('span', { class: 't1' }, sup.name),
          h('span', { class: 't2' }, own.map((m) => m.name).join(' · '))));
      item.addEventListener('click', () => { state.view = 'suppliers'; renderSidebar(); renderHead(); renderMain(); });
      list.append(item);
    });
    return;
  }

  title.textContent = state.view === 'timeline' ? '时间线' : '关于';
  $('#sidebar-count').textContent = '';
  list.append(h('div', { class: 'empty-hint' },
    state.view === 'timeline' ? '右侧查看所有会话的活动时间线' : 'AgentHub · 多会话 AI CLI 管理器'));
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

function sessionItem(s) {
  const note = String(s.note || '').trim();
  const item = h('button', {
    class: `item${s.id === state.activeId ? ' active' : ''}`,
    title: note ? `${s.cwd}\n备注：${note}` : s.cwd,
    dataset: { sid: s.id },
  },
    h('span', { class: `dot ${s.status}` }),
    h('span', { class: 'body-txt' },
      h('span', { class: 't1' },
        h('span', { class: 't1-name' }, s.name),
        // 模型标签与启动图标占同一个位置：平时看模型，悬停变启动图标
        s.model ? h('span', { class: 't1-model' }, s.model) : null,
        launchIcons(s.cwd, s.supplierId, s.model)),
      h('span', { class: 't2' }, shortPath(s.cwd, 2)),
      // 备注单独一行：同一目录下多个会话靠它区分
      note ? h('span', { class: 't3', title: note }, note) : null),
    pushBell(s),
    h('span', { class: `badge ${s.tool}` }, s.tool === 'cmd' ? 'cmd' : s.tool));
  item.addEventListener('click', () => openSession(s.id));
  item.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openMenu(e.clientX, e.clientY, [
      { label: '删除会话', danger: true, run: async () => {
        if (confirm(`删除会话「${s.name}」？`)) await api.sessions.remove(s.id);
      } },
    ]);
  });
  return item;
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
    h('b', {}, s.name),
    h('span', {}, s.cwd)));
  head.append(h('div', { class: 'spacer' }));

  // 模型切换：同一会话里直接换（Claude Code 会收到 /model xxx）
  head.append(modelSwitchControl(s));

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
      const ok = confirm(
        `「${s.model || '当前模型'}」→「${model}」\n\n` +
        `这属于换供应商，运行中的终端没法改环境变量，会原地重启这个会话` +
        `（尽量用会话 ID 续上之前的对话）。继续吗？`);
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
  const s = state.sessions.get(state.activeId);
  $('#sb-tool').textContent = s ? `${s.tool}${s.model ? ' · ' + s.model : ''}` : '—';
  $('#sb-cwd').textContent = s ? s.cwd : '—';

  const ime = $('#sb-ime');
  const composing = state.ime === 'composing';
  ime.querySelector('.dot').className = `dot ${composing ? 'ime' : 'ok'}`;
  ime.querySelector('span:last-child').textContent = composing ? '输入法组字中' : '输入法就绪';
}

function showSessionMenu(e, s) {
  e.stopPropagation();
  const items = [
    { label: '复制工作目录', run: () => navigator.clipboard.writeText(s.cwd) },
    { label: '在资源管理器中打开', run: () => api.shell.openPath(s.cwd) },
    { label: '在独立终端窗口打开', run: () => openInTerminal(s) },
    { label: '复制会话 ID', run: () => navigator.clipboard.writeText(s.cliSessionId || '') },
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
        const ok = confirm(
          `删除会话「${s.name}」？\n\n` +
          (running ? '会先结束正在运行的进程。' : '') +
          '备注按目录保留，不会丢。',
        );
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
  $$('.panel').forEach((p) => p.classList.remove('active'));
  $$('.tabs').forEach((t) => t.style.display = isSpecial ? 'none' : '');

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
        if (!confirm(`删除供应商「${sup.name}」？\n\n只删本机这份配置，不会动你的 API 账户。`)) return;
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
      onScan: () => scanUsage(),
      onReset: async () => {
        if (!confirm('清零本地用量账本吗？（不会删 CLI 的会话记录，重新扫描还会算回来）')) return;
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
      ['Electron', info.electron || '—'],
      ['Node', info.node || '—'],
      ['终端', 'xterm.js + node-pty（ConPTY）'],
      ['输入法', 'xterm.js 原生处理组字，中文输入正常'],
      ['配置', `${info.home || ''}/agenthub.json`],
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
  } else if (state.tab === 'overview') {
    $('.panel[data-panel="overview"]').classList.add('active');
    renderOverview($('#ov'), s, state.order.map((id) => state.sessions.get(id)).filter(Boolean));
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
  toast('正在扫描 Claude / Codex 的会话记录…');
  state.usage = await api.usage.scan(30);
  renderSidebar();
  if (state.view === 'usage') renderMain();
  toast(`已统计 ${state.usage.totals.requests} 次模型调用`);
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

function selectSession(id, opts = {}) {
  state.activeId = id;
  state.chatCache.clear();
  renderSidebar();
  renderHead();
  renderStatus();
  renderMain();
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

async function openSettings() {
  const patch = await showSettings({
    settings: state.settings, providers: state.providers, api,
  });
  if (!patch) return;
  state.settings = await api.settings.save(patch);
  state.providers = await api.providers.list();
  state.suppliers = state.providers;
  state.settings = await api.settings.get();
  state.activeSupplierId = state.settings.activeSupplierId || (state.suppliers[0] && state.suppliers[0].id) || '';
  toast('设置已保存');
}

init();
