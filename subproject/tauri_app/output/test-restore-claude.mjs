// 复现「重启 AgentHub 后恢复之前的对话，CLI 的输入框打不进字」
//
// 用真实的 Claude Code CLI（而不是 cmd.exe）——只有 TUI 才有「输入框」，
// cmd.exe 没有输入框，所以必须用 claude 才能复现用户看到的现象。
//
// 判定依据不看终端画面（全是转义序列），看 CLI 自己的 transcript：
// 用户消息 + 助手回复都写进 ~/.claude/projects/<mangled-cwd>/<sessionId>.jsonl。
//
// 用法：node output/test-restore-claude.mjs
// 环境变量：CDP_PORT / AGENTHUB_EXE / TEST_DIR / SUPPLIER_ID / MODEL
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(__dirname, '..');
const EXE = process.env.AGENTHUB_EXE || path.join(appDir, 'src-tauri', 'target', 'debug', 'agenthub.exe');
const CDP_PORT = Number(process.env.CDP_PORT || 9335);
const TEST_DIR = process.env.TEST_DIR || path.join(os.tmpdir(), 'agenthub-claude-work');
const TEST_ROOT = path.join(os.tmpdir(), 'agenthub-claude-profile');
const DATA_DIR = path.join(TEST_ROOT, 'AgentHub');
const SUPPLIER_ID = process.env.SUPPLIER_ID || '';
const MODEL = process.env.MODEL || '';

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

/* ---------------- CDP ---------------- */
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

/* ---------------- 键盘 ---------------- */
// 注意：Windows 虚拟键码不能直接用 charCode —— '-' 的 charCode 是 45，
// 而 45 正好是 VK_INSERT，浏览器会把它当成 Insert 键（发 \x1b[2~）。
const VK = {
  ' ': 32, '-': 189, '.': 190, ',': 188, '/': 191, ';': 186, '=': 187,
  "'": 222, '[': 219, ']': 221, '\\': 220, '`': 192,
};
function keyInfo(ch) {
  if (/[a-zA-Z]/.test(ch)) {
    return { code: 'Key' + ch.toUpperCase(), vk: ch.toUpperCase().charCodeAt(0) };
  }
  if (/[0-9]/.test(ch)) return { code: 'Digit' + ch, vk: ch.charCodeAt(0) };
  if (VK[ch] != null) return { code: 'Unidentified', vk: VK[ch] };
  return { code: 'Unidentified', vk: ch.toUpperCase().charCodeAt(0) };
}
async function typeText(client, text) {
  for (const ch of text) {
    const { code, vk } = keyInfo(ch);
    await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, code, text: ch, unmodifiedText: ch, windowsVirtualKeyCode: vk });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code, windowsVirtualKeyCode: vk });
    await sleep(20);
  }
}
async function pressEnter(client) {
  await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}

