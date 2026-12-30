#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod history;
mod lockutil;
mod migrate;
mod notify;
mod quota;
mod remote;
mod scheduler;
mod sessions;
mod store;
mod suppliers;
mod usage;
mod util;

use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};
use lockutil::*;
use util::*;

pub struct AppState {
    pub store: Arc<store::Store>,
    pub manager: Arc<Mutex<sessions::SessionManager>>,
    pub remote: Mutex<Option<remote::RemoteRuntime>>,
    pub remote_ctx: Arc<Mutex<Option<Arc<remote::RemoteCtx>>>>,
    pub app: AppHandle,
    /// 用户已确认退出：关闭窗口时不再拦（有会话在跑时的确认流程用）
    pub force_close: Arc<AtomicBool>,
}

fn data_dir() -> PathBuf {
    if let Ok(appdata) = std::env::var("APPDATA") {
        if !appdata.is_empty() {
            return PathBuf::from(appdata).join("AgentHub");
        }
    }
    home_dir().join(".config").join("AgentHub")
}

/**
 * 崩溃要能查。
 *
 * Rust 默认的 panic 信息只往 stderr 打 —— 但这是 GUI 程序（windows_subsystem="windows"），
 * 没有控制台就等于什么都看不到，用户只看到「窗口闪一下就没了」。
 * 这里装一个 panic hook：把 panic 原因 + 线程名写到
 * `%APPDATA%\AgentHub\agenthub.log`，并在界面上弹一条提示。
 */
fn install_panic_hook(app: tauri::AppHandle) {
    let log_path = log_file_path();
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let msg = format!(
            "[{}] panic: {}\n{}",
            now_ms(),
            info.payload()
                .downcast_ref::<&str>()
                .map(|s| (*s).to_string())
                .or_else(|| info.payload().downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "(未知)".to_string()),
            info.location()
                .map(|l| format!("  at {}:{}:{}", l.file(), l.line(), l.column()))
                .unwrap_or_default(),
        );
        log_line(&msg);
        default_hook(info);
        // 界面提示：让用户知道出事了，而不是「闪退」
        let _ = app.emit(
            "panic",
            json!({
                "message": msg.lines().next().unwrap_or("panic"),
                "log": log_path.to_string_lossy()
            }),
        );
    }));
}

fn start_remote(state: &AppState) {
    if let Some(mut rt) = lock_safe(&state.remote).take() {
        rt.stop();
    }
    *lock_safe(&state.remote_ctx) = None;

    let settings = state.store.get_settings();
    let mut cfg = settings.get("mobile").cloned().unwrap_or_else(|| json!({}));
    // 控制台服务和推送是两回事：服务默认开着，推送默认关
    if cfg.get("service").and_then(|v| v.as_bool()) == Some(false) {
        return;
    }
    // 首次启动自动生成手机控制台访问令牌：/api/* 不带令牌一律 401，
    // 防止本机浏览器里的任意网页往终端里注入命令。
    let has_token = cfg
        .get("authToken")
        .and_then(|v| v.as_str())
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    if !has_token {
        cfg["authToken"] = json!(format!("tk_{}", uuid::Uuid::new_v4().simple()));
        state.store.save_settings(&json!({ "mobile": cfg.clone() }));
    }
    let port_raw = cfg.get("port").and_then(|v| v.as_f64()).unwrap_or(8777.0) as i64;
    let port = if port_raw <= 0 || port_raw > 65535 { 8777 } else { port_raw as u16 };
    let host = jstr_or(&cfg, "host", "127.0.0.1");
    match remote::start_server(
        port,
        host,
        state.manager.clone(),
        state.store.clone(),
        state.app.clone(),
    ) {
        Ok((ctx, rt)) => {
            *lock_safe(&state.remote_ctx) = Some(ctx);
            *lock_safe(&state.remote) = Some(rt);
        }
        Err(err) => {
            // 端口被占（比如另一个 AgentHub 实例还在跑）不该让整个应用崩掉：
            // 手机联动服务只是附加功能，关掉它，应用照常用。
            eprintln!("[agenthub] 手机联动服务启动失败（不影响主功能）: {err}");
            let _ = state.app.emit(
                "remote:disabled",
                json!({ "reason": err, "port": port }),
            );
        }
    }
}

/* ================================================================== */
/* Tauri commands（全部用单个 `req: Value` 参数，前端 shim 统一 invoke）  */
/* ================================================================== */

#[tauri::command]
fn app_info(_state: State<'_, AppState>) -> Value {
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "tauri": "Tauri 2",
        "rust": "Rust",
        "electron": Value::Null,
        "node": Value::Null,
        "platform": "windows",
        "home": data_dir().to_string_lossy(),
        // 用户主目录：前端用它把路径换成 "~" 开头（~\Desktop 比 C:\Users\...\Desktop 好认）
        "userHome": home_dir().to_string_lossy(),
        // 用户主目录：侧栏里把路径前缀换成「~」省地方
        "userHome": util::home_dir().to_string_lossy(),
        "tools": commands::detect_tools()
    })
}

#[tauri::command]
fn sessions_list(state: State<'_, AppState>) -> Value {
    let m = lock_safe(&state.manager);
    m.list()
}

#[tauri::command]
fn sessions_snapshot(state: State<'_, AppState>, req: Value) -> Value {
    let id = req.as_str().unwrap_or("");
    let m = lock_safe(&state.manager);
    json!(m.snapshot(id))
}

#[tauri::command]
fn sessions_resume(state: State<'_, AppState>, req: Value) -> Result<Value, String> {
    let id = jstr(&req, "id");
    let supplier_id = req.get("supplierId").and_then(|v| v.as_str()).map(|s| s.to_string());
    let model = req.get("model").and_then(|v| v.as_str()).map(|s| s.to_string());
    let mut m = lock_safe(&state.manager);
    m.resume(&id, supplier_id.as_deref(), model.as_deref())
}

