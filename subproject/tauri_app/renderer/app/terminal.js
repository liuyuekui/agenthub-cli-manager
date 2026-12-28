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

/**
 * 预载历史输出之后要把光标归位到左上角。
 *
 * 保存下来的输出停在上一帧的末尾 —— 也就是输入框那一行（比如第 41 行）。
 * 恢复起来的 CLI 启动时会问一次「光标在哪」（\x1b[6n），xterm 如实回答
 * 「第 41 行」；CLI 拿这个位置去算自己还有多少行可用，算错了就一直卡着：
 * 既不渲染界面，也不打开焦点上报（DECSET 1004），
 * 于是它的输入框怎么打都打不进字。
 *
 * 归位之后终端状态跟刚开出来的一样，CLI 才能正常接管。
 */
const PRELOAD_HOME = '\x1b[H';

/**
 * 预载前先把「向终端提问」的转义序列去掉。
 *
 * 有些序列是 CLI 在问终端要信息：
 *   \x1b[6n   问光标在哪      → 终端答 \x1b[行;列R
 *   \x1b[5n   问设备状态      → 终端答 \x1b[0n
 *   \x1b[c    问终端型号      → 终端答 \x1b[?1;2c
 *   \x1b[?u   问键盘能力      → 终端答 \x1b[?…u
 *   \x1b[?$p  问某个模式      → 终端答 \x1b[?…$y
 *
 * 当时终端已经回答过了，但回答不会留在保存的输出里（原样重放 = 当成新的提问，
 * xterm 会当场回一份给 pty）。接手的 CLI 根本没问过这份问题，
 * 这份「没人要的回答」会把它的状态机带偏 —— 轻则输入框不收字，重则一直卡住。
 *
 * 这些序列只影响「问」这个动作，不影响画面的内容，去掉之后重放出来的样子不变。
 */
