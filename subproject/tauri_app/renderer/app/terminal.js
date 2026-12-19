/**
 * 终端管理：xterm.js + node-pty。
 *
 * IME 说明：xterm.js 内部用 CompositionHelper 处理组字（composition），
 * 组字串会就地渲染在终端里，回车提交时把成品文字交给 onData。
 * 因此中文输入天然正常 —— 不像「自己监听按键再拼字符」的做法会丢掉拼音。
 */

const XTERM_THEME = {
  background: '#0a0c11',
  foreground: '#d7dce6',
  cursor: '#4f8cff',
  cursorAccent: '#0a0c11',
  selectionBackground: 'rgba(79,140,255,.30)',
  black: '#1b202b',
  red: '#f85149',
  green: '#3fb950',
  yellow: '#e3b341',
  blue: '#4f8cff',
  magenta: '#a371f7',
  cyan: '#56d4dd',
  white: '#c9d1de',
  brightBlack: '#5b6474',
  brightRed: '#ff7b72',
  brightGreen: '#56d364',
  brightYellow: '#f0c674',
  brightBlue: '#79b8ff',
  brightMagenta: '#d2a8ff',
  brightCyan: '#8ce99a',
  brightWhite: '#f0f6fc',
};

export class TerminalManager {
  /**
   * @param {HTMLElement} container 终端面板容器
   * @param {{onData:(id:string,data:string)=>void, onIme:(state:string)=>void}} handlers
   */
  constructor(container, handlers) {
    this.container = container;
    this.handlers = handlers;
    this.terms = new Map();      // id -> {term, fit, host, ime}
    this.pending = new Map();    // id -> string（终端还没建好时先存着）
    this._focusTimer = null;
    this._settleUntil = 0;
    this._pastingUntil = 0;      // 正在粘贴时不要动焦点
    this._refocusAt = {};        // 每个会话上次重聚焦的时间（冷却用）
    this._makeRuler();
  }

  /**
   * 隐藏的「尺子」终端：只用来量出终端区域能放下多少列/行。
   *
   * 为什么要量：PTY 启动时的尺寸必须和终端实际尺寸一致，
   * 否则 CLI 会按错的宽度排版，光标停在状态行末尾（最右边），
   * 输入法候选窗就会跑到屏幕最右侧。
   */
  _makeRuler() {
    const host = document.createElement('div');
    host.className = 'term-ruler';
    this.container.appendChild(host);

    const term = new window.Terminal({
      theme: XTERM_THEME,
      fontFamily: '"Cascadia Code", "Sarasa Mono SC", Consolas, "Microsoft YaHei Mono", monospace',
      fontSize: 13,
      lineHeight: 1.25,
      allowProposedApi: true,
    });
    const fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(host);
    this.ruler = { term, fit, host };
  }

  /** 终端区域当前能放下的列数 / 行数 */
  size() {
    try {
      this.ruler.fit.fit();
      return { cols: this.ruler.term.cols, rows: this.ruler.term.rows };
    } catch {
      return { cols: 120, rows: 32 };
    }
  }

