import { h, fmtDur, fmtAgo, fmtTs, fmtMs } from './util.js';
import { icon } from './icons.js';
import { colorFor } from './timeline.js';
import { countUp } from './dom.js';
import { renderMarkdown } from './markdown.js';

// 对话面板里的「复制代码」按钮：事件委托只绑一次（容器会被反复重绘）
const mdBound = new WeakSet();
function bindMarkdownActions(el) {
  if (mdBound.has(el)) return;
  mdBound.add(el);
  el.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('.md-copy') : null;
    if (!btn) return;
    const block = btn.closest('.md-code');
    const code = block && block.querySelector('code');
    if (!code) return;
    const text = code.textContent || '';
    const write = (window.api && window.api.clipboard && window.api.clipboard.write)
      ? window.api.clipboard.write(text)
      : navigator.clipboard.writeText(text);
    Promise.resolve(write).then(() => {
      btn.textContent = '已复制';
      setTimeout(() => { if (btn.isConnected) btn.textContent = '复制'; }, 1200);
    }).catch(() => {});
  });
}

/** 空状态：欢迎页 */
export function renderWelcome(el, { onNew, onOpenDir, projects = [] }) {
  el.innerHTML = '';
  const wrap = h('div', { class: 'welcome' });
  // hero 光晕（装饰，不拦点击）
  wrap.append(h('div', { class: 'welcome-glow' }));
  wrap.append(h('div', { class: 'welcome-logo', html: icon('logo') }));
  wrap.append(h('h1', {}, 'AgentHub'));
  wrap.append(h('p', {}, '在一个窗口里并行管理多个 Claude Code / Codex 会话 —— 每个会话独立伪终端、互不干扰，附带活动时间线、对话回溯与备注。'));
  wrap.append(h('div', { class: 'welcome-actions' },
    h('button', { class: 'btn primary big', onclick: onNew }, '新建会话'),
    h('button', { class: 'btn big', onclick: onOpenDir }, '打开目录')));
  wrap.append(h('div', { class: 'welcome-tips' },
    h('span', {}, h('kbd', {}, 'Ctrl+K'), '命令面板'),
    h('span', {}, h('kbd', {}, 'Ctrl+N'), '新建会话'),
    h('span', {}, h('kbd', {}, 'Ctrl+Shift+F'), '终端搜索')));

  if (projects.length) {
    wrap.append(h('div', { class: 'welcome-sub' }, '最近的目录'));
    const list = h('div', { class: 'welcome-list' });
    for (const p of projects.slice(0, 6)) {
      list.append(h('button', { class: 'welcome-item', onclick: () => onOpenDir(p.path), title: p.path },
        h('b', {}, p.name),
        h('span', {}, p.path)));
    }
    wrap.append(list);
  }
  el.append(wrap);
}

/** 概览面板 */
/** 上下文 token 数的紧凑写法：142k / 1.0M */
function fmtTok(n) {
  const v = Number(n) || 0;
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1000) return Math.round(v / 1000) + 'k';
  return String(v);
}

/** 绝对路径 → 相对工作目录的路径（不在目录下就原样返回） */
function relToCwd(p, cwd) {
  const a = String(p || '').replace(/\\/g, '/');
  const b = String(cwd || '').replace(/\\/g, '/').replace(/\/$/, '');
  if (b && a.toLowerCase().startsWith(b.toLowerCase() + '/')) return a.slice(b.length + 1);
  return a;
}

