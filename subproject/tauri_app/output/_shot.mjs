// 起一个独立实例并截图（不干扰正式实例）
// 用法: node output/_shot.mjs <输出名> [动作JSON]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXE = process.env.AGENTHUB_EXE || path.resolve(__dirname, '..', 'src-tauri', 'target', 'release', 'agenthub.exe');
const CDP_PORT = Number(process.env.CDP_PORT || 9336);
const API_PORT = Number(process.env.API_PORT || 8796);
const ROOT = process.env.TEMP + '/agenthub-shot';
const OUT = process.argv[2] || '_shot.png';
const ACTIONS = process.argv[3] ? JSON.parse(process.argv[3]) : [];

fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT + '/AgentHub', { recursive: true });
fs.mkdirSync(ROOT + '/work', { recursive: true });
fs.mkdirSync(ROOT + '/webview', { recursive: true });
fs.writeFileSync(ROOT + '/AgentHub/agenthub.json', JSON.stringify({
  settings: { mobile: { service: true, port: API_PORT, host: '127.0.0.1', enabled: false } },
  suppliers: [], notes: {}, projects: [], templates: [], agents: [], schedules: [],
}), 'utf8');

const env = { ...process.env };
env.APPDATA = ROOT;
env.AGENTHUB_ALLOW_MULTIPLE = '1';
env.WEBVIEW2_USER_DATA_FOLDER = ROOT + '/webview';
env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${CDP_PORT}`;
const child = execFileSync('powershell', ['-NoProfile', '-Command', `Start-Process -FilePath '${EXE}' -PassThru | Select-Object -ExpandProperty Id`], { env, encoding: 'utf8' }).trim();
console.log('instance pid', child);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(4000);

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
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result?.value;
};

for (const act of ACTIONS) {
  const r = await ev(act);
  console.log('action →', JSON.stringify(r));
  await sleep(700);
}
await sleep(500);
const shot = await send('Page.captureScreenshot', { format: 'png' });
const out = path.join(__dirname, OUT);
fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
console.log('saved', out, fs.statSync(out).size, 'bytes');
ws.close();
