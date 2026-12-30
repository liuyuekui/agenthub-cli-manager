import { h, fmtDur, fmtTs } from './util.js';

const STEPS = [
  5 * 60e3, 15 * 60e3, 30 * 60e3, 60 * 60e3, 3 * 3600e3, 6 * 3600e3,
  12 * 3600e3, 24 * 3600e3, 3 * 86400e3, 7 * 86400e3, 30 * 86400e3,
];

function fmtTick(ts, step) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  if (step >= 86400e3) return `${d.getMonth() + 1}/${d.getDate()}`;
  if (step >= 3600e3) return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}时`;
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function statusOf(s) {
  if (s.pendingApproval) return { key: 'pending', label: '待确认' };
  if (s.status === 'running') return { key: 'running', label: '运行中' };
  return { key: 'exited', label: '已退出' };
}

/**
 * 会话活动甘特图：横轴是时间，纵轴是会话。
 *
 * 每行可读信息：状态点（运行中涟漪 / 待确认琥珀 / 退出灰）+ 会话名 + 模型 · 供应商
 * + 条形内嵌模型名（够宽时可见）+ 条尾「现在」呼吸帽 + 右侧时长；点整行打开会话。
 */
export function renderTimeline(container, sessions, now = Date.now(), colors = {}, opts = {}) {
  const pick = (model) => (model && model !== 'cmd' ? (colors[model] || colorFor(model)) : '#3a4356');
  container.innerHTML = '';

  // 时间尺度：'auto' 按数据范围；其余按「最近 N 分钟/小时/天」
  const spanMs = opts.spanMs || 0;
  const origin = spanMs ? now - spanMs : 0;

  const items = sessions
    .filter((s) => s.startedAt && (!origin || Math.max(s.lastActivityAt || 0, s.startedAt) >= origin))
    .sort((a, b) => a.startedAt - b.startedAt);

  const wrap = h('div', { class: 'tl' });

  // 尺度切换条
  const bar = h('div', { class: 'tl-bar-row' });
  const SCALES = [
    { id: 0, label: '自动' },
    { id: 30 * 60e3, label: '30 分钟' },
    { id: 60 * 60e3, label: '1 小时' },
    { id: 3 * 3600e3, label: '3 小时' },
    { id: 6 * 3600e3, label: '6 小时' },
    { id: 12 * 3600e3, label: '12 小时' },
    { id: 86400e3, label: '1 天' },
    { id: 3 * 86400e3, label: '3 天' },
    { id: 7 * 86400e3, label: '7 天' },
  ];
  const scaleBox = h('div', { class: 'tl-scales' });
  for (const sc of SCALES) {
    const b = h('button', {
      class: `tl-scale${(opts.spanMs || 0) === sc.id ? ' on' : ''}`,
      onclick: () => opts.onScale && opts.onScale(sc.id),
    }, sc.label);
    scaleBox.append(b);
  }
  bar.append(h('span', { class: 'tl-bar-label' }, '时间尺度'), scaleBox);
  if (opts.onRefresh) {
    bar.append(h('button', { class: 'btn', onclick: opts.onRefresh }, '刷新'));
  }
  wrap.append(bar);

  if (!items.length) {
    wrap.append(h('div', { class: 'empty-hint' },
      origin ? '这段时间没有会话活动 —— 换个时间尺度试试' : '还没有会话 —— 点右上角「新建会话」开始'));
    container.append(wrap);
    return;
  }

  // ---- 摘要：这一屏能一眼读到的数 ----
  const runningN = items.filter((s) => s.status === 'running').length;
  const pendingN = items.filter((s) => s.pendingApproval).length;
  const totalMs = items.reduce((acc, s) => acc + Math.max(0, (s.lastActivityAt || s.startedAt) - s.startedAt), 0);
  const longestMs = items.reduce((m, s) => Math.max(m, (s.lastActivityAt || s.startedAt) - s.startedAt), 0);
  const chip = (num, label, cls = '') => h('span', { class: `tl-stat ${cls}`.trim() },
    h('b', {}, num), h('span', {}, label));
  wrap.append(h('div', { class: 'tl-stats' },
    chip(String(items.length), '个会话'),
    chip(String(runningN), '运行中', runningN ? 'ok' : ''),
    pendingN ? chip(String(pendingN), '待确认', 'warn') : null,
    chip(fmtDur(totalMs), '累计活跃'),
    chip(fmtDur(longestMs), '最长会话')));

  const max = Math.max(now, ...items.map((s) => s.lastActivityAt || s.startedAt));
  const min = origin || Math.min(...items.map((s) => s.startedAt));
  const span = Math.max(max - min, 60_000);
  const step = STEPS.find((s) => span / s <= 6) || STEPS[STEPS.length - 1];
  const pctOf = (t) => Math.min(Math.max(((t - min) / span) * 100, 0), 100);

  // 刻度（轴 + 网格线共用）
  const ticks = [];
  const first = Math.floor(min / step) * step;
  for (let t = first; t <= max + step; t += step) {
    if (t < min) continue;
    ticks.push(t);
  }
  const axis = h('div', { class: 'tl-axis' });
  for (const t of ticks) {
    axis.append(h('span', { class: 'tl-tick', style: { left: `${pctOf(t)}%` } }, fmtTick(t, step)));
  }
  wrap.append(axis);

  // 行容器（网格线 + 现在线 + 各行）
  const rows = h('div', { class: 'tl-rows' });
  const grid = h('div', { class: 'tl-grid' });
  for (const t of ticks) {
    grid.append(h('i', { class: 'tl-grid-line', style: { left: `${pctOf(t)}%` } }));
  }
  const nowPct = pctOf(now);
  if (nowPct >= 0 && nowPct <= 100) {
    grid.append(h('i', { class: 'tl-now-line', style: { left: `${nowPct}%` } },
      nowPct < 92 ? h('span', {}, '现在') : null));
  }
  rows.append(grid);

  for (const s of items) {
    const start = s.startedAt;
    const end = Math.max(s.lastActivityAt || s.startedAt, start + 60_000);
    const color = s.modelColor || pick(s.model);
    const st = statusOf(s);

    // 一个会话里切过模型的话，按时间段分段着色
    const log = (s.modelSwitchLog || []).filter((x) => x && x.at);
    const firstModel = s.startModel || (log[0] && log[0].from) || s.model || s.tool;
    const points = [{ at: start, model: firstModel }];
    for (const x of log) points.push({ at: x.at, model: x.model });
    points.push({ at: end + 1, model: null });

    const segments = [];
    for (let i = 0; i < points.length - 1; i++) {
      const rawA = Math.max(points[i].at, start);
      const rawB = Math.max(points[i + 1].at, rawA + 1);
      const a = Math.max(rawA, min);           // 超出时间窗口的部分裁掉
      const b = Math.min(Math.max(rawB, a + 1), min + span);
      if (b <= a) continue;
      const left = ((a - min) / span) * 100;
      const width = Math.max(((b - a) / span) * 100, 0.4);
      const segColor = pick(points[i].model);
      segments.push(h('div', {
        class: `tl-bar${s.status === 'running' ? '' : ' exited'}${s.status === 'running' && rawB > end ? ' live' : ''}`,
        style: {
          left: `${left}%`,
          width: `${width}%`,
          background: s.status === 'running' ? segColor : '',
          opacity: s.status === 'running' ? 0.94 : '',
        },
        title: `${s.customName || s.name} · ${points[i].model}\n${new Date(a).toLocaleString()} → ${new Date(Math.min(b, end)).toLocaleString()}（${fmtDur(b - a)}）`,
      },
        // 条够宽时把模型名直接印在条上（窄条由 overflow:hidden 自然裁掉）
        h('span', { class: 'tl-bar-txt' }, points[i].model || ''),
        h('span', { class: 'cap' })));
    }

    const name = s.customName || s.name;
    const sub = [s.model || s.tool, s.supplierName].filter(Boolean).join(' · ');
    const row = h('div', {
      class: `tl-row ${st.key}`,
      title: [
        name,
        '状态：' + st.label,
        '模型：' + (s.model || '—') + (s.supplierName ? '（' + s.supplierName + '）' : ''),
        s.note ? '备注：' + s.note : '',
        '启动：' + fmtTs(start),
        '最后活动：' + fmtTs(s.lastActivityAt || start),
        '时长：' + fmtDur(end - start),
        opts.onSelect ? '点击打开会话' : '',
      ].filter(Boolean).join('\n'),
      onclick: opts.onSelect ? () => opts.onSelect(s.id) : null,
    },
      h('span', { class: `tl-dot ${st.key}` }),
      h('span', { class: 'tl-name' },
        h('span', { class: 'tl-session' }, name),
        h('span', { class: 'tl-model' }, sub)),
      h('div', { class: 'tl-track' }, ...segments),
      h('span', { class: 'tl-dur' }, fmtDur(end - start)));
    rows.append(row);
  }
  wrap.append(rows);

  // 图例：出现的模型 + 对应颜色
  const seen = new Map();
  for (const s of items) {
    const models = [s.startModel, ...(s.modelSwitchLog || []).map((x) => x.model), s.model].filter(Boolean);
    for (const m of models) if (m !== 'cmd' && !seen.has(m)) seen.set(m, pick(m));
  }
  if (seen.size) {
    const legend = h('div', { class: 'tl-legend' });
    for (const [model, color] of seen) {
      legend.append(h('span', { class: 'tl-leg' },
        h('i', { style: { background: color } }), model));
    }
    wrap.append(legend);
  }

  container.append(wrap);
}

/** 模型没配颜色时，按名字散列出稳定的颜色 */
const PALETTE = [
  '#4f8cff', '#ec7c79', '#c533c0', '#3fb950', '#e3b341',
  '#a371f7', '#56d4dd', '#ff9f43', '#8ce99a', '#f472b6',
];

export function colorFor(model) {
  if (!model) return PALETTE[0];
  let hash = 0;
  for (let i = 0; i < model.length; i++) hash = (hash * 31 + model.charCodeAt(i)) >>> 0;
  return PALETTE[hash % PALETTE.length];
}
