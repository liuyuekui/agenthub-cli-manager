// 复现「重启 App 后恢复之前的会话，终端输入框打不进字」
//
// 流程：
//   1) 第一次启动：建一个 cmd 会话，模拟键盘输入，确认终端能收到、pty 有回显
//   2) 关掉 App（会话被保存到磁盘）
//   3) 第二次启动：侧栏里应该出现那个会话，点它 → 原地恢复（--resume）
//   4) 再模拟键盘输入，确认终端能收到、pty 有回显
//
// 用法：node output/test-restore-input.mjs
// 环境变量：CDP_PORT / AGENTHUB_EXE / TEST_DIR
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(__dirname, '..');
const EXE = process.env.AGENTHUB_EXE || path.join(appDir, 'src-tauri', 'target', 'release', 'agenthub.exe');
const CDP_PORT = Number(process.env.CDP_PORT || 9334);
const TEST_DIR = process.env.TEST_DIR || path.join(os.tmpdir(), 'agenthub-restore-work');
const TEST_ROOT = path.join(os.tmpdir(), 'agenthub-restore-profile');
const DATA_DIR = path.join(TEST_ROOT, 'AgentHub');

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 10000, step = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    await sleep(step);
  }
  return null;
}

/* ---------------- 极简 CDP 客户端 ---------------- */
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
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error('JS exception: ' + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result && r.result.value;
  };
  return { send, ev, close: () => { try { ws.close(); } catch { /* ignore */ } } };
}

/* ---------------- 模拟键盘 ---------------- */
const KEYCODES = { Enter: 13, Backspace: 8, Escape: 27, Tab: 9 };
async function typeText(client, text) {
  for (const ch of text) {
    if (ch === '\n') {
      await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      continue;
    }
    const code = /[a-zA-Z]/.test(ch) ? 'Key' + ch.toUpperCase() : /[0-9]/.test(ch) ? 'Digit' + ch : 'Unidentified';
    const vk = ch.toUpperCase().charCodeAt(0);
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: ch, code, text: ch, unmodifiedText: ch, windowsVirtualKeyCode: vk,
    });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code, windowsVirtualKeyCode: vk });
    await sleep(15);
  }
}