#[tauri::command]
fn sessions_start(state: State<'_, AppState>, req: Value) -> Result<Value, String> {
    let mut m = lock_safe(&state.manager);
    m.start(&req)
}

#[tauri::command]
fn sessions_stop(state: State<'_, AppState>, req: Value) -> Value {
    let id = req.as_str().unwrap_or("");
    let mut m = lock_safe(&state.manager);
    json!(m.stop(id))
}

#[tauri::command]
fn sessions_remove(state: State<'_, AppState>, req: Value) -> Value {
    let id = req.as_str().unwrap_or("");
    let mut m = lock_safe(&state.manager);
    json!(m.remove(id))
}

#[tauri::command]
fn sessions_write(state: State<'_, AppState>, req: Value) -> Value {
    let id = jstr(&req, "id");
    let data = jstr(&req, "data");
    let mut m = lock_safe(&state.manager);
    json!(m.write(&id, &data))
}

#[tauri::command]
fn sessions_resize(state: State<'_, AppState>, req: Value) -> Value {
    let id = jstr(&req, "id");
    let cols = req.get("cols").and_then(|v| v.as_u64()).unwrap_or(100) as u16;
    let rows = req.get("rows").and_then(|v| v.as_u64()).unwrap_or(30) as u16;
    let mut m = lock_safe(&state.manager);
    json!(m.resize(&id, cols, rows))
}

/// 给会话改名（侧栏右键「重命名」用）
#[tauri::command]
fn sessions_rename(state: State<'_, AppState>, req: Value) -> Result<Value, String> {
    let id = jstr(&req, "id");
    let name = jstr(&req, "name");
    let mut m = lock_safe(&state.manager);
    m.rename(&id, &name)
}

#[tauri::command]
fn sessions_note(state: State<'_, AppState>, req: Value) -> Value {
    let id = jstr(&req, "id");
    let note = jstr(&req, "note");
    let cwd = jstr(&req, "cwd");
    let text = state.store.set_note(&id, &note, &cwd);
    {
        let mut m = lock_safe(&state.manager);
        m.notify_note(&id);
    }
    json!(text)
}

#[tauri::command]
fn sessions_set_model(state: State<'_, AppState>, req: Value) -> Value {
    let id = jstr(&req, "id");
    let supplier_id = jstr(&req, "supplierId");
    let model = jstr(&req, "model");
    let mut m = lock_safe(&state.manager);
    m.set_model(&id, &supplier_id, &model)
}

#[tauri::command]
async fn sessions_history(req: Value) -> Value {
    // 读 transcript 可能要解析几 MB 的 JSONL：放线程池里跑，别卡主线程（否则切「对话」页签整窗卡住）
    tauri::async_runtime::spawn_blocking(move || {
        let cwd = jstr(&req, "cwd");
        let tool = jstr_or(&req, "tool", "claude");
        let cli_session_id = jstr(&req, "cliSessionId");
        let limit = req.get("limit").and_then(|v| v.as_u64()).unwrap_or(60) as usize;
        history::read_conversation(&cwd, &tool, &cli_session_id, if limit == 0 { 60 } else { limit })
    })
    .await
    .unwrap_or_else(|_| json!({ "messages": [], "error": "读取对话失败" }))
}

/* ------------------------------------------------------------------ */
/* 0.5.0：子代理 / 分叉 / 工作区 / MCP / 定时任务 / 手机辅助            */
/* ------------------------------------------------------------------ */

/// 列出某个 Claude 会话派生的子代理（读 ~/.claude/projects/.../<session>/subagents）
#[tauri::command]
fn sessions_subagents(state: State<'_, AppState>, req: Value) -> Value {
    let id = jstr(&req, "id");
    let (cwd, cli_id, tool) = {
        let m = lock_safe(&state.manager);
        let views = m.list();
        let list = as_array(Some(&views));
        match list.iter().find(|x| jstr(x, "id") == id) {
            Some(v) => (jstr(v, "cwd"), jstr(v, "cliSessionId"), jstr(v, "tool")),
            None => return json!([]),
        }
    };
    if tool != "claude" || cli_id.is_empty() {
        return json!([]);
    }
    history::list_subagents(&cwd, &cli_id)
}

/// 只读查看某个子代理的对话
#[tauri::command]
async fn sessions_subagent_chat(req: Value) -> Value {
    tauri::async_runtime::spawn_blocking(move || {
        let cwd = jstr(&req, "cwd");
        let cli_id = jstr(&req, "cliSessionId");
        let agent_id = jstr(&req, "agentId");
        let limit = req.get("limit").and_then(|v| v.as_u64()).unwrap_or(200) as usize;
        history::read_subagent_chat(&cwd, &cli_id, &agent_id, if limit == 0 { 200 } else { limit })
    })
    .await
    .unwrap_or_else(|_| json!({ "messages": [], "error": "读取子代理对话失败" }))
}

/// 从此会话分叉（Claude：--resume <id> --fork-session，新会话继承历史，原会话不受影响）
#[tauri::command]
fn sessions_fork(state: State<'_, AppState>, req: Value) -> Result<Value, String> {
    let id = jstr(&req, "id");
    let info = {
        let m = lock_safe(&state.manager);
        let views = m.list();
        let list = as_array(Some(&views));
        list.iter().find(|x| jstr(x, "id") == id).cloned()
    };
    let Some(v) = info else {
        return Err("会话不存在".to_string());
    };
    let tool = jstr(&v, "tool");
    let cli_id = jstr(&v, "cliSessionId");
    if tool != "claude" {
        return Err("目前只支持 Claude Code 会话分叉".to_string());
    }
    if cli_id.is_empty() {
        return Err("这个会话还没有对话记录，无法分叉".to_string());
    }
    let base_name = {
        let c = jstr(&v, "customName");
        if c.is_empty() { jstr(&v, "name") } else { c }
    };
    let payload = json!({
        "cwd": jstr(&v, "cwd"),
        "tool": "claude",
        "supplierId": jstr(&v, "supplierId"),
        "model": jstr(&v, "model"),
        "effort": jstr(&v, "effort"),
        "name": format!("{} · 分叉", base_name),
        "resumeId": cli_id,
        "forkSession": true
    });
    let mut m = lock_safe(&state.manager);
    m.start(&payload)
}