export function renderOverview(el, session, all, overview = null) {
  el.innerHTML = '';
  if (!session) {
    el.append(h('div', { class: 'empty-hint' }, '左侧选择一个会话'));
    return;
  }

  const running = all.filter((s) => s.status === 'running').length;
  const totalMs = all.reduce((acc, s) => acc + ((s.lastActivityAt || 0) - (s.startedAt || 0)), 0);

  el.append(h('h3', {}, '总览'));
  el.append(h('div', { class: 'stat-row' },
    stat(String(running), '运行中的会话'),
    stat(String(all.length), '会话总数'),
    stat(fmtDur(totalMs), '累计运行时长'),
    stat(fmtAgo(session.lastActivityAt), '最后活动')));

  el.append(h('h3', {}, '会话信息'));
  const dl = h('dl', { class: 'kv' });
  const rows = [
    ['名称', session.name],
    ['工具', session.tool],
    ['工作目录', session.cwd],
    ['模型', session.model || '（跟随全局设置）'],
    ['思考强度', session.effort || '（默认）'],
    ['状态', session.status === 'running' ? '运行中' : `已退出（code ${session.exitCode ?? '—'}）`],
    ['供应商', session.supplierName || '（全局设置）'],
    ['备注', session.note || '—'],
    ['PID', session.pid ? String(session.pid) : '—'],
    ['启动时间', new Date(session.startedAt).toLocaleString('zh-CN')],
    ['CLI 会话 ID', session.cliSessionId || '—'],
  ];
  for (const [k, v] of rows) {
    dl.append(h('dt', {}, k), h('dd', {}, v));
  }
  el.append(dl);

  // ---- 上下文用量（来自 Claude transcript 最后一条带 usage 的 assistant 消息）----
  if (overview && overview.usage && overview.usage.used > 0) {
    const used = Number(overview.usage.used) || 0;
    const limit = Number(overview.limit) || 200000;
    const pct = Math.max(0, Math.min(100, Math.round((used / limit) * 100)));
    const level = pct >= 95 ? 'crit' : pct >= 80 ? 'warn' : '';
    const box = h('div', { class: 'ctx-box' },
      h('div', { class: 'ctx-line' },
        h('span', { class: 'ctx-label' }, '上下文用量'),
        h('b', { class: 'ctx-val' }, `${fmtTok(used)} / ${fmtTok(limit)}`),
        h('span', { class: `ctx-pct ${level}` }, `${pct}%`)),
      h('div', { class: 'ctx-bar' }, h('div', { class: `ctx-fill ${level}`, style: { width: `${pct}%` } })));
    if (pct >= 95) box.append(h('div', { class: 'hint' }, '上下文快满了，建议在终端里 /compact，或开一个新会话'));
    else if (pct >= 80) box.append(h('div', { class: 'hint' }, '上下文已用八成以上，注意 /compact'));
    el.append(box);
  }

  // ---- 改动的文件（transcript 里 Edit / Write / MultiEdit / NotebookEdit）----
  if (overview && Array.isArray(overview.files) && overview.files.length) {
    el.append(h('h3', {}, `改动的文件（${overview.files.length}）`));
    const list = h('div', { class: 'chg-list' });
    for (const f of overview.files) {
      const rel = relToCwd(f.path, session.cwd);
      const row = h('button', {
        type: 'button',
        class: 'chg-row',
        title: `${f.path}\n点击在资源管理器中选中`,
        onclick: () => {
          const fn = window.api && window.api.shell && window.api.shell.showItem;
          if (fn) fn(f.path);
        },
      },
        h('span', { class: 'chg-name' }, rel),
        f.edits > 1 ? h('span', { class: 'chg-n' }, `×${f.edits}`) : null);
      list.append(row);
    }
    el.append(list);
  }
}

function stat(big, small) {
  return h('div', { class: 'stat' }, h('b', {}, big), h('span', {}, small));
}

/**
 * 统计数字（带滚动动画）：数字跳变是「数据在动」最直接的信号。
 * @param {number} v 数值
 * @param {(v:number)=>string} fmt 格式化
 */
function statNum(v, fmt, label) {
  const el = h('b', { dataset: { countValue: '0' } }, fmt(0));
  // 等节点进 DOM 后再滚（countUp 需要元素已挂载）
  requestAnimationFrame(() => countUp(el, v, fmt));
  return h('div', { class: 'stat' }, el, h('span', {}, label || ''));
}

/** 骨架屏：扫描用量要几秒，总得给点反馈 */
function skeletonStats() {
  const box = h('div', { class: 'stat-row' });
  for (let i = 0; i < 4; i++) {
    box.append(h('div', { class: 'stat' },
      h('b', { class: 'skeleton', style: { display: 'inline-block', width: '84px', height: '20px' } }),
      h('span', { class: 'skeleton', style: { display: 'inline-block', width: '56px', height: '10px', marginTop: '6px' } })));
  }
  return box;
}

