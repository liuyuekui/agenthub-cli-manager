//! API Token 用量统计：直接读 CLI 自己的 transcript（对齐 `src/usage.js`）。

use crate::util::{home_dir, now_ms};
use chrono::{Local, TimeZone};
use serde_json::{json, Map, Value};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

const MAX_BYTES: u64 = 24 * 1024 * 1024;

fn claude_root() -> PathBuf {
    home_dir().join(".claude").join("projects")
}

fn codex_root() -> PathBuf {
    home_dir().join(".codex").join("sessions")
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

struct FileItem {
    file: PathBuf,
    mtime: i64,
    size: u64,
}

fn list_files(dir: &Path, filter: &dyn Fn(&str) -> bool, out: &mut Vec<FileItem>, depth: usize) {
    if depth > 6 {
        return;
    }
    for name in safe_readdir(dir) {
        let full = dir.join(&name);
        let Ok(md) = fs::metadata(&full) else { continue };
        if md.is_dir() {
            list_files(&full, filter, out, depth + 1);
        } else if filter(&name) {
            let mtime = md
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            out.push(FileItem { file: full, mtime, size: md.len() });
        }
    }
}

fn tail_lines(file: &Path, size: u64) -> Vec<String> {
    let start = size.saturating_sub(MAX_BYTES);
    let len = (size - start) as usize;
    let Ok(mut f) = fs::File::open(file) else {
        return Vec::new();
    };
    if start > 0 {
        let _ = f.seek(SeekFrom::Start(start));
    }
    let mut buf = vec![0u8; len];
    let Ok(n) = f.read(&mut buf) else {
        return Vec::new();
    };
    buf.truncate(n);
    let mut text = String::from_utf8_lossy(&buf).to_string();
    if start > 0 {
        match text.find('\n') {
            Some(i) => text = text[i + 1..].to_string(),
            None => text = String::new(),
        }
    }
    text.split('\n')
        .map(|l| l.trim_end_matches('\r').to_string())
        .collect()
}

fn day_of(ts_ms: i64) -> String {
    match Local.timestamp_millis_opt(ts_ms).single() {
        Some(dt) => dt.format("%Y-%m-%d").to_string(),
        None => {
            let now = now_ms();
            Local
                .timestamp_millis_opt(now)
                .single()
                .map(|dt| dt.format("%Y-%m-%d").to_string())
                .unwrap_or_default()
        }
    }
}

fn parse_ts(v: Option<&Value>, fallback: i64) -> i64 {
    if let Some(Value::String(s)) = v {
        if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
            return dt.timestamp_millis();
        }
        // 有些时间戳没有时区信息，按本地时间兜底
        if let Ok(ndt) = chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.f") {
            if let Some(dt) = Local.from_local_datetime(&ndt).single() {
                return dt.timestamp_millis();
            }
        }
    }
    fallback
}

fn num(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    }
}

fn njson(f: f64) -> Value {
    if f.fract() == 0.0 && f.abs() < 9e15 {
        json!(f as i64)
    } else {
        json!(f)
    }
}

