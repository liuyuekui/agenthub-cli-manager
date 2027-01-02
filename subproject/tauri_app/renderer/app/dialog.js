import { $, h, toast, fmtAgo, fmtTs } from './util.js';
import { renderChat } from './panels.js';

/** 通用弹窗：返回 Promise<表单值|null> */
export function openDialog({ title, sub, form, okText = '确定', onOk, danger = false, hideCancel = false }) {
  const mask = $('#mask');
  const dlg = $('#dialog');
  $('#dlg-title').textContent = title;
  $('#dlg-sub').textContent = sub || '';
  $('#dlg-sub').style.display = sub ? '' : 'none';
  const holder = $('#dlg-form');
  holder.innerHTML = '';
  holder.append(form);
  $('#dlg-ok').textContent = okText;
  $('#dlg-ok').classList.toggle('danger', !!danger);
  $('#dlg-cancel').style.display = hideCancel ? 'none' : '';
  mask.classList.add('show');
  setTimeout(() => {
    const first = holder.querySelector('input,select');
    if (first) first.focus();
  }, 30);

  return new Promise((resolve) => {
    const close = (val) => {
      mask.classList.remove('show');
      $('#dlg-ok').removeEventListener('click', onOkClick);
      $('#dlg-cancel').removeEventListener('click', onCancel);
      document.removeEventListener('keydown', onKey);
      resolve(val);
    };
    const onOkClick = async () => {
      const val = onOk ? await onOk() : null;
      if (val === false) return;         // 校验不通过，保持打开
      close(val || {});
    };
    const onCancel = () => close(null);
    const onKey = (e) => {
      // 输入法组字期间（选候选词按回车）不能当成「确认」
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') { e.preventDefault(); close(null); }
      if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') {
        e.preventDefault();
        onOkClick();
      }
    };
    $('#dlg-ok').addEventListener('click', onOkClick);
    $('#dlg-cancel').addEventListener('click', onCancel);
    document.addEventListener('keydown', onKey);
  });
}

/**
 * 自绘确认弹窗（替代原生 confirm()）。
 * 原生弹窗在 WebView2 里样式突兀、还会阻塞页面；统一走这个。
 * @returns {Promise<boolean>}
 */
export async function confirmDlg({ title = '请确认', message = '', okText = '确定', danger = false }) {
  const paras = String(message).split(/\n{2,}/).map((t) => t.trim()).filter(Boolean);
  const form = h('div', { class: 'confirm-msg' }, ...paras.map((p) => h('p', {}, p)));
  const res = await openDialog({ title, form, okText, danger, onOk: () => ({ ok: true }) });
  return !!res;
}

/**
 * 自绘输入弹窗（替代原生 prompt()）。
 * @returns {Promise<string|null>} 取消返回 null
 */
export async function promptDlg({ title = '请输入', label = '', value = '', placeholder = '', okText = '确定' }) {
  const input = h('input', { type: 'text', value, placeholder, spellcheck: 'false' });
  const form = h('div', { class: 'prompt-form' },
    label ? h('div', { class: 'hint' }, label) : null,
    input);
  const res = await openDialog({ title, form, okText, onOk: () => ({ value: input.value }) });
  return res ? res.value : null;
}

/** 快捷键速查（内容与 input/shortcuts.md 同步） */
const SHORTCUTS = [
  ['Ctrl + N', '新建会话'],
  ['Ctrl + K', '命令面板（会话 / 供应商 / 模型 / 动作）'],
  ['Ctrl + ,', '打开设置'],
  ['Ctrl + 1 … 6', '切换左侧视图'],
  ['Ctrl + Tab / Ctrl + Shift + Tab', '下一个 / 上一个会话'],
  ['Ctrl + = / Ctrl + - / Ctrl + 0', '终端字号 放大 / 缩小 / 复位'],
  ['Ctrl + 滚轮', '缩放终端字号'],
  ['Ctrl + Shift + F', '终端内搜索'],
  ['Ctrl + V / Ctrl + Shift + V', '粘贴'],
  ['Ctrl + Shift + C', '复制终端选区'],
  ['Esc', '关闭弹窗'],
  ['Enter', '确认弹窗（多行文本框内除外）'],
];

export async function showShortcuts() {
  const rows = SHORTCUTS.map(([k, v]) => h('div', { class: 'sc-row' }, h('kbd', {}, k), h('span', {}, v)));
  const form = h('div', { class: 'sc-list' }, ...rows);
  await openDialog({
    title: '键盘快捷键',
    sub: '完整说明见 input/shortcuts.md',
    form,
    okText: '关闭',
    hideCancel: true,
    onOk: () => ({}),
  });
}

function seg(options, value, onChange) {
  const el = h('div', { class: 'seg' });
  options.forEach((opt) => {
    const b = h('button', { type: 'button', class: opt.id === value ? 'on' : '' }, opt.label);
    b.addEventListener('click', () => {
      [...el.children].forEach((c) => c.classList.remove('on'));
      b.classList.add('on');
      onChange(opt.id);
    });
    el.append(b);
  });
  return el;
}

function field(label, control, hint) {
  return h('div', { class: 'field' },
    h('label', {}, label),
    control,
    // hint 是静态文案，允许内联 <code> 之类的简单标签
    hint ? h('div', { class: 'hint', html: hint }) : null);
}

const EFFORTS = [
  { id: 'low', label: 'low' }, { id: 'medium', label: 'medium' },
  { id: 'high', label: 'high' }, { id: 'xhigh', label: 'xhigh' },
  { id: 'max', label: 'max' },
];