#[tauri::command]
fn workspaces_get(state: State<'_, AppState>) -> Value {
    state.store.get_workspaces()
}

#[tauri::command]
fn workspace_set(state: State<'_, AppState>, req: Value) -> Value {
    let key = jstr(&req, "key");
    state.store.set_workspace(&key, &req)
}

fn mcp_entry(name: &str, source: &str, cfg: &Value) -> Value {
    let command = jstr(cfg, "command");
    let url = jstr(cfg, "url");
    let mut args: Vec<String> = Vec::new();
    if let Some(a) = cfg.get("args").and_then(|x| x.as_array()) {
        for v in a {
            if let Some(s) = v.as_str() {
                args.push(s.to_string());
            }
        }
    }
    json!({ "name": name, "source": source, "command": command, "args": args, "url": url })
}

/// 极简解析 ~/.codex/config.toml 里的 [mcp_servers.<name>]（只读展示用）
fn parse_codex_mcp(raw: &str) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut cur: Option<(String, Map<String, Value>)> = None;
    fn flush(out: &mut Vec<Value>, cur: &mut Option<(String, Map<String, Value>)>) {
        if let Some((name, m)) = cur.take() {
            let command = m.get("command").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let url = m.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let args = m.get("args").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            out.push(json!({
                "name": name, "source": "Codex · config.toml",
                "command": command, "args": args, "url": url
            }));
        }
    }
    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        if t.starts_with('[') {
            flush(&mut out, &mut cur);
            let inner = t.trim_start_matches('[').trim_end_matches(']').trim();
            let mut parts = inner.split('.');
            let head = parts.next().unwrap_or("");
            let name = parts.next().unwrap_or("");
            let rest = parts.next().unwrap_or("");
            if head == "mcp_servers" && !name.is_empty() && rest.is_empty() {
                cur = Some((name.trim_matches('"').to_string(), Map::new()));
            }
            continue;
        }
        let Some((_, m)) = cur.as_mut() else { continue };
        let Some((k, v)) = t.split_once('=') else { continue };
        let k = k.trim();
        let v = v.trim();
        if k == "command" || k == "url" {
            m.insert(k.to_string(), json!(v.trim_matches('"').to_string()));
        } else if k == "args" {
            let inner = v.trim_start_matches('[').trim_end_matches(']');
            let arr: Vec<Value> = inner
                .split(',')
                .map(|s| s.trim().trim_matches('"').to_string())
                .filter(|s| !s.is_empty())
                .map(|s| json!(s))
                .collect();
            m.insert("args".into(), Value::Array(arr));
        }
    }
    flush(&mut out, &mut cur);
    out
}

/// 只读列出 Claude / Codex 已配置的 MCP 服务器（不改任何用户配置文件）
#[tauri::command]
fn mcp_list(_state: State<'_, AppState>) -> Value {
    let mut out: Vec<Value> = Vec::new();
    let home = home_dir();
    if let Ok(raw) = std::fs::read_to_string(home.join(".claude.json")) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            if let Some(map) = v.get("mcpServers").and_then(|m| m.as_object()) {
                for (name, cfg) in map {
                    out.push(mcp_entry(name, "Claude · 全局", cfg));
                }
            }
            if let Some(projs) = v.get("projects").and_then(|p| p.as_object()) {
                for (proj, pv) in projs {
                    if let Some(map) = pv.get("mcpServers").and_then(|m| m.as_object()) {
                        for (name, cfg) in map {
                            out.push(mcp_entry(name, &format!("Claude · {}", proj), cfg));
                        }
                    }
                }
            }
        }
    }
    if let Ok(raw) = std::fs::read_to_string(home.join(".codex").join("config.toml")) {
        out.extend(parse_codex_mcp(&raw));
    }
    Value::Array(out)
}

#[tauri::command]
fn schedules_list(state: State<'_, AppState>) -> Value {
    state.store.list_schedules()
}

#[tauri::command]
fn schedules_save(state: State<'_, AppState>, req: Value) -> Value {
    state.store.save_schedule(&req)
}

#[tauri::command]
fn schedules_delete(state: State<'_, AppState>, req: Value) -> Value {
    let id = jstr(&req, "id");
    state.store.delete_schedule(&id)
}

fn firewall_ps_status(exe: &str) -> &'static str {
    let esc = exe.replace('\'', "''");
    let script = format!(
        "$prog='{}'; $hit = Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object {{ $_.Program -and $_.Program.ToLower() -eq $prog.ToLower() }} | Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object {{ $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' -and $_.Enabled -eq 'True' }}; if ($hit) {{ 'allowed' }} else {{ 'missing' }}",
        esc
    );
    match std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .output()
    {
        Ok(o) => {
            let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if s == "allowed" { "allowed" } else { "missing" }
        }
        Err(_) => "unknown",
    }
}

/// 手机服务的防火墙状态：allowed / missing / na（只监听本机时）
#[tauri::command]
async fn mobile_firewall_status(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = state.store.get_settings();
    let cfg = settings.get("mobile").cloned().unwrap_or_else(|| json!({}));
    let host = jstr_or(&cfg, "host", "127.0.0.1");
    let port = cfg.get("port").and_then(|v| v.as_u64()).unwrap_or(8777) as u16;
    let loopback = host.is_empty()
        || host == "127.0.0.1"
        || host.eq_ignore_ascii_case("localhost")
        || host == "::1";
    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    if loopback {
        return Ok(json!({
            "ok": true, "status": "na", "loopback": true,
            "port": port, "host": host, "exe": exe
        }));
    }
    tauri::async_runtime::spawn_blocking(move || {
        json!({
            "ok": true,
            "status": firewall_ps_status(&exe),
            "loopback": false,
            "port": port,
            "host": host,
            "exe": exe
        })
    })
    .await
    .map_err(|e| e.to_string())
}

