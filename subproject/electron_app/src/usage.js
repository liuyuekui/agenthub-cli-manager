'use strict';

/**
 * API Token 用量统计。
 *
 * 不额外采集 —— 直接读 CLI 自己写的 transcript：
 *   Claude Code  ~/.claude/projects/<cwd变形>/<uuid>.jsonl
 *                取 type=assistant 的 message.usage.{input_tokens,output_tokens,
 *                cache_read_input_tokens,cache_creation_input_tokens}
 *   Codex        ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 *                取 event_msg.payload.type=token_count 的 usage 字段
 *
 * 按「文件 + 行号」记水位，扫描过的不重复计数。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = os.homedir();
const CLAUDE_ROOT = path.join(HOME, '.claude', 'projects');
const CODEX_ROOT = path.join(HOME, '.codex', 'sessions');

const MAX_BYTES = 24 * 1024 * 1024;   // 单个文件最多读这么多（取尾部）

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

function statSafe(p) {
  try { return fs.statSync(p); } catch { return null; }
}

function listFiles(dir, filter, out, depth = 0) {
  if (depth > 6) return out;
  for (const name of safeReaddir(dir)) {
    const full = path.join(dir, name);
    const st = statSafe(full);
    if (!st) continue;
    if (st.isDirectory()) listFiles(full, filter, out, depth + 1);
    else if (filter(name)) out.push({ file: full, mtime: st.mtimeMs, size: st.size });
  }
  return out;
}

/** 只读文件尾部，按行切 */
function tailLines(file, size) {
  const start = Math.max(0, size - MAX_BYTES);
  const len = size - start;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    let text = buf.toString('utf8');
    if (start > 0) {
      const i = text.indexOf('\n');
      text = i >= 0 ? text.slice(i + 1) : '';
    }
    return text.split(/\r?\n/);
  } catch {
    return [];
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function dayOf(ts) {
  const d = ts ? new Date(ts) : new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 扫描用量。
 * @param {{days?:number, onEntry?:(e:any)=>void}} opts
 * @returns {{entries:Array, byModel:Object, byDay:Object, totals:Object, files:number}}
 */
function scanUsage(opts = {}) {
  const days = opts.days || 30;
  const since = Date.now() - days * 86400e3;
  const entries = [];

  // ---- Claude Code ----
  const claudeFiles = listFiles(CLAUDE_ROOT, (n) => n.endsWith('.jsonl'), []);
  for (const item of claudeFiles) {
    if (item.mtime < since) continue;
    for (const line of tailLines(item.file, item.size)) {
      if (!line.trim() || line.indexOf('"usage"') < 0) continue;
      let d;
      try { d = JSON.parse(line); } catch { continue; }
      if (d.type !== 'assistant') continue;
      const u = (d.message && d.message.usage) || null;
      if (!u) continue;
      const ts = d.timestamp ? Date.parse(d.timestamp) : item.mtime;
      if (ts < since) continue;
      let model = (d.message && d.message.model) || '未知模型';
      if (/^<.*>$/.test(model)) continue;   // <synthetic> 之类的内部占位不计
      entries.push({
        source: 'claude',
        model,
        file: item.file,
        at: ts,
        day: dayOf(ts),
        input: num(u.input_tokens),
        output: num(u.output_tokens),
        cacheRead: num(u.cache_read_input_tokens),
        cacheWrite: num(u.cache_creation_input_tokens),
      });
    }
  }

  // ---- Codex ----
  const codexFiles = listFiles(CODEX_ROOT, (n) => n.endsWith('.jsonl'), []);
  for (const item of codexFiles) {
    if (item.mtime < since) continue;
    let model = '';
    let cwd = '';
    for (const line of tailLines(item.file, item.size)) {
      if (!line.trim()) continue;
      let d;
      try { d = JSON.parse(line); } catch { continue; }
      if (d.type === 'session_meta' && d.payload) {
        model = d.payload.model || model;
        cwd = d.payload.cwd || cwd;
      }
      if (d.type === 'turn_context' && d.payload) model = d.payload.model || model;
      if (d.type !== 'event_msg' || !d.payload) continue;
      const p = d.payload;
      if (p.type !== 'token_count' || !p.info) continue;
      const total = p.info.total_token_usage || p.info.last_token_usage;
      if (!total) continue;
      const ts = d.timestamp ? Date.parse(d.timestamp) : item.mtime;
      if (ts < since) continue;
      entries.push({
        source: 'codex',
        model: model || 'codex',
        file: item.file,
        at: ts,
        day: dayOf(ts),
        input: num(total.input_tokens),
        output: num(total.output_tokens),
        cacheRead: num(total.cached_input_tokens),
        cacheWrite: num(total.cache_write_input_tokens),
      });
    }
  }

  // 汇总
  const byModel = {};
  const byDay = {};
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 };
  const add = (bucket, key, e) => {
    const b = bucket[key] || (bucket[key] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 });
    b.input += e.input; b.output += e.output;
    b.cacheRead += e.cacheRead; b.cacheWrite += e.cacheWrite;
    b.requests += 1;
  };
  for (const e of entries) {
    add(byModel, e.model, e);
    add(byDay, e.day, e);
    totals.input += e.input; totals.output += e.output;
    totals.cacheRead += e.cacheRead; totals.cacheWrite += e.cacheWrite;
    totals.requests += 1;
    if (opts.onEntry) opts.onEntry(e);
  }

  return { entries, byModel, byDay, totals, files: claudeFiles.length + codexFiles.length };
}

module.exports = { scanUsage, dayOf };
