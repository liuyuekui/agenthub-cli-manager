//! 命令行构建：把「工具 + 供应商 + 会话参数」拼成要拉起的进程 / 参数 / 环境变量。
//! 对齐 Electron 版 `src/commands.js`。

use crate::util::*;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

pub struct LaunchSpec {
    pub file: String,
    pub args: Vec<String>,
}

pub struct ToolDef {
    pub id: &'static str,
    pub label: &'static str,
    pub bin: &'static str,
    pub accent: &'static str,
}

pub const TOOLS: &[ToolDef] = &[
    ToolDef { id: "claude", label: "Claude Code", bin: "claude", accent: "#d97757" },
    ToolDef { id: "codex", label: "Codex", bin: "codex", accent: "#8ab4f8" },
    ToolDef { id: "cmd", label: "命令窗口", bin: "cmd.exe", accent: "#8b93a7" },
];

static RESOLVED: OnceLock<HashMap<String, String>> = OnceLock::new();

fn where_bin(bin: &str) -> Option<String> {
    let mut cmd = Command::new("where");
    cmd.arg(bin);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let list: Vec<String> = stdout
        .lines()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if cfg!(windows) {
        let is_exe = |p: &String| {
            let l = p.to_lowercase();
            l.ends_with(".exe") || l.ends_with(".com")
        };
        let is_shim = |p: &String| {
            let l = p.to_lowercase();
            l.ends_with(".cmd") || l.ends_with(".bat")
        };
        list.iter()
            .find(|p| is_exe(p))
            .or_else(|| list.iter().find(|p| is_shim(p)))
            .cloned()
    } else {
        list.into_iter().next()
    }
}

/// 各工具在 PATH 上的真实位置（启动前解析一次）
pub fn resolve_tools() {
    let mut map = HashMap::new();
    for t in TOOLS {
        if t.id == "cmd" {
            map.insert(t.id.to_string(), "cmd.exe".to_string());
            continue;
        }
        let p = where_bin(t.bin).unwrap_or_else(|| t.bin.to_string());
        map.insert(t.id.to_string(), p);
    }
    let _ = RESOLVED.set(map);
}

fn resolved(tool_id: &str) -> Option<String> {
    RESOLVED.get().and_then(|m| m.get(tool_id)).cloned()
}

pub fn detect_tools() -> Value {
    let mut out = Map::new();
    for t in TOOLS {
        let path = resolved(t.id).or_else(|| {
            if t.id == "cmd" {
                Some("cmd.exe".to_string())
            } else {
                None
            }
        });
        out.insert(
            t.id.to_string(),
            json!({
                "id": t.id,
                "label": t.label,
                "accent": t.accent,
                "path": path
            }),
        );
    }
    Value::Object(out)
}

/// 某家供应商针对某个工具的公司配置（baseUrl / 默认模型 / 附加参数）
pub fn company_config_for(supplier: &Value, tool: &str) -> Option<Value> {
    if !supplier.is_object() {
        return None;
    }
    let aliases: Vec<&str> = match tool {
        "claude" => vec!["claude-code", "claude"],
        "codex" => vec!["codex"],
        "zcode" => vec!["zcode"],
        other => vec![other],
    };
    as_array(supplier.get("companyConfigs")).into_iter().find(|c| {
        let t = jstr(c, "tool").to_lowercase();
        aliases.iter().any(|a| *a == t)
    })
}

/// 把附加参数（如 --effort max / -c model_reasoning_effort="high"）拆成 argv
pub fn split_args(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    if s.is_empty() {
        return out;
    }
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        let mut cur = String::new();
        if chars[i] == '"' || chars[i] == '\'' {
            let quote = chars[i];
            i += 1;
            while i < chars.len() && chars[i] != quote {
                cur.push(chars[i]);
                i += 1;
            }
            if i < chars.len() {
                i += 1;
            }
        } else {
            while i < chars.len() && !chars[i].is_whitespace() {
                cur.push(chars[i]);
                i += 1;
            }
        }
        out.push(cur);
    }
    out
}

fn agent_base_args(tool: &str, agents: &[Value]) -> Vec<String> {
    let Some(agent) = agents.iter().find(|a| jstr(a, "tool") == tool) else {
        return Vec::new();
    };
    let command = jstr(agent, "command");
    if command.is_empty() {
        return Vec::new();
    }
    let mut parts = split_args(&command);
    if parts.is_empty() {
        return Vec::new();
    }
    parts.remove(0);
    parts
}