/// 一键放行：弹 UAC，用管理员权限让 netsh 给当前 exe 加入站规则（专用网络）
#[tauri::command]
async fn mobile_firewall_allow(_state: State<'_, AppState>) -> Result<Value, String> {
    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let port = {
        let settings = _state.store.get_settings();
        settings
            .get("mobile")
            .and_then(|m| m.get("port"))
            .and_then(|v| v.as_u64())
            .unwrap_or(8777)
    };
    tauri::async_runtime::spawn_blocking(move || {
        let safe_exe = exe.replace('"', "");
        let rule = format!(
            "advfirewall firewall add rule name=\"AgentHub Mobile Console\" dir=in action=allow program=\"{}\" protocol=TCP localport={} profile=private enable=yes",
            safe_exe, port
        );
        let script = format!(
            "Start-Process -FilePath 'netsh.exe' -Verb RunAs -WindowStyle Hidden -ArgumentList '{}'",
            rule.replace('\'', "''")
        );
        match std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .output()
        {
            Ok(_) => json!({ "ok": true }),
            Err(err) => json!({ "ok": false, "error": format!("启动 PowerShell 失败：{err}") }),
        }
    })
    .await
    .map_err(|e| e.to_string())
}

/// 控制台地址（含令牌），给设置里的配对二维码用
#[tauri::command]
fn mobile_console_url(state: State<'_, AppState>) -> Value {
    let settings = state.store.get_settings();
    let running = lock_safe(&state.remote_ctx).is_some();
    json!({ "url": remote::console_url_for(&settings), "running": running })
}

#[tauri::command]
fn sessions_open_console(req: Value) -> Value {
    let url = req.as_str().unwrap_or("");
    if url.starts_with("http://") || url.starts_with("https://") {
        let _ = open::that_detached(url);
    }
    json!(true)
}

#[tauri::command]
fn sessions_open_external(state: State<'_, AppState>, req: Value) -> Value {
    let cwd = jstr(&req, "cwd");
    let tool = jstr_or(&req, "tool", "claude");
    let model = jstr(&req, "model");
    let effort = jstr(&req, "effort");
    let cli_session_id = jstr(&req, "cliSessionId");
    let resume_id = jstr(&req, "resumeId");
    let agents = state.store.list_agents();
    let spec = commands::build_command(
        &commands::BuildSession {
            tool: &tool,
            model: &model,
            effort: &effort,
            skip_permissions: true,
            cli_session_id: &cli_session_id,
            resume_id: &resume_id,
            fork: false,
            settings_path: "",
            supplier: None,
            mcp_extra_args: &[],
        },
        &agents,
    );
    let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    let wt = std::path::Path::new(&sys_root)
        .join("System32")
        .join("wt.exe");
    if !wt.exists() {
        if !cwd.is_empty() {
            let _ = open::that_detached(&cwd);
        }
        return json!({ "ok": false, "reason": "未找到 Windows Terminal（wt.exe），已改为在资源管理器中打开目录" });
    }
    let mut cmd = std::process::Command::new(&wt);
    cmd.arg("new-tab").arg("-d").arg(&cwd).arg(&spec.file);
    for a in &spec.args {
        cmd.arg(a);
    }
    match cmd.spawn() {
        Ok(_) => json!({ "ok": true }),
        Err(err) => json!({ "ok": false, "reason": format!("启动 Windows Terminal 失败：{err}") }),
    }
}

#[tauri::command]
async fn dialog_pick_dir() -> Result<Value, String> {
    let picked = tauri::async_runtime::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("选择工作目录")
            .pick_folder()
    })
    .await
    .unwrap_or(None);
    Ok(match picked {
        Some(p) => json!(p.to_string_lossy()),
        None => Value::Null,
    })
}

#[tauri::command]
fn shell_open_path(req: Value) -> Value {
    let p = req.as_str().unwrap_or("");
    if p.is_empty() {
        return json!(false);
    }
    json!(open::that(p).is_ok())
}

#[tauri::command]
fn shell_show_item(req: Value) -> Value {
    let p = req.as_str().unwrap_or("");
    if !p.is_empty() {
        let path = std::path::Path::new(p);
        if path.exists() {
            let _ = std::process::Command::new("explorer.exe")
                .arg(format!("/select,{}", p))
                .spawn();
        } else if let Some(parent) = path.parent() {
            // 文件已被删除 / 移走：退而求其次，打开它所在的目录
            let _ = open::that(parent);
        }
    }
    Value::Null
}

#[tauri::command]
fn settings_get(state: State<'_, AppState>) -> Value {
    state.store.get_settings()
}

#[tauri::command]
fn settings_save(state: State<'_, AppState>, req: Value) -> Value {
    let saved = state.store.save_settings(&req);
    // 只有改了「手机联动」设置才需要重启内置 HTTP 服务。
    // 侧栏宽度 / 终端字号 / 上次视图这类设置频繁保存，不能动不动就把手机服务
    // 停掉重开（SSE 会断线、端口会闪断，正在跑的连接直接失败）。
    if req.get("mobile").is_some() {
        start_remote(&state);
    }
    saved
}

#[tauri::command]
fn providers_list(state: State<'_, AppState>) -> Value {
    state.store.list_suppliers()
}

#[tauri::command]
fn providers_active(state: State<'_, AppState>) -> Value {
    state.store.get_active_supplier().unwrap_or(Value::Null)
}

#[tauri::command]
fn providers_set_active(state: State<'_, AppState>, req: Value) -> Value {
    let id = req.as_str().unwrap_or("");
    state.store.set_active_supplier(id).unwrap_or(Value::Null)
}

#[tauri::command]
fn suppliers_list(state: State<'_, AppState>) -> Value {
    state.store.list_suppliers()
}

#[tauri::command]
fn suppliers_active(state: State<'_, AppState>) -> Value {
    state.store.get_active_supplier().unwrap_or(Value::Null)
}

