/**
 * 命令面板（Ctrl+K）—— VS Code / Warp / Zed 都有。
 *
 * 对 AgentHub 特别值：这里已经有「供应商 × 模型」的组合，
 * 用面板模糊搜索比点三层菜单快得多。
 */
import { h, $, $$ } from './util.js';

let panelEl = null;
let items = [];
let filtered = [];
let cursor = 0;

function score(text, query) {
  // 简单的模糊匹配：连续命中加分，位置越靠前分越高
  const t = text.toLowerCase();
  const q = query.toLowerCase();
  if (!q) return 1;
  let ti = 0;
  let score = 0;
  let streak = 0;
  for (const ch of q) {
    const idx = t.indexOf(ch, ti);
    if (idx < 0) return 0;
    streak += 1;
    score += streak * 2 + (idx === 0 ? 6 : 0) - Math.min(idx - ti, 6);
    ti = idx + 1;
  }
  return score;
}

function close() {
  if (!panelEl) return;
  panelEl.remove();
  panelEl = null;
  items = [];
  filtered = [];
}

/**
 * 打开命令面板。
 * @param {Array<{id:string, title:string, sub?:string, hint?:string, run:Function}>} commands
 */
export function openPalette(commands) {
  if (panelEl) { close(); return; }
  items = commands.map((c) => ({ ...c, _score: 0 }));
  filtered = items.slice();
  cursor = 0;

  panelEl = h('div', { class: 'palette-mask' });
  const box = h('div', { class: 'palette' });
  const input = h('input', {
    type: 'text',
    placeholder: '搜索会话 / 供应商 / 模型 / 命令…',
    spellcheck: 'false',
  });
  const list = h('div', { class: 'palette-list' });
  box.append(input, list);
  panelEl.append(box);
  document.body.append(panelEl);

  const draw = () => {
    list.innerHTML = '';
    if (!filtered.length) {
      list.append(h('div', { class: 'palette-empty' }, '没有匹配项'));
      return;
    }
    filtered.forEach((it, i) => {
      const row = h('button', {
        class: 'palette-item' + (i === cursor ? ' active' : ''),
        onclick: () => { close(); it.run(); },
        onmouseenter: () => { cursor = i; draw(); },
      },
        h('span', { class: 'pi-title' }, it.title),
        it.sub ? h('span', { class: 'pi-sub' }, it.sub) : null,
        it.hint ? h('span', { class: 'pi-hint' }, it.hint) : null);
      list.append(row);
    });
    const act = list.querySelector('.palette-item.active');
    if (act) act.scrollIntoView({ block: 'nearest' });
  };
  draw();

  input.addEventListener('input', () => {
    const q = input.value.trim();
    filtered = q
      ? items
          .map((it) => ({ ...it, _score: score(it.title + ' ' + (it.sub || ''), q) }))
          .filter((it) => it._score > 0)
          .sort((a, b) => b._score - a._score)
      : items.slice();
    cursor = 0;
    draw();
  });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); cursor = Math.min(cursor + 1, filtered.length - 1); draw(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); cursor = Math.max(cursor - 1, 0); draw(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const it = filtered[cursor];
      if (it) { close(); it.run(); }
    }
  });
  panelEl.addEventListener('click', (e) => { if (e.target === panelEl) close(); });
  // Esc 要在整个面板上都生效（焦点不在 input 时也能关）
  panelEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
  });
  input.focus();
}