/** 对话历史面板 */
export function renderChat(el, messages, error) {
  bindMarkdownActions(el);
  el.innerHTML = '';
  if (error) {
    el.append(h('div', { class: 'empty-hint' }, `读取对话失败：${error}`));
    return;
  }
  if (!messages || !messages.length) {
    el.append(h('div', { class: 'empty-hint' },
      '还没有可读取的对话 —— 会话跑起来之后，这里会显示 CLI 的提问与回答'));
    return;
  }
  for (const m of messages) {
    el.append(h('div', { class: `msg ${m.role}` },
      h('div', { class: 'role' },
        h('span', { class: 'pill2' }, m.role === 'user' ? '你' : '助手'),
        m.ts ? h('span', {}, new Date(m.ts).toLocaleString('zh-CN')) : null),
      // 内容按轻量 Markdown 渲染（先转义再替换白名单标签，见 markdown.js）
      h('div', { class: 'text md', html: renderMarkdown(m.text) })));
  }
  el.scrollTop = el.scrollHeight;
}

/* ------------------------------------------------------------------ */
/* 供应商（多家 API）                                                  */
/* ------------------------------------------------------------------ */

function fmtNum(n) {
  if (n == null) return '—';
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}

function maskToken(t) {
  if (!t) return '（未填）';
  if (t.length <= 14) return t;
  return `${t.slice(0, 8)}…${t.slice(-6)}`;
}

export function renderSuppliers(el, { suppliers = [], activeId = '', onActivate, onToggle, onEdit, onAdd, onRemove, onOpenConsole, onCopyToken }) {
  el.innerHTML = '';
  const head = h('div', { class: 'sec-head' },
    h('div', {},
      h('h3', {}, '模型供应商'),
      h('p', { class: 'sec-sub' }, `${suppliers.length} 家 · 每家可配多个模型的 API Token 与端点`)),
    h('button', { class: 'btn primary', onclick: onAdd }, '＋ 新增供应商'));
  el.append(head);

  if (!suppliers.length) {
    el.append(h('div', { class: 'empty-hint' },
      '还没有供应商 —— 点「新增供应商」，或在设置里从 cmd manager 导入 llm_supplier.xlsx'));
    return;
  }

  const grid = h('div', { class: 'sup-grid' });
  for (const s of suppliers) {
    const isActive = s.id === activeId;
    const card = h('div', { class: `sup-card${isActive ? ' active' : ''}${s.enabled === false ? ' off' : ''}` });

    const title = h('div', { class: 'sup-head' },
      h('button', {
        class: `switch${s.enabled !== false ? ' on' : ''}`,
        title: s.enabled !== false ? '已启用，点击停用' : '已停用，点击启用',
        onclick: () => onToggle(s),
      }),
      h('div', { class: 'sup-name' },
        h('b', {}, s.name),
        s.score != null ? h('span', { class: 'sup-score', title: '评分' }, `★ ${s.score}`) : null),
      isActive ? h('span', { class: 'sup-badge' }, '当前') : null,
      h('button', { class: 'btn icon', title: '编辑', onclick: () => onEdit(s), html: icon('settings') }),
      h('button', {
        class: 'btn icon danger',
        title: '删除这家供应商',
        onclick: () => onRemove(s),
        html: icon('trash'),
      }));

    card.append(title);

    if (s.note) card.append(h('p', { class: 'sup-note' }, s.note));

    // 模型列表（带颜色，和甘特图对应）
    const models = (s.models || []).filter((m) => m.name);
    if (models.length) {
      const row = h('div', { class: 'sup-models' });
      for (const m of models) {
        row.append(h('span', {
          class: `sup-model${m.enabled === false ? ' off' : ''}`,
          style: m.color ? { borderColor: m.color, color: m.color } : {},
          title: [m.topup != null ? `充值 ${m.topup}` : '', m.credit != null ? `到账 ${m.credit}` : ''].filter(Boolean).join(' · '),
        }, h('i', { style: { background: m.color || 'var(--fg-3)' } }), m.name));
      }
      card.append(row);
    }

    const meta = h('div', { class: 'sup-meta' });
    if (s.console) {
      meta.append(h('button', { class: 'link', onclick: () => onOpenConsole(s.console) }, '控制台 ↗'));
    }
    meta.append(h('button', {
      class: 'link mono',
      title: s.token ? `点击复制 Token：${maskToken(s.token)}` : '未配置 Token',
      onclick: () => onCopyToken(s.token),
    }, `Token ${maskToken(s.token)}`));
    card.append(meta);

    if (!isActive) {
      card.append(h('button', { class: 'btn sup-use', onclick: () => onActivate(s) }, '设为当前供应商'));
    }

    grid.append(card);
  }
  el.append(grid);
}

