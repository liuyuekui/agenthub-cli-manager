// 用「真实」的会话状态复现：把用户真实的 AgentHub 配置 + 会话文件复制一份到
// 临时 profile 里，启动 App，点开一个已恢复的会话，然后只输入、不回车，
// 看 CLI 的 TUI 有没有收到这些按键。
//
// 为什么要「只输入不回车」：Claude Code 会把输入框里的内容写进窗口标题
//（\x1b]0;<内容>\x07），所以不发消息也能判断「CLI 到底收没收到输入」，
// 不会往用户真实对话里塞垃圾消息。
//
// 用法：node output/test-restore-real.mjs
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(__dirname, '..');
const EXE = process.env.AGENTHUB_EXE || path.join(appDir, 'src-tauri', 'target', 'debug', 'agenthub.exe');
const CDP_PORT = Number(process.env.CDP_PORT || 9336);
const TEST_ROOT = path.join(os.tmpdir(), 'agenthub-real-profile');
const DATA_DIR = path.join(TEST_ROOT, 'AgentHub');
const REAL_DIR = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'AgentHub');
const PROBE = process.env.PROBE || 'zzprobezz';
const SESSION_INDEX = Number(process.env.SESSION_INDEX || 0);

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 10000, step = 250) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    await sleep(step);
  }
  return null;
}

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

const VK = { ' ': 32, '-': 189, '.': 190, ',': 188, '/': 191, ';': 186, '=': 187, "'": 222, '[': 219, ']': 221, '\\': 220, '`': 192 };
function keyInfo(ch) {
  if (/[a-zA-Z]/.test(ch)) return { code: 'Key' + ch.toUpperCase(), vk: ch.toUpperCase().charCodeAt(0) };
  if (/[0-9]/.test(ch)) return { code: 'Digit' + ch, vk: ch.charCodeAt(0) };
  if (VK[ch] != null) return { code: 'Unidentified', vk: VK[ch] };
  return { code: 'Unidentified', vk: ch.toUpperCase().charCodeAt(0) };
}
async function typeText(client, text) {
  for (const ch of text) {
    const { code, vk } = keyInfo(ch);
    await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, code, text: ch, unmodifiedText: ch, windowsVirtualKeyCode: vk });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code, windowsVirtualKeyCode: vk });
    await sleep(30);
  }
}

