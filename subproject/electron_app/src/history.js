'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = os.homedir();
const CLAUDE_ROOT = path.join(HOME, '.claude', 'projects');
const CODEX_ROOT = path.join(HOME, '.codex', 'sessions');

/** Claude Code 用「非字母数字全换成 -」的方式把 cwd 变成目录名 */
function mangleCwd(cwd) {
  return String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-');
}

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

function statSafe(p) {
  try { return fs.statSync(p); } catch { return null; }
}

function exists(p) {
  try { fs.accessSync(p); return true; } catch { return false; }
}

/* ------------------------------------------------------------------ */
/* Claude Code                                                         */
/* ------------------------------------------------------------------ */

function claudeTranscriptFor(cwd, cliSessionId) {
  const dir = path.join(CLAUDE_ROOT, mangleCwd(cwd));
  const files = safeReaddir(dir).filter((f) => f.endsWith('.jsonl'));

  if (cliSessionId) {
    const hit = files.find((f) => f.startsWith(cliSessionId));
    if (hit) return path.join(dir, hit);
  }

  // 退一步：全盘找同名文件（cwd 变形规则可能变了）
  if (cliSessionId) {
    for (const proj of safeReaddir(CLAUDE_ROOT)) {
      const hit = path.join(CLAUDE_ROOT, proj, `${cliSessionId}.jsonl`);
      if (statSafe(hit)) return hit;
    }
  }

  // 否则取最新的一份
  let best = null;
  let bestTime = 0;
  for (const f of files) {
    const st = statSafe(path.join(dir, f));
    if (st && st.mtimeMs > bestTime) { bestTime = st.mtimeMs; best = path.join(dir, f); }
  }
  return best;
}

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') { parts.push(block); continue; }
    if (block.type === 'text' && block.text) parts.push(block.text);
    if (block.type === 'input_text' && block.text) parts.push(block.text);
    if (block.type === 'output_text' && block.text) parts.push(block.text);
  }
  return parts.join('\n').trim();
}

function readClaudeTranscript(file, limit) {
  const messages = [];
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return messages; }
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (d.type !== 'user' && d.type !== 'assistant') continue;
    const msg = d.message || {};
    const text = textFromContent(msg.content);
    if (!text) continue;
    // 工具结果不是对话内容
    if (/^\s*<command-name>/.test(text)) continue;
    messages.push({
      role: d.type === 'user' ? 'user' : 'assistant',
      text,
      ts: d.timestamp || null,
    });
  }
  return limit ? messages.slice(-limit) : messages;
}

/* ------------------------------------------------------------------ */
/* Codex                                                               */
/* ------------------------------------------------------------------ */

function codexTranscriptsFor(cwd) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    for (const name of safeReaddir(dir)) {
      const full = path.join(dir, name);
      const st = statSafe(full);
      if (!st) continue;
      if (st.isDirectory()) walk(full, depth + 1);
      else if (name.endsWith('.jsonl')) out.push({ file: full, mtime: st.mtimeMs });
    }
  };
  walk(CODEX_ROOT, 0);
  out.sort((a, b) => b.mtime - a.mtime);

  // 用 session_meta 里的 cwd 过滤
  const matched = [];
  for (const item of out.slice(0, 120)) {
    const cwdFound = peekCwd(item.file);
    if (!cwdFound || (cwd && cwdFound.toLowerCase() === String(cwd).toLowerCase())) {
      matched.push(item.file);
      if (matched.length >= 3) break;
    }
  }
  return matched;
}

function peekCwd(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(8192);
    const n = fs.readSync(fd, buf, 0, 8192, 0);
    fs.closeSync(fd);
    const first = buf.slice(0, n).toString('utf8').split(/\r?\n/).find((l) => l.trim());
    if (!first) return null;
    const d = JSON.parse(first);
    return (d.payload && d.payload.cwd) || d.cwd || null;
  } catch {
    return null;
  }
}

