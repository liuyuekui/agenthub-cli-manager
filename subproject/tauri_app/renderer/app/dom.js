/**
 * DOM 复用 + 入场/退场动画的基础设施。
 *
 * 为什么需要它：侧栏之前是「每次事件都 innerHTML='' 全量重建」，
 * 后果有三个：
 *   1. 滚动位置每次归零（会话多的时候尤其烦）
 *   2. hover / focus 状态丢，鼠标停在上面也会闪
 *   3. CSS transition 根本没机会播放 —— 元素是新的，动画从头开始
 *
 * 这里改成「按 key 复用节点」：同一个 key 的元素原地更新，
 * 只有真正新增/删除的行才走动画。
 */

/** 每个列表容器一个复用表：key -> {el, update} */
const pools = new WeakMap();

/**
 * 用一组「带 key 的条目」同步一个容器。
 *
 * @param {HTMLElement} container 容器
 * @param {Array<{key:string, el:HTMLElement, update?:(el:HTMLElement)=>void}>} items
 * @param {{animate?:boolean}} opts animate=false 时不做入场动画（首屏/大列表）
 */
export function syncList(container, items, opts = {}) {
  if (!container) return;
  const animate = opts.animate !== false;
  let pool = pools.get(container);
  if (!pool) {
    pool = new Map();
    pools.set(container, pool);
  }
  const seen = new Set();

  for (const it of items) {
    seen.add(it.key);
    let rec = pool.get(it.key);
    if (!rec) {
      rec = { el: it.el, update: it.update };
      pool.set(it.key, rec);
      container.append(it.el);
      if (animate) {
        it.el.classList.add('enter');
        // 下一帧再移除 enter 类，让浏览器有机会播放入场动画
        requestAnimationFrame(() => it.el.classList.remove('enter'));
      }
    } else {
      if (rec.el !== it.el) {
        // 同一 key 但结构变了：换节点，保留位置
        rec.el.replaceWith(it.el);
        rec.el = it.el;
      }
      // 第二个参数是本次渲染的最新数据 —— 闭包里的旧对象可能是过时的
      if (it.update) it.update(rec.el, it.data);
    }
  }

  // 多余的：退场后移除
  for (const [key, rec] of [...pool]) {
    if (seen.has(key)) continue;
    pool.delete(key);
    if (!animate) {
      rec.el.remove();
      continue;
    }
    rec.el.classList.add('leave');
    setTimeout(() => rec.el.remove(), 220);
  }

  // 顺序：把复用的节点挪到正确位置（DOM 顺序 = 数据顺序）。
  // 容器里可能有「不属于复用表」的节点（侧栏最上面的置顶区 .pin-bar、正在退场的行）——
  // 跳过它们，否则数据项会被插到置顶区前面，置顶区反而被挤到下面。
  const owned = new Set();
  for (const rec of pool.values()) owned.add(rec.el);
  let cursor = container.firstChild;
  while (cursor && !owned.has(cursor)) cursor = cursor.nextSibling;
  for (const it of items) {
    const rec = pool.get(it.key);
    if (!rec) continue;
    if (rec.el === cursor) {
      cursor = cursor.nextSibling;
      while (cursor && !owned.has(cursor)) cursor = cursor.nextSibling;
      continue;
    }
    container.insertBefore(rec.el, cursor || null);
  }
}

/** 清空某个容器的复用表（换视图时用） */
export function resetList(container) {
  if (!container) return;
  pools.delete(container);
  container.innerHTML = '';
}

/**
 * 数字滚动动画：把元素里的数字从当前值滚到目标值。
 * 用在「用量 token 数」「侧栏计数」这类会跳变的数字上。
 *
 * @param {HTMLElement} el
 * @param {number} to 目标值
 * @param {(v:number)=>string} fmt 格式化
 */
export function countUp(el, to, fmt = (v) => String(Math.round(v))) {
  if (!el) return;
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    el.textContent = fmt(to);
    return;
  }
  const from = Number(el.dataset.countValue || 0);
  el.dataset.countValue = String(to);
  if (from === to) {
    el.textContent = fmt(to);
    return;
  }
  const dur = 520;
  const t0 = performance.now();
  el.classList.add('counting');
  const step = (now) => {
    const p = Math.min((now - t0) / dur, 1);
    // easeOutCubic
    const e = 1 - Math.pow(1 - p, 3);
    el.textContent = fmt(from + (to - from) * e);
    if (p < 1) requestAnimationFrame(step);
    else {
      el.textContent = fmt(to);
      el.classList.remove('counting');
    }
  };
  requestAnimationFrame(step);
}

/**
 * 元素位置变化时用 FLIP 平滑过渡（列表项上下移动时用）。
 * 记录旧位置 → 改 DOM → 反算差值 → 用 transform 补间回原位。
 */
export function flip(container, mutate) {
  if (!container) return;
  const before = new Map();
  for (const el of container.children) {
    if (el.dataset.flipKey) before.set(el.dataset.flipKey, el.getBoundingClientRect().top);
  }
  mutate();
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  for (const el of container.children) {
    const old = before.get(el.dataset.flipKey);
    if (old == null) continue;
    const now = el.getBoundingClientRect().top;
    const dy = old - now;
    if (Math.abs(dy) < 1) continue;
    el.animate(
      [{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }],
      { duration: 260, easing: 'cubic-bezier(.2,.7,.3,1)' }
    );
  }
}
