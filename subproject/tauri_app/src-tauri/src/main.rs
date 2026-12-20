#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod history;
mod lockutil;
mod migrate;
mod notify;
mod quota;
mod remote;
mod sessions;
mod store;
mod suppliers;
mod usage;
mod util;

use serde_json::{json, Map, Value};
use std::path::PathBuf;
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
    let cfg = settings.get("mobile").cloned().unwrap_or_else(|| json!({}));
    // 控制台服务和推送是两回事：服务默认开着，推送默认关
    if cfg.get("service").and_then(|v| v.as_bool()) == Some(false) {
        return;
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
fn sessions_history(req: Value) -> Value {
    let cwd = jstr(&req, "cwd");
    let tool = jstr_or(&req, "tool", "claude");
    let cli_session_id = jstr(&req, "cliSessionId");
    let limit = req.get("limit").and_then(|v| v.as_u64()).unwrap_or(60) as usize;
    history::read_conversation(&cwd, &tool, &cli_session_id, if limit == 0 { 60 } else { limit })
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
        let _ = std::process::Command::new("explorer.exe")
            .arg(format!("/select,{}", p))
            .spawn();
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
    start_remote(&state);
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
    let mut res = usage::scan_usage(days);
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

            let state = AppState {
                store,
                manager,
                remote: Mutex::new(None),
                remote_ctx,
                app: app_handle,
            };
            start_remote(&state);
            app.manage(state);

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
            usage_scan,
            usage_get,
            usage_reset,
            migrate_scan,
            migrate_suppliers,
            migrate_apply,
            projects_list,
            projects_add,
            projects_remove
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
