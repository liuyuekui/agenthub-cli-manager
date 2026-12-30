//! 读取 Claude Code / Codex 自己的会话记录（transcript），对齐 `src/history.js`。

use crate::util::{home_dir, jstr, jstr_or, merge_top};
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

fn claude_root() -> PathBuf {
    home_dir().join(".claude").join("projects")
}

fn codex_root() -> PathBuf {
    home_dir().join(".codex").join("sessions")
}

/// Claude Code 用「非字母数字全换成 -」的方式把 cwd 变成目录名
pub fn mangle_cwd(cwd: &str) -> String {
    cwd.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

fn safe_readdir(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().to_string())
                .collect()
        })
        .unwrap_or_default()
}

fn mtime_ms(p: &Path) -> Option<i64> {
    let md = fs::metadata(p).ok()?;
    let t = md.modified().ok()?;
    t.duration_since(SystemTime::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

pub fn claude_transcript_for(cwd: &str, cli_session_id: &str) -> Option<PathBuf> {
    let dir = claude_root().join(mangle_cwd(cwd));
    let files: Vec<String> = safe_readdir(&dir)
        .into_iter()
        .filter(|f| f.ends_with(".jsonl"))
        .collect();

    if !cli_session_id.is_empty() {
        if let Some(hit) = files.iter().find(|f| f.starts_with(cli_session_id)) {
            return Some(dir.join(hit));
        }
        for proj in safe_readdir(&claude_root()) {
            let hit = claude_root().join(&proj).join(format!("{}.jsonl", cli_session_id));
            if hit.exists() {
                return Some(hit);
            }
        }
    }

    // 否则取最新的一份
    let mut best: Option<PathBuf> = None;
    let mut best_time = 0i64;
    for f in &files {
        let p = dir.join(f);
        if let Some(t) = mtime_ms(&p) {
            if t > best_time {
                best_time = t;
                best = Some(p);
            }
        }
    }
    best
}

fn text_from_content(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => {
            let mut parts: Vec<String> = Vec::new();
            for block in blocks {
                match block {
                    Value::String(s) => parts.push(s.clone()),
                    Value::Object(_) => {
                        let ty = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        if matches!(ty, "text" | "input_text" | "output_text") {
                            if let Some(t) = block.get("text").and_then(|v| v.as_str()) {
                                if !t.is_empty() {
                                    parts.push(t.to_string());
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            parts.join("\n").trim().to_string()
        }
        _ => String::new(),
    }
}

fn read_claude_transcript(file: &Path, limit: usize) -> Vec<Value> {
    let mut messages: Vec<Value> = Vec::new();
    let Ok(raw) = fs::read_to_string(file) else {
        return messages;
    };
    for line in raw.split('\n') {
        let line = line.trim_end_matches('\r');
        if line.trim().is_empty() {
            continue;
        }
        let Ok(d) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let ty = d.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if ty != "user" && ty != "assistant" {
            continue;
        }
        let empty = json!({});
        let msg = d.get("message").unwrap_or(&empty);
        let text = text_from_content(msg.get("content").unwrap_or(&Value::Null));
        if text.is_empty() {
            continue;
        }
        if text.trim_start().starts_with("<command-name>") {
            continue;
        }
        messages.push(json!({
            "role": if ty == "user" { "user" } else { "assistant" },
            "text": text,
            "ts": d.get("timestamp").cloned().unwrap_or(Value::Null)
        }));
    }
    if limit > 0 && messages.len() > limit {
        let start = messages.len() - limit;
        messages.split_off(start)
    } else {
        messages
    }
}

fn walk_jsonl(dir: &Path, depth: usize, out: &mut Vec<(PathBuf, i64)>) {
    if depth > 4 {
        return;
    }
    for name in safe_readdir(dir) {
        let full = dir.join(&name);
        let Ok(md) = fs::metadata(&full) else { continue };
        if md.is_dir() {
            walk_jsonl(&full, depth + 1, out);
        } else if name.ends_with(".jsonl") {
            let t = md
                .modified()
                .ok()
                .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            out.push((full, t));
        }
    }
}

fn peek_cwd(file: &Path) -> Option<String> {
    let mut f = fs::File::open(file).ok()?;
    let mut buf = vec![0u8; 8192];
    let n = f.read(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf[..n]);
    let first = text.split('\n').find(|l| !l.trim().is_empty())?;
    let d: Value = serde_json::from_str(first.trim_end_matches('\r')).ok()?;
    let payload_cwd = d
        .get("payload")
        .and_then(|p| p.get("cwd"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    payload_cwd.or_else(|| {
        d.get("cwd")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
    })
}

pub fn codex_transcripts_for(cwd: &str) -> Vec<PathBuf> {
    let mut all: Vec<(PathBuf, i64)> = Vec::new();
    walk_jsonl(&codex_root(), 0, &mut all);
    all.sort_by(|a, b| b.1.cmp(&a.1));
    let mut matched: Vec<PathBuf> = Vec::new();
    for (file, _) in all.into_iter().take(120) {
        let found = peek_cwd(&file);
        let ok = match &found {
            None => true,
            Some(f) => {
                cwd.is_empty() || f.to_lowercase() == cwd.to_lowercase()
            }
        };
        if ok {
            matched.push(file);
            if matched.len() >= 3 {
                break;
            }
        }
    }
    matched
}

fn read_codex_transcript(file: &Path, limit: usize) -> Vec<Value> {
    let mut messages: Vec<Value> = Vec::new();
    let Ok(raw) = fs::read_to_string(file) else {
        return messages;
    };
    for line in raw.split('\n') {
        let line = line.trim_end_matches('\r');
        if line.trim().is_empty() {
            continue;
        }
        let Ok(d) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if d.get("type").and_then(|v| v.as_str()) != Some("response_item") {
            continue;
        }
        let empty = json!({});
        let p = d.get("payload").unwrap_or(&empty);
        if p.get("type").and_then(|v| v.as_str()) != Some("message") {
            continue;
        }
        let text = text_from_content(p.get("content").unwrap_or(&Value::Null));
        if text.is_empty() {
            continue;
        }
        let role = if p.get("role").and_then(|v| v.as_str()) == Some("user") {
            "user"
        } else {
            "assistant"
        };
        messages.push(json!({
            "role": role,
            "text": text,
            "ts": d.get("timestamp").cloned().unwrap_or(Value::Null)
        }));
    }
    if limit > 0 && messages.len() > limit {
        let start = messages.len() - limit;
        messages.split_off(start)
    } else {
        messages
    }
}

pub fn read_conversation(cwd: &str, tool: &str, cli_session_id: &str, limit: usize) -> Value {
    if tool == "codex" {
        let files = codex_transcripts_for(cwd);
        let mut messages: Vec<Value> = Vec::new();
        for f in &files {
            messages.extend(read_codex_transcript(f, limit));
        }
        if limit > 0 && messages.len() > limit {
            let start = messages.len() - limit;
            messages = messages.split_off(start);
        }
        let source = files
            .first()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or(Value::Null.to_string());
        let source_val = if files.is_empty() {
            Value::Null
        } else {
            json!(source)
        };
        return json!({ "messages": messages, "source": source_val, "usage": null, "files": [] });
    }
    let Some(file) = claude_transcript_for(cwd, cli_session_id) else {
        return json!({ "messages": [], "source": null, "usage": null, "files": [] });
    };
    let (usage, files) = claude_overview(&file);
    json!({
        "messages": read_claude_transcript(&file, limit),
        "source": file.to_string_lossy(),
        "usage": usage,
        "files": files
    })
}

/// 从 Claude transcript 提取概览信息：
///   - usage：最后一条带 usage 的 assistant 消息 → 当前上下文占用（输入 + 缓存读 + 缓存写）
///   - files：Edit / Write / MultiEdit / NotebookEdit 改过的文件（去重，带次数与最后修改时间）
fn claude_overview(file: &Path) -> (Value, Value) {
    let Ok(raw) = fs::read_to_string(file) else {
        return (Value::Null, json!([]));
    };
    let mut used: Option<i64> = None;
    // (path, lastTs, edits)
    let mut files: Vec<(String, i64, usize)> = Vec::new();
    for line in raw.split('\n') {
        let line = line.trim_end_matches('\r');
        if line.trim().is_empty() {
            continue;
        }
        let Ok(d) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if d.get("type").and_then(|v| v.as_str()) != Some("assistant") {
            continue;
        }
        let Some(msg) = d.get("message") else { continue };
        if let Some(u) = msg.get("usage") {
            if u.is_object() {
                let get = |k: &str| u.get(k).and_then(|v| v.as_i64()).unwrap_or(0);
                let total = get("input_tokens")
                    + get("cache_read_input_tokens")
                    + get("cache_creation_input_tokens");
                if total > 0 {
                    used = Some(total);
                }
            }
        }
        let Some(blocks) = msg.get("content").and_then(|c| c.as_array()) else { continue };
        let ts = d
            .get("timestamp")
            .and_then(|v| v.as_str())
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|t| t.timestamp_millis())
            .unwrap_or(0);
        for b in blocks {
            if b.get("type").and_then(|v| v.as_str()) != Some("tool_use") {
                continue;
            }
            let name = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if !matches!(name, "Edit" | "Write" | "MultiEdit" | "NotebookEdit") {
                continue;
            }
            let p = b
                .get("input")
                .and_then(|i| i.get("file_path").or_else(|| i.get("notebook_path")))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if p.is_empty() {
                continue;
            }
            if let Some(item) = files.iter_mut().find(|(fp, _, _)| fp == p) {
                if ts > item.1 {
                    item.1 = ts;
                }
                item.2 += 1;
            } else {
                files.push((p.to_string(), ts, 1));
            }
        }
    }
    files.sort_by(|a, b| b.1.cmp(&a.1));
    let files_json: Vec<Value> = files
        .into_iter()
        .map(|(p, ts, n)| json!({ "path": p, "lastAt": ts, "edits": n }))
        .collect();
    let usage = match used {
        Some(u) => json!({ "used": u }),
        None => Value::Null,
    };
    (usage, Value::Array(files_json))
}

fn session_subagents_dir(cwd: &str, cli_session_id: &str) -> Option<PathBuf> {
    if cli_session_id.is_empty() {
        return None;
    }
    let direct = claude_root()
        .join(mangle_cwd(cwd))
        .join(cli_session_id)
        .join("subagents");
    if direct.is_dir() {
        return Some(direct);
    }
    for proj in safe_readdir(&claude_root()) {
        let p = claude_root().join(&proj).join(cli_session_id).join("subagents");
        if p.is_dir() {
            return Some(p);
        }
    }
    None
}

/// 列出某个 Claude 会话派生的子代理（`<session>/subagents/agent-*.meta.json`）
pub fn list_subagents(cwd: &str, cli_session_id: &str) -> Value {
    let Some(dir) = session_subagents_dir(cwd, cli_session_id) else {
        return json!([]);
    };
    let mut out: Vec<Value> = Vec::new();
    for name in safe_readdir(&dir) {
        let Some(stem) = name.strip_suffix(".meta.json") else { continue };
        let meta_path = dir.join(&name);
        let Ok(raw) = fs::read_to_string(&meta_path) else { continue };
        let Ok(meta) = serde_json::from_str::<Value>(&raw) else { continue };
        let jsonl = dir.join(format!("{}.jsonl", stem));
        let last_active = mtime_ms(&jsonl).unwrap_or(0);
        out.push(json!({
            "id": stem,
            "agentType": jstr_or(&meta, "agentType", "agent"),
            "description": jstr(&meta, "description"),
            "model": jstr(&meta, "model"),
            "finished": meta.get("finished").and_then(|v| v.as_bool()).unwrap_or(false),
            "spawnDepth": meta.get("spawnDepth").and_then(|v| v.as_i64()).unwrap_or(1),
            "toolUseId": jstr(&meta, "toolUseId"),
            "lastActive": last_active
        }));
    }
    // 老的在前（按最后活动时间升序），同时间的按 id
    out.sort_by(|a, b| {
        let x = a.get("lastActive").and_then(|v| v.as_i64()).unwrap_or(0);
        let y = b.get("lastActive").and_then(|v| v.as_i64()).unwrap_or(0);
        x.cmp(&y).then_with(|| jstr(a, "id").cmp(&jstr(b, "id")))
    });
    Value::Array(out)
}

fn looks_like_uuid(s: &str) -> bool {
    let parts: Vec<&str> = s.split('-').collect();
    if parts.len() != 5 {
        return false;
    }
    [8usize, 4, 4, 4, 12]
        .iter()
        .zip(parts.iter())
        .all(|(n, p)| p.len() == *n && p.chars().all(|c| c.is_ascii_hexdigit()))
}

/// 分叉之后 Claude 会自己生成新的 session id：
/// 在项目目录里找启动之后新出现的 transcript 文件名（UUID.jsonl）。
pub fn newest_claude_session_id(cwd: &str, since_ms: i64, exclude: &[String]) -> Option<String> {
    let dir = claude_root().join(mangle_cwd(cwd));
    let mut best: Option<(String, i64)> = None;
    for name in safe_readdir(&dir) {
        let Some(stem) = name.strip_suffix(".jsonl") else { continue };
        if !looks_like_uuid(stem) {
            continue;
        }
        if exclude.iter().any(|e| e == stem) {
            continue;
        }
        let p = dir.join(&name);
        let Some(t) = mtime_ms(&p) else { continue };
        if t + 2000 < since_ms {
            continue;
        }
        if best.as_ref().map(|(_, bt)| t > *bt).unwrap_or(true) {
            best = Some((stem.to_string(), t));
        }
    }
    best.map(|(id, _)| id)
}

/// 只读查看一个子代理的对话
pub fn read_subagent_chat(cwd: &str, cli_session_id: &str, agent_id: &str, limit: usize) -> Value {
    // agent_id 只允许文件名安全字符，防止路径穿越
    if agent_id.is_empty() || agent_id.contains(['/', '\\', '.', ':']) {
        return json!({ "messages": [], "error": "无效的子代理 id" });
    }
    let Some(dir) = session_subagents_dir(cwd, cli_session_id) else {
        return json!({ "messages": [], "error": "找不到子代理记录" });
    };
    let file = dir.join(format!("{}.jsonl", agent_id));
    if !file.exists() {
        return json!({ "messages": [], "error": "子代理记录不存在" });
    }
    json!({
        "messages": read_claude_transcript(&file, limit.max(1)),
        "source": file.to_string_lossy()
    })
}

/// 这个会话到底有没有上文？（决定能否用 `--resume`）
pub fn has_conversation(cli_session_id: &str, cwd: &str) -> bool {
    if cli_session_id.is_empty() {
        return false;
    }
    let mut dirs: Vec<PathBuf> = vec![claude_root().join(mangle_cwd(cwd))];
    for d in safe_readdir(&claude_root()) {
        let p = claude_root().join(&d);
        if !dirs.contains(&p) {
            dirs.push(p);
        }
    }
    for dir in &dirs {
        let file = dir.join(format!("{}.jsonl", cli_session_id));
        if !file.exists() {
            continue;
        }
        let Ok(text) = fs::read_to_string(&file) else {
            continue;
        };
        for line in text.split('\n') {
            let line = line.trim_end_matches('\r');
            if line.trim().is_empty() {
                continue;
            }
            let Ok(d) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let ty = d.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if ty != "user" && ty != "assistant" {
                continue;
            }
            let content = d
                .get("message")
                .and_then(|m| m.get("content"))
                .unwrap_or(&Value::Null);
            let has_text = match content {
                Value::String(s) => !s.trim().is_empty(),
                Value::Array(blocks) => blocks.iter().any(|b| {
                    b.get("type").and_then(|v| v.as_str()) == Some("text")
                        && b.get("text")
                            .and_then(|v| v.as_str())
                            .map(|t| !t.trim().is_empty())
                            .unwrap_or(false)
                }),
                _ => false,
            };
            if has_text {
                return true;
            }
        }
    }

    for f in codex_transcripts_for(cwd) {
        if !f.to_string_lossy().contains(cli_session_id) {
            continue;
        }
        let Ok(text) = fs::read_to_string(&f) else {
            continue;
        };
        for line in text.split('\n') {
            let line = line.trim_end_matches('\r');
            if line.trim().is_empty() {
                continue;
            }
            let Ok(d) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            if d.get("type").and_then(|v| v.as_str()) != Some("response_item") {
                continue;
            }
            let payload = d.get("payload").cloned().unwrap_or_else(|| json!({}));
            if payload.get("type").and_then(|v| v.as_str()) != Some("message") {
                continue;
            }
            let role = payload.get("role").and_then(|v| v.as_str()).unwrap_or("");
            if role == "user" || role == "assistant" {
                let t = text_from_content(payload.get("content").unwrap_or(&Value::Null));
                if !t.trim().is_empty() {
                    return true;
                }
            }
        }
    }
    false
}

/// 这个会话的 transcript 文件是否已经存在？
pub fn session_exists(cli_session_id: &str, cwd: &str) -> bool {
    if cli_session_id.is_empty() {
        return false;
    }
    let mut dirs: Vec<PathBuf> = vec![claude_root().join(mangle_cwd(cwd))];
    for d in safe_readdir(&claude_root()) {
        let full = claude_root().join(&d);
        if !dirs.contains(&full) {
            dirs.push(full);
        }
    }
    dirs.iter()
        .any(|dir| dir.join(format!("{}.jsonl", cli_session_id)).exists())
}

/// 仅用于避免未使用告警（读取文件头）
#[allow(dead_code)]
fn _unused(mut f: fs::File) {
    let _ = f.seek(SeekFrom::Start(0));
    let mut _v = Value::Null;
    merge_top(&mut _v, &Value::Null);
}