/* ---------------- App 启停 ---------------- */
let proc = null;
function launchApp() {
  const env = { ...process.env };
  env.APPDATA = TEST_ROOT;
  env.WEBVIEW2_USER_DATA_FOLDER = path.join(TEST_ROOT, 'webview');
  fs.mkdirSync(env.WEBVIEW2_USER_DATA_FOLDER, { recursive: true });
  env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${CDP_PORT}`;
  env.AGENTHUB_ALLOW_MULTIPLE = '1';
  env.API_PORT = '8798';
  proc = spawn(EXE, [], { env, detached: false, stdio: 'ignore' });
  return proc;
}
function killApp() {
  if (!proc) return;
  try { proc.kill(); } catch { /* ignore */ }
  proc = null;
}

/* ---------------- transcript ---------------- */
function mangleCwd(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}
function transcriptPath(cwd, cliSessionId) {
  const dir = path.join(os.homedir(), '.claude', 'projects', mangleCwd(cwd));
  if (!fs.existsSync(dir)) return null;
  const hit = fs.readdirSync(dir).find((f) => f.startsWith(cliSessionId));
  return hit ? path.join(dir, hit) : null;
}
function transcriptHas(cwd, cliSessionId, needle) {
  const p = transcriptPath(cwd, cliSessionId);
  if (!p) return false;
  try { return fs.readFileSync(p, 'utf8').includes(needle); } catch { return false; }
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
  fs.mkdirSync(TEST_DIR, { recursive: true });
  if (fs.existsSync(TEST_ROOT)) fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(path.join(TEST_ROOT, 'webview'), { recursive: true });

  // 用真实配置（供应商 / 模型），这样 claude 能真的跑起来
  const realCfg = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'AgentHub', 'agenthub.json');
  if (!fs.existsSync(realCfg)) throw new Error('找不到真实配置 ' + realCfg);
  const cfg = JSON.parse(fs.readFileSync(realCfg, 'utf8'));
  cfg.settings = cfg.settings || {};
  cfg.settings.mobile = { service: false, enabled: false, port: 8798, host: '127.0.0.1' };
  fs.writeFileSync(path.join(DATA_DIR, 'agenthub.json'), JSON.stringify(cfg, null, 2));

  /* ---------- 第一次启动 ---------- */
  console.log('\n=== 第一次启动 ===');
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

  const started = await client.ev(`(async () => {
    const s = await window.api.sessions.start({
      cwd: ${JSON.stringify(TEST_DIR)}, tool: 'claude',
      supplierId: ${JSON.stringify(SUPPLIER_ID)}, model: ${JSON.stringify(MODEL)},
      effort: '', skipPermissions: true, cols: 110, rows: 34
    });
    return s ? { id: s.id, cliSessionId: s.cliSessionId } : null;
  })()`);
  check('启动 claude 会话', !!started, JSON.stringify(started));
  if (!started) { killApp(); return finish(); }

  // 等 TUI 首帧渲染出来
  const booted = await waitFor(async () => {
    const s = await client.ev(`window.api.sessions.snapshot(${JSON.stringify(started.id)})`);
    return s && s.length > 400 ? s : null;
  }, 40000);
  check('claude TUI 已渲染', !!booted, booted ? `${String(booted).length} bytes` : '没有输出');

  // 第一轮：输入并等待 CLI 真的收到（transcript 里出现用户消息）
  await typeText(client, 'hello');
  await sleep(600);
  await pressEnter(client);
  const got1 = await waitFor(() => transcriptHas(TEST_DIR, started.cliSessionId, 'hello'), 40000);
  check('第一轮：CLI 收到了输入（transcript 里有 "hello"）', !!got1);

  await sleep(3200);   // 等后台落盘（2 秒一轮）
  const log1 = await client.ev(`(window.__writeLog || []).map(x => ({ d: x.data.replace(/\\u001b/g,'<ESC>'), ok: x.ok }))`);
  console.log('  阶段一写入：', JSON.stringify((log1 || []).map((x) => x.d + (x.ok ? '' : '!!DROPPED'))));

  client.close();
  killApp();
  await sleep(2500);

  /* ---------- 第二次启动 ---------- */
  console.log('\n=== 第二次启动（恢复）===');
  launchApp();
  client = await waitFor(async () => {
    const c = await cdpConnect(CDP_PORT);
    const ok = await c.ev('typeof window.api === "object"').catch(() => false);
    if (!ok) { c.close(); return null; }
    return c;
  }, 30000);
  check('App 重启并连接 CDP', !!client);
  if (!client) { killApp(); return finish(); }
  await sleep(2600);
  await client.ev(PATCH_WRITE);

  const restored = await client.ev(`(async () => {
    const l = await window.api.sessions.list();
    return l.map(x => ({ id: x.id, status: x.status, outputSize: x.outputSize, cliSessionId: x.cliSessionId, restored: x.restored }));
  })()`);
  check('重启后会话被恢复', Array.isArray(restored) && restored.length > 0, JSON.stringify(restored));
  const row = restored && restored[0];
  check('恢复的会话还带着上次的 cliSessionId', !!(row && row.cliSessionId === started.cliSessionId), JSON.stringify(row));

  const clicked = await client.ev(`(() => {
    const A = window.__agenthub;
    const id = A.state.order.find(x => A.state.sessions.get(x));
    if (!id) return { ok: false, why: 'no session' };
    const el = document.querySelector('.item[data-sid="' + id + '"]');
    if (!el) return { ok: false, why: 'no sidebar row' };
    el.click();
    return { ok: true, id };
  })()`);
  check('点侧栏里的会话行', clicked.ok, JSON.stringify(clicked));

  const resumed = await waitFor(async () => {
    const st = await client.ev(`(async () => {
      const l = await window.api.sessions.list();
      const s = l.find(x => x.id === ${JSON.stringify(row ? row.id : '')});
      return { status: s?.status, pid: s?.pid, cliSessionId: s?.cliSessionId };
    })()`);
    return st && st.status === 'running' ? st : null;
  }, 30000);
  check('恢复后会话重新跑起来', !!resumed, JSON.stringify(resumed));

  // 等 resume 后的 claude 把上次对话渲染出来
  const rendered = await waitFor(async () => {
    const s = await client.ev(`window.api.sessions.snapshot(${JSON.stringify(row ? row.id : '')})`);
    return s && s.length > 400 ? s : null;
  }, 40000);
  check('恢复后 claude 重新渲染了对话', !!rendered, rendered ? `${String(rendered).length} bytes` : '没有输出');

  const focus = await client.ev(`(() => {
    const A = window.__agenthub;
    const id = A.state.activeId;
    const e = A.terms.terms.get(id);
    const ta = e && e.host.querySelector('textarea');
    return { active: document.activeElement === ta, tag: document.activeElement ? document.activeElement.tagName + '.' + document.activeElement.className : 'none' };
  })()`);
  check('恢复后终端输入框有焦点', focus.active, JSON.stringify(focus));

  // 第二轮：再输入一次，看 CLI 收不收到
  const marker = 'ping-after-restore';
  await typeText(client, marker);
  await sleep(600);
  await pressEnter(client);
  const got2 = await waitFor(() => transcriptHas(TEST_DIR, started.cliSessionId, marker), 40000);
  check('第二轮：CLI 收到了输入（恢复后还能打字）', !!got2);

  await sleep(1200);
  const log2 = await client.ev(`(window.__writeLog || []).map(x => ({ d: x.data.replace(/\\u001b/g,'<ESC>'), ok: x.ok }))`);
  console.log('  阶段二写入：', JSON.stringify((log2 || []).map((x) => x.d + (x.ok ? '' : '!!DROPPED'))));

  if (!got2) {
    const snap = await client.ev(`window.api.sessions.snapshot(${JSON.stringify(row ? row.id : '')})`);
    console.log('  恢复后终端输出尾部：', JSON.stringify(String(snap || '').slice(-400)));
  }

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