/** 新建会话 */
export async function showNewSession({ settings = {}, projects = [], cwd = '', api, providers = [], templates = [] }) {
  const state = {
    tool: settings.tool || 'claude',
    cwd: cwd || (projects[0] && projects[0].path) || '',
    model: settings.model || '',
    effort: settings.effort || 'high',
    skipPermissions: settings.skipPermissions !== false,
    resumeId: '',
    supplierId: settings.activeSupplierId || (providers[0] && providers[0].id) || '',
    // 是否手填了自定义模型（选「自定义模型…」时才显示手填框）
    customModel: false,
  };

  const dirInput = h('input', { type: 'text', value: state.cwd, placeholder: 'D:\\学习资料\\...', spellcheck: 'false' });
  dirInput.addEventListener('input', () => { state.cwd = dirInput.value.trim(); });

  const browse = h('button', { type: 'button', class: 'btn' }, '浏览…');
  browse.addEventListener('click', async () => {
    const dir = await api.dialog.pickDir();
    if (dir) { state.cwd = dir; dirInput.value = dir; }
  });

  const modelInput = h('input', { type: 'text', value: state.model, placeholder: 'MiniMax-M3.1-Flash / claude-sonnet-5-5 …', spellcheck: 'false' });
  modelInput.addEventListener('input', () => { state.model = modelInput.value.trim(); });

  const effortSel = h('select', {},
    ...EFFORTS.map((e) => h('option', { value: e.id, selected: e.id === state.effort }, e.label)));
  effortSel.addEventListener('change', () => { state.effort = effortSel.value; });

  const permChk = h('input', { type: 'checkbox', checked: state.skipPermissions });
  permChk.addEventListener('change', () => { state.skipPermissions = permChk.checked; });

  const resumeInput = h('input', { type: 'text', value: '', placeholder: '可选：恢复某个已存在的会话 ID', spellcheck: 'false' });
  resumeInput.addEventListener('input', () => { state.resumeId = resumeInput.value.trim(); });

  const toolSeg = seg([
    { id: 'claude', label: 'Claude Code' },
    { id: 'codex', label: 'Codex' },
    { id: 'cmd', label: '命令窗口' },
  ], state.tool, (v) => { state.tool = v; });

  // 供应商 / 模型配置：两家 API 之间可以选，同家里可以选具体模型
  const providerSel = h('select', {});
  const fillProviders = () => {
    providerSel.innerHTML = '';
    providerSel.append(h('option', { value: '' }, '（跟随全局设置）'));
    for (const p of providers) {
      if (p.enabled === false) continue;
      const models = (p.models || []).filter((m) => m.name && m.enabled !== false);
      const group = h('optgroup', { label: p.name });
      if (!models.length) {
        group.append(h('option', {
          value: `${p.id}::`,
          selected: p.id === state.supplierId && !state.model,
        }, p.name));
      } else {
        const want = state.model && models.some((m) => m.name === state.model) ? state.model : models[0].name;
        for (const m of models) {
          group.append(h('option', {
            value: `${p.id}::${m.name}`,
            selected: p.id === state.supplierId && want === m.name,
          }, m.name));
        }
      }
      providerSel.append(group);
    }
    // 模型入口只留这一个下拉；要填列表外的模型就选这一项，手填框才出现
    providerSel.append(h('option', { value: '__custom__' }, '自定义模型…'));
  };
  fillProviders();
  // 默认选中当前供应商的某个模型
  if (state.supplierId) {
    const cur = providers.find((p) => p.id === state.supplierId);
    if (cur) {
      const models = (cur.models || []).filter((m) => m.name && m.enabled !== false);
      if (models.length) {
        const want = state.model && models.some((m) => m.name === state.model) ? state.model : models[0].name;
        providerSel.value = `${cur.id}::${want}`;
        state.model = want;
        modelInput.value = want;
      }
    }
  }
  // 自定义模型的手填框：平时隐藏，下拉选「自定义模型…」才出现
  const modelRow = field('自定义模型', modelInput, '填任意模型名；留空则用供应商配置的默认模型');
  modelRow.style.display = 'none';

  providerSel.addEventListener('change', () => {
    if (providerSel.value === '__custom__') {
      state.customModel = true;
      modelRow.style.display = '';
      modelInput.value = state.model || '';
      modelInput.focus();
      return;
    }
    state.customModel = false;
    modelRow.style.display = 'none';
    if (!providerSel.value) { state.supplierId = ''; return; }
    const [sid, model] = providerSel.value.split('::');
    state.supplierId = sid;
    state.model = model || '';
  });

  // 模板 / 恢复配置设置模型后，让下拉跟上：列表里有就选它，没有就切到「自定义模型…」
  const syncModelSelect = (model) => {
    state.model = model || '';
    modelInput.value = state.model;
    if (!state.model) return;
    const opts = [...providerSel.querySelectorAll('optgroup option')];
    const hit = opts.find((o) => o.value === `${state.supplierId}::${state.model}`)
      || opts.find((o) => o.value.split('::')[1] === state.model);
    if (hit) {
      providerSel.value = hit.value;
      state.supplierId = hit.value.split('::')[0];
      state.customModel = false;
      modelRow.style.display = 'none';
    } else {
      providerSel.value = '__custom__';
      state.customModel = true;
      modelRow.style.display = '';
    }
  };

  // 会话模板（从 cmd manager 导入的老配置）
  let templateRow = null;
  if (templates.length) {
    templateRow = h('div', { class: 'chips-row' });
    for (const t of templates.slice(0, 8)) {
      const chip = h('button', { type: 'button', class: 'tpl-chip', title: t.cwd },
        h('b', {}, t.name),
        h('span', {}, t.tool === 'codex' ? 'codex' : 'claude'));
      chip.addEventListener('click', () => {
        state.cwd = t.cwd;
        state.tool = t.tool;
        state.effort = t.effort || state.effort;
        dirInput.value = t.cwd;
        syncModelSelect(t.model || '');
        effortSel.value = state.effort;
        [...toolSeg.children].forEach((c, i) => c.classList.toggle('on',
          ['claude', 'codex', 'cmd'][i] === state.tool));
        templateRow.querySelectorAll('.tpl-chip').forEach((c) => c.classList.remove('on'));
        chip.classList.add('on');
      });
      templateRow.append(chip);
    }
  }

  const form = h('div', { style: { display: 'grid', gap: '14px' } },
    templateRow ? field('按上次的配置来一个', templateRow) : null,
    field('命令行工具', toolSeg),
    field('工作目录', h('div', { class: 'row' }, dirInput, browse)),
    field('供应商 / 模型配置', providerSel),
    modelRow,
    field('思考强度', effortSel),
    field('权限', h('label', { class: 'check' }, permChk, h('span', {}, '跳过权限确认（--dangerously-skip-permissions）'))),
    field('恢复会话', resumeInput, '填了就用 <code>--resume</code> 接上之前的对话（Claude Code / Codex 都支持）'));

  return openDialog({
    title: '新建会话',
    sub: '每个会话在独立伪终端里跑，互不干扰',
    form,
    okText: '创建',
    onOk: () => {
      if (!state.cwd) {
        toast('请先选择工作目录');
        return false;
      }
      return { ...state };
    },
  });
}