pub struct BuildSession<'a> {
    pub tool: &'a str,
    pub model: &'a str,
    pub effort: &'a str,
    pub skip_permissions: bool,
    pub cli_session_id: &'a str,
    pub resume_id: &'a str,
    /// 分叉：配合 resume_id 使用（Claude 的 --fork-session，新会话继承历史但不影响原会话）
    pub fork: bool,
    pub settings_path: &'a str,
    pub supplier: Option<&'a Value>,
    pub mcp_extra_args: &'a [String],
}

pub fn build_command(session: &BuildSession, agents: &[Value]) -> LaunchSpec {
    let tool = session.tool;
    let supplier = session.supplier.filter(|s| s.is_object());
    let cfg = supplier.and_then(|s| company_config_for(s, tool));
    let supplier_args: Vec<String> = cfg
        .as_ref()
        .map(|c| split_args(&jstr(c, "args")))
        .unwrap_or_default();
    let supplier_model = cfg
        .as_ref()
        .map(|c| jstr(c, "model"))
        .filter(|s| !s.is_empty())
        .or_else(|| {
            if !session.model.is_empty() {
                Some(session.model.to_string())
            } else {
                supplier.map(|s| jstr(s, "model")).filter(|s| !s.is_empty())
            }
        })
        .unwrap_or_default();

    let mut extra_args: Vec<String> = supplier_args.clone();
    if let (Some(sup), "codex") = (supplier, tool) {
        if let Some(c) = &cfg {
            let base_url = jstr(c, "baseUrl");
            if !base_url.is_empty() {
                let pid = {
                    let v = jstr(sup, "codexId");
                    if v.is_empty() { "agenthub".to_string() } else { v }
                };
                let mut injected: Vec<String> = vec![
                    "-c".into(),
                    format!("model_providers.{pid}.name=\"{pid}\""),
                    "-c".into(),
                    format!("model_providers.{pid}.base_url=\"{base_url}\""),
                    "-c".into(),
                    format!("model_providers.{pid}.wire_api=\"responses\""),
                ];
                let token = jstr(sup, "token");
                if !token.is_empty() {
                    injected.push("-c".into());
                    injected.push(format!(
                        "model_providers.{pid}.experimental_bearer_token=\"{token}\""
                    ));
                }
                injected.push("-c".into());
                injected.push(format!("model_provider=\"{pid}\""));
                injected.extend(extra_args);
                extra_args = injected;
            }
        }
    }
    if !session.mcp_extra_args.is_empty() {
        extra_args.extend(session.mcp_extra_args.iter().cloned());
    }

    let base_args = agent_base_args(tool, agents);
    let skip = session.skip_permissions;
    let (built_file, built_args): (&str, Vec<String>) = match tool {
        "claude" => {
            let mut args: Vec<String> = Vec::new();
            if !session.resume_id.is_empty() {
                args.push("--resume".into());
                args.push(session.resume_id.to_string());
                if session.fork {
                    args.push("--fork-session".into());
                }
            } else if !session.cli_session_id.is_empty() {
                args.push("--session-id".into());
                args.push(session.cli_session_id.to_string());
            }
            if !session.settings_path.is_empty() {
                args.push("--settings".into());
                args.push(session.settings_path.to_string());
            }
            if !base_args.is_empty() {
                args.extend(base_args);
            } else if skip {
                args.push("--dangerously-skip-permissions".into());
            }
            if !supplier_model.is_empty() {
                args.push("--model".into());
                args.push(supplier_model);
            }
            if !session.effort.is_empty() {
                args.push("--effort".into());
                args.push(session.effort.to_string());
            }
            args.extend(extra_args);
            ("claude", args)
        }
        "codex" => {
            let mut args: Vec<String> = Vec::new();
            if !session.resume_id.is_empty() {
                args.push("resume".into());
                args.push(session.resume_id.to_string());
            } else if !base_args.is_empty() {
                args.extend(base_args);
            } else {
                for a in ["-a", "never", "-s", "danger-full-access", "--dangerously-bypass-hook-trust"] {
                    args.push(a.to_string());
                }
            }
            if !supplier_model.is_empty() {
                args.push("-m".into());
                args.push(supplier_model);
            }
            if !session.effort.is_empty() {
                args.push("-c".into());
                args.push(format!("model_reasoning_effort={}", session.effort));
            }
            args.extend(extra_args);
            ("codex", args)
        }
        _ => {
            let mut args: Vec<String> = vec!["/k".into()];
            args.extend(extra_args);
            ("cmd.exe", args)
        }
    };

    launch_spec(tool, built_file, built_args)
}