  /** 为某个会话创建（或取回）终端实例 */
  ensure(id) {
    let entry = this.terms.get(id);
    if (entry) return entry;

    const host = document.createElement('div');
    host.className = 'term-host';
    host.style.display = 'none';
    host.dataset.sid = id;
    this.container.appendChild(host);

    const term = new window.Terminal({
      theme: XTERM_THEME,
      fontFamily: '"Cascadia Code", "Sarasa Mono SC", Consolas, "Microsoft YaHei Mono", monospace',
      fontSize: 13,
      lineHeight: 1.25,
      cursorBlink: true,
      cursorStyle: 'bar',
      allowProposedApi: true,
      scrollback: 20000,
      convertEol: false,
      minimumContrastRatio: 1.1,
    });

    const fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    try {
      term.loadAddon(new window.WebLinksAddon.WebLinksAddon());
    } catch { /* 可选插件 */ }

    term.onData((data) => this.handlers.onData(id, data));

    // 粘贴 / 复制：xterm 默认把 Ctrl+V 当控制字符 ^V 发给 CLI（浏览器原生粘贴被它
    // preventDefault 掉了），所以这里自己接管，走 Electron 剪贴板。
    const api = window.api;
    const pasteInto = async () => {
      let text = '';
      try { text = await api.clipboard.read(); } catch { /* ignore */ }
      if (!text) {
        try { text = await navigator.clipboard.readText(); } catch { /* ignore */ }
      }
      if (!text) return;
      this._pastingUntil = Date.now() + 1500;
      term.paste(text);                      // 会正确处理 bracketed paste
      if (text.length > 300 && this.handlers.onPaste) this.handlers.onPaste(id, text);
    };
    const copySelection = async () => {
      const sel = term.getSelection();
      if (!sel) return false;
      try { await api.clipboard.write(sel); } catch { /* ignore */ }
      return true;
    };
    this._pasteInto = this._pasteInto || {};
    this._pasteInto[id] = pasteInto;

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      const key = e.key.toLowerCase();
      const mod = e.ctrlKey && !e.altKey;
      if (!mod) return true;
      // Ctrl+V / Ctrl+Shift+V：粘贴
      if (key === 'v') { e.preventDefault(); pasteInto(); return false; }
      // Ctrl+Shift+C：复制选区；Ctrl+C 只在有选区时接管（否则留给 CLI 当中断用）
      if (key === 'c' && (e.shiftKey || term.hasSelection())) {
        e.preventDefault();
        copySelection();
        return false;
      }
      return true;
    });

    term.open(host);

    // 右键：有选区就复制，没有就粘贴（和 Windows Terminal 一致）
    host.addEventListener('contextmenu', async (e) => {
      e.preventDefault();
      if (term.hasSelection()) await copySelection();
      else await pasteInto();
    });

    // 输入法状态（组字中 / 已提交）——用于状态栏提示
    const ta = host.querySelector('textarea');
    if (ta) {
      ta.addEventListener('compositionstart', () => {
        entry.composing = true;
        this.handlers.onIme('composing');
      });
      ta.addEventListener('compositionend', () => {
        entry.composing = false;
        this.handlers.onIme('idle');
      });
      // 粘贴：这段时间内不要重聚焦（否则会把正在进行的粘贴打断）
      ta.addEventListener('paste', (e) => {
        this._pastingUntil = Date.now() + 1500;
        let text = '';
        try { text = e.clipboardData ? e.clipboardData.getData('text/plain') : ''; } catch { /* ignore */ }
        if (text && text.length > 300 && this.handlers.onPaste) {
          this.handlers.onPaste(id, text);
        }
      });
    }

    entry = { term, fit, host };
    this.terms.set(id, entry);

    // 终端建好之前收到的输出（CLI 首帧往往来得很快）补写回来
    const buffered = this.pending.get(id);
    if (buffered) {
      this.pending.delete(id);
      term.write(buffered);
    }
    return entry;
  }

  /** 终端输出了：记一下，之后检查光标有没有被甩到最右边 */
  notifyData(id) {
    this.onData(id);
  }

  show(id) {
    for (const [key, e] of this.terms) {
      e.host.style.display = key === id ? 'block' : 'none';
    }
    if (id && this.terms.has(id)) {
      const e = this.terms.get(id);
      // 等布局稳定后再量尺寸
      requestAnimationFrame(() => {
        try { e.fit.fit(); } catch { /* ignore */ }
      });
    }
  }

  /**
   * 让终端获得焦点。
   *
   * 很重要：CLI（TUI）只有在收到「焦点进入」序列后才会把光标放回输入框，
   * 否则光标停在状态行末尾（屏幕最右侧），输入法的候选窗就会跑到最右边。
   */
  focus(id) {
    const e = this.terms.get(id);
    if (!e) return;
    try { e.term.focus(); } catch { /* ignore */ }
  }

  /**
   * 重新触发一次焦点变化。
   *
   * xterm 只在焦点真正变化时才会给 pty 发焦点序列（\x1b[?1004h + \x1b[I），
   * 而 TUI 收到这个序列才会把光标从状态行末尾（屏幕最右侧）放回输入框。
   * 单纯再写一次 \x1b[I 没用（CLI 没开焦点上报模式时直接忽略），
   * 所以这里 blur 一下再 focus，强制 xterm 重新发一次。
   */
  refocus(id) {
    const e = this.terms.get(id);
    if (!e) return;
    // 统一守卫：粘贴/组字/冷却期内一律不动（谁调都一样）
    if (Date.now() < this._pastingUntil) return;
    if (e.composing) return;
    if ((this._refocusAt[id] || 0) + 8000 > Date.now()) return;
    const ta = e.host.querySelector('textarea');
    if (!ta) return;
    if (document.activeElement !== ta) return;      // 用户已经点到别处了，别抢焦点
    try {
      ta.blur();
      ta.focus();
    } catch { /* ignore */ }
    this._settleUntil = Date.now() + 700;
    this._refocusAt[id] = Date.now();
  }

  /**
   * 光标被甩到屏幕最右侧时拉回来。
   *
   * TUI 每次重绘都会把光标停在状态行末尾（整行是满宽的），这时输入法候选窗
   * 就会跑到屏幕最右边。只有当光标确实在很靠右的位置时才处理，
   * 用户在输入框里正常打字（光标靠左）不会被打扰。
   *
   * 重新聚焦本身会引发 CLI 再重绘一次（光标又会被甩回去），
   * 所以聚焦后还要复查，最多两次。
   */
  maybeRefocus(id, attempt = 0) {
    const e = this.terms.get(id);
    if (!e) return;
    // 粘贴中 / 组字中 / 刚重聚焦过：一律不动焦点。
    // （频繁 blur+focus 会让 TUI 整屏重绘，是“复制粘贴卡顿”的主因）
    if (Date.now() < this._pastingUntil) return;
    if (e.composing) return;
    if (this._settleUntil && Date.now() < this._settleUntil) return;
    if ((this._refocusAt[id] || 0) + 8000 > Date.now()) return;
    const ta = e.host.querySelector('textarea');
    if (!ta) return;
    if (document.activeElement !== ta) return;

    const cellW = (e.host.clientWidth || 0) / (e.term.cols || 120);
    if (!cellW) return;
    const col = parseFloat(ta.style.left || '0') / cellW;
    if (col < (e.term.cols || 120) * 0.55) return;   // 光标不在最右侧，不管

    this.refocus(id);
    if (attempt < 2) {
      setTimeout(() => this.maybeRefocus(id, attempt + 1), 1100);
    }
  }

  /** 终端有输出：等它安静下来再检查光标位置（600ms 太短会打断粘贴/输入） */
  onData(id) {
    clearTimeout(this._focusTimer);
    this._focusTimer = setTimeout(() => this.maybeRefocus(id), 1200);
  }

  write(id, data) {
    const e = this.terms.get(id);
    if (!e) {
      // 终端还没建好（会话刚起、还没被选中）：先缓存，建好时补写
      const buf = (this.pending.get(id) || '') + data;
      this.pending.set(id, buf.length > 512 * 1024 ? buf.slice(-256 * 1024) : buf);
      return;
    }
    e.term.write(data);
  }

  /** 预载历史输出（重启应用后恢复上次的终端内容用） */
  preload(id, text) {
    if (!text) return;
    const e = this.terms.get(id);
    if (e) {
      e.term.write(text);
      return;
    }
    // 终端还没建：塞到待写缓冲最前面
    const buf = text + (this.pending.get(id) || '');
    this.pending.set(id, buf.length > 512 * 1024 ? buf.slice(-256 * 1024) : buf);
  }

  /** 重新测量并把新尺寸同步给 pty */
  fit(id) {
    const e = this.terms.get(id);
    if (!e || !e.host.isConnected || e.host.style.display === 'none') return null;
    try {
      e.fit.fit();
      return { cols: e.term.cols, rows: e.term.rows };
    } catch {
      return null;
    }
  }

  clear(id) {
    const e = this.terms.get(id);
    if (e) e.term.clear();
  }

  dispose(id) {
    const e = this.terms.get(id);
    if (!e) return;
    try { e.term.dispose(); } catch { /* ignore */ }
    e.host.remove();
    this.terms.delete(id);
    this.pending.delete(id);
  }
}
