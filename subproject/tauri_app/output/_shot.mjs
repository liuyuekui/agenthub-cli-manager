// 起一个独立实例（临时 APPDATA + 独立 WebView2 目录）并截图 / 查 DOM，
// 不干扰正式实例。
// 用法: node output/_shot.mjs <输出名> [动作JS...]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXE = process.env.AGENTHUB_EXE || 'C:/Users/Administrator/AppData/Local/Temp/agenthub-target/release/agenthub.exe';
const CDP_PORT = Number(process.env.CDP_PORT || 9336);
const API_PORT = Number(process.env.API_PORT || 8796);
const ROOT = process.env.TEMP + '/agenthub-shot-' + Date.now().toString(36);
const OUT = process.argv[2] || '_shot.png';
const ACTIONS = process.argv.slice(3);

fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT + '/AgentHub', { recursive: true });
fs.mkdirSync(ROOT + '/work', { recursive: true });
fs.mkdirSync(ROOT + '/webview', { recursive: true });
fs.writeFileSync(ROOT + '/AgentHub/agenthub.json', JSON.stringify({
  settings: { mobile: { service: true, port: API_PORT, host: '127.0.0.1', enabled: false } },
  suppliers: [], notes: {}, projects: [], templates: [], agents: [], schedules: [],
}), 'utf8');
// 复制真实会话数据（截图才有内容可看）
const realHome = process.env.APPDATA + '\\AgentHub';
for (const f of ['agenthub.json', 'sessions.json']) {
  const src = realHome + '\\' + f;
  try { fs.copyFileSync(src, ROOT + '/AgentHub/' + f); } catch { /* 没有就算了 */ }
}

const env = { ...process.env };
env.APPDATA = ROOT;
env.AGENTHUB_ALLOW_MULTIPLE = '1';
env.WEBVIEW2_USER_DATA_FOLDER = ROOT + '/webview';
env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${CDP_PORT}`;
execFileSync('powershell', ['-NoProfile', '-Command', `Start-Process -FilePath '${EXE}' -PassThru | Select-Object -ExpandProperty Id`], { env, encoding: 'utf8' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(4500);

const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
const page = targets.find((t) => t.type === 'page') || targets[0];
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let seq = 0;
const pending = new Map();
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); d.error ? p.reject(new Error(JSON.stringify(d.error))) : p.resolve(d.result); }
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq; pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const ev = async (expr) => {
  const wrapped = /^\s*[{[]/.test(expr) ? `(${expr})` : expr;
  const r = await send('Runtime.evaluate', { expression: wrapped, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result?.value;
};

for (const act of ACTIONS) {
  console.log('→', JSON.stringify(await ev(act)));
  await sleep(700);
}
await sleep(600);
const shot = await send('Page.captureScreenshot', { format: 'png' });
const out = path.join(__dirname, OUT);
fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
console.log('saved', out, fs.statSync(out).size, 'bytes');
ws.close();