/** 全局设置 */
export async function showSettings({ settings = {}, providers = [], api }) {
  // 说明：以前的「供应商 Base URL / API Token / 上下文长度上限」三个字段是旧版遗留，
  // 启动会话时只读供应商列表（suppliers），这里填了也不生效，已移除。
  // agenthub.json 里的旧 settings.provider 数据原样保留，不做删除。
  const state = {
    model: settings.model || '',
    effort: settings.effort || 'high',
    skipPermissions: settings.skipPermissions !== false,
    // 启动时自动恢复上次跑着的会话
    autoResume: settings.autoResume !== false,
    // 桌面提醒：后台会话完成 / 待确认 → 提示音 + 任务栏闪烁 + 标题角标
    desktopAlerts: settings.desktopAlerts !== false,
    // 强调色预设
    accent: settings.accent || 'blue',
    // 界面风格模板（预览用）
    skin: settings.skin || '',
  };

  const mk = (key, type = 'text', placeholder = '') => {
    const el = h('input', { type, value: state[key], placeholder, spellcheck: 'false' });
    el.addEventListener('input', () => { state[key] = el.value.trim(); });
    return el;
  };

  const effortSel = h('select', {},
    ...EFFORTS.map((e) => h('option', { value: e.id, selected: e.id === state.effort }, e.label)));
  effortSel.addEventListener('change', () => { state.effort = effortSel.value; });

  const permChk = h('input', { type: 'checkbox', checked: state.skipPermissions });
  permChk.addEventListener('change', () => { state.skipPermissions = permChk.checked; });

  const autoResumeChk = h('input', { type: 'checkbox', checked: state.autoResume });
  autoResumeChk.addEventListener('change', () => { state.autoResume = autoResumeChk.checked; });

  const desktopAlertsChk = h('input', { type: 'checkbox', checked: state.desktopAlerts });
  desktopAlertsChk.addEventListener('change', () => { state.desktopAlerts = desktopAlertsChk.checked; });

  const modelInput = mk('model', 'text', 'MiniMax-M3.1-Flash');

  // 强调色预设：切换立即预览（写 data-accent），保存后记住
  const accentSeg = seg([
    { id: 'blue', label: '蓝（默认）' },
    { id: 'violet', label: '紫' },
    { id: 'teal', label: '青' },
  ], state.accent, (v) => {
    state.accent = v;
    if (v === 'blue') delete document.documentElement.dataset.accent;
    else document.documentElement.dataset.accent = v;
  });

  // 界面风格模板（预览用）：点选立即生效，取消弹窗会还原成已保存的
  const skinSeg = seg([
    { id: '', label: '默认' },
    { id: 'a', label: 'A · Liquid' },
    { id: 'b', label: 'B · Fluent' },
    { id: 'c', label: 'C · AI' },
    { id: 'd', label: 'D · Aurora' },
  ], state.skin, (v) => {
    state.skin = v;
    if (v) document.documentElement.dataset.skin = v;
    else delete document.documentElement.dataset.skin;
  });

  // 从 cmd manager 导入（原位展开预览，避免嵌套弹窗）
  const importHost = h('div', { class: 'import-host' });
  const importBtn = h('button', { type: 'button', class: 'btn' }, '从 cmd manager 导入…');
  const importRow = h('div', { class: 'import-row' },
    h('div', { class: 'hint' },
      '从 cmd manager（桌面上的 cmd.exe）导入模型配置、会话模板、常用目录和会话备注'),
    importBtn);
  importHost.append(importRow);

  importBtn.addEventListener('click', async () => {
    console.log('[agenthub] import button clicked');
    importBtn.textContent = '正在扫描…';
    importBtn.disabled = true;
    let scan;
    try {
      scan = await api.migrate.scan();
    } catch (err) {
      importBtn.textContent = '从 cmd manager 导入…';
      importBtn.disabled = false;
      toast(`扫描失败：${err.message || err}`);
      return;
    }
    importBtn.textContent = '从 cmd manager 导入…';
    importBtn.disabled = false;
    if (!scan.ok) { toast(scan.error || '扫描失败'); return; }

    const preview = h('div', { class: 'import-preview' },
      h('div', { class: 'ip-path' }, scan.source),
      h('ul', {},
        scan.suppliers && scan.suppliers.length
          ? h('li', {}, `模型供应商（多家 API）：${scan.suppliers.length} 家 —— ${scan.suppliers.map((s) => s.name).join('、')}`)
          : h('li', {}, '没找到 llm_supplier.xlsx（模型供应商表）'),
        h('li', {}, `会话模板（目录 + 工具 + 模型）：${scan.templates.length} 条`),
        h('li', {}, `常用目录：${scan.projects.length} 个`),
        h('li', {}, `会话备注：${scan.remarks} 条`),
        scan.promptHistory ? h('li', {}, `历史提问记录：${scan.promptHistory} 条`) : null,
        scan.schedules && scan.schedules.length ? h('li', {}, `定时脚本：${scan.schedules.length} 条（仅记录）`) : null));

    const confirmBtn = h('button', { type: 'button', class: 'btn primary' }, '确认导入');
    confirmBtn.addEventListener('click', async () => {
      confirmBtn.textContent = '导入中…';
      const res = await api.migrate.apply(scan);
      toast(`导入完成：${res.suppliers} 家供应商（新增 ${res.added}）/ ${res.templates} 个模板 / ${res.projects} 个目录`);
      location.reload();
    });

    const actions = h('div', { class: 'import-actions' }, confirmBtn,
      h('button', { type: 'button', class: 'btn', onclick: () => preview.remove() }, '取消'));

    importRow.remove();
    importHost.append(preview, actions);
    // 预览可能很长，把「确认导入」滚到可见位置
    setTimeout(() => actions.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 60);
  });


  /* ---- 手机联动 ---- */
  const mob = (settings.mobile) || {};
  const mState = {
    enabled: mob.enabled === true,          // 推送总开关默认关
    service: mob.service !== false,        // 本机控制台服务默认开
    granularity: mob.granularity || 'task',  // task = 任务级 / turn = 对话级
    allSessions: !!mob.allSessions,
    channel: mob.channel || 'ntfy',
    server: mob.server || '',
    topic: mob.topic || '',
    token: mob.token || '',
    url: mob.url || '',
    publicUrl: mob.publicUrl || '',
    port: mob.port || 8777,
    host: mob.host || '127.0.0.1',
    authToken: mob.authToken || '',
    notifyExit: mob.notifyExit !== false,
    notifyIdle: !!mob.notifyIdle,
    idleMinutes: mob.idleMinutes || 10,
  };
  const mMk = (key, type = 'text', placeholder = '') => {
    const el = h('input', { type, value: mState[key], placeholder, spellcheck: 'false' });
    el.addEventListener('input', () => { mState[key] = el.value; });
    return el;
  };
  const mChk = h('input', { type: 'checkbox', checked: mState.enabled });
  mChk.addEventListener('change', () => { mState.enabled = mChk.checked; });

  const granSel = h('select', {},
    h('option', { value: 'task', selected: mState.granularity === 'task' }, '任务级（整个任务跑完才推）'),
    h('option', { value: 'turn', selected: mState.granularity === 'turn' }, '对话级（每轮结束都推）'));
  granSel.addEventListener('change', () => { mState.granularity = granSel.value; });

  const allChk = h('input', { type: 'checkbox', checked: mState.allSessions });
  allChk.addEventListener('change', () => { mState.allSessions = allChk.checked; });

  const channelSel = h('select', {},
    h('option', { value: 'ntfy', selected: mState.channel === 'ntfy' }, 'ntfy（通知 + 远程命令）'),
    h('option', { value: 'bark', selected: mState.channel === 'bark' }, 'Bark（iPhone 原生通知）'),
    h('option', { value: 'webhook', selected: mState.channel === 'webhook' }, '自定义 Webhook'));
  channelSel.addEventListener('change', () => { mState.channel = channelSel.value; });

  const svcChk = h('input', { type: 'checkbox', checked: mState.service });
  svcChk.addEventListener('change', () => { mState.service = svcChk.checked; });

  // 本机控制台地址：带上访问令牌，打开就能直接用（/api/* 没令牌会 401）
  const localConsoleHref = () => {
    const t = String(mState.authToken || '').trim();
    return 'http://127.0.0.1:' + mState.port + '/' + (t ? '?token=' + encodeURIComponent(t) : '');
  };

  const mobileBlock = h('div', { class: 'mobile-block' },
    h('div', { class: 'mb-row' },
      h('label', { class: 'check' }, mChk, h('span', {}, '开启推送（默认关）')),
      h('button', {
        class: 'btn',
        onclick: () => window.open(localConsoleHref(), '_blank'),
      }, '打开手机控制台')),
    field('本机控制台服务', h('label', { class: 'check' }, svcChk, h('span', {}, '在本机开 HTTP 服务，手机浏览器就能打开控制台')),
      '和推送无关，关掉推送也能用控制台'),
    h('p', { class: 'hint' },
      '默认不推送。每个会话用左边的铃铛单独打开（会话标题栏也有一个）；' +
      '「任务级」= 整个任务跑完才推一次，「对话级」= 每轮结束都推。'),
    field('推送粒度', granSel),
    field('所有会话都推', h('label', { class: 'check' }, allChk, h('span', {}, '打开后不用逐个会话再开铃铛'))),
    field('推送通道', channelSel),
    field('ntfy topic / Bark 服务器地址', mMk('server', 'text', '留空用官方：https://ntfy.sh 或 https://api.day.app'),
      'ntfy 填 topic 名；Bark 填服务地址（可自建）'),
    field('ntfy topic', mMk('topic', 'text', '例如 agenthub-你的名字')),
    field('Bark 设备码 / ntfy 访问 token', mMk('token', 'password', 'Bark 是设备 key')),
    field('自定义 Webhook 地址', mMk('url', 'text', 'https://...（选「自定义 Webhook」时生效）')),
    field('本机服务端口 / 监听地址',
      h('div', { class: 'row' }, mMk('port', 'number'), mMk('host', 'text')),
      '监听 0.0.0.0 就能被局域网访问；外网建议用 Tailscale 或 Cloudflare Tunnel'),
    field('控制台访问令牌（自动生成，可改）', mMk('authToken', 'text'),
      '手机控制台和 /api/* 接口靠它鉴权（<code>?token=</code> 或 <code>Authorization: Bearer</code>）；留空保存后会自动重新生成'),
    field('手机访问地址（写进通知，点一下直接打开控制台）',
      mMk('publicUrl', 'text', 'http://192.168.x.x:8777/ 或 https://xxx.trycloudflare.com/'),
      '通知里会自动带上访问令牌（?token=…）'),
    h('div', { class: 'mb-row' },
      h('button', {
        class: 'btn',
        id: 'btn-test-push',
        onclick: async () => {
          const btn = document.querySelector('#btn-test-push');
          if (btn) { btn.disabled = true; btn.textContent = '推送中…'; }
          const res = await api.notify.test({});
          if (btn) { btn.disabled = false; btn.textContent = '测试推送'; }
          if (res && res.ok) toast('推送成功，去看看手机');
          else toast('推送失败：' + ((res && (res.error || res.text)) || '未知错误'));
        },
      }, '测试推送'),
      h('button', {
        class: 'btn',
        onclick: () => window.open(localConsoleHref(), '_blank'),
      }, '在电脑上打开控制台')));

  /* ---- 防火墙诊断 + 配对二维码（手机联动区底部） ---- */
  const fwRow = h('div', { class: 'fw-row' }, h('span', { class: 'fw-text' }, '防火墙：检测中…'));
  const qrBox = h('div', { class: 'qr-box' });
  const refreshFirewall = async () => {
    if (!api.mobile || !api.mobile.firewallStatus) return;
    let st = null;
    try { st = await api.mobile.firewallStatus(); } catch (err) { st = null; }
    fwRow.innerHTML = '';
    if (!st) { fwRow.append(h('span', { class: 'fw-text' }, '防火墙：检测失败')); return; }
    if (st.status === 'na' || st.loopback) {
      fwRow.append(
        h('span', { class: 'fw-text warn' }, '防火墙：不适用 —— 服务只监听本机（127.0.0.1），手机连不上'),
        h('span', { class: 'fw-hint' }, '把上面的「监听地址」改成 0.0.0.0 并保存，再打开设置就能检测 / 放行防火墙'));
      return;
    }
    if (st.status === 'allowed') {
      fwRow.append(h('span', { class: 'fw-text ok' }, '防火墙：已放行（专用网络入站）'));
      return;
    }
    fwRow.append(
      h('span', { class: 'fw-text bad' }, '防火墙：未放行（手机可能连不上）'),
      h('button', {
        class: 'btn',
        onclick: async (e) => {
          e.preventDefault();
          const btn = e.target.closest('button');
          if (btn) { btn.disabled = true; btn.textContent = '等待 UAC 确认…'; }
          await api.mobile.firewallAllow().catch(() => {});
          // UAC 确认之后规则才生效：稍等再查几次
          setTimeout(() => refreshFirewall(), 2500);
          setTimeout(() => refreshFirewall(), 6000);
        },
      }, '一键放行（需管理员）'));
  };
  refreshFirewall();
  const loadQr = async () => {
    if (!api.mobile || !api.mobile.consoleUrl) return;
    let info = null;
    try { info = await api.mobile.consoleUrl(); } catch (err) { info = null; }
    qrBox.innerHTML = '';
    const url = info && info.url;
    if (!url) { qrBox.append(h('div', { class: 'hint' }, '拿不到控制台地址')); return; }
    const isLoop = /\/\/(127\.0\.0\.1|localhost)[:\/]/i.test(url);
    qrBox.append(h('div', { class: 'qr-title' }, '手机扫码打开控制台（地址里已带访问令牌）'));
    if (isLoop) {
      qrBox.append(h('div', { class: 'hint warn' }, '当前是本机回环地址（127.0.0.1），手机扫了也连不上：把监听地址改成 0.0.0.0 或填「手机访问地址」后保存。'));
      qrBox.append(h('div', { class: 'qr-url' }, url));
      return;
    }
    try {
      if (typeof window.qrcode === 'function') {
        const qr = window.qrcode(0, 'M');
        qr.addData(url);
        qr.make();
        qrBox.append(h('div', { class: 'qr-svg', html: qr.createSvgTag(4, 2) }));
      }
    } catch (err) { /* 生成失败就只显示地址 */ }
    qrBox.append(h('div', { class: 'qr-url' }, url));
  };
  loadQr();
  mobileBlock.append(fwRow, qrBox);

  /* ---- MCP 服务器（只读列出：Claude / Codex 已配置的） ---- */
  let mcpList = [];
  try {
    mcpList = (api.mcp && api.mcp.list) ? ((await api.mcp.list()) || []) : [];
  } catch (err) { mcpList = []; }
  const mcpBox = h('div', { class: 'mcp-box' }, h('h3', { class: 'sec-h' }, 'MCP 服务器（只读）'));
  if (!mcpList.length) {
    mcpBox.append(h('div', { class: 'hint' }, '没有在 Claude（~/.claude.json）或 Codex（~/.codex/config.toml）里找到 MCP 服务器'));
  } else {
    for (const m of mcpList) {
      const cmd = m.url ? m.url : [m.command, ...(m.args || [])].filter(Boolean).join(' ');
      mcpBox.append(h('div', { class: 'mcp-row', title: cmd },
        h('span', { class: 'mcp-name' }, m.name || '（未命名）'),
        h('span', { class: 'mcp-src' }, m.source || ''),
        h('span', { class: 'mcp-cmd' }, cmd || '（无命令）')));
    }
  }

  const form = h('div', { style: { display: 'grid', gap: '14px' } },
    field('强调色', accentSeg, '切换立即预览，保存后记住'),
    field('界面风格（预览）', skinSeg,
      'A = Liquid Glass（Apple 玻璃）· B = Fluent 2（Windows 原生）· C = AI-Native（紫青渐变）· D = Aurora Glass（极光）<br>点选立即生效；不保存点取消会还原'),
    field('默认模型', modelInput, '新建会话时预填的模型；API 端点与令牌在「模型供应商」里配置'),
    field('默认思考强度', effortSel),
    field('默认跳过权限确认', h('label', { class: 'check' }, permChk, h('span', {}, '新建会话时默认勾选'))),
    field('自动恢复会话', h('label', { class: 'check' }, autoResumeChk, h('span', {}, '启动时把上次跑着的会话接回来（对话不断）')),
      '关掉的话，重开应用后要手动点一下会话才能继续'),
    field('桌面提醒', h('label', { class: 'check' }, desktopAlertsChk, h('span', {}, '后台会话完成 / 需要确认时：提示音 + 任务栏闪烁 + 标题角标')),
      '关掉就只剩界面里的「完成 / 待确认」角标，不响也不闪'),
    h('div', { class: 'sep-line' }),
    importHost,
    h('div', { class: 'sep-line' }),
    mcpBox,
    h('div', { class: 'sep-line' }),
    h('div', {},
      h('h3', { class: 'sec-h' }, '手机联动'),
      h('p', { class: 'sec-sub' }, '任务完成 / 需要你确认时推送到手机，并可在手机上直接下下一步指令'),
      mobileBlock));

  return openDialog({
    title: '设置',
    sub: '只保存在本机（用户数据目录下的 agenthub.json）',
    form,
    okText: '保存',
    onOk: () => ({
      accent: state.accent,
      skin: state.skin,
      model: state.model,
      effort: state.effort,
      skipPermissions: state.skipPermissions,
      autoResume: state.autoResume,
      desktopAlerts: state.desktopAlerts,
      mobile: {
        ...mState,
        port: Number(mState.port) || 8777,
      },
    }),
  });
}