#[tauri::command]
fn suppliers_set_active(state: State<'_, AppState>, req: Value) -> Value {
    let id = req.as_str().unwrap_or("");
    state.store.set_active_supplier(id).unwrap_or(Value::Null)
}

#[tauri::command]
fn suppliers_upsert(state: State<'_, AppState>, req: Value) -> Result<Value, String> {
    state.store.upsert_supplier(&req)
}

#[tauri::command]
fn suppliers_remove(state: State<'_, AppState>, req: Value) -> Value {
    let id = req.as_str().unwrap_or("");
    state.store.remove_supplier(id)
}

#[tauri::command]
fn templates_list(state: State<'_, AppState>) -> Value {
    state.store.list_templates()
}

#[tauri::command]
fn pins_list(state: State<'_, AppState>) -> Value {
    state.store.list_pinned()
}

#[tauri::command]
fn pins_add(state: State<'_, AppState>, req: Value) -> Value {
    state.store.add_pinned(&req)
}

#[tauri::command]
fn pins_remove(state: State<'_, AppState>, req: Value) -> Value {
    let id = req.as_str().unwrap_or("");
    state.store.remove_pinned(id)
}

#[tauri::command]
fn push_set(state: State<'_, AppState>, req: Value) -> Value {
    let session_id = jstr(&req, "sessionId");
    let on = req.get("on").map(truthy).unwrap_or(false);
    let enabled = state.store.set_session_push(&session_id, on);
    {
        let mut m = lock_safe(&state.manager);
        m.notify_update(&session_id);
    }
    json!(enabled)
}

#[tauri::command]
fn push_list(state: State<'_, AppState>) -> Value {
    state.store.list_session_push()
}

#[tauri::command]
async fn notify_test(state: State<'_, AppState>, req: Value) -> Result<Value, String> {
    let settings = state.store.get_settings();
    let cfg = settings.get("mobile").cloned().unwrap_or_else(|| json!({}));
    let host = jstr_or(&cfg, "host", "127.0.0.1");
    let port = cfg.get("port").and_then(|v| v.as_f64()).unwrap_or(8777.0) as i64;
    let public_url = jstr(&cfg, "publicUrl");
    let url = if !public_url.is_empty() {
        public_url
    } else {
        format!("http://{}:{}/", host, port)
    };
    let mut msg = Map::new();
    msg.insert("title".into(), json!("AgentHub 测试推送"));
    msg.insert("body".into(), json!("推送通道正常 ✓  （这是测试消息）"));
    msg.insert("group".into(), json!("AgentHub"));
    msg.insert("level".into(), json!("active"));
    msg.insert("url".into(), json!(url));
    if let Some(obj) = req.as_object() {
        for (k, v) in obj {
            msg.insert(k.clone(), v.clone());
        }
    }
    let res = notify::push(&cfg, &Value::Object(msg)).await;
    Ok(res)
}

#[tauri::command]
fn clipboard_read() -> Value {
    let text = arboard::Clipboard::new()
        .and_then(|mut c| c.get_text())
        .unwrap_or_default();
    json!(text)
}

#[tauri::command]
fn clipboard_write(req: Value) -> Value {
    let text = req.as_str().unwrap_or("").to_string();
    let ok = match arboard::Clipboard::new() {
        Ok(mut c) => c.set_text(text).is_ok(),
        Err(_) => false,
    };
    json!(ok)
}

#[tauri::command]
async fn quota_fetch(state: State<'_, AppState>, req: Value) -> Result<Value, String> {
    let supplier_id = req.as_str().unwrap_or("");
    let sup = state
        .store
        .get_supplier(supplier_id)
        .or_else(|| state.store.get_active_supplier());
    let Some(sup) = sup else {
        return Ok(json!({ "ok": false, "error": "还没有配置供应商" }));
    };
    let cfgs = as_array(sup.get("companyConfigs"));
    let cfg = cfgs.iter().find(|c| {
        let t = jstr(c, "tool").to_lowercase();
        t == "claude-code" || t == "claude"
    });
    let base_url = cfg
        .map(|c| jstr(c, "baseUrl"))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| jstr(&sup, "baseUrl"));
    let token = jstr(&sup, "token");
    Ok(quota::fetch_quota(&token, &base_url).await)
}

#[tauri::command]
async fn usage_scan(state: State<'_, AppState>, req: Value) -> Result<Value, String> {
    let days = req.as_i64().unwrap_or(30);
    // 扫描要读大量 transcript 文件（同步 IO）：扔到阻塞线程池，别占着 async 运行时
    // —— 否则扫描期间配额查询、手机推送、HTTP 服务都会被拖住。
    let mut res = tauri::async_runtime::spawn_blocking(move || usage::scan_usage(days))
        .await
        .unwrap_or_else(|_| json!({ "ok": false, "error": "用量扫描失败" }));
    if let Some(entries) = res.get("entries").and_then(|v| v.as_array()).cloned() {
        let start = entries.len().saturating_sub(5000);
        for e in &entries[start..] {
            let model = jstr(e, "model");
            let day = jstr(e, "day");
            let at = e.get("at").and_then(|v| v.as_i64()).unwrap_or(0);
            let input = e.get("input").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let output = e.get("output").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let cache_read = e.get("cacheRead").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let cache_write = e.get("cacheWrite").and_then(|v| v.as_f64()).unwrap_or(0.0);
            state
                .store
                .record_usage(&model, &day, at, input, output, cache_read, cache_write);
        }
        state.store.persist_usage();
    }
    res["ledger"] = state.store.get_usage();
    Ok(res)
}

#[tauri::command]
fn usage_get(state: State<'_, AppState>) -> Value {
    state.store.get_usage()
}

#[tauri::command]
fn usage_reset(state: State<'_, AppState>) -> Value {
    state.store.reset_usage()
}

#[tauri::command]
fn migrate_scan(req: Value) -> Value {
    let root = req.as_str().filter(|s| !s.is_empty()).map(|s| s.to_string());
    migrate::scan(root.as_deref())
}

