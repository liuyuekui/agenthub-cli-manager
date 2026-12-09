'use strict';

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const store = require('./store');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * 可启动的命令行工具。build() 返回 { file, args }，交给 node-pty 拉起。
 */
const TOOLS = {
  claude: {
    id: 'claude',
    label: 'Claude Code',
    bin: 'claude',
    accent: '#d97757',
    build({ model, effort, skipPermissions, cliSessionId, resumeId, extraArgs, baseArgs, settingsPath }) {
      const args = [];
      if (resumeId) args.push('--resume', resumeId);
      else if (cliSessionId) args.push('--session-id', cliSessionId);
      // 会话级 env 走 --settings（优先级最高）
      if (settingsPath) args.push('--settings', settingsPath);
      if (baseArgs && baseArgs.length) {
        // 用「智能体参数」表里配置的启动参数
        args.push(...baseArgs);
      } else if (skipPermissions) {
        args.push('--dangerously-skip-permissions');
      }
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      if (extraArgs && extraArgs.length) args.push(...extraArgs);
      return { file: 'claude', args };
    },
  },

  codex: {
    id: 'codex',
    label: 'Codex',
    bin: 'codex',
    accent: '#8ab4f8',
    build({ model, effort, skipPermissions, resumeId, extraArgs, baseArgs }) {
      const args = [];
      if (resumeId) {
        args.push('resume', resumeId);
      } else if (baseArgs && baseArgs.length) {
        // 用「智能体参数」表里配置的启动参数
        args.push(...baseArgs);
      } else {
        // 注意：--dangerously-bypass-approvals-and-sandbox 和 -a never 互斥，
        // codex 会直接报 "the argument ... cannot be used with --ask-for-approval"
        args.push('-a', 'never', '-s', 'danger-full-access');
        args.push('--dangerously-bypass-hook-trust');
      }
      if (model) args.push('-m', model);
      if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
      if (extraArgs && extraArgs.length) args.push(...extraArgs);
      return { file: 'codex', args };
    },
  },

  cmd: {
    id: 'cmd',
    label: '命令窗口',
    bin: 'cmd.exe',
    accent: '#8b93a7',
    build({ extraArgs }) {
      return { file: 'cmd.exe', args: ['/k', ...(extraArgs || [])] };
    },
  },
};

/** 某家供应商针对某个工具的公司配置（baseUrl / 默认模型 / 附加参数） */
function companyConfigFor(supplier, tool) {
  if (!supplier) return null;
  const list = supplier.companyConfigs || [];
  const aliases = {
    claude: ['claude-code', 'claude'],
    codex: ['codex'],
    zcode: ['zcode'],
  }[tool] || [tool];
  return list.find((c) => aliases.includes(String(c.tool || '').toLowerCase())) || null;
}