/// Windows 命令行参数转义（CRT 规则：含空白/引号才加引号，反斜杠在引号前翻倍）
fn quote_arg(a: &str) -> String {
    if a.is_empty() {
        return "\"\"".to_string();
    }
    let needs_quote = a.chars().any(|c| c == ' ' || c == '\t' || c == '"');
    if !needs_quote {
        return a.to_string();
    }
    let mut out = String::from("\"");
    let mut bs = 0usize;
    for ch in a.chars() {
        if ch == '\\' {
            bs += 1;
        } else if ch == '"' {
            out.push_str(&"\\".repeat(bs * 2 + 1));
            out.push('"');
            bs = 0;
        } else {
            out.push_str(&"\\".repeat(bs));
            bs = 0;
            out.push(ch);
        }
    }
    out.push_str(&"\\".repeat(bs * 2));
    out.push('"');
    out
}

/// npm 全局安装的 CLI（claude / codex）其实是 .cmd 垫片，CreateProcess 不能直接执行 .cmd。
/// portable-pty 会把每个参数按 CRT 规则重新加引号，直接传 `.cmd` 垫片的参数容易被 cmd.exe
/// 二次解析搞坏，所以这里写一个一次性 `launch-<hash>.cmd` 包装脚本，再由
/// `cmd.exe /d /c <脚本>` 拉起 —— 脚本里的命令行完全由我们控制。
fn launch_spec(tool_id: &str, _built_file: &str, args: Vec<String>) -> LaunchSpec {
    let full = resolved(tool_id);
    let is_shim = full
        .as_deref()
        .map(|f| {
            let l = f.to_lowercase();
            l.ends_with(".cmd") || l.ends_with(".bat")
        })
        .unwrap_or(false);
    if !is_shim {
        return LaunchSpec {
            file: full.unwrap_or_else(|| "cmd.exe".to_string()),
            args,
        };
    }
    let full = full.unwrap_or_default();
    let mut line = String::new();
    line.push('"');
    line.push_str(&full);
    line.push('"');
    for a in &args {
        line.push(' ');
        line.push_str(&quote_arg(a));
    }
    let content = format!("@echo off\r\n{}\r\n", line);
    let hash = format!("{:x}", md5::compute(content.as_bytes()));
    let hash10 = &hash[..10.min(hash.len())];
    let dir = settings_dir();
    let script = dir.join(format!("launch-{hash10}.cmd"));
    if std::fs::create_dir_all(&dir).is_ok() && std::fs::write(&script, &content).is_ok() {
        return LaunchSpec {
            file: "cmd.exe".to_string(),
            args: vec!["/d".into(), "/c".into(), script.to_string_lossy().to_string()],
        };
    }
    // 兜底：写脚本失败就退回普通参数（无空格路径下一般也能跑）
    let payload = format!("\"{}\" {}", full, args.iter().map(|a| quote_arg(a)).collect::<Vec<_>>().join(" "));
    LaunchSpec {
        file: "cmd.exe".to_string(),
        args: vec!["/d".into(), "/c".into(), payload],
    }
}

/// 运行中切换模型：往伪终端里敲 CLI 自带的切换命令
pub fn model_switch_command(tool: &str, model: &str) -> Option<String> {
    if model.is_empty() {
        return None;
    }
    match tool {
        "claude" | "codex" => Some(format!("/model {}\r", model)),
        _ => None,
    }
}

/// 把一家供应商转成 Claude Code 认识的环境变量（顺序与 JS 版一致）
pub fn env_from_provider(supplier: &Value, model: &str) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = Vec::new();
    if !supplier.is_object() {
        return env;
    }
    let cfg = company_config_for(supplier, "claude");
    let base_url = cfg
        .as_ref()
        .map(|c| jstr(c, "baseUrl"))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| jstr(supplier, "baseUrl"));
    let use_model = if !model.is_empty() {
        model.to_string()
    } else {
        let m = jstr(supplier, "model");
        if !m.is_empty() {
            m
        } else {
            cfg.as_ref().map(|c| jstr(c, "model")).unwrap_or_default()
        }
    };
    if !base_url.is_empty() {
        env.push(("ANTHROPIC_BASE_URL".into(), base_url));
    }
    let token = jstr(supplier, "token");
    if !token.is_empty() {
        env.push(("ANTHROPIC_AUTH_TOKEN".into(), token));
    }
    if !use_model.is_empty() {
        for k in [
            "ANTHROPIC_MODEL",
            "ANTHROPIC_DEFAULT_OPUS_MODEL",
            "ANTHROPIC_DEFAULT_SONNET_MODEL",
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            "ANTHROPIC_REASONING_MODEL",
        ] {
            env.push((k.into(), use_model.clone()));
        }
    }
    let limit = value_to_string(supplier.get("contextLimit").unwrap_or(&Value::Null));
    if !limit.is_empty() {
        env.push(("CLAUDE_CODE_MAX_CONTEXT_TOKENS".into(), limit));
    }
    env
}