#[tauri::command]
fn migrate_suppliers(state: State<'_, AppState>, req: Value) -> Value {
    let file = req.as_str().filter(|s| !s.is_empty()).map(|s| s.to_string());
    let target = match file {
        Some(f) => Some(PathBuf::from(f)),
        None => {
            let dir = migrate::detect_cmd_manager_dir();
            suppliers::find_workbook(dir.as_ref().map(|d| d.to_string_lossy().to_string()).as_deref())
        }
    };
    let Some(target) = target else {
        return json!({ "ok": false, "error": "没找到 llm_supplier.xlsx" });
    };
    let wb = suppliers::read_workbook(&target);
    if wb.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return wb;
    }
    let scan = json!({
        "suppliers": wb.get("suppliers").cloned().unwrap_or(json!([])),
        "agents": wb.get("agents").cloned().unwrap_or(json!([])),
        "schedules": wb.get("schedules").cloned().unwrap_or(json!([]))
    });
    let res = state.store.apply_import(&scan);
    json!({
        "ok": true,
        "source": target.to_string_lossy(),
        "suppliers": as_array(wb.get("suppliers")).len(),
        "agents": as_array(wb.get("agents")).len(),
        "schedules": as_array(wb.get("schedules")).len(),
        "res": res
    })
}

#[tauri::command]
fn migrate_apply(state: State<'_, AppState>, req: Value) -> Value {
    state.store.apply_import(&req)
}

#[tauri::command]
fn projects_list(state: State<'_, AppState>) -> Value {
    state.store.list_projects()
}

#[tauri::command]
fn projects_add(state: State<'_, AppState>, req: Value) -> Value {
    let dir = req.as_str().unwrap_or("");
    state.store.add_project(dir)
}

#[tauri::command]
fn projects_remove(state: State<'_, AppState>, req: Value) -> Value {
    let dir = req.as_str().unwrap_or("");
    state.store.remove_project(dir)
}

/// 用户点了「关闭确认」里的确定：放行关闭并退出。
/// 走 app.exit → 触发 RunEvent::Exit（先 save_now 再 kill_all）。
#[tauri::command]
fn app_exit(state: State<'_, AppState>) -> Value {
    state.force_close.store(true, Ordering::SeqCst);
    state.app.exit(0);
    json!(true)
}

/// 测试供应商的 API Token 是否可用：GET {origin}/v1/models。
/// 返回 { ok, status?, url?, message }，供「编辑供应商 → 测试连接」用。
#[tauri::command]
async fn supplier_test(req: Value) -> Result<Value, String> {
    let token = jstr(&req, "token").trim().to_string();
    let base_url = jstr(&req, "baseUrl").trim().to_string();
    if token.is_empty() {
        return Ok(json!({ "ok": false, "message": "请先填写 API Token" }));
    }
    // 由 baseUrl 推 origin：https://api.xxx.com/anthropic → https://api.xxx.com
    let mut origin = base_url.trim_end_matches('/').to_string();
    if let Some(scheme_end) = origin.find("://") {
        let rest_start = scheme_end + 3;
        if let Some(slash) = origin[rest_start..].find('/') {
            origin.truncate(rest_start + slash);
        }
    }
    let mut urls: Vec<String> = Vec::new();
    if !origin.is_empty() {
        urls.push(format!("{}/v1/models", origin));
    }
    let b = base_url.trim_end_matches('/').to_string();
    if b.ends_with("/v1") {
        urls.push(format!("{}/models", b));
    } else if !b.is_empty() {
        let extra = format!("{}/models", b);
        if !urls.contains(&extra) {
            urls.push(extra);
        }
    }
    if urls.is_empty() {
        return Ok(json!({ "ok": false, "message": "这家供应商没配 Base URL，没法测试连接" }));
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;
    let mut last = String::new();
    for u in &urls {
        match client
            .get(u)
            .header("Authorization", format!("Bearer {}", token))
            .send()
            .await
        {
            Ok(res) => {
                let code = res.status().as_u16();
                if res.status().is_success() {
                    return Ok(json!({
                        "ok": true, "status": code, "url": u,
                        "message": format!("连接成功（HTTP {}，Key 有效）", code)
                    }));
                }
                if code == 401 || code == 403 {
                    return Ok(json!({
                        "ok": false, "status": code, "url": u,
                        "message": format!("Key 无效或无权限（HTTP {}）", code)
                    }));
                }
                last = format!("HTTP {}（{}）", code, u);
            }
            Err(e) => {
                last = format!("请求失败：{}", e);
            }
        }
    }
    Ok(json!({ "ok": false, "message": format!("连接失败：{}", last) }))
}

/// 把前端整理好的终端输出文本弹窗选路径保存成 .txt/.log。
#[tauri::command]
async fn sessions_export(req: Value) -> Result<Value, String> {
    let name = jstr_or(&req, "name", "agenthub-session.txt");
    let text = jstr(&req, "text");
    if text.is_empty() {
        return Ok(json!({ "ok": false, "error": "没有可导出的输出" }));
    }
    let picked = tauri::async_runtime::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_title("导出会话输出")
            .set_file_name(&name)
            .add_filter("文本文件", &["txt", "log"])
            .save_file()
    })
    .await
    .unwrap_or(None);
    match picked {
        Some(p) => match std::fs::write(&p, text.as_bytes()) {
            Ok(_) => Ok(json!({ "ok": true, "path": p.to_string_lossy() })),
            Err(e) => Ok(json!({ "ok": false, "error": format!("写入失败：{}", e) })),
        },
        None => Ok(json!({ "ok": false, "canceled": true })),
    }
}