/** 把供应商的附加参数（如 --effort max / -c model_reasoning_effort="high"）拆成 argv */
function splitArgs(s) {
  if (!s) return [];
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function buildCommand(session) {
  const tool = TOOLS[session.tool] || TOOLS.cmd;
  const supplier = session.supplier || null;
  const cfg = companyConfigFor(supplier, session.tool);
  const supplierArgs = splitArgs(cfg && cfg.args);
  const supplierModel = (cfg && cfg.model) || session.model || (supplier && supplier.model) || '';

  let extraArgs = [...supplierArgs];
  if (supplier && session.tool === 'codex' && cfg && cfg.baseUrl) {
    // 用 -c 注入一套 model_providers，不动用户自己的 ~/.codex/config.toml
    const pid = supplier.codexId || 'agenthub';
    extraArgs = [
      '-c', `model_providers.${pid}.name="${pid}"`,
      '-c', `model_providers.${pid}.base_url="${cfg.baseUrl}"`,
      '-c', `model_providers.${pid}.wire_api="responses"`,
      ...(supplier.token ? ['-c', `model_providers.${pid}.experimental_bearer_token="${supplier.token}"`] : []),
      '-c', `model_provider="${pid}"`,
      ...extraArgs,
    ];
  }

  if (session.mcpExtraArgs && session.mcpExtraArgs.length) {
    extraArgs = [...extraArgs, ...session.mcpExtraArgs];
  }

  const built = tool.build({
    model: supplierModel,
    effort: session.effort,
    skipPermissions: session.skipPermissions !== false,
    cliSessionId: session.cliSessionId,
    resumeId: session.resumeId,
    extraArgs,
    baseArgs: agentBaseArgs(session.tool),
    settingsPath: session.settingsPath || '',
  });
  return launchSpec(session.tool, built.args);
}

/**
 * 「智能体参数」表里配的启动命令（claude --dangerously-skip-permissions /
 * codex -a never -s danger-full-access --dangerously-bypass-hook-trust），
 * 去掉程序名本身，剩下的作为基础参数。
 */
function agentBaseArgs(tool) {
  const agent = (store.listAgents() || []).find((a) => a.tool === tool);
  if (!agent || !agent.command) return [];
  const parts = splitArgs(agent.command);
  if (!parts.length) return [];
  parts.shift();                       // 去掉程序名
  return parts;
}

/**
 * 运行中切换模型：往伪终端里敲 CLI 自带的切换命令。
 * （claude 认 `/model <名>`；codex 认 `/model`）
 */
function modelSwitchCommand(tool, model) {
  if (!model) return null;
  if (tool === 'claude') return `/model ${model}\r`;
  if (tool === 'codex') return `/model ${model}\r`;
  return null;
}

/**
 * npm 全局安装的 CLI（claude / codex）其实是 .cmd 垫片，
 * CreateProcess 不能直接执行 .cmd，必须借道 cmd.exe。
 * 这里返回两种形式：
 *   args    —— argv 数组（给 wt.exe 这类按参数启动的程序）
 *   cmdline —— 预转义的整行命令（给 node-pty，Windows 专用）
 */
function launchSpec(toolId, args) {
  const full = RESOLVED.get(toolId);
  const isShim = !!full && /\.(cmd|bat)$/i.test(full);
  if (!isShim) {
    return { file: full || 'cmd.exe', args, cmdline: null };
  }
  const payload = [`"${full}"`, ...args.map(quoteArg)].join(' ').trim();
  return { file: 'cmd.exe', args: ['/d', '/c', payload], cmdline: `/d /c "${payload}"` };
}

function quoteArg(a) {
  const s = String(a);
  return /\s/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
}

/** 在 PATH 上找可执行文件（Windows 上优先挑真正能跑的那个） */
function which(bin) {
  return new Promise((resolve) => {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    execFile(cmd, [bin], { windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      const list = String(stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (process.platform !== 'win32') return resolve(list[0] || null);
      // npm 全局包会同时装 .cmd 垫片和无扩展名的 shell 脚本，后者 Windows 跑不了
      const exe = list.find((p) => /\.(exe|com)$/i.test(p));
      const shim = list.find((p) => /\.(cmd|bat)$/i.test(p));
      resolve(exe || shim || null);
    });
  });
}

/** 各工具在 PATH 上的真实位置（启动前解析一次） */
const RESOLVED = new Map();

async function resolveTools() {
  for (const [id, tool] of Object.entries(TOOLS)) {
    if (id === 'cmd') { RESOLVED.set(id, 'cmd.exe'); continue; }
    const p = await which(tool.bin);
    RESOLVED.set(id, p || tool.bin);
  }
  return Object.fromEntries(RESOLVED);
}

async function detectTools() {
  const out = {};
  for (const [id, tool] of Object.entries(TOOLS)) {
    out[id] = { id, label: tool.label, accent: tool.accent, path: RESOLVED.get(id) || (id === 'cmd' ? 'cmd.exe' : null) };
  }
  return out;
}

/**
 * 把一家供应商转成 Claude Code 认识的环境变量。
 * 优先用「模型公司配置」里 claude-code 那一行（每家供应商可以给不同工具配不同端点），
 * 没有再退回供应商自身的 baseUrl / model。
 */
function envFromProvider(provider, model) {
  const env = {};
  const p = provider || {};
  const cfg = companyConfigFor(p, 'claude') || {};
  const baseUrl = cfg.baseUrl || p.baseUrl || '';
  const useModel = model || p.model || cfg.model || '';

  if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl;
  if (p.token) env.ANTHROPIC_AUTH_TOKEN = p.token;
  if (useModel) {
    env.ANTHROPIC_MODEL = useModel;
    env.ANTHROPIC_DEFAULT_OPUS_MODEL = useModel;
    env.ANTHROPIC_DEFAULT_SONNET_MODEL = useModel;
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = useModel;
    env.ANTHROPIC_REASONING_MODEL = useModel;
  }
  if (p.contextLimit) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(p.contextLimit);
  return env;
}

/**
 * 写一份会话级 settings 文件。
 *
 * 为什么必须这么做：Claude Code 会把 `~/.claude/settings.json` 里的 `env`
 * 合并进环境变量，而它的优先级**高于进程环境变量** ——
 * 也就是用环境变量注入的 ANTHROPIC_BASE_URL / TOKEN / MODEL 会被全局配置盖掉，
 * 表现就是「换了供应商，请求却还是打到原来那家，于是报 unknown model」。
 * `--settings` 属于 CLI 参数，优先级最高，用它才能让会话的配置说了算。
 *
 * @param {Object} env 会话要注入的环境变量
 * @returns {string} settings 文件路径（没有要注入的变量时返回空串）
 */
function writeEnvSettings(env, opts = {}) {
  const picked = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (!v) continue;
    if (k.startsWith('ANTHROPIC_') || k === 'CLAUDE_CODE_MAX_CONTEXT_TOKENS') picked[k] = v;
  }
  const hasEnv = Object.keys(picked).length > 0;
  if (!hasEnv && !opts.hooks) return '';

  const body = { env: picked };
  if (opts.hooks) body.hooks = opts.hooks;

  const text = JSON.stringify(body, null, 2);
  const hash = crypto.createHash('md5').update(text).digest('hex').slice(0, 10);
  const dir = path.join(os.tmpdir(), 'agenthub-settings');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `claude-${hash}.json`);
    fs.writeFileSync(file, text, 'utf8');
    return file;
  } catch (err) {
    console.error('[agenthub] 写 settings 失败', err);
    return '';
  }
}

