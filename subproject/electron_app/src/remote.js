'use strict';

/**
 * 手机联动：内置 HTTP 服务 + 手机控制台 + 命令入口。
 *
 *   GET  /                  手机控制台（响应式网页）
 *   GET  /api/sessions      会话列表
 *   GET  /api/sessions/:id  会话详情（含最近的输出）
 *   POST /api/sessions/:id/input   {text, enter}  往终端写输入
 *   POST /api/sessions/start       {cwd, tool, supplierId, model}
 *   POST /api/sessions/:id/stop
 *   POST /api/command      {cmd}   执行命令（状态/继续/选N/停止/新建…）
 *   POST /api/hook         Claude Code 的 hook 事件（Stop / Notification / PermissionRequest）
 *   GET  /api/events       SSE：会话与输出的实时流
 *
 * 入站命令来源：
 *   - 手机控制台直接输入
 *   - ntfy topic 轮询（手机 ntfy App 发消息到 topic）
 */

const http = require('node:http');
const { URL } = require('node:url');
const notify = require('./notify');

const MAX_OUTPUT = 64 * 1024;

/** 去掉 ANSI 转义序列，手机上看着干净点 */
function stripAnsi(text) {
  return String(text || '')
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r/g, '');
}

class RemoteServer {
  /**
   * @param {{port:number, host:string, manager:any, notify:Object, store:any}} opts
   */
  constructor(opts) {
    this.opts = opts;
    this.port = opts.port || 8777;
    this.host = opts.host || '127.0.0.1';
    this.manager = opts.manager;
    this.store = opts.store;
    this.server = null;
    this.clients = new Set();       // SSE 连接
    this.lastCommand = '';
    this.ntfyCursor = null;        // ntfy 轮询水位
    this.ntfyTimer = null;
  }

