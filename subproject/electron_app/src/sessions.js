'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const ptyProcess = require('node-pty');

const { buildCommand, envFromProvider, modelSwitchCommand, writeEnvSettings, buildHooks } = require('./commands');
const store = require('./store');
const history = require('./history');

const MAX_OUTPUT = 64 * 1024;

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function publicView(s) {
  const supplier = store.getSupplier(s.supplierId) || store.getActiveSupplier();
  const usesModel = s.tool === 'claude' || s.tool === 'codex';
  const model = s.model || (usesModel && supplier && supplier.models && supplier.models[0] && supplier.models[0].name) || '';
  return {
    id: s.id,
    name: s.name,
    cwd: s.cwd,
    tool: s.tool,
    model,
    startModel: s.startModel || '',
    modelColor: store.modelColor(model),
    effort: s.effort || '',
    status: s.status,
    pid: s.pid || null,
    startedAt: s.startedAt,
    lastActivityAt: s.lastActivityAt,
    cliSessionId: s.cliSessionId || '',
    resumeId: s.resumeId || '',
    supplierId: s.supplierId || '',
    supplierName: supplier ? supplier.name : '',
    push: store.pushEnabledFor(s.id),
    note: store.getNote(s.id, s.cwd),
    outputSize: (s.output || '').length,
    restored: !!s.restored,
    exitCode: s.exitCode,
    modelSwitchLog: s.modelSwitchLog || [],
  };
}

class SessionManager {
  /** @param {(evt:any)=>void} onEvent */
  constructor(onEvent, opts = {}) {
    this.map = new Map();
    this.onEvent = onEvent;
    this.saveFile = opts.saveFile || '';
    this._saveTimer = null;
    this.loadSaved();
  }

  /* ---------------- 持久化：重启后还能看到上次的会话与输出 ---------------- */

  loadSaved() {
    if (!this.saveFile) return;
    let list = [];
    try {
      const raw = require('node:fs').readFileSync(this.saveFile, 'utf8');
      list = JSON.parse(raw);
    } catch { return; }
    if (!Array.isArray(list)) return;
    for (const x of list) {
      if (!x || !x.id) continue;
      this.map.set(x.id, {
        ...x,
        status: 'exited',        // 恢复的会话不自动起进程
        restored: true,
        gen: 0,
        pty: null,
        pid: null,
        output: String(x.output || ''),
      });
    }
    if (this.map.size) console.log(`[agenthub] 已恢复 ${this.map.size} 个历史会话`);
  }

  saveNow() {
    if (!this.saveFile) return;
    const list = [];
    for (const s of this.map.values()) {
      list.push({
        id: s.id, name: s.name, cwd: s.cwd, tool: s.tool,
        model: s.model || '', effort: s.effort || '',
        supplierId: s.supplierId || '', cliSessionId: s.cliSessionId || '',
        resumeId: s.resumeId || '', startModel: s.startModel || '',
        startedAt: s.startedAt, lastActivityAt: s.lastActivityAt,
        status: s.status === 'running' ? 'exited' : s.status,
        exitCode: s.exitCode ?? null,
        modelSwitchLog: (s.modelSwitchLog || []).slice(-20),
        output: String(s.output || '').slice(-SAVED_OUTPUT),
      });
    }
    try {
      require('node:fs').writeFileSync(this.saveFile, JSON.stringify(list), 'utf8');
    } catch (err) {
      console.error('[agenthub] 保存会话失败', err);
    }
  }

