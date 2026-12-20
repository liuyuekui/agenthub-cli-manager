/**
 * 侧栏宽度调节：拖中间那条分隔条。
 *
 * 和 VS Code / Xcode 一样的交互：按住拖动改变宽度，双击恢复默认。
 * 宽度存进设置（sidebarWidth），下次打开还在。
 */

const MIN = 220;
const MAX = 560;
const DEFAULT = 320;

/** 把宽度写进 CSS 变量 */
export function applySidebarWidth(px) {
  const w = Math.max(MIN, Math.min(MAX, Math.round(px)));
  document.documentElement.style.setProperty('--sidebar-w', w + 'px');
  return w;
}

/**
 * 装上拖拽。
 * @param {(w:number)=>void} onChange 宽度变化时回调（用来存设置）
 */
export function setupSplitter(onChange) {
  const el = document.getElementById('splitter');
  if (!el) return;

  let dragging = false;
  let startX = 0;
  let startW = 0;

  const widthOf = () => {
    const v = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-w'), 10);
    return Number.isFinite(v) ? v : DEFAULT;
  };

  el.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragging = true;
    startX = e.clientX;
    startW = widthOf();
    el.classList.add('dragging');
    document.body.classList.add('resizing');
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const w = applySidebarWidth(startW + (e.clientX - startX));
    if (onChange) onChange(w);
  });

  const stop = () => {
    if (!dragging) return;
    dragging = false;
    el.classList.remove('dragging');
    document.body.classList.remove('resizing');
    if (onChange) onChange(widthOf());
  };
  window.addEventListener('mouseup', stop);
  // 拖到窗口外松手也要停
  window.addEventListener('blur', stop);

  // 双击恢复默认宽度
  el.addEventListener('dblclick', () => {
    const w = applySidebarWidth(DEFAULT);
    if (onChange) onChange(w);
  });

  return { applySidebarWidth, widthOf };
}