/**
 * Claude Code 的 hooks：把「做完了 / 要你确认 / 卡住了」这些事件
 * 直接送到 AgentHub 的本地 HTTP 服务，再由它转发到手机。
 *
 * 事件 JSON 从 stdin 传给命令（-d @-），里面带 session_id，
 * 正好能对上我们的 cliSessionId。
 */
function buildHooks(port) {
  if (!port) return null;

  // Claude Code 在 Windows 上是用 **PowerShell** 执行 hook 的（Electron 的环境里没有
  // SHELL 变量时会退回 PowerShell；而在 Git Bash 里测的时候走的是 sh）。
  // 所以这里不写一行命令，而是落一个 .cmd 脚本文件再调用它 ——
  // cmd / PowerShell / sh 三种 shell 都能执行 .cmd，兼容性最好。
  const dir = path.join(os.tmpdir(), 'agenthub-settings');
  const sysCurl = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe');
  let curl = sysCurl;
  try {
    if (!fs.existsSync(curl)) {
      const out = require('node:child_process').execFileSync('where', ['curl'], { encoding: 'utf8', timeout: 3000 });
      const first = String(out).split(/\r?\n/).map((x) => x.trim()).find((x) => /curl(\.exe)?$/i.test(x));
      if (first) curl = first;
    }
  } catch { /* 用 curl 兜底 */ }

  const bat = path.join(dir, 'hook.cmd');
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(bat, [
      '@echo off',
      `"${curl}" -s -m 5 -X POST http://127.0.0.1:${port}/api/hook --data-binary @-`,
      '',
    ].join('\r\n'), 'utf8');
  } catch (err) {
    console.error('[agenthub] 写 hook 脚本失败', err);
    return null;
  }

  // PowerShell 里光写 "路径" 只是字符串、不会执行（要 & 或 cmd /c）；
  // cmd /c 在 PowerShell / cmd / sh 三种 shell 下都能跑，所以统一走它。
  const cmd = `cmd /c "${bat}"`;
  const mk = () => ({ hooks: [{ type: 'command', command: cmd }] });
  return {
    Notification: [mk()],
    PermissionRequest: [mk()],
    Stop: [mk()],
  };
}

module.exports = {
  TOOLS, buildCommand, detectTools, envFromProvider, which, resolveTools, launchSpec,
  companyConfigFor, splitArgs, modelSwitchCommand, writeEnvSettings, buildHooks,
};