  scheduleSave() {
    if (!this.saveFile) return;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow(), 800);
  }

  /** 某个会话的历史输出（恢复终端内容用） */
  snapshot(id) {
    const s = this.map.get(id);
    return s ? String(s.output || '') : '';
  }

  list() {
    return [...this.map.values()].map(publicView);
  }

  get(id) {
    return this.map.get(id);
  }

  start(payload) {
    const {
      cwd, tool = 'claude', model = '', effort = '', skipPermissions = true,
      name, cliSessionId, resumeId, cols = 100, rows = 30,
    } = payload || {};
    const supplierId = payload.supplierId || payload.providerId || '';
    const supplier = store.getSupplier(supplierId) || store.getActiveSupplier();

    // 提前定下会话 ID：之后换供应商重启时用 --resume 接回同一条对话
    let cliId = cliSessionId || '';

    // 没有上文时 --resume 会报「No conversation found」，这时直接从零开始
    let effectiveResume = resumeId || '';
    if (effectiveResume && !history.hasConversation(effectiveResume, cwd)) effectiveResume = '';

    // 恢复的会话，它的 ID 就是被恢复的那个
    if (!cliId && effectiveResume) cliId = effectiveResume;
    if (!cliId && !effectiveResume && tool === 'claude') cliId = crypto.randomUUID();

    if (!cwd || !fsExists(cwd)) {
      throw new Error(`目录不存在：${cwd}`);
    }

    const session = {
      id: uid('s'),
      name: name || path.basename(cwd) || cwd,
      cwd,
      tool,
      model,
      startModel: model,
      effort,
      skipPermissions,
      cliSessionId: cliId,
      resumeId: effectiveResume,
      supplierId: supplier ? supplier.id : '',
      supplier,
      status: 'running',
      pid: null,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      exitCode: null,
      pty: null,
      output: '',
    };

    // 会话级 env 写成 settings 文件用 --settings 传（优先级高于全局 settings.json）
    const providerEnv = envFromProvider(supplier, session.model);
    const mobileCfg = store.getSettings().mobile || {};
    const hookPort = mobileCfg.enabled ? mobileCfg.port : 0;
    session.settingsPath = tool === 'claude'
      ? writeEnvSettings(providerEnv, { hooks: buildHooks(hookPort) })
      : '';

    const spec = buildCommand(session);

    const env = {
      ...process.env,
      ...providerEnv,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      // 让 CLI 知道这是个交互式终端
      AGENTHUB: '1',
    };
    if (model && tool === 'claude') env.ANTHROPIC_MODEL = model;

    // 记一笔注入的供应商配置（token 打码），方便排查「模型没生效」这类问题
    const envLog = {};
    for (const k of Object.keys(env)) {
      if (!k.startsWith('ANTHROPIC_') && k !== 'CLAUDE_CODE_MAX_CONTEXT_TOKENS') continue;
      envLog[k] = k.includes('TOKEN') ? `${String(env[k]).slice(0, 6)}…` : env[k];
    }
    console.log(`[agenthub] session ${session.name} (${tool}) env:`, JSON.stringify(envLog));
    console.log(`[agenthub] pty size: ${cols}x${rows}`);
    console.log(`[agenthub] cmd: ${spec.cmdline || spec.args.join(' ')}`);

    const pty = ptyProcess.spawn(spec.file, spec.cmdline || spec.args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env,
      useConpty: true,
    });

    session.pty = pty;
    session.pid = pty.pid;
    store.seedNoteFromCwd(session.id, session.cwd);
    this.map.set(session.id, session);

    // 代次号：进程被换掉后，旧 pty 的回调必须失效，
    // 否则旧进程的 exit 事件会把会话又写回列表（删除后复活 / 换模型后显示已退出）
    session.gen = (session.gen || 0) + 1;
    const gen = session.gen;

    pty.onData((data) => {
      if (session.gen !== gen) return;
      session.lastActivityAt = Date.now();
      session.output = appendOutput(session.output, data);
      this.onEvent({ type: 'data', id: session.id, data });
    });

    pty.onExit(({ exitCode, signal }) => {
      if (session.gen !== gen) return;
      console.log(`[agenthub] session exited: ${session.id} code=${exitCode} signal=${signal}`);
      session.status = 'exited';
      session.exitCode = exitCode;
      session.lastActivityAt = Date.now();
      this.onEvent({ type: 'exit', id: session.id, exitCode, signal });
      this.onEvent({ type: 'update', session: publicView(session) });
      this.scheduleSave();
    });

    this.onEvent({ type: 'update', session: publicView(session) });
    this.scheduleSave();
    return publicView(session);
  }

  /**
   * 这个会话能不能用 --resume 接回去？
   * 没有上文时 Claude Code 会直接报「No conversation found with session ID」，
   * 所以要先查一下 transcript 里到底有没有对话内容。
   */
  _resumable(s) {
    if (!s) return false;
    if (s.tool !== 'claude' && s.tool !== 'codex') return false;
    return history.hasConversation(s.cliSessionId, s.cwd);
  }

  /**
   * 同一个会话里切换模型。
   *  - 只换模型：往终端里敲 CLI 自带的切换命令（claude `/model xxx`），不打断当前对话
   *  - 换供应商：环境变量在进程启动时就定死了，只能原地重启，尽量用会话 ID 续上
   */
  setModel(id, { supplierId, model }) {
    const s = this.map.get(id);
    if (!s) return null;

    const nextSupplier = (supplierId && store.getSupplier(supplierId)) || s.supplier;
    const nextModel = model || s.model;

    if (nextSupplier && s.supplierId && nextSupplier.id !== s.supplierId) {
      this._respawn(s, nextSupplier, nextModel);
      return publicView(s);
    }

    const from = s.model;
    s.model = nextModel;
    if (!s.startModel) s.startModel = from;
    if (nextSupplier) s.supplierId = nextSupplier.id;
    if (s.status === 'running') {
      const cmd = modelSwitchCommand(s.tool, nextModel);
      if (cmd) {
        try { s.pty.write(cmd); } catch { /* ignore */ }
      }
    }
    s.modelSwitchLog = [...(s.modelSwitchLog || []), { from, model: nextModel, at: Date.now() }];
    this.onEvent({ type: 'update', session: publicView(s) });
    this.scheduleSave();
    return publicView(s);
  }

  /**
   * 原地恢复一个已退出的会话。
   *
   * 和「再开一个会话」是两回事：
   *   - 会话 ID 不变（备注、对话记录、列表位置都还在）
   *   - 之前的终端输出留着（能看到上一次干到哪了）
   *   - 进程用 --resume 接回上次的对话（Claude Code 接着上文的上下文继续）
   * 所以「点开旧会话」= 接着干，而不是重开一个。
   */
  resume(id, opts = {}) {
    const s = this.map.get(id);
    if (!s) return null;
    if (s.status === 'running') return publicView(s);
    if (!fsExists(s.cwd)) throw new Error(`目录不存在：${s.cwd}`);

    // 恢复出来的会话没有 supplier 对象（只存了 id），要用 id 找回原来那家
    const supplier = (opts.supplierId && store.getSupplier(opts.supplierId))
      || (s.supplierId && store.getSupplier(s.supplierId))
      || s.supplier
      || store.getActiveSupplier();
    const model = opts.model || s.model;
    this._respawn(s, supplier, model);
    return publicView(s);
  }

  /** 原地重启（用于切换供应商）：有上文才 --resume，没有就同 ID 重新开始 */
  _respawn(s, supplier, model) {
    const canResume = this._resumable(s);
    const resumeId = canResume ? (s.cliSessionId || s.resumeId || '') : '';
    // 没有上文、但 transcript 文件已经在（Claude Code 会报
    // 「Session ID ... is already in use」）→ 换一个全新的 ID 从零开始
    const staleId = !canResume && history.sessionExists(s.cliSessionId, s.cwd);
    const nextCliId = staleId ? crypto.randomUUID() : (s.cliSessionId || s.resumeId || '');
    const cols = s.cols || 100;
    const rows = s.rows || 30;

    // 换进程：代次号 +1，让旧 pty 的 exit/data 回调全部失效
    s.gen = (s.gen || 0) + 1;
    const gen = s.gen;
    try { s.pty.kill(); } catch { /* ignore */ }

    const fresh = {
      ...s,
      supplier,
      supplierId: supplier.id,
      model,
      resumeId,
      // 没有上文时仍然沿用同一个会话 ID（只是从零开始，不会报错）；
      // 但如果那个 ID 的 transcript 已经存在，就得换新的，否则 Claude Code 拒绝启动
      cliSessionId: nextCliId,
      status: 'running',
      exitCode: null,
    };

    const providerEnv = envFromProvider(supplier, model);
    const mobileCfg = store.getSettings().mobile || {};
    fresh.settingsPath = s.tool === 'claude'
      ? writeEnvSettings(providerEnv, { hooks: buildHooks(mobileCfg.enabled ? mobileCfg.port : 0) })
      : '';

    const spec = buildCommand(fresh);
    const env = {
      ...process.env,
      ...providerEnv,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      AGENTHUB: '1',
    };

    const pty = ptyProcess.spawn(spec.file, spec.cmdline || spec.args, {
      name: 'xterm-256color', cols, rows, cwd: s.cwd, env, useConpty: true,
    });

    // 原地替换：会话 id 不变，前端终端仍接同一路数据
    Object.assign(s, fresh, { pty, pid: pty.pid, startedAt: fresh.startedAt });

    pty.onData((data) => {
      if (s.gen !== gen) return;
      s.lastActivityAt = Date.now();
      s.output = appendOutput(s.output, data);
      this.onEvent({ type: 'data', id: s.id, data });
    });
    pty.onExit(({ exitCode, signal }) => {
      if (s.gen !== gen) return;
      s.status = 'exited';
      s.exitCode = exitCode;
      s.lastActivityAt = Date.now();
      this.onEvent({ type: 'exit', id: s.id, exitCode, signal });
      this.onEvent({ type: 'update', session: publicView(s) });
    });

    s.modelSwitchLog = [...(s.modelSwitchLog || []), {
      from: s.model, model, at: Date.now(), restarted: true, resumed: canResume,
    }];
    this.onEvent({ type: 'update', session: publicView(s) });
    this.scheduleSave();
  }

  stop(id) {
    const s = this.map.get(id);
    if (!s) return false;
    try { s.pty.kill(); } catch { /* 已退出 */ }
    s.status = 'exited';
    this.onEvent({ type: 'update', session: publicView(s) });
    return true;
  }

  write(id, data) {
    const s = this.map.get(id);
    if (!s) return false;
    try { s.pty.write(data); return true; } catch { return false; }
  }

  resize(id, cols, rows) {
    const s = this.map.get(id);
    if (!s) return false;
    s.cols = cols;
    s.rows = rows;
    try { s.pty.resize(cols, rows); return true; } catch { return false; }
  }

  /** 最近 n 行输出（给手机控制台用） */
  tail(id, n = 100) {
    const s = this.map.get(id);
    if (!s) return '';
    const lines = String(s.output || '').split(/\r?\n/);
    return lines.slice(-n).join('\n');
  }

  /** 备注改了之后把最新的会话信息推给界面 */
  notifyNote(id) {
    const s = this.map.get(id);
    if (s) this.onEvent({ type: 'update', session: publicView(s) });
  }

  /** 删除会话：结束进程并从列表里移除（备注按目录保留，不会丢） */
  remove(id) {
    const s = this.map.get(id);
    if (!s) return false;
    // 代次号 +1：旧 pty 退出时的回调不再把会话写回来
    s.gen = (s.gen || 0) + 1;
    s.removed = true;
    try { s.pty.kill(); } catch { /* 已退出 */ }
    this.map.delete(id);
    this.onEvent({ type: 'removed', id });
    this.scheduleSave();
    return true;
  }

  killAll() {
    for (const s of this.map.values()) {
      try { s.pty.kill(); } catch { /* ignore */ }
    }
  }
}

const SAVED_OUTPUT = 16 * 1024;

/** 追加输出：只在超过 2 倍上限时才裁剪，避免每个 chunk 都切一次大字符串 */
function appendOutput(cur, data) {
  const next = (cur || '') + data;
  return next.length > MAX_OUTPUT * 2 ? next.slice(-MAX_OUTPUT) : next;
}

function fsExists(p) {
  try { require('node:fs').accessSync(p); return true; } catch { return false; }
}

module.exports = { SessionManager, publicView };