/* ------------------------------------------------------------------ */
/* 供应商编辑                                                          */
/* ------------------------------------------------------------------ */

function linesToModels(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const f = line.split(/[｜|]/).map((s) => s.trim());
    out.push({
      name: f[0] || '',
      enabled: f[1] ? /^(true|1|是|yes)$/i.test(f[1]) : true,
      topup: f[2] ? Number(f[2]) || null : null,
      credit: f[3] ? Number(f[3]) || null : null,
      planExpired: f[4] || '',
      color: (f[5] || '').startsWith('#') ? f[5] : '',
    });
  }
  return out.filter((m) => m.name);
}

function modelsToLines(models) {
  return (models || []).map((m) => [
    m.name,
    m.enabled === false ? 'false' : 'true',
    m.topup == null ? '' : m.topup,
    m.credit == null ? '' : m.credit,
    m.planExpired || '',
    m.color || '',
  ].join('｜')).join('\n');
}

function linesToConfigs(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const f = line.split(/[｜|]/).map((s) => s.trim());
    if (!f[0]) continue;
    out.push({ tool: f[0], baseUrl: f[1] || '', model: f[2] || '', args: f[3] || '' });
  }
  return out;
}

function configsToLines(cfgs) {
  return (cfgs || []).map((c) => [c.tool, c.baseUrl || '', c.model || '', c.args || ''].join('｜')).join('\n');
}

