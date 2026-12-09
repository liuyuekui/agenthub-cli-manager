'use strict';

/**
 * 从桌面上的 cmd manager（Rust + egui 写的那个）导入数据：
 *   - 模型 / 供应商配置（ANTHROPIC_BASE_URL、TOKEN、MODEL、effort、上下文长度）
 *   - 会话模板（目录 + 工具 + 模型 + 参数），一键按老样子再来一个
 *   - 常用目录
 *   - 会话备注（cmd manager 的 session_setting.toml，按 Claude 会话 ID 存的）
 *   - 终端字号 / 快捷键等偏好
 *
 * cmd manager 的数据长这样：
 *   <根目录>/lrjey_data/cmd_manager.json           全局设置
 *   <根目录>/lrjey_data/cmd_manager_current.json    会话列表（含 provider env）
 *   <根目录>/lrjey_data/cmd_manager_llm/window_N.json  每个窗口的模型配置
 *   <根目录>/session_setting.toml                   会话备注
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = os.homedir();
const CLAUDE_PROJECTS = path.join(HOME, '.claude', 'projects');

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function exists(p) {
  try { fs.accessSync(p); return true; } catch { return false; }
}

/** 猜 cmd manager 装在哪 */
function detectCmdManagerDir() {
  const candidates = [
    path.join(HOME, 'Desktop', 'cmd'),
    path.join(HOME, 'Desktop', 'cmd_manger'),
    path.join('D:\\', 'ljy_app', 'cmd_manger'),
    path.join('D:\\', 'ljy_app', 'cmd_manger', 'cmd_manger'),
    path.join(HOME, 'Desktop', 'myprojects', 'cmd_manger'),
  ];
  for (const dir of candidates) {
    if (exists(path.join(dir, 'lrjey_data', 'cmd_manager.json'))) return dir;
  }
  // 兜底：在桌面下找一层
  const desktop = path.join(HOME, 'Desktop');
  try {
    for (const name of fs.readdirSync(desktop)) {
      const dir = path.join(desktop, name);
      if (exists(path.join(dir, 'lrjey_data', 'cmd_manager.json'))) return dir;
    }
  } catch { /* ignore */ }
  return null;
}

/* ------------------------------------------------------------------ */
/* 解析                                                                */
/* ------------------------------------------------------------------ */

