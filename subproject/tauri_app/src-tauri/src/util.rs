//! 小工具：时间、随机 id、JSON 取值（对齐 JS 里的 truthy / 字符串语义）。

use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn base36(mut n: u64) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".to_string();
    }
    let mut out = Vec::new();
    while n > 0 {
        out.push(DIGITS[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

fn rand_u64() -> u64 {
    let b = uuid::Uuid::new_v4();
    let bytes = b.as_bytes();
    u64::from_le_bytes([
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
    ])
}

fn rand_tail(len: usize) -> String {
    let s = base36(rand_u64());
    if s.len() >= len {
        s[s.len() - len..].to_string()
    } else {
        format!("{:0>width$}", s, width = len)
    }
}

/// 对齐 JS 的 uid(prefix) = `${prefix}_${Date.now().toString(36)}${random 5 chars}`
pub fn uid(prefix: &str) -> String {
    format!("{}_{}{}", prefix, base36(now_ms() as u64), rand_tail(5))
}

pub fn pin_rand4() -> String {
    rand_tail(4)
}

pub fn jstr(v: &Value, key: &str) -> String {
    v.get(key)
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string()
}

pub fn jstr_or(v: &Value, key: &str, default: &str) -> String {
    match v.get(key).and_then(|x| x.as_str()) {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => default.to_string(),
    }
}

/// JS 里的 truthy 语义（近似）
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub fn truthy_key(v: &Value, key: &str) -> bool {
    v.get(key).map(truthy).unwrap_or(false)
}

pub fn home_dir() -> std::path::PathBuf {
    if let Ok(p) = std::env::var("USERPROFILE") {
        if !p.is_empty() {
            return std::path::PathBuf::from(p);
        }
    }
    if let Ok(h) = std::env::var("HOME") {
        if !h.is_empty() {
            return std::path::PathBuf::from(h);
        }
    }
    std::path::PathBuf::from(".")
}

/// 顶层浅合并：把 src 对象的键覆盖进 dst（两边都必须是 object）
pub fn merge_top(dst: &mut Value, src: &Value) {
    if let (Some(d), Some(s)) = (dst.as_object_mut(), src.as_object()) {
        for (k, v) in s {
            d.insert(k.clone(), v.clone());
        }
    }
}

pub fn as_array(v: Option<&Value>) -> Vec<Value> {
    v.and_then(|x| x.as_array()).cloned().unwrap_or_default()
}

pub fn strip_ansi(text: &str) -> String {
    // 去掉 ANSI 转义序列（近似 remote.js 的 stripAnsi）
    let mut out = String::with_capacity(text.len());
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '\x1b' {
            // ESC ] ... BEL / ST  (OSC)
            if i + 1 < chars.len() && chars[i + 1] == ']' {
                let mut j = i + 2;
                while j < chars.len() {
                    if chars[j] == '\x07' {
                        j += 1;
                        break;
                    }
                    if chars[j] == '\x1b' && j + 1 < chars.len() && chars[j + 1] == '\\' {
                        j += 2;
                        break;
                    }
                    j += 1;
                }
                i = j;
                continue;
            }
            // ESC [ ... final byte
            if i + 1 < chars.len() && chars[i + 1] == '[' {
                let mut j = i + 2;
                while j < chars.len() {
                    let c = chars[j];
                    if c.is_ascii_digit() || c == ';' || c == '?' {
                        j += 1;
                        continue;
                    }
                    j += 1;
                    break;
                }
                i = j;
                continue;
            }
            // ESC @ .. Z, ESC \ .. _
            if i + 1 < chars.len() && (chars[i + 1].is_ascii_alphabetic() || chars[i + 1] == '\\' || chars[i + 1] == '_') {
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if chars[i] != '\r' {
            out.push(chars[i]);
        }
        i += 1;
    }
    out
}

/** 往日志文件追加一行：%APPDATA%\AgentHub\agenthub.log
 *
 * GUI 程序（windows_subsystem="windows"）没有 stderr，
 * 任何要排查的问题都得落到文件里。
 */
pub fn log_line(msg: &str) {
    let path = log_file_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        use std::io::Write;
        let _ = writeln!(f, "[{}] {}", now_ms(), msg);
    }
}

/** 日志文件路径 */
pub fn log_file_path() -> std::path::PathBuf {
    let dir = if let Ok(appdata) = std::env::var("APPDATA") {
        if !appdata.is_empty() {
            std::path::PathBuf::from(appdata).join("AgentHub")
        } else {
            home_dir().join(".config").join("AgentHub")
        }
    } else {
        home_dir().join(".config").join("AgentHub")
    };
    dir.join("agenthub.log")
}