export async function showSupplierDialog({ supplier }) {
  const isNew = !supplier;
  const s = supplier || { models: [], companyConfigs: [], enabled: true };
  const state = {
    id: s.id || '',
    name: s.name || '',
    console: s.console || '',
    token: s.token || '',
    enabled: s.enabled !== false,
    score: s.score == null ? '' : String(s.score),
    note: s.note || '',
    modelsText: modelsToLines(s.models),
    configsText: configsToLines(s.companyConfigs),
  };

  const mk = (key, type = 'text', placeholder = '') => {
    const el = h('input', { type, value: state[key], placeholder, spellcheck: 'false' });
    el.addEventListener('input', () => { state[key] = el.value; });
    return el;
  };
  const area = (key, placeholder, rows = 4) => {
    const el = h('textarea', { placeholder, rows: String(rows), spellcheck: 'false' });
    el.value = state[key];
    el.style.cssText = 'width:100%;padding:9px 11px;border:1px solid var(--line-2);border-radius:6px;' +
      'background:var(--bg-1);color:var(--fg-0);font-family:var(--mono);font-size:12px;line-height:1.7;' +
      'resize:vertical;outline:none';
    el.addEventListener('input', () => { state[key] = el.value; });
    return el;
  };

  const enabledChk = h('input', { type: 'checkbox', checked: state.enabled });
  enabledChk.addEventListener('change', () => { state.enabled = enabledChk.checked; });

  // 「测试连接」：拿当前填的 Token + Base URL 请求一次 /v1/models，提前发现 Key 填错
  const testBtn = h('button', { type: 'button', class: 'btn' }, '测试连接');
  testBtn.addEventListener('click', async () => {
    if (!state.token.trim()) { toast('请先填写 API Token'); return; }
    const cfgs = linesToConfigs(state.configsText);
    const pick = cfgs.find((c) => /claude/i.test(c.tool) && c.baseUrl) || cfgs.find((c) => c.baseUrl);
    const baseUrl = (pick && pick.baseUrl) || '';
    const old = testBtn.textContent;
    testBtn.disabled = true;
    testBtn.textContent = '测试中…';
    try {
      const res = await window.api.suppliers.test({ token: state.token.trim(), baseUrl });
      toast((res && res.message) || (res && res.ok ? '连接成功' : '连接失败'));
    } catch (err) {
      toast('测试失败：' + ((err && err.message) || err));
    } finally {
      testBtn.disabled = false;
      testBtn.textContent = old;
    }
  });

  const form = h('div', { style: { display: 'grid', gap: '12px' } },
    field('名称', mk('name', 'text', 'minimax / 智谱GLM / deepseek …')),
    field('控制台地址', mk('console', 'text', 'https://platform.xxx.com/console')),
    field('API Token', h('div', { class: 'row' }, mk('token', 'password', 'sk-…'), testBtn),
      '注入到 Claude Code 的 <code>ANTHROPIC_AUTH_TOKEN</code>；Codex 用 <code>experimental_bearer_token</code>'),
    field('模型（每行一个：模型名｜启用｜充值｜到账｜plan失效｜#颜色）',
      area('modelsText', 'MiniMax-M3.1-Flash｜true｜0.1｜1｜｜#ec7c79', 4),
      '颜色会同时用于甘特图和用量图，方便一眼分清哪个模型'),
    field('模型公司配置（每行一个：工具｜BaseURL｜模型(可空)｜附加参数(可空)）',
      area('configsText', 'claude-code｜https://api.xxx.com/anthropic｜｜--effort max\ncodex｜https://api.xxx.com/v1｜', 4),
      '一家供应商可以给 Claude Code / Codex 配不同端点'),
    field('评分 / 备注',
      h('div', { class: 'row' }, mk('score', 'text', '0-5'), mk('note', 'text', '比如：充值太多，性能差'))),
    field('状态', h('label', { class: 'check' }, enabledChk, h('span', {}, '启用这家供应商'))));

  return openDialog({
    title: isNew ? '新增供应商' : `编辑 · ${s.name}`,
    sub: '可以配任意多家 API，新建会话时按供应商 + 模型选',
    form,
    okText: isNew ? '添加' : '保存',
    onOk: () => {
      const name = String(state.name || '').trim();
      if (!name) { toast('请填写名称'); return false; }
      const id = s.id || name;
      return {
        id,
        codexId: (s.codexId || id).toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'provider',
        name,
        console: state.console.trim(),
        token: state.token.trim(),
        enabled: state.enabled,
        score: state.score === '' ? null : Number(state.score),
        note: state.note.trim(),
        models: linesToModels(state.modelsText),
        companyConfigs: linesToConfigs(state.configsText),
      };
    },
  });
}