/// 恢复上次保存的窗口位置 / 大小 / 最大化状态。
/// 位置要在某块屏幕内才恢复（换过显示器/改过分辨率时不至于把窗口扔到屏幕外）。
fn restore_window_state(win: &tauri::WebviewWindow, st: &Value) {
    let w = st.get("width").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let h = st.get("height").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    if w >= 600 && h >= 400 {
        let _ = win.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(w, h)));
    }
    let x = st.get("x").and_then(|v| v.as_i64());
    let y = st.get("y").and_then(|v| v.as_i64());
    if let (Some(x), Some(y)) = (x, y) {
        let visible = win
            .available_monitors()
            .map(|ms| {
                ms.iter().any(|m| {
                    let p = m.position();
                    let s = m.size();
                    let (mx, my) = (p.x as i64, p.y as i64);
                    x + 120 > mx
                        && x < mx + s.width as i64 - 80
                        && y + 60 > my
                        && y < my + s.height as i64 - 60
                })
            })
            .unwrap_or(false);
        if visible {
            let _ = win.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
                x as i32, y as i32,
            )));
        }
    }
    if st.get("maximized").and_then(|v| v.as_bool()) == Some(true) {
        let _ = win.maximize();
    }
}

/// 后台轮询窗口状态：位置 / 大小 / 最大化有变化就写回 settings.windowState（节流：变了才写）。
fn watch_window_state(win: tauri::WebviewWindow, store: Arc<store::Store>, mut last: Value) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(800));
        if win.is_minimized().unwrap_or(false) {
            continue;
        }
        let maximized = win.is_maximized().unwrap_or(false);
        let mut next = if last.is_object() { last.clone() } else { json!({}) };
        // 最大化时外框尺寸就是全屏尺寸，不能拿它覆盖「普通状态」下的位置/大小
        if !maximized {
            if let Ok(p) = win.outer_position() {
                next["x"] = json!(p.x);
                next["y"] = json!(p.y);
            }
            if let Ok(s) = win.outer_size() {
                next["width"] = json!(s.width);
                next["height"] = json!(s.height);
            }
        }
        next["maximized"] = json!(maximized);
        if next != last {
            let _ = store.save_settings(&json!({ "windowState": next.clone() }));
            last = next;
        }
    });
}

/* ================================================================== */