let proc = null;
function launchApp() {
  const env = { ...process.env };
  env.APPDATA = TEST_ROOT;
  env.WEBVIEW2_USER_DATA_FOLDER = path.join(TEST_ROOT, 'webview');
  fs.mkdirSync(env.WEBVIEW2_USER_DATA_FOLDER, { recursive: true });
  env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${CDP_PORT}`;
  env.AGENTHUB_ALLOW_MULTIPLE = '1';
  env.API_PORT = '8797';
  proc = spawn(EXE, [], { env, detached: false, stdio: 'ignore' });
  return proc;
}
function killApp() {
  if (!proc) return;
  try { proc.kill(); } catch { /* ignore */ }
  proc = null;
}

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

async function main() {
  // 复制真实配置 + 真实会话（不动用户本机的文件）
  if (fs.existsSync(TEST_ROOT)) fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(path.join(TEST_ROOT, 'webview'), { recursive: true });
  const realCfg = JSON.parse(fs.readFileSync(path.join(REAL_DIR, 'agenthub.json'), 'utf8'));
  realCfg.settings = realCfg.settings || {};
  realCfg.settings.mobile = { service: false, enabled: false, port: 8797, host: '127.0.0.1' };
  fs.writeFileSync(path.join(DATA_DIR, 'agenthub.json'), JSON.stringify(realCfg, null, 2));
  const realSessions = JSON.parse(fs.readFileSync(path.join(REAL_DIR, 'sessions.json'), 'utf8'));
  if (process.env.STRIP_OUTPUT === '1') {
    for (const s of realSessions) s.output = '';
    console.log('已清空预载输出（对照组）');
  }
  if (process.env.PRELOAD_TEXT) {
    for (const s of realSessions) s.output = process.env.PRELOAD_TEXT;
    console.log('预载内容替换为自定义：', JSON.stringify(process.env.PRELOAD_TEXT));
  }
  if (process.env.PRELOAD_KEEP) {
    // 只保留尾部 N 字节，用来二分定位是哪一段内容出问题
    const keep = Number(process.env.PRELOAD_KEEP);
    for (const s of realSessions) s.output = String(s.output || '').slice(-keep);
    console.log(`预载内容只保留尾部 ${keep} 字节`);
  }
  fs.writeFileSync(path.join(DATA_DIR, 'sessions.json'), JSON.stringify(realSessions));
  console.log(`已复制真实会话 ${realSessions.length} 个`);

  launchApp();
  let client = await waitFor(async () => {
    const c = await cdpConnect(CDP_PORT);
    const ok = await c.ev('typeof window.api === "object"').catch(() => false);
    if (!ok) { c.close(); return null; }
    return c;
  }, 30000);
  check('App 启动并连接 CDP', !!client);
  if (!client) { killApp(); return finish(); }
  await sleep(2600);
  await client.ev(PATCH_WRITE);

  const list = await client.ev(`(async () => {
    const l = await window.api.sessions.list();
    return l.map(x => ({ id: x.id, status: x.status, outputSize: x.outputSize, cliSessionId: x.cliSessionId, cwd: x.cwd, tool: x.tool }));
  })()`);
  console.log('恢复出来的会话：', JSON.stringify(list, null, 1));
  check('会话被恢复', Array.isArray(list) && list.length > 0);

  const target = list[SESSION_INDEX];
  check('有可用的目标会话', !!target, JSON.stringify(target));

  const clicked = await client.ev(`(() => {
    const A = window.__agenthub;
    const id = ${JSON.stringify(target ? target.id : '')};
    const el = document.querySelector('.item[data-sid="' + id + '"]');
    if (!el) return { ok: false, why: 'no sidebar row', ids: [...document.querySelectorAll('.item')].map(x => x.dataset.sid) };
    el.click();
    return { ok: true, id };
  })()`);
  check('点侧栏里的会话行', clicked.ok, JSON.stringify(clicked));

  const resumed = await waitFor(async () => {
    const st = await client.ev(`(async () => {
      const l = await window.api.sessions.list();
      const s = l.find(x => x.id === ${JSON.stringify(target ? target.id : '')});
      return { status: s?.status, pid: s?.pid };
    })()`);
    return st && st.status === 'running' ? st : null;
  }, 40000);
  check('恢复后会话重新跑起来', !!resumed, JSON.stringify(resumed));

  // 等 CLI 渲染完（--resume 会把之前的对话拉回来）
  await sleep(9000);

  const focus = await client.ev(`(() => {
    const A = window.__agenthub;
    const id = A.state.activeId;
    const e = A.terms.terms.get(id);
    const ta = e && e.host.querySelector('textarea');
    return {
      active: document.activeElement === ta,
      tag: document.activeElement ? document.activeElement.tagName + '.' + document.activeElement.className : 'none',
      cols: e && e.term.cols, rows: e && e.term.rows,
      hostDisplay: e && e.host.style.display,
    };
  })()`);
  check('恢复后终端输入框有焦点', focus.active, JSON.stringify(focus));

  const before = await client.ev(`window.api.sessions.snapshot(${JSON.stringify(target ? target.id : '')})`);
  const beforeLen = String(before || '').length;

  // 只输入，不回车
  await typeText(client, PROBE);
  await sleep(2500);

  const after = await client.ev(`window.api.sessions.snapshot(${JSON.stringify(target ? target.id : '')})`);
  const tail = String(after || '').slice(beforeLen);
  console.log('  输入后新增的输出：', JSON.stringify(tail.slice(-400)));
  // CLI 启动时可能吞掉第一个字符，所以只查探针的后半段
  const probeHit = String(after || '').includes(PROBE.slice(1));
  check('CLI 的 TUI 收到了输入（输出里出现探针文字）', probeHit,
    probeHit ? `找到「${PROBE.slice(1)}」` : `没找到「${PROBE.slice(1)}」`);

  const log = await client.ev(`(window.__writeLog || []).map(x => ({ d: x.data.replace(/\\u001b/g,'<ESC>'), ok: x.ok }))`);
  console.log('  写入记录：', JSON.stringify((log || []).map((x) => x.d + (x.ok ? '' : '!!DROPPED'))));

  // 诊断：光标位置启发式（maybeRefocus 靠它判断要不要重新发焦点序列）
  const caret = await client.ev(`(() => {
    const A = window.__agenthub;
    const id = A.state.activeId;
    const e = A.terms.terms.get(id);
    const ta = e.host.querySelector('textarea');
    const cellW = (e.host.clientWidth || 0) / (e.term.cols || 120);
    const col = parseFloat(ta.style.left || '0') / cellW;
    return {
      taLeft: ta.style.left, cellW, col, cols: e.term.cols,
      threshold: (e.term.cols || 120) * 0.55,
      wouldRefocus: col >= (e.term.cols || 120) * 0.55,
      focused: document.activeElement === ta,
      refocusAt: A.terms._refocusAt[id] || 0,
      settleUntil: A.terms._settleUntil || 0,
    };
  })()`);
  console.log('  光标启发式诊断：', JSON.stringify(caret));

  // 决定性验证：手动 blur+focus（= xterm 重发焦点序列），CLI 是否立刻恢复响应
  await client.ev(`(() => {
    const A = window.__agenthub;
    const e = A.terms.terms.get(A.state.activeId);
    const ta = e.host.querySelector('textarea');
    ta.blur(); ta.focus();
    return 'refocused';
  })()`);
  await sleep(800);
  const probe2 = PROBE + 'X';
  await typeText(client, probe2);
  await sleep(2500);
  const after2 = await client.ev(`window.api.sessions.snapshot(${JSON.stringify(target ? target.id : '')})`);
  check('手动补焦点后 CLI 立刻恢复响应', String(after2 || '').includes(probe2),
    JSON.stringify(String(after2 || '').slice(-260)));

  client.close();
  killApp();
  finish();
}

function finish() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n通过 ${results.length - failed.length}/${results.length}`);
  for (const f of failed) console.log('  ✗ ' + f.name);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); killApp(); finish(); });