/* ------------------------------------------------------------------ */
/* 子代理（Claude Code 的 Task 派生）                                   */
/* ------------------------------------------------------------------ */

/** 子代理谱系列表：点一条返回该子代理（关闭弹窗时带回） */
export async function pickSubagent({ session, subs }) {
  let chosen = null;
  const rows = subs.map((x) => {
    const depth = Math.max(0, (x.spawnDepth || 1) - 1);
    return h('button', {
      type: 'button',
      class: 'sub-row',
      style: { paddingLeft: (10 + depth * 18) + 'px' },
      onclick: () => {
        chosen = x;
        const ok = document.getElementById('dlg-ok');
        if (ok) ok.click();
      },
    },
      h('span', { class: 'dot ' + (x.finished ? 'exited' : 'running') }),
      h('span', { class: 'sub-body' },
        h('span', { class: 'sub-desc' }, x.description || x.agentType || x.id),
        h('span', { class: 'sub-meta' },
          [x.agentType, x.model, x.finished ? '已完成' : '运行中', x.lastActive ? fmtAgo(x.lastActive) : '']
            .filter(Boolean).join(' · '))));
  });
  const form = h('div', { class: 'sub-list' }, ...rows);
  await openDialog({
    title: `子代理（${subs.length}）`,
    sub: `${session.customName || session.name} · 点一条只读查看它的对话`,
    form,
    okText: '关闭',
    hideCancel: true,
    onOk: () => ({}),
  });
  return chosen;
}