fn main() {
    // reqwest 会自动读环境变量里的 HTTPS_PROXY（Clash Verge 指向 127.0.0.1:7897），
    // 而那些站点在 Clash 里是直连规则 —— 走代理会 TLS 握手失败。
    // 这里先摘掉这些变量，要用代理再显式设 AGENTHUB_PROXY。
    notify::disable_env_proxy();

    let builder = tauri::Builder::default();

    // 单实例：重复启动只聚焦已有窗口。
    // AGENTHUB_ALLOW_MULTIPLE=1 可关掉它（自测时需要与正式实例并存）。
    let builder = match std::env::var("AGENTHUB_ALLOW_MULTIPLE") {
        Ok(v) if v == "1" || v.eq_ignore_ascii_case("true") => builder,
        _ => builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        })),
    };

    builder
        .setup(|app| {
            let dir = data_dir();
            let _ = std::fs::create_dir_all(&dir);
            commands::resolve_tools();
            let store = Arc::new(store::Store::new(&dir));

            let app_handle = app.handle().clone();
            // 装 panic hook：崩了要能查（GUI 程序没 stderr，用户只看到「闪退」）
            install_panic_hook(app_handle.clone());
            let remote_ctx: Arc<Mutex<Option<Arc<remote::RemoteCtx>>>> = Arc::new(Mutex::new(None));

            let sink: sessions::EventSink = {
                let app_for_sink = app_handle.clone();
                let slot = remote_ctx.clone();
                Arc::new(move |evt: Value| {
                    let _ = app_for_sink.emit("session:event", evt.clone());
                    let ctx_opt = lock_safe(&slot).clone();
                    let Some(ctx) = ctx_opt else { return };
                    let kind = evt.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    if kind == "data" {
                        ctx.broadcast(
                            "data",
                            json!({
                                "id": evt.get("id").cloned().unwrap_or(Value::Null),
                                "data": evt.get("data").cloned().unwrap_or(Value::Null)
                            }),
                        );
                    } else if kind == "exit" {
                        let id = jstr(&evt, "id");
                        ctx.broadcast("exit", json!({ "id": id }));
                        let cfg = ctx
                            .store
                            .get_settings()
                            .get("mobile")
                            .cloned()
                            .unwrap_or_else(|| json!({}));
                        let task_level = jstr_or(&cfg, "granularity", "task") != "turn";
                        let allow = ctx.store.push_enabled_for(&id);
                        let notify_exit = cfg.get("notifyExit").map(truthy).unwrap_or(false);
                        if notify_exit && allow && task_level {
                            let name = jstr(&evt, "name");
                            let model = jstr(&evt, "model");
                            let tool = jstr(&evt, "tool");
                            let label = if model.is_empty() { tool } else { model };
                            let body = format!("{}（{}）整个任务已结束", name, label);
                            let ctx2 = ctx.clone();
                            tauri::async_runtime::spawn(async move {
                                let _ = ctx2
                                    .push_to_phone(json!({
                                        "title": "任务完成", "body": body, "group": "AgentHub"
                                    }))
                                    .await;
                            });
                        }
                    } else if kind == "idle" {
                        // 空闲提醒：会话连着 idleMinutes 分钟没有新输出，推一次
                        let id = jstr(&evt, "id");
                        let cfg = ctx
                            .store
                            .get_settings()
                            .get("mobile")
                            .cloned()
                            .unwrap_or_else(|| json!({}));
                        let notify_idle = cfg.get("notifyIdle").map(truthy).unwrap_or(false);
                        let allow = ctx.store.push_enabled_for(&id);
                        if notify_idle && allow {
                            let name = jstr(&evt, "name");
                            let model = jstr(&evt, "model");
                            let tool = jstr(&evt, "tool");
                            let label = if model.is_empty() { tool } else { model };
                            let mins = evt.get("minutes").and_then(|v| v.as_i64()).unwrap_or(10);
                            let body = format!("{}（{}）已经 {} 分钟没有新输出了", name, label, mins);
                            let ctx2 = ctx.clone();
                            tauri::async_runtime::spawn(async move {
                                let _ = ctx2
                                    .push_to_phone(json!({
                                        "title": "会话空闲", "body": body, "group": "AgentHub"
                                    }))
                                    .await;
                            });
                        }
                    }
                })
            };

            let manager = Arc::new(Mutex::new(sessions::SessionManager::new(
                store.clone(),
                sink,
                Some(dir.join("sessions.json")),
            )));
            {
                let mut m = lock_safe(&manager);
                m.bind_self(Arc::downgrade(&manager));
            }

            // 自动恢复上次跑着的会话：把对话接上，不用手动点一下。
            // 延后启动，等 WebView 起来（PTY 的尺寸要和终端实际尺寸一致）。
            {
                let mgr = manager.clone();
                let store_for_resume = store.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(1500));
                    // 用户可以在设置里关掉自动恢复
                    let enabled = {
                        let st = store_for_resume.get_settings();
                        st.get("autoResume").map(truthy).unwrap_or(true)
                    };
                    if !enabled {
                        return;
                    }
                    let resumed = {
                        let mut m = lock_safe(&mgr);
                        m.auto_resume()
                    };
                    if !resumed.is_empty() {
                        crate::util::log_line(&format!(
                            "自动恢复会话 {} 个: {}",
                            resumed.len(),
                            resumed.join(", ")
                        ));
                    }
                });
            }

            // 窗口状态记忆：恢复上次的位置/大小/最大化，并在后台轮询保存变化
            let force_close = Arc::new(AtomicBool::new(false));
            if let Some(win) = app.get_webview_window("main") {
                let saved_win = store
                    .get_settings()
                    .get("windowState")
                    .cloned()
                    .unwrap_or(Value::Null);
                if saved_win.is_object() {
                    restore_window_state(&win, &saved_win);
                }
                watch_window_state(win.clone(), store.clone(), saved_win);
                // 有会话在跑时点关闭：先拦下来让前端确认，避免误点一下把所有 CLI 会话杀掉
                let mgr_close = manager.clone();
                let app_close = app_handle.clone();
                let force_close_c = force_close.clone();
                win.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        if force_close_c.load(Ordering::SeqCst) {
                            return;
                        }
                        let running = {
                            let m = lock_safe(&mgr_close);
                            m.running_count()
                        };
                        if running > 0 {
                            api.prevent_close();
                            let _ = app_close.emit("close:requested", json!({ "running": running }));
                        }
                    }
                });
            }

            let state = AppState {
                store,
                manager,
                remote: Mutex::new(None),
                remote_ctx,
                app: app_handle,
                force_close,
            };
            start_remote(&state);
            app.manage(state);

            // 定时任务：每 30 秒扫一遍到期的 schedules
            scheduler::spawn(
                app.state::<AppState>().store.clone(),
                app.state::<AppState>().manager.clone(),
            );

            // 开发用：AGENTHUB_AUTOSTART="目录|工具" 启动时自动开一个会话
            if let Ok(spec) = std::env::var("AGENTHUB_AUTOSTART") {
                if !spec.is_empty() {
                    let mgr = app.state::<AppState>().manager.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(1200));
                        let mut parts = spec.splitn(2, '|');
                        let dir = parts.next().unwrap_or("").to_string();
                        let tool = parts.next().unwrap_or("cmd").to_string();
                        let cwd = if dir.is_empty() {
                            std::env::current_dir()
                                .map(|p| p.to_string_lossy().to_string())
                                .unwrap_or_default()
                        } else {
                            dir
                        };
                        let res = {
                            let mut m = lock_safe(&mgr);
                            m.start(&json!({ "cwd": cwd, "tool": tool, "cols": 100, "rows": 30 }))
                        };
                        if let Err(err) = res {
                            eprintln!("[agenthub] autostart failed: {err}");
                        }
                    });
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            sessions_list,
            sessions_snapshot,
            sessions_resume,
            sessions_start,
            sessions_stop,
            sessions_remove,
            sessions_write,
            sessions_resize,
            sessions_note,
            sessions_rename,
            sessions_set_model,
            sessions_history,
            sessions_export,
            sessions_subagents,
            sessions_subagent_chat,
            sessions_fork,
            workspaces_get,
            workspace_set,
            mcp_list,
            schedules_list,
            schedules_save,
            schedules_delete,
            mobile_firewall_status,
            mobile_firewall_allow,
            mobile_console_url,
            sessions_open_console,
            sessions_open_external,
            dialog_pick_dir,
            shell_open_path,
            shell_show_item,
            settings_get,
            settings_save,
            providers_list,
            providers_active,
            providers_set_active,
            suppliers_list,
            suppliers_active,
            suppliers_set_active,
            suppliers_upsert,
            suppliers_remove,
            templates_list,
            pins_list,
            pins_add,
            pins_remove,
            push_set,
            push_list,
            notify_test,
            clipboard_read,
            clipboard_write,
            quota_fetch,
            supplier_test,
            usage_scan,
            usage_get,
            usage_reset,
            migrate_scan,
            migrate_suppliers,
            migrate_apply,
            projects_list,
            projects_add,
            projects_remove,
            app_exit
        ])
        .build(tauri::generate_context!())
        .unwrap_or_else(|err| {
            // 构建失败不要再 panic（GUI 程序 panic = 用户只看到「闪退」）：
            // 记下原因，给出可读提示，然后安静退出。
            let msg = format!("AgentHub 启动失败：{err}");
            eprintln!("{msg}");
            let log = data_dir().join("agenthub.log");
            let _ = std::fs::create_dir_all(data_dir());
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&log)
            {
                use std::io::Write;
                let _ = writeln!(f, "[{}] {msg}", now_ms());
            }
            std::process::exit(1);
        })
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<AppState>() {
                    if let Ok(mut m) = state.manager.lock() {
                        // 退出前先落一次盘：会话列表和终端输出都要留住，
                        // 不然重开 App 就只剩一个空会话
                        m.save_now();
                        m.kill_all();
                    }
                }
            }
        });
}
