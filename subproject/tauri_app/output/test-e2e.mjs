// AgentHub Tauri 版端到端自测：
//   1) 通过 WebView2 远程调试（CDP）调用 window.api（Tauri IPC）
//   2) 通过手机控制台 HTTP 接口验证 PTY / 输入 / 命令 / hook
// 运行前先启动应用（见 output/run-e2e.ps1），测试用临时 APPDATA，不动真实配置。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CDP_PORT = Number(process.env.CDP_PORT || 9333);
const API_PORT = Number(process.env.API_PORT || 8788);
const TEST_DIR = process.env.TEST_DIR || process.cwd();
const BASE = `http://127.0.0.1:${API_PORT}`;
const API_TOKEN = process.env.API_TOKEN || '';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function httpJson(p, opts) {
  const o = Object.assign({}, opts || {});
  const headers = Object.assign({}, o.headers || {});
  if (API_TOKEN) headers['Authorization'] = 'Bearer ' + API_TOKEN;
  o.headers = headers;
  const res = await fetch(BASE + p, o);
  return res.json();
}

async function waitFor(fn, timeoutMs = 8000, step = 150) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch { /* retry */ }
    await sleep(step);
  }
  return null;
}

// 1. 手机服务 HTTP 就绪
const ready = await waitFor(async () => {
  const r = await httpJson('/api/sessions');
  return r && r.ok;
}, 15000);
check('手机服务 HTTP 就绪', !!ready);
try {
  const panelRes = await fetch(BASE + '/');
  const panelText = await panelRes.text();
  check('手机控制台页面 GET /', panelRes.ok && panelText.includes('AgentHub') && panelText.includes('/api/events') && panelText.includes('<script>'),
    `${panelText.length} bytes`);
} catch (e) {
  check('手机控制台页面 GET /', false, e.message);
}
// 访问令牌鉴权：/api/* 不带令牌（或令牌错）→ 401；页面本身不拦
try {
  const noTok = await fetch(BASE + '/api/sessions');
  const badTok = await fetch(BASE + '/api/sessions', { headers: { Authorization: 'Bearer wrong-token' } });
  const badQuery = await fetch(BASE + '/api/events?token=wrong-token');
  const okTok = await fetch(BASE + '/api/sessions', { headers: { Authorization: 'Bearer ' + API_TOKEN } });
  check('手机接口鉴权：无令牌 → 401', noTok.status === 401, 'status=' + noTok.status);
  check('手机接口鉴权：错令牌 → 401', badTok.status === 401 && badQuery.status === 401,
    `hdr=${badTok.status} query=${badQuery.status}`);
  check('手机接口鉴权：正确令牌 → 200', okTok.status === 200, 'status=' + okTok.status);
} catch (e) {
  check('手机接口鉴权', false, e.message);
}
// 无跨域放行：不再下发 Access-Control-Allow-Origin（防本机网页越权调接口）
try {
  const pre = await fetch(BASE + '/api/sessions', {
    method: 'OPTIONS',
    headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST' },
  });
  const acao = pre.headers.get('access-control-allow-origin');
  check('手机接口不再放行任意跨域（无 CORS 头）', !acao, 'acao=' + acao);
} catch (e) {
  check('手机接口不再放行任意跨域（无 CORS 头）', false, e.message);
}

// 2. CDP 连接 WebView2（零依赖：直接用内置 WebSocket 说 DevTools 协议）
let client = null;
let ev = null;

/** 极简 CDP 客户端：WebSocket + JSON-RPC */
async function cdpConnect(port) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page') || targets[0];
  if (!page) throw new Error('没有可用的调试目标');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP 连接超时')), 10000);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = (e) => { clearTimeout(timer); reject(new Error('CDP 连接失败: ' + e.message)); };
  });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (msg) => {
    const data = JSON.parse(msg.data);
    if (data.id && pending.has(data.id)) {
      const { resolve, reject } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) reject(new Error(JSON.stringify(data.error)));
      else resolve(data.result);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await send('Runtime.enable');
  await send('Page.enable').catch(() => {});
  return {
    page,
    send,
    close: () => { try { ws.close(); } catch { /* ignore */ } },
  };
}