/* ------------------------------------------------------------------ */
/* API Token 用量                                                      */
/* ------------------------------------------------------------------ */

export function renderUsage(el, { byModel = {}, byDay = {}, totals = {}, days = 30, colors = {}, scanning = false, onScan, onReset }) {
  const pickColor = (m) => colors[m] || colorFor(m);
  el.innerHTML = '';
  const head = h('div', { class: 'sec-head' },
    h('div', {},
      h('h3', {}, 'API Token 用量'),
      h('p', { class: 'sec-sub' },
        `近 ${days} 天 · 从 Claude Code / Codex 的会话记录里统计（输入 / 输出 / 缓存读 / 缓存写）`)),
    h('div', { class: 'sec-actions' },
      h('button', { class: 'btn', onclick: onScan }, scanning ? '扫描中…' : '重新扫描'),
      h('button', { class: 'btn danger', onclick: onReset }, '清零')));
  el.append(head);

  if (scanning) {
    el.append(skeletonStats());
    el.append(h('h3', { class: 'sub-h' }, '按模型'));
    const sk = h('div', { class: 'usage-table' });
    for (let i = 0; i < 4; i++) {
      sk.append(h('div', { class: 'usage-row' },
        h('span', { class: 'skeleton', style: { display: 'inline-block', width: '120px', height: '12px' } }),
        h('span', { class: 'skeleton', style: { display: 'inline-block', width: '100%', height: '12px' } }),
        h('span', { class: 'skeleton', style: { display: 'inline-block', width: '48px', height: '12px' } }),
        h('span', { class: 'skeleton', style: { display: 'inline-block', width: '48px', height: '12px' } }),
        h('span', { class: 'skeleton', style: { display: 'inline-block', width: '48px', height: '12px' } }),
        h('span', { class: 'skeleton', style: { display: 'inline-block', width: '40px', height: '12px' } })));
    }
    el.append(sk);
    return;
  }

  el.append(h('div', { class: 'stat-row' },
    statNum(totals.input || 0, fmtNum, '输入 tokens'),
    statNum(totals.output || 0, fmtNum, '输出 tokens'),
    statNum(totals.cacheRead || 0, fmtNum, '缓存读'),
    statNum(totals.requests || 0, fmtNum, '请求次数')));

  // 按模型
  const models = Object.entries(byModel || {}).sort((a, b) =>
    (b[1].input + b[1].output + b[1].cacheRead) - (a[1].input + a[1].output + a[1].cacheRead));
  const maxTotal = Math.max(1, ...models.map(([, u]) => u.input + u.output + u.cacheRead));

  el.append(h('h3', { class: 'sub-h' }, '按模型'));
  const table = h('div', { class: 'usage-table' });
  table.append(h('div', { class: 'usage-row head' },
    h('span', {}, '模型'), h('span', {}, '用量占比'),
    h('span', { class: 'num' }, '输入'), h('span', { class: 'num' }, '输出'),
    h('span', { class: 'num' }, '缓存读'), h('span', { class: 'num' }, '请求')));
  for (const [model, u] of models) {
    const total = u.input + u.output + u.cacheRead;
    table.append(h('div', { class: 'usage-row' },
      h('span', { class: 'um-name' }, h('i', { style: { background: pickColor(model) } }), model),
      h('span', { class: 'um-bar' }, h('b', { style: { width: `${(total / maxTotal) * 100}%`, background: pickColor(model) } })),
      h('span', { class: 'num' }, fmtNum(u.input)),
      h('span', { class: 'num' }, fmtNum(u.output)),
      h('span', { class: 'num' }, fmtNum(u.cacheRead)),
      h('span', { class: 'num' }, fmtNum(u.requests))));
  }
  if (!models.length) table.append(h('div', { class: 'empty-hint' }, '还没统计到用量 —— 点「重新扫描」'));
  el.append(table);

  // 按天
  const days_ = Object.entries(byDay || {}).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 14);
  if (days_.length) {
    el.append(h('h3', { class: 'sub-h' }, '按天'));
    const dayMax = Math.max(1, ...days_.map(([, u]) => u.input + u.output));
    const rows = h('div', { class: 'usage-days' });
    for (const [day, u] of days_) {
      rows.append(h('div', { class: 'day-row' },
        h('span', { class: 'day' }, day),
        h('span', { class: 'day-bar' },
          h('b', { style: { width: `${((u.input + u.output) / dayMax) * 100}%` } })),
        h('span', { class: 'num' }, `${fmtNum(u.input)} / ${fmtNum(u.output)}`)));
    }
    el.append(rows);
  }
}