function readCodexTranscript(file, limit) {
  const messages = [];
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return messages; }
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (d.type !== 'response_item') continue;
    const p = d.payload || {};
    if (p.type !== 'message') continue;
    const text = textFromContent(p.content);
    if (!text) continue;
    messages.push({ role: p.role === 'user' ? 'user' : 'assistant', text, ts: d.timestamp || null });
  }
  return limit ? messages.slice(-limit) : messages;
}

/* ------------------------------------------------------------------ */

async function readConversation({ cwd, tool = 'claude', cliSessionId = '', limit = 60 }) {
  if (tool === 'codex') {
    const files = codexTranscriptsFor(cwd);
    const messages = [];
    for (const f of files) messages.push(...readCodexTranscript(f, limit));
    return { messages: messages.slice(-limit), source: files[0] || null };
  }

  const file = claudeTranscriptFor(cwd, cliSessionId);
  if (!file) return { messages: [], source: null };
  return { messages: readClaudeTranscript(file, limit), source: file };
}

/**
 * 这个会话到底有没有上文？
 *
 * 没有上文时 Claude Code 的 `--resume <id>` 会直接报
 * 「No conversation found with session ID: ...」，所以切换模型 / 重启前必须先问一句。
 */
function hasConversation(cliSessionId, cwd) {
  if (!cliSessionId) return false;

  // Claude Code：~/.claude/projects/<cwd变形>/<uuid>.jsonl
  const dirs = [path.join(CLAUDE_ROOT, mangleCwd(cwd))];
  try {
    for (const d of safeReaddir(CLAUDE_ROOT)) {
      if (!dirs.includes(path.join(CLAUDE_ROOT, d))) dirs.push(path.join(CLAUDE_ROOT, d));
    }
  } catch { /* ignore */ }

  for (const dir of dirs) {
    const file = path.join(dir, `${cliSessionId}.jsonl`);
    if (!exists(file)) continue;
    let text = '';
    try { text = require('node:fs').readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let d;
      try { d = JSON.parse(line); } catch { continue; }
      if (d.type !== 'user' && d.type !== 'assistant') continue;
      const content = d.message && d.message.content;
      const hasText = typeof content === 'string' ? content.trim().length > 0
        : Array.isArray(content) && content.some((b) => b && b.type === 'text' && b.text && b.text.trim());
      if (hasText) return true;
    }
  }

  // Codex：~/.codex/sessions/**/rollout-*.jsonl
  for (const f of codexTranscriptsFor(cwd)) {
    if (!f.includes(cliSessionId)) continue;
    try {
      const text = require('node:fs').readFileSync(f, 'utf8');
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let d;
        try { d = JSON.parse(line); } catch { continue; }
        if (d.type === 'response_item' && d.payload && d.payload.type === 'message'
            && (d.payload.role === 'user' || d.payload.role === 'assistant')) {
          const text2 = textFromContent(d.payload.content);
          if (text2 && text2.trim()) return true;
        }
      }
    } catch { /* ignore */ }
  }

  return false;
}

/**
 * 这个会话的 transcript 文件是否已经存在？
 * 存在但没有对话内容时，重启不能继续用 --session-id（Claude Code 会报
 * 「Session ID ... is already in use」），得换一个 ID。
 */
function sessionExists(cliSessionId, cwd) {
  if (!cliSessionId) return false;
  const dirs = [path.join(CLAUDE_ROOT, mangleCwd(cwd))];
  try {
    for (const d of safeReaddir(CLAUDE_ROOT)) {
      const full = path.join(CLAUDE_ROOT, d);
      if (!dirs.includes(full)) dirs.push(full);
    }
  } catch { /* ignore */ }
  for (const dir of dirs) {
    if (exists(path.join(dir, `${cliSessionId}.jsonl`))) return true;
  }
  return false;
}

module.exports = {
  readConversation, mangleCwd, claudeTranscriptFor, codexTranscriptsFor, hasConversation, sessionExists,
};