try {
  client = await cdpConnect(CDP_PORT);
  {
    const page = client.page;
    check('找到 WebView2 调试目标', !!page, page && page.url);
    if (page) {
      const send = client.send;
    ev = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error('JS exception: ' + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      }
      return r.result && r.result.value;
    };

    // 3. window.api / 界面
    check('window.api 存在（tauri-api.js 桥）', await ev('typeof window.api === "object" && typeof window.api.sessions.start === "function"'));
    const info = await ev('window.api.info()');
    check('app_info：工具检测', !!(info && info.tools && info.tools.claude && info.tools.cmd),
      JSON.stringify(info && { version: info.version, claude: info.tools?.claude?.path }));
    const ui = await ev('({ title: document.title, brand: (document.querySelector(".brand") || {}).textContent || "", hasXterm: typeof window.Terminal !== "undefined" })');
    check('界面已渲染（标题 / xterm.js）', ui.title === 'AgentHub' && ui.hasXterm, JSON.stringify(ui));

    // 无边框窗口 + 自定义标题栏按钮
    const wc = await ev('({ controls: !!document.querySelector(".win-controls"), buttons: [...document.querySelectorAll(".win-btn")].map(b => b.id), dragApi: typeof window.__TAURI__.window.getCurrentWindow().startDragging === "function" })');
    check('自定义标题栏窗口按钮（最小化/最大化/关闭）', !!(wc.controls && wc.buttons.length === 3 && wc.dragApi), JSON.stringify(wc));
    const maxRes = await ev(`(async () => {
      const w = window.__TAURI__.window.getCurrentWindow();
      document.getElementById('win-max').click();
      await new Promise(r => setTimeout(r, 600));
      const afterMax = await w.isMaximized();
      const cls1 = document.getElementById('win-max').classList.contains('maximized');
      document.getElementById('win-max').click();
      await new Promise(r => setTimeout(r, 600));
      const afterRestore = await w.isMaximized();
      const cls2 = document.getElementById('win-max').classList.contains('maximized');
      return { afterMax, afterRestore, cls1, cls2 };
    })()`);
    check('最大化 / 还原按钮生效且图标状态同步', !!(maxRes && maxRes.afterMax === true && maxRes.afterRestore === false && maxRes.cls1 === true && maxRes.cls2 === false),
      JSON.stringify(maxRes));

    // 4. 事件监听
    await ev('window.__tauriEvents = []; window.api.sessions.onEvent(e => window.__tauriEvents.push(e && e.type)); "ok"');

    // 4.1 动效层：呼吸 / 状态细轨流光 / 侧栏增量 / 命令面板 / 搜索 / 骨架屏
    const motion = await ev(`(() => {
      const css = [...document.styleSheets].flatMap(s => { try { return [...s.cssRules].map(r => r.cssText); } catch { return []; } }).join('\\n');
      return {
        breathe: css.includes('@keyframes breathe'),
        reducedMotion: css.includes('prefers-reduced-motion'),
        rowIn: css.includes('@keyframes row-in'),
        shimmer: css.includes('@keyframes shimmer'),
        palette: css.includes('.palette-mask'),
        searchBox: css.includes('.term-search'),
        rail: css.includes('.rail.running') && css.includes('@keyframes rail-flow'),
        unreadCss: css.includes('.item.unread'),
        dimTerm: css.includes('.term-host.focused'),
        unicode11: typeof window.Unicode11Addon === 'object',
        searchAddon: typeof window.SearchAddon === 'object',
      };
    })()`);
    check('动效层已就位（呼吸/状态细轨/入场/骨架屏/命令面板/搜索；无未读样式）',
      motion.breathe && motion.reducedMotion && motion.rowIn && motion.shimmer &&
      motion.palette && motion.searchBox && motion.rail && !motion.unreadCss && motion.dimTerm,
      JSON.stringify(motion));
    check('xterm unicode11 + search addon 已加载', motion.unicode11 && motion.searchAddon,
      `unicode11=${motion.unicode11} search=${motion.searchAddon}`);

    // 4.1b 终端字号可调（Ctrl+滚轮 / Ctrl± / 设置里的 terminalFontSize）
    const fsTest = await ev(`(() => {
      const t = window.__agenthub.terms;
      const before = t.fontSize;
      const n = t.setFontSize(16);
      const applied = t.ruler.term.options.fontSize;
      t.setFontSize(before);
      return { before, n, applied, restored: t.fontSize };
    })()`);
    check('终端字号可调（setFontSize 同步到 xterm / 尺子终端）',
      fsTest.n === 16 && fsTest.applied === 16 && fsTest.restored === fsTest.before, JSON.stringify(fsTest));
    // 拖拽路径插入 & 复制/导出输出的辅助函数已就位
    const helpers = await ev(`({
      drop: typeof window.__agenthub_drop === 'function',
      bufferText: typeof window.__agenthub.terms.bufferText === 'function',
      exportApi: typeof window.api.sessions.export === 'function',
      appExit: typeof window.api.app.exit === 'function',
      supplierTest: typeof window.api.suppliers.test === 'function',
    })`);
    check('新接口已暴露（drop / bufferText / export / app.exit / supplier.test）',
      helpers.drop && helpers.bufferText && helpers.exportApi && helpers.appExit && helpers.supplierTest,
      JSON.stringify(helpers));

    // 4.2 崩溃可诊断：panic hook + 锁中毒防护
    const crash = await ev(`(() => {
      const css = [...document.styleSheets].flatMap(s => { try { return [...s.cssRules].map(r => r.cssText); } catch { return []; } }).join('\\n');
      return {
        hasNotifyHook: typeof window.__agenthub_notify === 'function',
        hasToast: typeof document.querySelector('#toast') === 'object',
      };
    })()`);
    check('崩溃提示通道已接上（panic → toast）', crash.hasNotifyHook && crash.hasToast,
      JSON.stringify(crash));

    // 5. 启动 cmd 会话（PTY）
    const started = await ev(`window.api.sessions.start({ cwd: ${JSON.stringify(TEST_DIR)}, tool: 'cmd', cols: 100, rows: 30 })`);
    check('sessions.start 启动 cmd 会话（PTY）', !!(started && started.id && started.status === 'running' && started.pid),
      JSON.stringify({ id: started?.id, pid: started?.pid, status: started?.status }));
    const sid = started && started.id;
    if (sid) {
      const out1 = await waitFor(async () => {
        const s = await ev(`window.api.sessions.snapshot(${JSON.stringify(sid)})`);
        return s && s.length > 0 ? s : null;
      }, 8000);
      check('PTY 有输出（命令窗口启动）', !!out1, out1 ? out1.slice(0, 60).replace(/\s+/g, ' ') : '');

      // 侧栏增量渲染：同一个会话节点在两次重绘之间是同一个对象（不是重建）
      const incremental = await ev(`(() => {
        const list = document.querySelector('#sidebar-list');
        const row = list.querySelector('[data-sid="${sid}"]');
        if (!row) return { ok: false, why: 'no row' };
        const before = row;
        // 触发一次侧栏重绘（备注写入会触发）
        window.api.sessions.note('${sid}', '侧栏复用测试', ${JSON.stringify(TEST_DIR)});
        return { ok: true, same: before === list.querySelector('[data-sid="${sid}"]') };
      })()`);
      await sleep(400);
      const incr2 = await ev(`(() => {
        const list = document.querySelector('#sidebar-list');
        const row = list.querySelector('[data-sid="${sid}"]');
        const t2 = row ? row.querySelector('.t2') : null;
        return { exists: !!row, note: t2 ? (t2.querySelector('.t2-main')?.textContent || t2.textContent || '') : '' };
      })()`);
      check('侧栏行可复用且能原地更新备注', incr2.exists && incr2.note === '侧栏复用测试',
        JSON.stringify(incr2));

      // 重命名：自定义名要能顶掉项目名显示
      const renameRes = await ev(`(async () => {
        const row = document.querySelector('#sidebar-list .item[data-sid="${sid}"]');
        if (!row) return { ok: false, why: 'no row' };
        const before = row.querySelector('.t1-name').textContent;
        const view = await window.api.sessions.rename('${sid}', '自测改名');
        if (!view) return { ok: false, why: 'rename null' };
        await new Promise(r => setTimeout(r, 400));
        const row2 = document.querySelector('#sidebar-list .item[data-sid="${sid}"]');
        const shown = row2 ? row2.querySelector('.t1-name').textContent : '';
        // 还原
        await window.api.sessions.rename('${sid}', '');
        await new Promise(r => setTimeout(r, 300));
        const row3 = document.querySelector('#sidebar-list .item[data-sid="${sid}"]');
        const restored = row3 ? row3.querySelector('.t1-name').textContent : '';
        return { ok: true, before, shown, restored, customName: view.customName };
      })()`);
      check('会话可重命名（自定义名顶替项目名）',
        renameRes.ok && renameRes.shown === '自测改名' && renameRes.restored === renameRes.before,
        JSON.stringify(renameRes));

      // 「未读」显示已整体移除：没有未读标签 / unread 类 / 蓝点；行首是状态细轨而不是圆点
      const noUnread = await ev(`(() => {
        const row = document.querySelector('#sidebar-list [data-sid="${sid}"]');
        return {
          hasRail: !!(row && row.querySelector('.rail')),
          hasDot: !!(row && row.querySelector('.dot')),
          hasChip: !!document.querySelector('#sidebar-list .state-chip.unread'),
          unreadClassRows: document.querySelectorAll('#sidebar-list .item.unread').length,
          noUnreadState: !('unread' in window.__agenthub.state),
        };
      })()`);
      check('侧栏不再显示「未读」（无未读标签 / 无 unread 类 / 无蓝点；行首细轨、无圆点）',
        !!(noUnread.hasRail && !noUnread.hasDot && !noUnread.hasChip && noUnread.unreadClassRows === 0 && noUnread.noUnreadState),
        JSON.stringify(noUnread));

      // 自绘弹窗（替代原生 prompt / confirm）+ 定时任务弹窗
      const dlgTest = await ev(`(async () => {
        const item = document.querySelector('.item[data-sid="' + ${JSON.stringify(sid)} + '"]');
        if (!item) return { ok: false, why: 'no item' };
        const openCtx = () => item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        // ① 重命名（自绘 prompt）
        openCtx();
        const mi = [...document.querySelectorAll('.menu-item')].find(x => x.textContent.includes('重命名'));
        if (!mi) return { ok: false, why: 'no rename item' };
        mi.click();
        await wait(100);
        const t1 = document.querySelector('#dlg-title').textContent;
        const hasInput = !!document.querySelector('#dlg-form input');
        document.querySelector('#dlg-cancel').click();
        await wait(80);
        // ② 定时任务弹窗
        openCtx();
        const ms = [...document.querySelectorAll('.menu-item')].find(x => x.textContent.includes('定时任务'));
        if (!ms) return { ok: false, why: 'no sched item' };
        ms.click();
        await wait(300);
        const t2 = document.querySelector('#dlg-title').textContent;
        const schedUi = !!document.querySelector('.sched-wrap') && !!document.querySelector('.sched-auth');
        document.querySelector('#dlg-ok').click();
        await wait(120);
        // ③ 删除确认（自绘 confirm，危险按钮）
        openCtx();
        const md = [...document.querySelectorAll('.menu-item')].find(x => x.textContent.includes('删除会话'));
        if (!md) return { ok: false, why: 'no delete item' };
        md.click();
        await wait(100);
        const t3 = document.querySelector('#dlg-title').textContent;
        const dangerBtn = document.querySelector('#dlg-ok').classList.contains('danger');
        document.querySelector('#dlg-cancel').click();
        await wait(100);
        const maskOpen = document.querySelector('#mask').classList.contains('show');
        const stillThere = !!window.__agenthub.state.sessions.get(${JSON.stringify(sid)});
        return { ok: true, t1, hasInput, t2, schedUi, t3, dangerBtn, maskOpen, stillThere };
      })()`);
      check('自绘弹窗：重命名 prompt / 定时任务 / 删除确认（danger）',
        !!(dlgTest.ok && dlgTest.t1 === '重命名会话' && dlgTest.hasInput && dlgTest.t2 === '定时任务' && dlgTest.schedUi
          && dlgTest.t3 === '删除会话' && dlgTest.dangerBtn && !dlgTest.maskOpen && dlgTest.stillThere),
        JSON.stringify(dlgTest).slice(0, 220));

      // 设置弹窗：死字段移除，MCP / 防火墙 / 二维码区就位
      const setTest = await ev(`(async () => {
        document.querySelector('#btn-settings').click();
        await new Promise(r => setTimeout(r, 600));
        const title = document.querySelector('#dlg-title').textContent;
        const maskOpen = document.querySelector('#mask').classList.contains('show');
        const hasMcp = !!document.querySelector('.mcp-box');
        const hasFw = !!document.querySelector('.fw-row');
        const hasQr = !!document.querySelector('.qr-box');
        const hasOldProvider = !![...document.querySelectorAll('#dlg-form label')].find(l => /Base URL|API Token|上下文长度上限/.test(l.textContent));
        // P0 视觉根因：深色原生控件 / 侧栏滚动条走 webkit / 空状态有样式 / 弹窗页脚固定
        const colorScheme = getComputedStyle(document.documentElement).colorScheme;
        const sbSW = getComputedStyle(document.querySelector('.sidebar-list')).scrollbarWidth;
        const probe = document.createElement('div');
        probe.className = 'empty-hint';
        document.body.appendChild(probe);
        const eh = getComputedStyle(probe);
        const emptyHintStyled = eh.textAlign === 'center' && parseFloat(eh.paddingTop) > 0;
        probe.remove();
        const dlgEl = document.querySelector('#dialog');
        const foot = document.querySelector('.foot');
        const dlgFlex = getComputedStyle(dlgEl).flexDirection;
        const rf = foot.getBoundingClientRect();
        const rd = dlgEl.getBoundingClientRect();
        const footVisible = rf.bottom <= rd.bottom + 1 && rf.top >= rd.top - 1;
        // P1/P2：强调色预设点击即预览（写 data-accent）、分段页签、运行状态胶囊
        const readAccent = () => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
        const accentBefore = readAccent();
        const segBtns = [...document.querySelectorAll('#dlg-form .seg button')];
        const violetBtn = segBtns.find(b => b.textContent.includes('紫')) || segBtns[0];
        violetBtn.click();
        if (readAccent() === accentBefore) {
          // 当前本来就是紫色（真实配置里存过）：改点青色预设
          const tealBtn = segBtns.find(b => b.textContent.includes('青'));
          if (tealBtn) tealBtn.click();
        }
        const accentAfter = readAccent();
        const accentDs = document.documentElement.dataset.accent || '';
        delete document.documentElement.dataset.accent;
        // 皮肤模板（0.7.5 预览）：点 B · Fluent → data-skin=b 且强调色 token 变青蓝；点「默认」还原
        const findSegBtn = (txt) => [...document.querySelectorAll('#dlg-form .seg button')].find(b => b.textContent.includes(txt));
        const accentDefault = readAccent();
        const skinBtnB = findSegBtn('B · Fluent');
        if (skinBtnB) skinBtnB.click();
        const skinDs = document.documentElement.dataset.skin || '';
        const accentSkinB = readAccent();
        const skinCount = document.querySelectorAll('#dlg-form .seg').length;
        const defaultBtn = [...document.querySelectorAll('#dlg-form .seg button')].find(b => b.textContent.trim() === '默认');
        if (defaultBtn) defaultBtn.click();
        const skinAfterDefault = document.documentElement.dataset.skin || '';
        const accentBack = readAccent();
        const segTabs = !!document.querySelector('.tabs .seg-tabs');
        const activeTab = document.querySelector('.tabs .tab.active');
        const activeTabRadius = activeTab ? getComputedStyle(activeTab).borderRadius : '';
        const tbChip = !!document.querySelector('#tb-running');
        document.querySelector('#dlg-cancel').click();
        await new Promise(r => setTimeout(r, 120));
        return { title, maskOpen, hasMcp, hasFw, hasQr, hasOldProvider, colorScheme, sbSW, emptyHintStyled, dlgFlex, footVisible, accentBefore, accentAfter, accentDs, skinDs, accentDefault, accentSkinB, skinCount, skinAfterDefault, accentBack, segTabs, activeTabRadius, tbChip };
      })()`);
      check('设置弹窗：旧 provider 字段已移除 + MCP / 防火墙 / 二维码区就位',
        !!(setTest.title === '设置' && setTest.maskOpen && setTest.hasMcp && setTest.hasFw && setTest.hasQr && !setTest.hasOldProvider),
        JSON.stringify(setTest).slice(0, 200));
      check('P0：深色原生控件 / 侧栏滚动条走 webkit / 空状态有样式 / 弹窗页脚固定',
        !!(setTest.colorScheme === 'dark' && setTest.sbSW !== 'thin' && setTest.emptyHintStyled && setTest.dlgFlex === 'column' && setTest.footVisible),
        JSON.stringify({ cs: setTest.colorScheme, sb: setTest.sbSW, eh: setTest.emptyHintStyled, flex: setTest.dlgFlex, foot: setTest.footVisible }));
      check('P1/P2：强调色预设即时预览 / 分段页签 / 运行状态胶囊',
        !!(setTest.accentBefore && setTest.accentAfter && setTest.accentBefore !== setTest.accentAfter
          && ['violet', 'teal'].includes(setTest.accentDs)
          && setTest.segTabs && setTest.activeTabRadius && setTest.activeTabRadius !== '0px' && setTest.tbChip),
        JSON.stringify({ before: setTest.accentBefore, after: setTest.accentAfter, ds: setTest.accentDs, seg: setTest.segTabs, radius: setTest.activeTabRadius, chip: setTest.tbChip }));
      check('界面皮肤模板：点 B 写出 data-skin=b（强调色 token 变青蓝），点「默认」还原',
        !!(setTest.skinCount >= 2 && setTest.skinDs === 'b' && setTest.accentSkinB && setTest.accentDefault
          && setTest.accentSkinB !== setTest.accentDefault && setTest.skinAfterDefault === '' && setTest.accentBack === setTest.accentDefault),
        JSON.stringify({ skinDs: setTest.skinDs, a0: setTest.accentDefault, aB: setTest.accentSkinB, back: setTest.accentBack, afterDefault: setTest.skinAfterDefault }));

      // 侧栏分组折叠（点组标题收起，再点展开）
      const foldTest = await ev(`(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        const label = [...document.querySelectorAll('.group-label')].find(x => !x.classList.contains('collapsed'));
        if (!label) return { ok: false, why: 'no group label' };
        label.click();
        await wait(80);
        const collapsed = !!document.querySelector('.group-label.collapsed');
        const stored = localStorage.getItem('agenthub.collapsedGroups') || '';
        const again = document.querySelector('.group-label.collapsed');
        if (again) again.click();
        await wait(80);
        return { ok: true, collapsed, storedLen: stored.length, expandedAgain: !document.querySelector('.group-label.collapsed') };
      })()`);
      check('侧栏分组可折叠（localStorage 记忆 + 再点展开）',
        !!(foldTest.ok && foldTest.collapsed && foldTest.storedLen > 2 && foldTest.expandedAgain), JSON.stringify(foldTest));

      // 置顶区必须一直在最上面（syncList 排序要跳过不属于复用表的 .pin-bar）
      const orderTest = await ev(`(() => {
        const sl = document.querySelector('#sidebar-list');
        const kids = [...sl.children];
        const pinIdx = kids.findIndex(x => x.classList.contains('pin-bar'));
        const grpIdx = kids.findIndex(x => x.classList.contains('group-label') || x.classList.contains('ios-group'));
        return { hasPin: pinIdx >= 0, pinIdx, grpIdx, ok: pinIdx < 0 || grpIdx < 0 || pinIdx < grpIdx };
      })()`);
      check('侧栏置顶区始终在最上面（syncList 不打乱非复用节点）', orderTest.ok === true, JSON.stringify(orderTest));

      // 侧栏空状态：多次重绘只留 1 条，有会话后再重绘自动消失
      const emptyTest = await ev(`(async () => {
        const A = window.__agenthub;
        const order = A.state.order.slice();
        const view = A.state.view;
        A.state.view = 'sessions';
        A.state.order = [];
        A.renderSidebar();
        A.renderSidebar();
        A.renderSidebar();
        await new Promise(r => setTimeout(r, 80));
        const n = document.querySelectorAll('#sidebar-list .empty-hint').length;
        const hasBtn = !!document.querySelector('#sidebar-list .empty-hint .btn');
        A.state.order = order;
        A.renderSidebar();
        await new Promise(r => setTimeout(r, 320));
        const after = document.querySelectorAll('#sidebar-list .empty-hint').length;
        A.state.view = view;
        A.renderSidebar();
        await new Promise(r => setTimeout(r, 80));
        return { n, hasBtn, after };
      })()`);
      check('侧栏空状态不堆积（重绘多次只 1 条、带按钮、有会话后消失）',
        !!(emptyTest.n === 1 && emptyTest.hasBtn && emptyTest.after === 0), JSON.stringify(emptyTest));

      // 时间线甘特图：摘要条 / 行状态点 / 时长 / 网格线 / 现在线
      const tlTest = await ev(`(async () => {
        const A = window.__agenthub;
        A.switchView('timeline');
        await new Promise(r => setTimeout(r, 150));
        const res = {
          stats: !!document.querySelector('.tl-stats'),
          statChips: document.querySelectorAll('.tl-stat').length,
          rows: document.querySelectorAll('.tl-row').length,
          dots: document.querySelectorAll('.tl-dot').length,
          dur: !!document.querySelector('.tl-dur'),
          grid: !!document.querySelector('.tl-grid'),
          nowLine: !!document.querySelector('.tl-now-line'),
        };
        A.switchView('sessions');
        await new Promise(r => setTimeout(r, 120));
        return res;
      })()`);
      check('时间线甘特图：摘要 / 行状态点 / 时长 / 网格线 / 现在线',
        !!(tlTest.stats && tlTest.statChips >= 3 && tlTest.rows >= 1 && tlTest.dots >= 1 && tlTest.dur && tlTest.grid && tlTest.nowLine),
        JSON.stringify(tlTest));

      await ev(`window.api.sessions.write(${JSON.stringify(sid)}, "echo hello_agenthub_tauri\\r")`);
      const out2 = await waitFor(async () => {
        const s = await ev(`window.api.sessions.snapshot(${JSON.stringify(sid)})`);
        return s && s.includes('hello_agenthub_tauri') ? s : null;
      }, 8000);
      check('PTY 写入 / 回显往返（echo）', !!out2);

      // 真实按键：Ctrl+= / Ctrl+- / Ctrl+0 放大、缩小、复位终端字号（走 CDP Input，经 xterm textarea 冒泡到 document 捕获监听）
      const pressCtrl = async (key, code, vk) => {
        const base = { modifiers: 2, key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
        await send('Input.dispatchKeyEvent', Object.assign({ type: 'rawKeyDown' }, base));
        await send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base));
      };
      // 让焦点落在终端里（和真实用户一样：按键先经过 xterm 的 textarea，再冒泡/捕获到 document）
      await ev(`(() => { const ta = document.querySelector('.term-host.focused .xterm-helper-textarea') || document.querySelector('.xterm-helper-textarea'); if (ta) ta.focus(); })()`);
      await sleep(80);
      const activeEl = await ev(`(document.activeElement && (document.activeElement.className || document.activeElement.tagName)) || ''`);
      const z0 = await ev('window.__agenthub.terms.fontSize');
      await pressCtrl('=', 'Equal', 187);
      await sleep(150);
      const z1 = await ev('window.__agenthub.terms.fontSize');
      await pressCtrl('-', 'Minus', 189);
      await sleep(150);
      const z2 = await ev('window.__agenthub.terms.fontSize');
      await pressCtrl('=', 'Equal', 187);
      await sleep(150);
      await pressCtrl('0', 'Digit0', 48);
      await sleep(150);
      const z3 = await ev('window.__agenthub.terms.fontSize');
      check('字号快捷键：Ctrl+= 放大 / Ctrl+- 缩小 / Ctrl+0 复位（真实按键，焦点在终端）',
        z1 === z0 + 1 && z2 === z0 && z3 === 13, JSON.stringify({ z0, z1, z2, z3, activeEl: String(activeEl).slice(0, 40) }));

      // Ctrl + 滚轮缩放
      const wheelRes = await ev(`(async () => {
        const A = window.__agenthub;
        const host = document.querySelector('.term-host.focused') || document.querySelector('.term-host');
        if (!host) return { ok: false, why: 'no host' };
        const before = A.terms.fontSize;
        host.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 100));
        const up = A.terms.fontSize;
        host.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, ctrlKey: true, bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 100));
        return { ok: true, before, up, back: A.terms.fontSize };
      })()`);
      check('Ctrl+滚轮缩放终端字号', !!(wheelRes.ok && wheelRes.up === wheelRes.before + 1 && wheelRes.back === wheelRes.before),
        JSON.stringify(wheelRes));

      // 中文输入法在中文模式下按键会带 keyCode 229：Ctrl+= 仍然要能放大字号（不再被一刀切 return 吞掉）
      const imeKey = await ev(`(async () => {
        const A = window.__agenthub;
        const before = A.terms.fontSize;
        const e = new KeyboardEvent('keydown', { key: '=', code: 'Equal', ctrlKey: true, bubbles: true, cancelable: true });
        Object.defineProperty(e, 'keyCode', { get: () => 229 });
        Object.defineProperty(e, 'isComposing', { get: () => false });
        document.dispatchEvent(e);
        await new Promise(r => setTimeout(r, 120));
        const up = A.terms.fontSize;
        const e0 = new KeyboardEvent('keydown', { key: 'Process', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true });
        Object.defineProperty(e0, 'keyCode', { get: () => 229 });
        document.dispatchEvent(e0);
        await new Promise(r => setTimeout(r, 120));
        return { before, up, reset: A.terms.fontSize };
      })()`);
      check('输入法带 keyCode 229 时 Ctrl+= 仍能放大字号（e.code 兜底 + 不整体吞键）',
        imeKey.up === imeKey.before + 1 && imeKey.reset === 13, JSON.stringify(imeKey));

      await ev(`window.api.sessions.note(${JSON.stringify(sid)}, "测试备注", ${JSON.stringify(TEST_DIR)})`);
      const list = await ev('window.api.sessions.list()');
      const sv = list.find((x) => x.id === sid);
      check('sessions.list 带备注 / 状态', !!(sv && sv.note === '测试备注' && sv.status === 'running'),
        JSON.stringify({ note: sv?.note, status: sv?.status }));
      check('sessions.resize', await ev(`window.api.sessions.resize(${JSON.stringify(sid)}, 120, 40)`));

      const evs = await ev('window.__tauriEvents');
      check('会话事件推送（session:event）', Array.isArray(evs) && evs.includes('update') && evs.includes('data'),
        JSON.stringify(evs && [...new Set(evs)]));

      // 6. 手机 HTTP 接口
      const viaHttp = await httpJson(`/api/sessions/${sid}`);
      check('手机接口 GET /api/sessions/:id（含输出）', !!(viaHttp.ok && viaHttp.session && viaHttp.session.id === sid && viaHttp.output.length > 0),
        'out=' + String(viaHttp.output || '').slice(0, 40).replace(/\s+/g, ' '));

      const inp = await httpJson(`/api/sessions/${sid}/input`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'echo from_http_tauri' }),
      });
      const out3 = await waitFor(async () => {
        const s = await ev(`window.api.sessions.snapshot(${JSON.stringify(sid)})`);
        return s && s.includes('from_http_tauri') ? s : null;
      }, 8000);
      check('手机接口 POST input 写入终端', !!(inp.ok && out3));

      // 幂等：同一个 requestId 重试不重复写入
      const rid = 'e2e-rid-' + Date.now();
      const dup1 = await httpJson(`/api/sessions/${sid}/input`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '', enter: false, requestId: rid }),
      });
      const dup2 = await httpJson(`/api/sessions/${sid}/input`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '', enter: false, requestId: rid }),
      });
      check('手机输入幂等（同 requestId 重试只写一次）', !!(dup1.ok && dup2.ok && dup2.deduped === true),
        JSON.stringify({ first: dup1, second: dup2 }).slice(0, 140));

      const cmdReply = await httpJson('/api/command', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cmd: '状态' }),
      });
      check('手机接口 POST /api/command（状态）', !!(cmdReply.ok && typeof cmdReply.reply === 'string' && cmdReply.reply.includes(sv.name)),
        String(cmdReply.reply || '').slice(0, 80));

      const hookRes = await httpJson('/api/hook', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hook_event_name: 'Stop', session_id: sv.cliSessionId, last_assistant_message: 'done' }),
      });
      check('手机接口 POST /api/hook（Stop）', !!(hookRes.ok && hookRes.kind === 'Stop' && hookRes.title === '对话完成'), JSON.stringify(hookRes));

      // hook 必须「不阻塞」：Claude Code 用 curl -m 5，超时就认为 hook 失败。
      // 之前推送是 await 的，Bark 慢一点就超时 → 表现是「开了推送但手机收不到」。
      const hookFast = await (async () => {
        const t0 = Date.now();
        const r = await httpJson('/api/hook', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ hook_event_name: 'Stop', session_id: sv.cliSessionId, last_assistant_message: 'timing' }),
        });
        return { ms: Date.now() - t0, ok: r.ok };
      })();
      check('hook 响应够快（不阻塞推送）', hookFast.ok && hookFast.ms < 2000, `${hookFast.ms} ms`);

      // hook 事件必须能被解析：Content-Type 缺失时不能 415
      const hookNoCt = await (async () => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5000);
        try {
          const res = await fetch(BASE + '/api/hook', {
            method: 'POST',
            headers: { 'content-type': 'text/plain', Authorization: 'Bearer ' + API_TOKEN },   // 故意用错类型
            body: JSON.stringify({ hook_event_name: 'Stop', session_id: sv.cliSessionId }),
            signal: ctrl.signal,
          });
          const text = await res.text();
          return { status: res.status, body: text.slice(0, 80) };
        } catch (e) {
          return { status: 0, body: e.message };
        } finally { clearTimeout(timer); }
      })();
      check('hook 不挑 Content-Type（错类型也能收）', hookNoCt.status === 200 && /"ok":true/.test(hookNoCt.body),
        JSON.stringify(hookNoCt));

      // 中文不能乱码
      check('hook 响应中文不乱码', hookRes.title === '对话完成', `title=${hookRes.title}`);

      // SSE 广播
      const sseText = await (async () => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 3000);
        try {
          const res = await fetch(BASE + '/api/events?token=' + encodeURIComponent(API_TOKEN), { signal: ctrl.signal });
          const reader = res.body.getReader();
          let text = '';
          const kick = httpJson('/api/command', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ cmd: '状态' }),
          });
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            text += Buffer.from(value || []).toString('utf8');
            if (text.includes('event: reply')) break;
          }
          await kick;
          return text;
        } catch (e) {
          return 'ERR ' + e.message;
        } finally {
          clearTimeout(timer);
          ctrl.abort();
        }
      })();
      check('SSE GET /api/events 收到广播', sseText.includes('event: reply'), sseText.replace(/\s+/g, ' ').slice(0, 90));

      // 7. store / 其它 API
      const sup = await ev('window.api.suppliers.list()');
      check('suppliers.list（沿用已有 agenthub.json）', Array.isArray(sup) && sup.length >= 1, 'count=' + (sup && sup.length));
      const settings = await ev('window.api.settings.get()');
      check('settings.get', !!(settings && typeof settings === 'object' && settings.mobile), 'activeSupplierId=' + settings?.activeSupplierId);
      check('手机访问令牌已生效（settings.mobile.authToken）', settings?.mobile?.authToken === API_TOKEN,
        'token=' + String(settings?.mobile?.authToken || '').slice(0, 10) + '…');
      // 供应商连接测试：连一个没人监听的本地端口 → 快速返回 ok:false（不阻塞）
      const supTest = await ev(`window.api.suppliers.test({ token: 'x', baseUrl: 'http://127.0.0.1:1' })`);
      check('suppliers.test 连接测试返回结果', !!(supTest && supTest.ok === false && typeof supTest.message === 'string'),
        JSON.stringify(supTest).slice(0, 140));
      const quotaRes = await ev("window.api.quota.fetch('minimax')");
      check('quota.fetch（HTTPS / TLS / reqwest 正常）', !!(quotaRes && (quotaRes.ok === true || quotaRes.error)),
        JSON.stringify({ ok: quotaRes?.ok, groups: quotaRes?.groups?.length, error: quotaRes?.error }).slice(0, 160));

      const pinsBefore = await ev('window.api.pins.list()');
      const pinsAfter = await ev(`window.api.pins.add({ cwd: ${JSON.stringify(TEST_DIR)}, tool: 'cmd', supplierId: '', model: 'test-model' })`);
      check('pins.add / list', Array.isArray(pinsAfter) && pinsAfter.length === (pinsBefore?.length || 0) + 1);
      const addedPin = pinsAfter[pinsAfter.length - 1];
      const pinsBack = await ev(`window.api.pins.remove(${JSON.stringify(addedPin.id)})`);
      check('pins.remove', pinsBack.length === (pinsBefore?.length || 0));

      const projAfter = await ev(`window.api.projects.add(${JSON.stringify(TEST_DIR)})`);
      const projBack = await ev(`window.api.projects.remove(${JSON.stringify(TEST_DIR)})`);
      check('projects.add / remove', Array.isArray(projAfter) && !projBack.some((p) => p.path === TEST_DIR));

      const clip = await ev('(async () => { await window.api.clipboard.write("clip-tauri-测试"); return await window.api.clipboard.read(); })()');
      check('clipboard.write / read', clip === 'clip-tauri-测试', JSON.stringify(clip));

      const mig = await ev('window.api.migrate.scan()');
      check('migrate.scan（cmd manager 导入）', mig && typeof mig.ok === 'boolean',
        mig && mig.ok ? `suppliers=${mig.suppliers?.length} templates=${mig.templates?.length}` : mig?.error);

      const usage = await ev('window.api.usage.scan(30)');
      check('usage.scan（读 CLI transcript 统计）', !!(usage && usage.totals && typeof usage.totals.requests === 'number'),
        usage && `requests=${usage.totals?.requests} files=${usage.files}`);

      const hist = await ev(`window.api.sessions.history({ cwd: ${JSON.stringify(TEST_DIR)}, tool: 'claude', cliSessionId: '' })`);
      check('sessions.history 返回结构', !!(hist && Array.isArray(hist.messages)));
      check('sessions.history 带 usage / files（概览用）', !!(hist && ('usage' in hist) && Array.isArray(hist.files)),
        JSON.stringify({ usage: hist?.usage, files: hist?.files?.length }));

      // 工作区元数据（别名 / 置顶）
      const wsSet = await ev(`window.api.workspaces.set({ key: 'e2e-ws-key', alias: '测试别名', pinned: true })`);
      const wsClear = await ev(`window.api.workspaces.set({ key: 'e2e-ws-key', alias: '', pinned: false })`);
      check('workspaces 别名 / 置顶（set + 清空）',
        !!(wsSet['e2e-ws-key'] && wsSet['e2e-ws-key'].alias === '测试别名' && wsSet['e2e-ws-key'].pinned === true && !wsClear['e2e-ws-key']),
        JSON.stringify({ set: wsSet['e2e-ws-key'], cleared: !wsClear['e2e-ws-key'] }));

      // MCP 只读列表
      const mcp = await ev('window.api.mcp.list()');
      check('mcp.list 返回数组', Array.isArray(mcp), 'count=' + (mcp && mcp.length));

      // 定时任务 CRUD（一次性 + 未来时间，避免触发）
      const schFuture = Date.now() + 86400000;
      const schList = await ev(`window.api.schedules.save({ sessionId: 's_none', prompt: 'e2e-sched', rule: { type: 'once', at: ${schFuture} }, enabled: true })`);
      const schItem = Array.isArray(schList) ? schList.find((x) => x.prompt === 'e2e-sched') : null;
      const schOff = schItem ? await ev(`window.api.schedules.save({ id: ${JSON.stringify(schItem.id)}, sessionId: 's_none', prompt: 'e2e-sched', rule: { type: 'once', at: ${schFuture} }, enabled: false })`) : [];
      const schDel = schItem ? await ev(`window.api.schedules.remove(${JSON.stringify(schItem.id)})`) : [];
      check('schedules.save / 停用 / 删除',
        !!(schItem && schItem.id && schItem.rule && schItem.rule.type === 'once' && Array.isArray(schOff) && schOff.find((x) => x.id === schItem.id)?.enabled === false && !schDel.some((x) => x.id === schItem.id)),
        JSON.stringify({ id: schItem?.id, off: schOff.find((x) => x.id === schItem?.id)?.enabled }));

      // 手机控制台地址（含令牌） + 防火墙状态接口
      const curlInfo = await ev('window.api.mobile.consoleUrl()');
      check('mobile.consoleUrl 带令牌', !!(curlInfo && /token=/.test(curlInfo.url || '')), String(curlInfo && curlInfo.url).replace(/token=.*/, 'token=…'));
      const fw = await ev('window.api.mobile.firewallStatus()');
      check('mobile.firewallStatus 返回状态', !!(fw && typeof fw.status === 'string' && ['allowed', 'missing', 'na', 'unknown'].includes(fw.status)),
        JSON.stringify({ status: fw?.status, loopback: fw?.loopback }));

      // 新界面元素（可发现性入口 / 审批条 / 二维码库）
      const uiNew = await ev(`({
        paletteBtn: !!document.querySelector('#btn-palette'),
        tabSearch: !!document.querySelector('#tab-search'),
        approvalBar: !!document.querySelector('#approval-bar'),
        qrLib: typeof window.qrcode === 'function',
      })`);
      check('可发现性入口 / 审批条 / 二维码库已就位', !!(uiNew.paletteBtn && uiNew.tabSearch && uiNew.approvalBar && uiNew.qrLib),
        JSON.stringify(uiNew));

      // 命令面板（Ctrl+K）
      const pal = await ev(`(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
        const mask = document.querySelector('.palette-mask');
        if (!mask) return { ok: false };
        const items = [...mask.querySelectorAll('.palette-item')].map(x => x.querySelector('.pi-title').textContent);
        const input = mask.querySelector('input');
        input.value = 'DeepSeek';
        input.dispatchEvent(new Event('input'));
        const filtered = [...mask.querySelectorAll('.palette-item')].map(x => x.querySelector('.pi-title').textContent);
        return { ok: true, total: items.length, sample: items.slice(0, 4), filtered };
      })()`);
      check('命令面板可打开且有命令项', pal.ok && pal.total > 5, JSON.stringify({ total: pal.total, sample: pal.sample }));
      check('命令面板支持模糊过滤', pal.ok && pal.filtered.length > 0 && pal.filtered.some((t) => /DeepSeek/i.test(t)),
        JSON.stringify(pal.filtered?.slice(0, 5)));
      await ev(`(() => {
        const mask = document.querySelector('.palette-mask');
        if (!mask) return 'no mask';
        mask.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return 'sent';
      })()`);
      await sleep(200);
      const palClosed = await ev(`!document.querySelector('.palette-mask')`);
      check('命令面板 Esc 可关闭', palClosed === true);

      // 终端内搜索框
      const search = await ev(`(async () => {
        const A = window.__agenthub;
        if (!A) return { ok: false, why: 'no handle' };
        const list = A.state.order.map(id => A.state.sessions.get(id)).filter(Boolean);
        if (!list.length) return { ok: false, why: 'no session' };
        A.terms.openSearch(list[0].id);
        const box = document.querySelector('.term-search');
        if (!box) return { ok: false, why: 'no box' };
        const input = box.querySelector('input');
        input.value = 'hello';
        input.dispatchEvent(new Event('input'));
        await new Promise(r => setTimeout(r, 250));
        const count = box.querySelector('.ts-count').textContent;
        box.querySelector('.ts-close').click();
        await new Promise(r => setTimeout(r, 150));
        return { ok: true, count, closed: !document.querySelector('.term-search') };
      })()`);
      check('终端内搜索框可打开 / 搜索 / 关闭', search.ok && search.closed,
        JSON.stringify({ ok: search.ok, count: search.count, closed: search.closed }));

      // 会话运行中的终端界面截图（此时开屏动画已结束）
      try {
        await sleep(300);
        const shot = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(__dirname, '_test_tauri_terminal.png'), Buffer.from(shot.data, 'base64'));
      } catch { /* 截图失败不影响功能测试 */ }

      // 8. 停止 / 删除
      const stopped = await ev(`window.api.sessions.stop(${JSON.stringify(sid)})`);
      await sleep(500);
      const list2 = await ev('window.api.sessions.list()');
      check('sessions.stop', stopped === true && list2.find((x) => x.id === sid)?.status === 'exited');
      const removed = await ev(`window.api.sessions.remove(${JSON.stringify(sid)})`);
      const list3 = await ev('window.api.sessions.list()');
      check('sessions.remove', removed === true && !list3.some((x) => x.id === sid));

      // 用假供应商（本地死端口）验证 claude 的 .cmd 垫片包装脚本 + 会话级 --settings 生成
      const dummy = await ev(`window.api.suppliers.upsert({
        id: 'e2e-dummy', codexId: 'e2e-dummy', name: 'e2e-dummy', console: '', token: 'sk-test',
        enabled: true, score: null, note: '',
        models: [{ name: 'DeepSeek-Flash', enabled: true, topup: null, credit: null, planExpired: '', color: '' }],
        companyConfigs: [{ tool: 'claude-code', baseUrl: 'http://127.0.0.1:9', model: '', args: '' }]
      })`);
      check('suppliers.upsert（新增供应商）', !!(dummy && dummy.id === 'e2e-dummy'));
      const cs = await ev(`window.api.sessions.start({
        cwd: ${JSON.stringify(TEST_DIR)}, tool: 'claude', supplierId: 'e2e-dummy',
        model: 'DeepSeek-Flash', effort: 'low', skipPermissions: true, cols: 100, rows: 30
      })`);
      const csid = cs && cs.id;
      const claudeOut = await waitFor(async () => {
        const s = await ev(`window.api.sessions.snapshot(${JSON.stringify(csid)})`);
        if (!s) return null;
        const clean = s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
        return /claude/i.test(clean) ? s : null;
      }, 15000);
      const rawClaude = claudeOut || await ev(`window.api.sessions.snapshot(${JSON.stringify(csid)})`);
      await sleep(500);
      const csList = await ev('window.api.sessions.list()');
      const csv = csList.find((x) => x.id === csid);
      const cleanOut = rawClaude ? rawClaude.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[^\S\n]+/g, ' ').replace(/\s+/g, ' ').slice(0, 100) : '';
      check('claude 会话经 .cmd 垫片包装脚本启动（有 claude 输出）', !!(csid && claudeOut), cleanOut);
      check('claude 会话仍在运行（pid 存在）', !!(csv && csv.status === 'running' && csv.pid),
        JSON.stringify({ status: csv?.status, pid: csv?.pid }));
      const settingsDir = path.join(process.env.TEMP || process.env.TMP || '', 'agenthub-settings');
      const sfiles = fs.existsSync(settingsDir) ? fs.readdirSync(settingsDir).filter((f) => f.startsWith('claude-')) : [];
      const hit = sfiles.some((f) => {
        try {
          const t = fs.readFileSync(path.join(settingsDir, f), 'utf8');
          return t.includes('127.0.0.1:9') && t.includes('ANTHROPIC_MODEL') && t.includes('ANTHROPIC_AUTH_TOKEN');
        } catch { return false; }
      });
      check('会话级 --settings 文件已生成（供应商端点/模型/token）', hit, `files=${sfiles.length}`);

      // 审批状态：PermissionRequest hook → pendingApproval；Stop → 清除
      const permHook = await httpJson('/api/hook', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: csv && csv.cliSessionId, tool_name: 'Bash', tool_input: { command: 'rm -rf /tmp/e2e' } }),
      });
      await sleep(250);
      const withPending = (await ev('window.api.sessions.list()')).find((x) => x.id === csid);
      const pendingUi = await ev(`(() => {
        // 运行中细轨的流光动画：用探针元素读 .rail.running 的 animation-name
        const probe = document.createElement('div');
        probe.className = 'item running';
        const rail = document.createElement('span');
        rail.className = 'rail running';
        probe.appendChild(rail);
        probe.style.cssText = 'position:fixed;left:-999px;top:-999px';
        document.body.appendChild(probe);
        const spin = getComputedStyle(rail).animationName;
        probe.remove();
        return {
          needsChips: document.querySelectorAll('#sidebar-list .state-chip.needs').length,
          runningRows: document.querySelectorAll('#sidebar-list .item.running').length,
          workInds: document.querySelectorAll('#sidebar-list .work-ind').length,
          dots: document.querySelectorAll('#sidebar-list .item .dot').length,
          spinner: spin,
        };
      })()`);
      await httpJson('/api/hook', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hook_event_name: 'Stop', session_id: csv && csv.cliSessionId, last_assistant_message: 'done' }),
      });
      await sleep(250);
      const afterStop = (await ev('window.api.sessions.list()')).find((x) => x.id === csid);
      const clearedNeeds = await ev(`document.querySelectorAll('#sidebar-list .state-chip.needs').length`);
      check('PermissionRequest → pendingApproval，Stop 清除',
        !!(permHook.ok && withPending && withPending.pendingApproval && withPending.pendingApproval.tool === 'Bash'
          && withPending.pendingApproval.summary === 'rm -rf /tmp/e2e' && afterStop && !afterStop.pendingApproval),
        JSON.stringify({ pending: withPending && withPending.pendingApproval, cleared: afterStop && !afterStop.pendingApproval }).slice(0, 160));
      check('侧栏工作状态：待确认标签 / 运行行状态细轨流光（无圆点、无小竖条；Stop 后角标消失）',
        !!(pendingUi.needsChips >= 1 && pendingUi.runningRows >= 1 && pendingUi.workInds === 0 && pendingUi.dots === 0
          && pendingUi.spinner === 'rail-flow' && clearedNeeds === 0),
        JSON.stringify({ pendingUi, clearedNeeds }));
      if (csid) {
        await ev(`window.api.sessions.stop(${JSON.stringify(csid)})`);
        await sleep(400);
        await ev(`window.api.sessions.remove(${JSON.stringify(csid)})`);
      }
      await ev("window.api.suppliers.remove('e2e-dummy')");
    }

    // 9. 截图
    try {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      const outPng = path.join(__dirname, '_test_tauri.png');
      fs.writeFileSync(outPng, Buffer.from(shot.data, 'base64'));
      check('界面截图', fs.statSync(outPng).size > 1000, outPng);
    } catch (e) {
      check('界面截图', false, e.message);
    }
    }
  }
} catch (err) {
  check('CDP 测试流程', false, err.message);
} finally {
  if (client) client.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\nRESULT: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