const TERM_QUERIES = /\x1b\[6n|\x1b\[5n|\x1b\[\??[0-9;]*u|\x1b\[>[0-9;]*[cuq]|\x1b\[c|\x1b\[>[0-9;]*c|\x1b\[\?\$p/g;

function stripQueries(text) {
  return text.replace(TERM_QUERIES, '');
}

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
    this.fontSize = 13;          // 终端字号（设置里的 terminalFontSize，Ctrl+滚轮/± 可调）
    this._wq = new Map();        // 待写入终端的输出队列（按会话合并，rAF 批量写）
    this._wqRaf = 0;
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
      fontSize: this.fontSize,
      lineHeight: 1.25,
      allowProposedApi: true,
    });
    const fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(host);
    this.ruler = { term, fit, host };
  }

  /**
   * 设置终端字号（px）：尺子终端 + 所有已建好的会话终端一起改。
   * 返回实际生效的字号（限制在 9–28 之间）。
   */
  setFontSize(px) {
    const n = Math.min(28, Math.max(9, Math.round(Number(px) || 13)));
    this.fontSize = n;
    try { this.ruler.term.options.fontSize = n; } catch { /* ignore */ }
    for (const e of this.terms.values()) {
      try { e.term.options.fontSize = n; } catch { /* ignore */ }
    }
    return n;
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

  /** 这个会话的终端建好了吗 */
  has(id) {
    return this.terms.has(id);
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
      fontSize: this.fontSize,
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

    // Unicode 11 宽度表：中日韩宽字符按 2 列算，模糊宽度按 1 列。
    // 不加的话中文/框线字符会错位（表格对不齐、框线断掉）。
    try {
      term.loadAddon(new window.Unicode11Addon.Unicode11Addon());
      term.unicode.activeVersion = '11';
    } catch { /* 可选插件 */ }

    // 终端内搜索（Ctrl+Shift+F）
    try {
      const search = new window.SearchAddon.SearchAddon();
      term.loadAddon(search);
      this.searches = this.searches || {};
      this.searches[id] = search;
    } catch { /* 可选插件 */ }

    term.onData((data) => this.handlers.onData(id, data));

    // 粘贴 / 复制：xterm 默认把 Ctrl+V 当控制字符 ^V 发给 CLI（浏览器原生粘贴被它
    // preventDefault 掉了），所以这里自己接管，走系统剪贴板。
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
      // Ctrl+Shift+F：终端内搜索
      if (key === 'f' && e.shiftKey) {
        e.preventDefault();
        this.openSearch(id);
        return false;
      }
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

    // Ctrl + 滚轮：缩放终端字号（和 Windows Terminal / VS Code 一致）
    host.addEventListener('wheel', (e) => {
      if (!e.ctrlKey || !this.handlers.onZoom) return;
      e.preventDefault();
      this.handlers.onZoom(e.deltaY < 0 ? 1 : -1);
    }, { passive: false });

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
      // 失焦变暗：当前会话的终端是全亮的，后台会话的暗一档
      e.host.classList.toggle('focused', key === id);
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
   * 强制重新发一次「焦点进入」序列。
   *
   * xterm 只有在「焦点真正变化」时才会把 \x1b[I 发给 pty，而且还要 CLI 那边
   * 先打开了焦点上报（DECSET 1004）才会发 —— 见 xterm 源码里的
   * `_handleTextAreaFocus`：`sendFocus && triggerDataEvent(ESC + "[I")`。
   *
   * 恢复会话时正好会踩这个坑：
   *   1) 前端先把焦点给了终端，可那时 CLI 进程还没起来，序列被后端丢掉了；
   *   2) 等 CLI 起来、打开了焦点上报，焦点却没再变过 —— 序列永远补不上；
   *   3) CLI 不知道终端有焦点，它的输入框就不收字。
   *
   * 这里 blur 一下再 focus，强制 xterm 重发一次。
   */
  forceFocus(id) {
    const e = this.terms.get(id);
    if (!e) return false;
    if (Date.now() < this._pastingUntil) return false;
    if (e.composing) return false;
    // 终端面板不是当前页签就别抢焦点（用户可能在「对话」页签看东西）
    const panel = e.host.closest('.panel');
    if (panel && !panel.classList.contains('active')) return false;
    const ta = e.host.querySelector('textarea');
    if (!ta) return false;
    try {
      ta.blur();
      ta.focus();
    } catch {
      return false;
    }
    // 抑制启发式重聚焦一小会儿，免得刚补完焦点又被它折腾一次
    this._settleUntil = Date.now() + 700;
    return true;
  }

  /**
   * 等 CLI 打开焦点上报之后，把「焦点进入」序列补发给它。
   *
   * CLI（Claude Code / Codex 这类 TUI）启动时才会发 DECSET 1004，
   * 在那之前 xterm 不会把焦点序列转发给 pty。所以这里轮询等它打开，
   * 一打开就补一次 blur+focus。
   *
   * 一直等不到（比如 cmd.exe 这种非 TUI）就在超时后补一次，无害。
   */
  handshake(id, timeoutMs = 10000) {
    if (!this.terms.has(id)) return;
    const t0 = Date.now();
    const tick = () => {
      const e = this.terms.get(id);
      if (!e) return;
      if (e.composing) return;               // 用户正在组字，别抢焦点
      const mode = e.term.modes && e.term.modes.sendFocusMode;
      if (mode === undefined) {
        // 老版本 xterm 没有这个模式，看不出来：等一下再盲补
        if (Date.now() - t0 < 1500) { setTimeout(tick, 200); return; }
      } else if (!mode) {
        // CLI 还没打开焦点上报：等它。
        // 一直等不到就放弃 —— 说明它根本不需要焦点事件（比如 cmd.exe），
        // 这时候瞎补焦点只会平白让终端重绘一次。
        if (Date.now() - t0 < timeoutMs) { setTimeout(tick, 200); return; }
        return;
      }
      this.forceFocus(id);
    };
    setTimeout(tick, 200);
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

  /**
   * 终端输出了。
   *
   * 按会话攒到当前帧结束再一次性 term.write —— 后端已经把 16ms 内的输出聚合成
   * 一条事件，这里再合并同一帧里的多条事件，xterm 的解析/渲染压力更小。
   */
  write(id, data) {
    if (!data) return;
    this._wq.set(id, (this._wq.get(id) || '') + data);
    if (!this._wqRaf) {
      this._wqRaf = requestAnimationFrame(() => {
        this._wqRaf = 0;
        this._flushWrites();
      });
    }
  }

  _flushWrites() {
    const q = this._wq;
    this._wq = new Map();
    for (const [id, text] of q) {
      const e = this.terms.get(id);
      if (!e) {
        // 终端还没建好（会话刚起、还没被选中）：先缓存，建好时补写
        const buf = (this.pending.get(id) || '') + text;
        this.pending.set(id, buf.length > 512 * 1024 ? buf.slice(-256 * 1024) : buf);
        continue;
      }
      e.term.write(text);
    }
  }

  /** 把某个会话终端缓冲区里的全部文字拿出来（导出 / 复制全部输出用） */
  bufferText(id) {
    const e = this.terms.get(id);
    if (!e) return '';
    try {
      const buf = e.term.buffer.active;
      const lines = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        lines.push(line ? line.translateToString(true) : '');
      }
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      return lines.join('\n');
    } catch {
      return '';
    }
  }

  /** 预载历史输出（重启应用后恢复上次的终端内容用） */
  preload(id, text) {
    if (!text) return;
    const clean = stripQueries(text);
    const e = this.terms.get(id);
    if (e) {
      e.term.write(clean + PRELOAD_HOME);
      return;
    }
    // 终端还没建：塞到待写缓冲最前面
    const buf = clean + PRELOAD_HOME + (this.pending.get(id) || '');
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

  /* ---------------------------------------------------------------- */
  /* 终端内搜索（Ctrl+Shift+F）                                        */
  /* ---------------------------------------------------------------- */

  /**
   * 打开搜索框。滚动 16K 行找一行输出，没有搜索等于没有。
   * 搜索框浮在终端右上角，跟 VS Code / Warp 一个路子。
   */
  openSearch(id) {
    const addon = this.searches && this.searches[id];
    const e = this.terms.get(id);
    if (!addon || !e) return;
    // 同一个会话只开一个
    let box = this.container.querySelector('.term-search');
    if (box) { box.querySelector('input').focus(); return; }

    box = document.createElement('div');
    box.className = 'term-search';
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = '搜索终端输出…';
    const count = document.createElement('span');
    count.className = 'ts-count';
    const prev = document.createElement('button');
    prev.className = 'ts-btn';
    prev.title = '上一个';
    prev.textContent = '↑';
    const next = document.createElement('button');
    next.className = 'ts-btn';
    next.title = '下一个';
    next.textContent = '↓';
    const close = document.createElement('button');
    close.className = 'ts-btn ts-close';
    close.title = '关闭';
    close.textContent = '✕';

    // 搜索状态：首次搜索用非增量（incremental 需要有上一次搜索才能续）
    let decorations = null;
    let lastTerm = '';
    const clearDecor = () => {
      try { if (decorations) decorations.clear(); } catch { /* ignore */ }
      decorations = null;
      lastTerm = '';
    };
    const run = (dir) => {
      const term = input.value.trim();
      if (!term) {
        clearDecor();
        count.textContent = '';
        return;
      }
      try {
        if (term !== lastTerm) {
          // 换了搜索词：重新从头搜
          if (decorations) { try { decorations.clear(); } catch { /* ignore */ } }
          decorations = addon.findNext(term);
          lastTerm = term;
        } else {
          // 同一个词：沿着上次的位置继续找
          decorations = dir > 0 ? addon.findNext(term) : addon.findPrevious(term);
        }
        const n = decorations && decorations.matches ? decorations.matches.length : 0;
        count.textContent = n ? `${n} 个匹配` : '无匹配';
      } catch (err) {
        count.textContent = '搜索失败';
        console.error('[agenthub] 终端搜索出错', err);
      }
    };
    input.addEventListener('input', () => run(1));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); run(e.shiftKey ? -1 : 1); }
      if (e.key === 'Escape') { e.preventDefault(); closeBox(); }
      e.stopPropagation();
    });
    prev.addEventListener('click', () => run(-1));
    next.addEventListener('click', () => run(1));
    const closeBox = () => {
      clearDecor();
      box.remove();
      this.focus(id);
    };
    close.addEventListener('click', closeBox);

    box.append(input, count, prev, next, close);
    this.container.append(box);
    input.focus();
    input.select();
  }

  dispose(id) {
    const e = this.terms.get(id);
    if (!e) return;
    try { e.term.dispose(); } catch { /* ignore */ }
    e.host.remove();
    this.terms.delete(id);
    this.pending.delete(id);
    this._wq.delete(id);
    if (this.searches) delete this.searches[id];
  }
}