/** 只读查看一个子代理的对话 */
export async function showSubagentChat({ session, sub, res }) {
  const host = h('div', { class: 'sub-chat' });
  const form = h('div', { class: 'sub-chat-wrap' },
    h('div', { class: 'hint' }, [sub.agentType, sub.model, sub.finished ? '已完成' : '运行中'].filter(Boolean).join(' · ')),
    host);
  renderChat(host, (res && res.messages) || [], res && res.error);
  await openDialog({
    title: sub.description || '子代理对话',
    sub: session.customName || session.name,
    form,
    okText: '关闭',
    hideCancel: true,
    onOk: () => ({}),
  });
}

/* ------------------------------------------------------------------ */
/* 定时任务                                                            */
/* ------------------------------------------------------------------ */

const DAY_MS = 86400000;

function schedRuleLabel(rule) {
  const r = rule || {};
  if (r.type === 'daily') return `每天 ${r.time || '--:--'}`;
  if (r.type === 'interval') return `每 ${r.minutes || '?'} 分钟`;
  if (r.type === 'once') return `一次性 ${r.at ? fmtTs(r.at) : '—'}`;
  return '（未知规则）';
}

/** 下一次触发时间（毫秒）；已经不会再触发返回 null */
function schedNext(rule, sch, now = Date.now()) {
  const r = rule || {};
  const last = sch && sch.lastRunAt ? Number(sch.lastRunAt) : 0;
  if (r.type === 'daily') {
    const [hh, mm] = String(r.time || '00:00').split(':').map((x) => Number(x) || 0);
    const d = new Date(now);
    d.setHours(hh, mm, 0, 0);
    let t = d.getTime();
    if (last >= t) t += DAY_MS; // 今天这次跑过了 → 明天
    return t;
  }
  if (r.type === 'interval') {
    const mins = Number(r.minutes) || 0;
    if (!mins) return null;
    return (last || Number((sch && sch.createdAt) || now)) + mins * 60000;
  }
  if (r.type === 'once') {
    if (last) return null;
    return Number(r.at) || null;
  }
  return null;
}