fn value_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else {
                n.to_string()
            }
        }
        Value::Bool(b) => {
            if *b { "true".into() } else { "false".into() }
        }
        _ => String::new(),
    }
}

/// 写一份会话级 settings 文件（Claude Code 的 `--settings` 优先级最高）
pub fn write_env_settings(env: &[(String, String)], hooks: Option<Value>) -> String {
    let mut picked = Map::new();
    for (k, v) in env {
        if v.is_empty() {
            continue;
        }
        if k.starts_with("ANTHROPIC_") || k == "CLAUDE_CODE_MAX_CONTEXT_TOKENS" {
            picked.insert(k.clone(), json!(v));
        }
    }
    let has_env = !picked.is_empty();
    if !has_env && hooks.is_none() {
        return String::new();
    }
    let mut body = Map::new();
    body.insert("env".into(), Value::Object(picked));
    if let Some(h) = hooks {
        body.insert("hooks".into(), h);
    }
    let text = match serde_json::to_string_pretty(&Value::Object(body)) {
        Ok(t) => t,
        Err(_) => return String::new(),
    };
    let hash = format!("{:x}", md5::compute(text.as_bytes()));
    let hash10 = &hash[..10.min(hash.len())];
    let dir = std::env::temp_dir().join("agenthub-settings");
    if std::fs::create_dir_all(&dir).is_err() {
        return String::new();
    }
    let file = dir.join(format!("claude-{hash10}.json"));
    match std::fs::write(&file, text) {
        Ok(_) => file.to_string_lossy().to_string(),
        Err(_) => String::new(),
    }
}

/// Claude Code 的 hooks：把事件用 curl 送到本机 HTTP 服务
///
/// 手机联动服务配了访问令牌（authToken）时，hook 请求也要带上同一个 Bearer 头。
pub fn build_hooks(port: u16, auth_token: &str) -> Option<Value> {
    if port == 0 {
        return None;
    }
    let dir = std::env::temp_dir().join("agenthub-settings");
    let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    let sys_curl = Path::new(&sys_root).join("System32").join("curl.exe");
    let mut curl = if sys_curl.exists() {
        sys_curl.to_string_lossy().to_string()
    } else {
        where_bin("curl").unwrap_or_else(|| "curl".to_string())
    };
    if curl.is_empty() {
        curl = "curl".to_string();
    }
    let bat = dir.join("hook.cmd");
    if std::fs::create_dir_all(&dir).is_err() {
        return None;
    }
    // 必须带 Content-Type: application/json ——
    // axum 的 Json 提取器会按 Content-Type 决定怎么解，
    // 没有它就直接 415 "Expected request with `Content-Type: application/json`"，
    // 事件根本进不来（表现就是「开了推送但手机收不到」）。
    let auth = if auth_token.is_empty() {
        String::new()
    } else {
        format!(" -H \"Authorization: Bearer {}\"", auth_token)
    };
    let content = format!(
        "@echo off\r\n\"{}\" -s -m 5 -X POST http://127.0.0.1:{}/api/hook{} -H \"Content-Type: application/json\" --data-binary @-\r\n",
        curl, port, auth
    );
    if std::fs::write(&bat, content).is_err() {
        return None;
    }
    let cmd = format!("cmd /c \"{}\"", bat.to_string_lossy());
    let mk = || json!({ "hooks": [ { "type": "command", "command": cmd } ] });
    Some(json!({
        "Notification": [ mk() ],
        "PermissionRequest": [ mk() ],
        "Stop": [ mk() ]
    }))
}

/// 临时目录里的 agenthub-settings 子目录（供 session 里使用）
pub fn settings_dir() -> PathBuf {
    std::env::temp_dir().join("agenthub-settings")
}