/* ------------------------------------------------------------------ */
/* 套餐余量（MiniMax coding_plan / token_plan）                          */
/* ------------------------------------------------------------------ */

function quotaBar(percent) {
  const p = percent == null ? 0 : Math.max(0, Math.min(100, percent));
  const color = p <= 20 ? 'var(--err)' : p <= 45 ? 'var(--warn)' : 'var(--ok)';
  return h('span', { class: 'q-bar' },
    h('i', { style: { width: `${p}%`, background: color } }));
}

function quotaWindow(title, win) {
  const row = h('div', { class: 'q-win' },
    h('div', { class: 'q-win-head' },
      h('span', { class: 'q-win-title' }, title),
      h('span', { class: 'q-win-range' }, `${fmtTs(win.start)} → ${fmtTs(win.end)}`)),
    h('div', { class: 'q-win-body' },
      h('span', { class: 'q-pct', style: { color: win.percent == null ? 'var(--fg-3)' : (win.percent <= 20 ? 'var(--err)' : win.percent <= 45 ? 'var(--warn)' : 'var(--ok)') } },
        win.percent == null ? '—' : `${Math.round(win.percent)}%`),
      quotaBar(win.percent),
      h('span', { class: 'q-note' },
        win.countable
          ? `计数 剩余 ${win.remainingCount ?? '—'} / 总量 ${win.totalCount}${win.usedCount != null ? `（已用 ${win.usedCount}）` : ''}`
          : '按 token 计量（接口不给次数明细）')));

  if (win.remainsMs != null) {
    row.append(h('div', { class: 'q-reset' }, `重置：还剩 ${fmtMs(win.remainsMs)}（${fmtTs(win.end)}）`));
  }
  return row;
}

export function renderQuota(el, {
  quota = null, loading = false, error = '', supplier = null,
  suppliers = [], onRefresh, onPick,
}) {
  el.innerHTML = '';

  const head = h('div', { class: 'sec-head' },
    h('div', {},
      h('h3', {}, '套餐余量'),
      h('p', { class: 'sec-sub' },
        '按供应商查 API 套餐剩余额度（5 小时滚动窗口 / 周窗口）与重置时间')),
    h('div', { class: 'sec-actions' },
      suppliers.length > 1 ? h('select', {
        class: 'q-pick',
        onchange: (e) => onPick && onPick(e.target.value),
      }, ...suppliers.map((s) => h('option', {
        value: s.id,
        selected: supplier && s.id === supplier.id,
      }, s.name))) : null,
      h('button', { class: 'btn', onclick: onRefresh, disabled: loading },
        loading ? '查询中…' : '刷新')));

  el.append(head);

  if (error) {
    el.append(h('div', { class: 'q-error' }, error));
    return;
  }
  if (loading) {
    el.append(h('div', { class: 'empty-hint' }, '正在查询套餐余量…'));
    return;
  }
  if (!quota || !quota.ok) {
    el.append(h('div', { class: 'empty-hint' },
      (quota && quota.error) || '还没有查询过套餐余量，点「刷新」查一下'));
    return;
  }
  if (!quota.groups.length) {
    el.append(h('div', { class: 'empty-hint' }, '这个供应商没有返回任何余量分组'));
    return;
  }

  const card = h('div', { class: 'q-card' });
  card.append(h('div', { class: 'q-meta' },
    h('span', { class: 'mono' }, quota.endpoint),
    h('span', { class: 'muted' }, `查询于 ${new Date(quota.at).toLocaleTimeString('zh-CN')}`)));

  for (const g of quota.groups) {
    card.append(h('div', { class: 'q-group' },
      h('div', { class: 'q-group-head' },
        h('span', { class: 'q-model' }, g.model),
        h('span', { class: 'q-label' }, g.label)),
      quotaWindow('5 小时窗口', g.interval),
      quotaWindow('周窗口', g.weekly)));
  }
  el.append(card);
}
