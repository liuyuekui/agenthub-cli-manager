import { h, fmtDur } from './util.js';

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

/**
 * 会话活动甘特图：横轴是时间，纵轴是会话。
 */
export function renderTimeline(container, sessions, now = Date.now(), colors = {}, opts = {}) {
  const pick = (model) => (model && model !== 'cmd' ? (colors[model] || colorFor(model)) : '#3a4356');
  container.innerHTML = '';

  // 时间尺度：'auto' 按数据范围；其余按「最近 N 分钟/小时/天」
  const spanMs = opts.spanMs || 0;
  const origin = spanMs ? now - spanMs : 0;

  let items = sessions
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

  const max = Math.max(now, ...items.map((s) => s.lastActivityAt || s.startedAt));
  const min = origin || Math.min(...items.map((s) => s.startedAt));
  const span = Math.max(max - min, 60_000);

  const step = STEPS.find((s) => span / s <= 6) || STEPS[STEPS.length - 1];

  // 刻度
  const axis = h('div', { class: 'tl-axis' });
  const first = Math.floor(min / step) * step;
  for (let t = first; t <= max + step; t += step) {
    if (t < min) continue;
    const pct = ((t - min) / span) * 100;
    axis.append(h('span', {
      class: 'tl-tick',
      style: { left: `${Math.min(Math.max(pct, 0), 100)}%` },
    }, fmtTick(t, step)));
  }
  wrap.append(axis);

  for (const s of items) {
    const start = s.startedAt;
    const end = Math.max(s.lastActivityAt || s.startedAt, start + 60_000);
    const color = s.modelColor || pick(s.model);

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
        class: `tl-bar${s.status === 'running' ? '' : ' exited'}`,
        style: {
          left: `${left}%`,
          width: `${width}%`,
          background: s.status === 'running' ? segColor : '',
          opacity: s.status === 'running' ? 0.92 : '',
        },
        title: `${s.name} · ${points[i].model}\n${new Date(a).toLocaleString()} → ${new Date(Math.min(b, end)).toLocaleString()}（${fmtDur(b - a)}）`,
      }));
    }
    if (segments.length) segments[segments.length - 1].append(h('span', { class: 'cap' }));

    // 每一行左边带上模型色块，方便对照
    wrap.append(h('div', { class: 'tl-row' },
      h('span', {
        class: 'tl-swatch',
        style: { background: color },
        title: s.model || s.tool,
      }),
      h('span', { class: 'tl-name', title: s.cwd },
        h('span', { class: 'tl-session' }, s.name),
        h('span', { class: 'tl-model' }, s.model || s.tool)),
      h('div', { class: 'tl-track' }, ...segments)));
  }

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