fn bump(bucket: &mut Map<String, Value>, key: &str, e: &Value) {
    let entry = bucket
        .entry(key.to_string())
        .or_insert_with(|| json!({"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"requests":0}));
    for k in ["input", "output", "cacheRead", "cacheWrite"] {
        let cur = entry.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
        entry[k] = njson(cur + e.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0));
    }
    let req = entry.get("requests").and_then(|v| v.as_f64()).unwrap_or(0.0);
    entry["requests"] = njson(req + 1.0);
}

/// 扫描用量，返回 { entries, byModel, byDay, totals, files }
pub fn scan_usage(days: i64) -> Value {
    let days = if days > 0 { days } else { 30 };
    let since = now_ms() - days * 86_400_000;
    let mut entries: Vec<Value> = Vec::new();

    // ---- Claude Code ----
    let mut claude_files: Vec<FileItem> = Vec::new();
    list_files(&claude_root(), &|n| n.ends_with(".jsonl"), &mut claude_files, 0);
    for item in &claude_files {
        if item.mtime < since {
            continue;
        }
        for line in tail_lines(&item.file, item.size) {
            if line.trim().is_empty() || !line.contains("\"usage\"") {
                continue;
            }
            let Ok(d) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if d.get("type").and_then(|v| v.as_str()) != Some("assistant") {
                continue;
            }
            let u = d
                .get("message")
                .and_then(|m| m.get("usage"))
                .cloned()
                .unwrap_or(Value::Null);
            if !u.is_object() {
                continue;
            }
            let ts = parse_ts(d.get("timestamp"), item.mtime);
            if ts < since {
                continue;
            }
            let mut model = d
                .get("message")
                .and_then(|m| m.get("model"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if model.is_empty() {
                model = "未知模型".to_string();
            }
            if model.starts_with('<') && model.ends_with('>') {
                continue;
            }
            entries.push(json!({
                "source": "claude",
                "model": model,
                "file": item.file.to_string_lossy(),
                "at": ts,
                "day": day_of(ts),
                "input": njson(num(u.get("input_tokens"))),
                "output": njson(num(u.get("output_tokens"))),
                "cacheRead": njson(num(u.get("cache_read_input_tokens"))),
                "cacheWrite": njson(num(u.get("cache_creation_input_tokens")))
            }));
        }
    }

    // ---- Codex ----
    let mut codex_files: Vec<FileItem> = Vec::new();
    list_files(&codex_root(), &|n| n.ends_with(".jsonl"), &mut codex_files, 0);
    for item in &codex_files {
        if item.mtime < since {
            continue;
        }
        let mut model = String::new();
        let mut _cwd = String::new();
        for line in tail_lines(&item.file, item.size) {
            if line.trim().is_empty() {
                continue;
            }
            let Ok(d) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let ty = d.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if ty == "session_meta" {
                if let Some(p) = d.get("payload") {
                    if let Some(m) = p.get("model").and_then(|v| v.as_str()) {
                        if !m.is_empty() {
                            model = m.to_string();
                        }
                    }
                    if let Some(c) = p.get("cwd").and_then(|v| v.as_str()) {
                        if !c.is_empty() {
                            _cwd = c.to_string();
                        }
                    }
                }
            }
            if ty == "turn_context" {
                if let Some(m) = d
                    .get("payload")
                    .and_then(|p| p.get("model"))
                    .and_then(|v| v.as_str())
                {
                    if !m.is_empty() {
                        model = m.to_string();
                    }
                }
            }
            if ty != "event_msg" {
                continue;
            }
            let Some(p) = d.get("payload") else { continue };
            if p.get("type").and_then(|v| v.as_str()) != Some("token_count") {
                continue;
            }
            let Some(info) = p.get("info").filter(|v| v.is_object()) else {
                continue;
            };
            let total = info
                .get("total_token_usage")
                .filter(|v| v.is_object())
                .or_else(|| info.get("last_token_usage").filter(|v| v.is_object()));
            let Some(total) = total else { continue };
            let ts = parse_ts(d.get("timestamp"), item.mtime);
            if ts < since {
                continue;
            }
            entries.push(json!({
                "source": "codex",
                "model": if model.is_empty() { "codex".to_string() } else { model.clone() },
                "file": item.file.to_string_lossy(),
                "at": ts,
                "day": day_of(ts),
                "input": njson(num(total.get("input_tokens"))),
                "output": njson(num(total.get("output_tokens"))),
                "cacheRead": njson(num(total.get("cached_input_tokens"))),
                "cacheWrite": njson(num(total.get("cache_write_input_tokens")))
            }));
        }
    }

    // 汇总
    let mut by_model: Map<String, Value> = Map::new();
    let mut by_day: Map<String, Value> = Map::new();
    let mut t_input = 0.0;
    let mut t_output = 0.0;
    let mut t_cache_read = 0.0;
    let mut t_cache_write = 0.0;
    let mut t_requests = 0.0;
    for e in &entries {
        let model = e.get("model").and_then(|v| v.as_str()).unwrap_or("未知模型");
        let day = e.get("day").and_then(|v| v.as_str()).unwrap_or("");
        bump(&mut by_model, model, e);
        bump(&mut by_day, day, e);
        t_input += e.get("input").and_then(|v| v.as_f64()).unwrap_or(0.0);
        t_output += e.get("output").and_then(|v| v.as_f64()).unwrap_or(0.0);
        t_cache_read += e.get("cacheRead").and_then(|v| v.as_f64()).unwrap_or(0.0);
        t_cache_write += e.get("cacheWrite").and_then(|v| v.as_f64()).unwrap_or(0.0);
        t_requests += 1.0;
    }
    json!({
        "entries": entries,
        "byModel": Value::Object(by_model),
        "byDay": Value::Object(by_day),
        "totals": {
            "input": njson(t_input),
            "output": njson(t_output),
            "cacheRead": njson(t_cache_read),
            "cacheWrite": njson(t_cache_write),
            "requests": njson(t_requests)
        },
        "files": claude_files.len() + codex_files.len()
    })
}