/* ---------------- 启动 / 关闭 App ---------------- */
let proc = null;
function launchApp() {
  const env = { ...process.env };
  env.APPDATA = TEST_ROOT;
  env.WEBVIEW2_USER_DATA_FOLDER = path.join(TEST_ROOT, 'webview');
  fs.mkdirSync(env.WEBVIEW2_USER_DATA_FOLDER, { recursive: true });
  env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${CDP_PORT}`;
  env.AGENTHUB_ALLOW_MULTIPLE = '1';
  env.API_PORT = '8799';
  env.CDP_PORT = String(CDP_PORT);
  proc = spawn(EXE, [], { env, detached: false, stdio: 'ignore' });
  return proc;
}
function killApp() {
  if (!proc) return;
  try { proc.kill(); } catch { /* ignore */ }
  proc = null;
}

/* 仪表：记录每一次写进 pty 的字节 + 后端是否接受 */
const PATCH_WRITE = `(() => {
  if (window.__writeLog) return 'already';
  window.__writeLog = [];
  const orig = window.api.sessions.write;
  window.api.sessions.write = async (id, data) => {
    const r = await orig(id, data);
    window.__writeLog.push({ id, data: String(data), ok: r, t: Date.now() });
    return r;
  };
  return 'ok';
})()`;

const WRITE_LOG = `(() => (window.__writeLog || []).map(x => ({
  data: x.data.replace(/\\u001b/g, '<ESC>'),
  ok: x.ok,
  t: x.t,
})))()`;

/* 终端当前是否可输入：焦点在 xterm 的隐藏 textarea 上 */
const FOCUS_PROBE = `(() => {
  const A = window.__agenthub;
  const id = A && A.state.activeId;
  if (!id) return { ok: false, why: 'no active session' };
  const e = A.terms.terms.get(id);
  if (!e) return { ok: false, why: 'no terminal' };
  const ta = e.host.querySelector('textarea');
  if (!ta) return { ok: false, why: 'no textarea' };
  const ae = document.activeElement;
  return {
    ok: ae === ta,
    activeTag: ae ? ae.tagName + '.' + (ae.className || '') : 'none',
    hostDisplay: e.host.style.display,
    panelActive: !!e.host.closest('.panel')?.classList.contains('active'),
    panelPointer: e.host.closest('.panel') ? getComputedStyle(e.host.closest('.panel')).pointerEvents : 'n/a',
    termCols: e.term.cols,
    termRows: e.term.rows,
  };
})()`;

async function main() {
  fs.mkdirSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // 干净起步
  if (fs.existsSync(TEST_ROOT)) fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(path.join(TEST_ROOT, 'webview'), { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'agenthub.json'), JSON.stringify({
    settings: { mobile: { service: false, port: 8799, host: '127.0.0.1', enabled: false } },
    activeSupplierId: '', suppliers: [], notes: {}, projects: [], templates: [], agents: [], schedules: [],
  }, null, 2));

  /* ---------- 第一次启动 ---------- */
  console.log('\n=== 第一次启动 ===');
  launchApp();
  let client = await waitFor(async () => {
    const c = await cdpConnect(CDP_PORT);
    const ok = await c.ev('typeof window.api === "object"').catch(() => false);
    if (!ok) { c.close(); return null; }
    return c;
  }, 25000);
  check('App 启动并连接 CDP', !!client);
  if (!client) { killApp(); return finish(); }

  await sleep(2600);   // 等开屏动画结束
  await client.ev(PATCH_WRITE);

  const sid = await client.ev(`(async () => {
    const s = await window.api.sessions.start({
      cwd: ${JSON.stringify(TEST_DIR)}, tool: 'cmd', supplierId: '',
      model: '', effort: '', skipPermissions: true, cols: 100, rows: 30
    });
    return s ? s.id : null;
  })()`);
  check('创建 cmd 会话', !!sid, String(sid));

  // 等终端建好并拿到焦点
  const focus1 = await waitFor(async () => {
    const p = await client.ev(FOCUS_PROBE);
    return p && p.ok ? p : null;
  }, 10000);
  check('新会话：终端输入框已获得焦点', !!focus1, JSON.stringify(focus1));

  // 打字
  await typeText(client, 'echo HELLO_FROM_PHASE1');
  await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  const out1 = await waitFor(async () => {
    const s = await client.ev(`window.api.sessions.snapshot(${JSON.stringify(sid)})`);
    return s && s.includes('HELLO_FROM_PHASE1') ? s : null;
  }, 12000);
  check('新会话：终端能输入（pty 收到命令并回显）', !!out1);

  // 阶段一：pty 收到了「焦点进入」序列吗？
  const log1 = await client.ev(WRITE_LOG);
  const focusSeq1 = (log1 || []).filter((x) => /<ESC>\[\?1004h|<ESC>\[I/.test(x.data));
  check('新会话：焦点序列（\\x1b[?1004h / \\x1b[I）已送到 pty 且被接受',
    focusSeq1.length > 0 && focusSeq1.some((x) => x.ok === true),
    JSON.stringify(focusSeq1));
  console.log('  阶段一写入记录：', JSON.stringify((log1 || []).map((x) => x.data + (x.ok ? '' : '!!DROPPED'))));

  const st1 = await client.ev(`(async () => {
    const l = await window.api.sessions.list();
    const s = l.find(x => x.id === ${JSON.stringify(sid)});
    return { status: s?.status, pid: s?.pid, cliSessionId: s?.cliSessionId };
  })()`);
  check('新会话在跑', st1?.status === 'running', JSON.stringify(st1));

  client.close();
  killApp();
  await sleep(2500);

  /* ---------- 第二次启动（恢复） ---------- */
  console.log('\n=== 第二次启动（恢复会话）===');
  launchApp();
  client = await waitFor(async () => {
    const c = await cdpConnect(CDP_PORT);
    const ok = await c.ev('typeof window.api === "object"').catch(() => false);
    if (!ok) { c.close(); return null; }
    return c;
  }, 25000);
  check('App 重启并连接 CDP', !!client);
  if (!client) { killApp(); return finish(); }

  await sleep(2600);
  await client.ev(PATCH_WRITE);

  const restored = await client.ev(`(async () => {
    const l = await window.api.sessions.list();
    return l.map(x => ({ id: x.id, status: x.status, name: x.name, outputSize: x.outputSize, restored: x.restored }));
  })()`);
  check('重启后会话被恢复（列表里有旧会话，状态 exited）',
    Array.isArray(restored) && restored.length > 0 && restored[0].status === 'exited',
    JSON.stringify(restored));

  // 真实点击侧栏里的那一行（走 openSession → resume 的完整路径）
  const clicked = await client.ev(`(() => {
    const A = window.__agenthub;
    const id = A.state.order.find(x => A.state.sessions.get(x));
    if (!id) return { ok: false, why: 'no session in sidebar' };
    const row = document.querySelector('.item[data-sid="' + id + '"]');
    if (!row) return { ok: false, why: 'no sidebar row', html: document.querySelector('#sidebar-list').innerHTML.slice(0, 300) };
    row.click();
    return { ok: true, id };
  })()`);
  check('点侧栏里的会话行', clicked.ok, JSON.stringify(clicked));

  // 等 resume 完成（状态回到 running）
  const resumed = await waitFor(async () => {
    const st = await client.ev(`(async () => {
      const l = await window.api.sessions.list();
      const s = l.find(x => x.id === ${JSON.stringify(clicked.id || '')});
      return { status: s?.status, pid: s?.pid, cliSessionId: s?.cliSessionId };
    })()`);
    return st && st.status === 'running' ? st : null;
  }, 20000);
  check('恢复后会话重新跑起来（status=running）', !!resumed, JSON.stringify(resumed));

  // CLI 起不来是最常见的坑（比如 --session-id 撞车）：等几秒看它还在不在
  await sleep(4000);
  const alive = await client.ev(`(async () => {
    const l = await window.api.sessions.list();
    const s = l.find(x => x.id === ${JSON.stringify(clicked.id || '')});
    return { status: s?.status, exitCode: s?.exitCode, pid: s?.pid };
  })()`);
  check('恢复后 CLI 进程还活着（没秒退）', alive?.status === 'running', JSON.stringify(alive));
  const tailOut = await client.ev(`window.api.sessions.snapshot(${JSON.stringify(clicked.id || '')})`);
  console.log('  恢复后会话输出尾部：', JSON.stringify(String(tailOut || '').slice(-300)));

  const focus2 = await waitFor(async () => {
    const p = await client.ev(FOCUS_PROBE);
    return p && p.ok ? p : null;
  }, 10000);
  check('恢复后：终端输入框已获得焦点', !!focus2, JSON.stringify(focus2));

  // 打字
  await typeText(client, 'echo HELLO_FROM_PHASE2');
  await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  const out2 = await waitFor(async () => {
    const s = await client.ev(`window.api.sessions.snapshot(${JSON.stringify(clicked.id || '')})`);
    return s && s.includes('HELLO_FROM_PHASE2') ? s : null;
  }, 12000);
  check('恢复后：终端能输入（pty 收到命令并回显）', !!out2);

  // 阶段二：pty 收到了「焦点进入」序列吗？被接受了吗？
  const log2 = await client.ev(WRITE_LOG);
  const focusSeq2 = (log2 || []).filter((x) => /<ESC>\[\?1004h|<ESC>\[I/.test(x.data));
  check('恢复后：焦点序列已送到 pty 且被接受',
    focusSeq2.length > 0 && focusSeq2.some((x) => x.ok === true),
    JSON.stringify(focusSeq2));
  console.log('  阶段二写入记录：', JSON.stringify((log2 || []).map((x) => x.data + (x.ok ? '' : '!!DROPPED'))));
  const dropped = (log2 || []).filter((x) => x.ok === false);
  check('恢复后：没有写进 pty 被丢弃的数据', dropped.length === 0, JSON.stringify(dropped));

  if (!out2) {
    const diag = await client.ev(`(() => {
      const A = window.__agenthub;
      const id = A.state.activeId;
      const e = A.terms.terms.get(id);
      return {
        activeId: id,
        hasTerm: !!e,
        hostDisplay: e && e.host.style.display,
        termText: e ? e.term.buffer.active.getLine(0)?.translateToString(true) : null,
        bufLen: e ? e.term.buffer.active.length : -1,
      };
    })()`);
    console.log('诊断：', JSON.stringify(diag));
  }

  client.close();
  killApp();
  finish();
}

function finish() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n通过 ${results.length - failed.length}/${results.length}`);
  if (failed.length) {
    console.log('失败项：');
    for (const f of failed) console.log('  ✗ ' + f.name);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); killApp(); finish(); });