/** 会话的定时任务：列表 + 新建（带授权确认卡） */
export async function showSchedules({ session, api }) {
  let all = [];
  try { all = (await api.schedules.list()) || []; } catch (err) { all = []; }
  const mine = () => all.filter((x) => x && x.sessionId === session.id && x.rule && typeof x.rule === 'object');

  const st = { type: 'daily', time: '08:30', minutes: 30, at: '', prompt: '' };
  const typeSel = h('select', {},
    h('option', { value: 'daily' }, '每天'),
    h('option', { value: 'interval' }, '每隔 N 分钟'),
    h('option', { value: 'once' }, '一次性'));
  const timeInput = h('input', { type: 'time', value: st.time });
  const minInput = h('input', { type: 'number', min: '5', step: '5', value: String(st.minutes) });
  const atInput = h('input', { type: 'datetime-local', value: st.at });
  const promptInput = h('textarea', { rows: '2', placeholder: '到点发进这个会话的提示词，例如：继续 / 检查一下测试还挂不挂' });
  const ruleRow = h('div', { class: 'sched-rule-row' });
  const authCard = h('div', { class: 'sched-auth' });
  const listHost = h('div', { class: 'sched-list' });

  const buildRule = () => {
    if (st.type === 'daily') return { type: 'daily', time: st.time || '08:30' };
    if (st.type === 'interval') return { type: 'interval', minutes: Math.max(5, Number(st.minutes) || 30) };
    const t = st.at ? new Date(st.at).getTime() : 0;
    return t ? { type: 'once', at: t } : null;
  };
  const updateCard = () => {
    const rule = buildRule();
    authCard.innerHTML = '';
    if (!rule) { authCard.append(h('span', { class: 'hint' }, '请选择触发时间')); return; }
    const next = schedNext(rule, { createdAt: Date.now() }, Date.now());
    const when = next ? fmtTs(next) : '（时间已过，不会触发）';
    authCard.append(
      h('div', { class: 'sa-title' }, '授权确认'),
      h('div', { class: 'sa-line' }, '将在 ', h('b', {}, when), ' 向会话 ', h('b', {}, session.customName || session.name), ' 发送：'),
      h('pre', { class: 'sa-prompt' }, st.prompt.trim() || '（还没写提示词）'));
  };
  const syncRuleInputs = () => {
    ruleRow.innerHTML = '';
    if (st.type === 'daily') ruleRow.append(h('label', { class: 'sched-inline' }, '时间 ', timeInput));
    else if (st.type === 'interval') ruleRow.append(h('label', { class: 'sched-inline' }, '每隔 ', minInput, ' 分钟（最小 5）'));
    else ruleRow.append(h('label', { class: 'sched-inline' }, '时间 ', atInput));
    updateCard();
  };
  typeSel.addEventListener('change', () => { st.type = typeSel.value; syncRuleInputs(); });
  timeInput.addEventListener('input', () => { st.time = timeInput.value; updateCard(); });
  timeInput.addEventListener('change', () => { st.time = timeInput.value; updateCard(); });
  minInput.addEventListener('input', () => { st.minutes = Number(minInput.value) || 0; updateCard(); });
  atInput.addEventListener('input', () => { st.at = atInput.value; updateCard(); });
  promptInput.addEventListener('input', () => { st.prompt = promptInput.value; updateCard(); });

  const drawList = () => {
    listHost.innerHTML = '';
    const list = mine();
    if (!list.length) {
      listHost.append(h('div', { class: 'hint' }, '这个会话还没有定时任务'));
      return;
    }
    for (const sch of list) {
      const enabled = sch.enabled !== false;
      const next = enabled ? schedNext(sch.rule, sch) : null;
      const hist = Array.isArray(sch.history) && sch.history.length ? sch.history[sch.history.length - 1] : null;
      listHost.append(h('div', { class: 'sched-row' + (enabled ? '' : ' off') },
        h('span', { class: 'dot ' + (enabled ? 'running' : 'exited') }),
        h('span', { class: 'sched-main' },
          h('span', { class: 'sched-rule' }, schedRuleLabel(sch.rule)),
          h('span', { class: 'sched-prompt', title: sch.prompt || '' }, sch.prompt || '（空提示词）'),
          h('span', { class: 'sched-meta' }, [
            enabled ? (next ? '下次：' + fmtTs(next) : '不会再触发') : '已停用',
            sch.lastRunAt ? '上次：' + fmtTs(sch.lastRunAt) + (hist ? (hist.ok ? ' ✓' : ' ✗ ' + (hist.error || '')) : '') : '',
          ].filter(Boolean).join(' · '))),
        h('span', { class: 'sched-actions' },
          h('button', {
            type: 'button',
            class: 'btn',
            onclick: async () => {
              all = await api.schedules.save({ ...sch, enabled: !enabled });
              drawList();
            },
          }, enabled ? '停用' : '启用'),
          h('button', {
            type: 'button',
            class: 'btn danger',
            onclick: async () => {
              const ok = await confirmDlg({
                title: '删除定时任务',
                message: `删除这个定时任务？\n\n${schedRuleLabel(sch.rule)} · ${sch.prompt || ''}`,
                okText: '删除',
                danger: true,
              });
              if (!ok) return;
              all = await api.schedules.remove(sch.id);
              drawList();
            },
          }, '删除'))));
    }
  };

  syncRuleInputs();
  drawList();

  const addBtn = h('button', {
    type: 'button',
    class: 'btn primary',
    onclick: async () => {
      const prompt = promptInput.value.trim();
      if (!prompt) { toast('请填写提示词'); return; }
      const rule = buildRule();
      if (!rule) { toast('请选择触发时间'); return; }
      if (rule.type === 'interval' && (!Number(rule.minutes) || rule.minutes < 5)) { toast('间隔至少 5 分钟'); return; }
      all = await api.schedules.save({
        sessionId: session.id,
        sessionName: session.customName || session.name,
        prompt,
        rule,
        enabled: true,
      });
      promptInput.value = '';
      st.prompt = '';
      updateCard();
      drawList();
      toast('定时任务已添加');
    },
  }, '添加定时任务');

  const form = h('div', { class: 'sched-wrap' },
    h('h3', { class: 'sec-h' }, '已有的定时任务'),
    listHost,
    h('h3', { class: 'sec-h' }, '新建定时任务'),
    h('div', { class: 'sched-form' },
      h('label', { class: 'sched-inline' }, '规则 ', typeSel),
      ruleRow,
      h('label', { class: 'sched-inline' }, '提示词 ', promptInput),
      authCard,
      h('div', { class: 'sched-actions' }, addBtn)));

  await openDialog({
    title: '定时任务',
    sub: `到点自动往会话「${session.customName || session.name}」里发提示词；会话没在跑会先自动恢复`,
    form,
    okText: '关闭',
    hideCancel: true,
    onOk: () => ({}),
  });
}