/** 从 cmd manager 的会话列表里抽出供应商配置 */
function collectProviders(sessions) {
  const map = new Map();
  for (const s of sessions) {
    const env = (s.agent_provider && s.agent_provider.env) || {};
    const baseUrl = env.ANTHROPIC_BASE_URL || '';
    const token = env.ANTHROPIC_AUTH_TOKEN || '';
    const model = env.ANTHROPIC_MODEL || s.model || '';
    if (!baseUrl && !token && !model) continue;
    const key = `${baseUrl}|${token}|${model}`;
    if (map.has(key)) continue;
    const host = baseUrl ? (baseUrl.replace(/^https?:\/\//, '').split('/')[0] || '') : '官方';
    map.set(key, {
      id: slug(host || model),
      name: model ? `${model}` : host,
      host,
      baseUrl,
      token,
      model,
      effort: s.reasoning_effort || '',
      contextLimit: env.CLAUDE_CODE_MAX_CONTEXT_TOKENS || '',
    });
  }
  return [...map.values()];
}

/** cmd manager 的 window_N.json（每个窗口的模型配置）也并进来 */
function collectWindowProviders(root) {
  const dir = path.join(root, 'lrjey_data', 'cmd_manager_llm');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const f of files) {
    const data = readJson(path.join(dir, f));
    if (!data || !data.env) continue;
    const env = data.env;
    out.push({
      baseUrl: env.ANTHROPIC_BASE_URL || '',
      token: env.ANTHROPIC_AUTH_TOKEN || '',
      model: env.ANTHROPIC_MODEL || data.model || '',
      effort: '',
      contextLimit: env.CLAUDE_CODE_MAX_CONTEXT_TOKENS || '',
    });
  }
  return out;
}

/** session_setting.toml：很简单的 [remarks] 段，解析成 { 会话ID: 备注 } */
function parseRemarks(root) {
  const file = path.join(root, 'session_setting.toml');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return {}; }
  const out = {};
  let inRemarks = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) { inRemarks = line.replace(/[[\]]/g, '').trim() === 'remarks'; continue; }
    if (!inRemarks) continue;
    const m = line.match(/^([0-9a-fA-F-]+)\s*=\s*"(.*)"\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** 通过 Claude Code 的 transcript 找到某个会话 ID 对应的工作目录 */
function cwdOfClaudeSession(sessionId) {
  let dirs = [];
  try { dirs = fs.readdirSync(CLAUDE_PROJECTS); } catch { return ''; }
  for (const d of dirs) {
    const file = path.join(CLAUDE_PROJECTS, d, `${sessionId}.jsonl`);
    if (!exists(file)) continue;
    try {
      // transcript 前若干行里带 cwd（不一定是第一行）
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      for (const line of buf.slice(0, n).toString('utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        let j;
        try { j = JSON.parse(line); } catch { continue; }
        if (j.cwd) return j.cwd;
      }
    } catch { /* ignore */ }
  }
  return '';
}

function slug(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'provider';
}

/* ------------------------------------------------------------------ */
/* 主入口                                                              */
/* ------------------------------------------------------------------ */

/** 扫描 cmd manager，返回可导入的内容（不写任何东西） */
function scan(root) {
  const dir = root || detectCmdManagerDir();
  if (!dir) return { ok: false, error: '没找到 cmd manager 的数据目录' };

  const dataDir = path.join(dir, 'lrjey_data');
  const settings = readJson(path.join(dataDir, 'cmd_manager.json')) || {};
  const current = readJson(path.join(dataDir, 'cmd_manager_current.json')) || {};
  const sessions = Array.isArray(current.sessions) ? current.sessions : [];

  // 供应商：会话里的 + 每个窗口里的
  const providers = collectProviders(sessions);
  for (const p of collectWindowProviders(dir)) {
    if (!p.baseUrl && !p.model) continue;
    const dup = providers.find((x) => x.baseUrl === p.baseUrl && x.model === p.model);
    if (dup) {
      if (!dup.token && p.token) dup.token = p.token;
      if (!dup.contextLimit && p.contextLimit) dup.contextLimit = p.contextLimit;
      continue;
    }
    providers.push({
      id: slug(p.baseUrl.replace(/^https?:\/\//, '').split('/')[0] || p.model),
      name: p.model || p.baseUrl,
      host: p.baseUrl.replace(/^https?:\/\//, '').split('/')[0] || '',
      baseUrl: p.baseUrl,
      token: p.token,
      model: p.model,
      effort: p.effort,
      contextLimit: p.contextLimit,
    });
  }

  // 备注：按会话 ID → 工作目录
  const remarks = parseRemarks(dir);
  const remarkByCwd = new Map();
  for (const [sid, text] of Object.entries(remarks)) {
    const cwd = cwdOfClaudeSession(sid);
    if (cwd) remarkByCwd.set(cwd.toLowerCase(), text);
  }

  // 会话模板
  const templates = sessions.map((s, i) => ({
    id: `tpl_${i}_${slug(path.basename(s.path || 'x'))}`,
    name: path.basename(s.path || '') || s.command_key || '会话',
    cwd: s.path || '',
    tool: s.command_key === 'codex' ? 'codex' : 'claude',
    model: s.model || '',
    effort: s.reasoning_effort || '',
    pinned: !!s.pinned,
    command: s.command || '',
    note: remarkByCwd.get(String(s.path || '').toLowerCase()) || '',
  })).filter((t) => t.cwd);

  // 常用目录
  const projects = [...new Set([
    ...(settings.freq_paths || []),
    ...templates.map((t) => t.cwd),
  ])].filter((p) => p && exists(p));

  // 提示词历史（存成 csv，供参考）
  let promptHistory = 0;
  const csv = path.join(dataDir, 'cmd_manager', 'prompt_history.csv');
  if (exists(csv)) {
    try { promptHistory = fs.readFileSync(csv, 'utf8').split(/\r?\n/).filter(Boolean).length - 1; } catch { /* ignore */ }
  }

  // 模型供应商工作簿（多家 API：token / 控制台 / 模型 / 端点 / 评分 / 备注）
  let suppliers = [];
  let agents = [];
  let schedules = [];
  let supplierSource = '';
  try {
    const sup = require('./suppliers');
    const book = sup.findWorkbook(dir);
    if (book) {
      const wb = sup.readWorkbook(book);
      if (wb.ok) {
        suppliers = wb.suppliers;
        agents = wb.agents;
        schedules = wb.schedules;
        supplierSource = book;
      }
    }
  } catch { /* 没有 xlsx 解析库时跳过 */ }

  return {
    ok: true,
    source: dir,
    providers,
    suppliers,
    supplierSource,
    agents,
    schedules,
    templates,
    projects,
    remarks: Object.keys(remarks).length,
    promptHistory,
    prefs: {
      fontSize: settings.font_size || 0,
      terminalHeight: settings.terminal_height || 0,
      llmShortcut: settings.llm_shortcut || [],
      textEditShortcut: settings.text_edit_shortcut || [],
      textEditPath: settings.text_edit_path || '',
      vscodeAgents: settings.vscode_agents || [],
    },
  };
}

module.exports = { scan, detectCmdManagerDir, parseRemarks };