  start() {
    this.server = http.createServer((req, res) => {
      this._handle(req, res).catch((err) => {
        try {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: String(err && err.message || err) }));
        } catch { /* ignore */ }
      });
    });
    this.server.listen(this.port, this.host, () => {
      console.log(`[agenthub] 手机联动服务已启动: http://${this.host}:${this.port}`);
    });
    this.startNtfyPolling();
  }

  stop() {
    if (this.ntfyTimer) clearInterval(this.ntfyTimer);
    for (const c of this.clients) { try { c.res.end(); } catch { /* ignore */ } }
    this.clients.clear();
    if (this.server) { try { this.server.close(); } catch { /* ignore */ } }
  }

  /* ---------------------------------------------------------------- */
  /* 路由                                                              */
  /* ---------------------------------------------------------------- */

  async _handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname;
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    // 手机控制台
    if (path === '/' || path === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...cors });
      res.end(PANEL_HTML);
      return;
    }

    if (path === '/api/sessions' && req.method === 'GET') {
      return this._json(res, { ok: true, sessions: this._sessions() }, cors);
    }

    let m = path.match(/^\/api\/sessions\/([^/]+)\/input$/);
    if (m && req.method === 'POST') {
      const body = await readJson(req);
      const ok = this.manager.write(m[1], String(body.text || '') + (body.enter === false ? '' : '\r'));
      return this._json(res, { ok, error: ok ? '' : '会话不在了' }, cors);
    }

    m = path.match(/^\/api\/sessions\/([^/]+)\/stop$/);
    if (m && req.method === 'POST') {
      return this._json(res, { ok: this.manager.stop(m[1]) }, cors);
    }

    m = path.match(/^\/api\/sessions\/([^/]+)$/);
    if (m && req.method === 'GET') {
      const s = this.manager.get(m[1]);
      if (!s) return this._json(res, { ok: false, error: '会话不存在' }, cors);
      return this._json(res, {
        ok: true,
        session: this._summary(s),
        output: stripAnsi(this.manager.tail(m[1], 200)),
      }, cors);
    }

    if (path === '/api/sessions/start' && req.method === 'POST') {
      const body = await readJson(req);
      try {
        const session = this.manager.start({
          cwd: body.cwd,
          tool: body.tool || 'claude',
          supplierId: body.supplierId || '',
          model: body.model || '',
          name: body.name,
        });
        return this._json(res, { ok: true, session: this._summary(session) }, cors);
      } catch (err) {
        return this._json(res, { ok: false, error: String(err && err.message || err) }, cors);
      }
    }

    if (path === '/api/command' && req.method === 'POST') {
      const body = await readJson(req);
      const result = await this.runCommand(String(body.cmd || ''));
      return this._json(res, { ok: true, ...result }, cors);
    }

    if (path === '/api/hook' && req.method === 'POST') {
      const body = await readJson(req);
      const res2 = await this.handleHook(body);
      return this._json(res, { ok: true, ...res2 }, cors);
    }

    if (path === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        ...cors,
      });
      res.write(': connected\n\n');
      const client = { res };
      this.clients.add(client);
      const keep = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { /* ignore */ }
      }, 25000);
      req.on('close', () => {
        clearInterval(keep);
        this.clients.delete(client);
      });
      return undefined;
    }

    return this._json(res, { ok: false, error: '没有这个接口' }, cors);
  }

  _json(res, obj, cors) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...(cors || {}) });
    res.end(JSON.stringify(obj));
  }

  /* ---------------------------------------------------------------- */
  /* 会话                                                              */
  /* ---------------------------------------------------------------- */

  _sessions() {
    return this.manager.list().map((s) => this._summary(s));
  }

  _summary(s) {
    return {
      id: s.id,
      name: s.name,
      cwd: s.cwd,
      tool: s.tool,
      model: s.model,
      supplier: s.supplierName,
      status: s.status,
      startedAt: s.startedAt,
      lastActivityAt: s.lastActivityAt,
      note: s.note,
      pid: s.pid,
    };
  }

  /* ---------------------------------------------------------------- */
  /* 事件推送                                                          */
  /* ---------------------------------------------------------------- */

  /** 有新输出 / 状态变化时，通知所有 SSE 客户端 */
  broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of this.clients) {
      try { c.res.write(payload); } catch { this.clients.delete(c); }
    }
  }

  /** 推送到手机 */
  async pushToPhone(msg) {
    const cfg = (this.store.getSettings().mobile) || {};
    if (!cfg.enabled) return { ok: false, error: '手机联动没开' };
    // 带上手机访问地址，点通知直接进控制台
    const url = cfg.publicUrl || `http://${cfg.host || '127.0.0.1'}:${cfg.port || 8777}/`;
    return notify.push(cfg, { url, ...msg });
  }

  /* ---------------------------------------------------------------- */
  /* Claude Code hook 事件                                              */
  /* ---------------------------------------------------------------- */

  async handleHook(body) {
    const sessionId = body.session_id || '';
    const kind = body.hook_event_name || body.hook_event || '';
    const s = this.manager.list().find((x) => x.cliSessionId === sessionId)
      || this.manager.list().find((x) => x.id === sessionId);
    const where = s ? `${s.name} · ${s.model || s.tool}` : sessionId || '未知会话';

    let title = 'AgentHub';
    let text = '';
    let level = 'active';
    let push = false;          // 这一条要不要推手机

    if (kind === 'Stop') {
      title = '对话完成';
      text = (body.last_assistant_message || '').slice(0, 800) || `${where} 已结束本轮`;
      // 对话级才推；任务级留给「进程退出」那条
      push = this.granularity() === 'turn';
    } else if (kind === 'PermissionRequest') {
      title = '需要你确认';
      text = `${where}\n${(body.tool_name || '工具')} 需要批准\n回复数字或 y/n 即可`;
      level = 'timeSensitive';
      push = true;            // 阻塞着等你的事，两种粒度都要推
    } else if (kind === 'Notification') {
      title = '需要你看看';
      text = `${where}\n${body.message || '终端在等你输入'}`;
      push = true;
    } else {
      title = 'AgentHub';
      text = JSON.stringify(body).slice(0, 400);
    }

    // 这个会话开了推送吗？（默认都不推）
    const allow = s ? this.pushAllowed(s.id) : false;
    if (!allow) push = false;

    console.log(`[agenthub] hook: ${kind} -> ${title}（粒度:${this.granularity()} 推送:${push ? '是' : '否'}）`);
    this.broadcast('hook', { kind, sessionId, title, text, at: Date.now(), pushed: push });
    if (push) {
      const res = await this.pushToPhone({ title, body: text, level, tags: 'robot', group: 'AgentHub' });
      if (this.opts.onPushResult) this.opts.onPushResult({ what: title, res });
    }
    return { kind, sessionId, title, pushed: push };
  }

  /** 推送粒度：task（任务级）/ turn（对话级） */
  granularity() {
    const m = (this.store.getSettings().mobile) || {};
    return m.granularity === 'turn' ? 'turn' : 'task';
  }

  /** 这个会话是否开了推送 */
  pushAllowed(sessionId) {
    const m = (this.store.getSettings().mobile) || {};
    if (!m.enabled) return false;
    if (m.allSessions) return true;
    return !!(m.sessionPush && m.sessionPush[sessionId]);
  }

  /* ---------------------------------------------------------------- */
  /* 命令                                                              */
  /* ---------------------------------------------------------------- */

  /**
   * 执行一条命令。
   *   状态 / ls        → 汇报会话情况
   *   继续 / 任意文本   → 作为输入发给当前会话
   *   选 N / N         → 回答选项
   *   停止             → 结束会话
   *   新建 <目录>      → 起新会话
   */
  async runCommand(raw) {
    const cmd = String(raw || '').trim();
    this.lastCommand = cmd;
    if (!cmd) return { reply: '（空命令）' };

    const sessions = this.manager.list();
    const running = sessions.filter((s) => s.status === 'running');
    const target = running[running.length - 1] || sessions[sessions.length - 1];

    const reply = async (text) => {
      await this.pushToPhone({ title: 'AgentHub 回复', body: text, group: 'AgentHub' });
      this.broadcast('reply', { text, at: Date.now() });
      return { reply: text };
    };

    // 状态
    if (/^(状态|status|ls|列表)$/i.test(cmd)) {
      const lines = sessions.map((s) => {
        const tail = this.manager.tail(s.id, 3).replace(/\s+/g, ' ').slice(-120);
        return `· ${s.name} [${s.status}] ${s.model || s.tool} @ ${s.cwd}\n  ${tail}`;
      });
      return reply(lines.join('\n\n') || '（还没有会话）');
    }

    // 停止
    if (/^(停止|stop|kill)$/i.test(cmd)) {
      if (!target) return reply('（没有会话）');
      this.manager.stop(target.id);
      return reply(`已停止：${target.name}`);
    }

    // 新建
    let mm = cmd.match(/^新建\s+(.+)$/);
    if (mm) {
      const cwd = mm[1].trim();
      try {
        const s = this.manager.start({ cwd, tool: 'claude' });
        return reply(`已新建会话：${s.name} @ ${cwd}`);
      } catch (err) {
        return reply(`新建失败：${err.message || err}`);
      }
    }

    // 选 N / 数字
    mm = cmd.match(/^(?:选|选择|answer)\s*([\d.]+)$/i) || cmd.match(/^(\d+)$/);
    if (mm) {
      if (!target) return reply('（没有会话）');
      this.manager.write(target.id, `${mm[1]}\r`);
      return reply(`已回复 ${mm[1]} 给 ${target.name}`);
    }

    // 同意 / 拒绝 / 中断
    if (/^(y|yes|同意|批准|ok)$/i.test(cmd)) {
      if (!target) return reply('（没有会话）');
      this.manager.write(target.id, 'y\r');
      return reply(`已同意：${target.name}`);
    }
    if (/^(n|no|拒绝|否)$/i.test(cmd)) {
      if (!target) return reply('（没有会话）');
      this.manager.write(target.id, 'n\r');
      return reply(`已拒绝：${target.name}`);
    }
    if (/^(esc|中断|ctrl\+c)$/i.test(cmd)) {
      if (!target) return reply('（没有会话）');
      this.manager.write(target.id, '\x03');
      return reply(`已中断：${target.name}`);
    }

    // 继续 / 其它 → 当成输入
    if (!target) return reply('（没有会话）');
    const text = /^(继续|continue|go|继续吧)$/i.test(cmd) ? '继续' : cmd;
    this.manager.write(target.id, `${text}\r`);
    return reply(`已发给 ${target.name}：${text}`);
  }

  /* ---------------------------------------------------------------- */
  /* ntfy 入站轮询                                                     */
  /* ---------------------------------------------------------------- */

  startNtfyPolling() {
    const cfg = (this.store.getSettings().mobile) || {};
    if (!cfg.enabled || cfg.channel !== 'ntfy' || !cfg.topic) return;
    const base = String(cfg.server || 'https://ntfy.sh').replace(/\/+$/, '');
    const url = `${base}/${cfg.topic}/json?poll=1&since=10m`;

    const tick = async () => {
      try {
        const res = await fetch(url, {
          headers: cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {},
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) return;
        const text = await res.text();
        for (const line of text.split('\n')) {
          if (!line.startsWith('{')) continue;
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }
          if (ev.event !== 'message') continue;
          if (ev.id && this.ntfyCursor && ev.id <= this.ntfyCursor) continue;
          if (ev.id) this.ntfyCursor = ev.id;
          const msg = String(ev.message || '').trim();
          if (!msg) continue;
          console.log(`[agenthub] 收到手机命令: ${msg}`);
          await this.runCommand(msg);
        }
      } catch { /* 轮询失败静默 */ }
    };

    this.ntfyTimer = setInterval(tick, 12000);
    setTimeout(tick, 4000);
  }
}

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

/* ------------------------------------------------------------------ */
/* 手机控制台页面                                                       */
/* ------------------------------------------------------------------ */

const PANEL_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>AgentHub</title>
<style>
:root{--bg:#0a0c11;--panel:#141821;--line:#232936;--fg:#e8ebf2;--dim:#8b93a7;--acc:#4f8cff;--ok:#3fb950;--warn:#e3b341;--err:#f85149}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
header{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid var(--line);position:sticky;top:0;background:var(--bg);z-index:2}
header b{font-size:15px}
header .dot{width:8px;height:8px;border-radius:50%;background:var(--ok)}
header .sp{flex:1}
button{font:inherit;color:var(--fg);background:#1b2130;border:1px solid var(--line);border-radius:8px;padding:7px 12px;cursor:pointer}
button:active{transform:translateY(1px)}
button.p{background:var(--acc);border-color:transparent;color:#fff}
main{padding:12px 14px 96px;max-width:760px;margin:0 auto}
.card{border:1px solid var(--line);border-radius:12px;background:var(--panel);padding:12px 13px;margin-bottom:10px}
.card.on{border-color:rgba(79,140,255,.55)}
.card h3{margin:0 0 4px;font-size:14px;display:flex;align-items:center;gap:7px}
.card .meta{color:var(--dim);font-size:11.5px;font-family:ui-monospace,Menlo,Consolas,monospace;word-break:break-all}
.tag{font-size:10.5px;padding:1px 6px;border-radius:5px;background:#212939;color:var(--dim)}
.tag.run{background:rgba(63,185,80,.16);color:#7ee787}
.out{margin-top:10px;background:#0d1016;border:1px solid var(--line);border-radius:9px;padding:9px 10px;
  font:11.5px/1.55 ui-monospace,Menlo,Consolas,monospace;color:#c9d1e0;white-space:pre-wrap;word-break:break-word;
  max-height:46vh;overflow:auto}
.bar{position:fixed;left:0;right:0;bottom:0;display:flex;gap:7px;padding:9px 12px calc(9px + env(safe-area-inset-bottom));
  background:rgba(10,12,17,.94);border-top:1px solid var(--line);backdrop-filter:blur(8px)}
.bar input{flex:1;min-width:0;height:38px;padding:0 12px;border-radius:9px;border:1px solid var(--line);
  background:#151a24;color:var(--fg);font:inherit;outline:none}
.bar input:focus{border-color:rgba(79,140,255,.6)}
.hint{color:var(--dim);font-size:12px;text-align:center;padding:18px}
.quick{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
.quick button{padding:5px 10px;font-size:12px;background:#181e2a}
</style>
</head>
<body>
<header><span class="dot" id="live"></span><b>AgentHub</b><span class="sp"></span><button onclick="refresh()">刷新</button></header>
<main id="list"><div class="hint">加载中…</div></main>
<div class="bar">
  <input id="cmd" placeholder="发命令：状态 / 继续 / 选 2 / 停止 / 新建 D:\\xxx" autocomplete="off">
  <button class="p" onclick="send()">发送</button>
</div>
<script>
let cur = null, timer = null, es = null;
const $ = (s) => document.querySelector(s);

async function refresh() {
  const r = await fetch('/api/sessions').then(x => x.json());
  const list = r.sessions || [];
  if (!list.length) { $('#list').innerHTML = '<div class="hint">还没有会话</div>'; return; }
  $('#list').innerHTML = list.map(s => \`
    <div class="card \${cur === s.id ? 'on' : ''}" data-id="\${s.id}">
      <h3><span class="tag \${s.status === 'running' ? 'run' : ''}">\${s.status === 'running' ? '运行中' : '已退出'}</span>
        \${s.name}<span class="tag">\${s.supplier || s.tool}</span></h3>
      <div class="meta">\${s.model || ''} · \${s.cwd}</div>
      <div class="out" id="o-\${s.id}"></div>
      <div class="quick">
        <button onclick="sendTo('\${s.id}','1')">1</button>
        <button onclick="sendTo('\${s.id}','2')">2</button>
        <button onclick="sendTo('\${s.id}','3')">3</button>
        <button onclick="sendTo('\${s.id}','y')">同意</button>
        <button onclick="sendTo('\${s.id}','n')">拒绝</button>
        <button onclick="sendTo('\${s.id}','\\u0003')">中断</button>
        <button onclick="stop('\${s.id}')">停止</button>
      </div>
    </div>\`).join('');
  for (const s of list) await loadOut(s.id);
  if (list.length && !cur) cur = list[list.length - 1].id;
}

async function loadOut(id) {
  const el = document.getElementById('o-' + id);
  if (!el) return;
  const r = await fetch('/api/sessions/' + id).then(x => x.json());
  if (r.output) { el.textContent = r.output; el.scrollTop = el.scrollHeight; }
}

async function sendTo(id, text) {
  await fetch('/api/sessions/' + id + '/input', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text })
  });
  setTimeout(() => loadOut(id), 400);
}

async function stop(id) {
  await fetch('/api/sessions/' + id + '/stop', { method: 'POST' });
  setTimeout(refresh, 500);
}

async function send() {
  const el = $('#cmd');
  const t = el.value.trim();
  if (!t) return;
  el.value = '';
  await fetch('/api/command', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cmd: t })
  });
  setTimeout(refresh, 600);
}

function connect() {
  if (es) es.close();
  es = new EventSource('/api/events');
  es.addEventListener('hook', (e) => {
    const d = JSON.parse(e.data);
    refresh();
  });
  es.onopen = () => { $('#live').style.background = 'var(--ok)'; };
  es.onerror = () => { $('#live').style.background = 'var(--err)'; };
}

refresh(); connect();
setInterval(refresh, 8000);
</script>
</body>
</html>`;

module.exports = { RemoteServer, PANEL_HTML };
