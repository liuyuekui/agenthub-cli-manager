//! 手机联动：内置 HTTP 服务 + 手机控制台 + 命令入口 + hook 接收（对齐 `src/remote.js`）。
//!
//!   GET  /                       手机控制台
//!   GET  /api/sessions           会话列表
//!   GET  /api/sessions/{id}      会话详情（含最近输出）
//!   POST /api/sessions/{id}/input  {text, enter}
//!   POST /api/sessions/start      {cwd, tool, supplierId, model}
//!   POST /api/sessions/{id}/stop
//!   POST /api/command             {cmd}
//!   POST /api/hook                Claude Code hook 事件
//!   GET  /api/events              SSE

use crate::lockutil::*;
use crate::notify;
use crate::sessions::SessionManager;
use crate::store::Store;
use crate::util::*;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::stream::Stream;
use serde_json::{json, Map, Value};
use std::collections::VecDeque;
use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{broadcast, watch};
use tauri::Emitter;

pub struct RemoteCtx {
    pub manager: Arc<Mutex<SessionManager>>,
    pub store: Arc<Store>,
    pub tx: broadcast::Sender<(String, String)>,
    pub app: tauri::AppHandle,
    pub last_command: Mutex<String>,
    pub ntfy_cursor: Mutex<Option<String>>,
    /// 手机指令幂等去重：(会话 id, requestId)，只记最近 200 条
    pub recent_inputs: Mutex<VecDeque<(String, String)>>,
}

/// 本机局域网 IPv4（UDP connect 技巧，不发任何包）；拿不到返回 None
fn lan_ipv4() -> Option<String> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:80").ok()?;
    let ip = sock.local_addr().ok()?.ip();
    if ip.is_loopback() || ip.is_unspecified() {
        return None;
    }
    Some(ip.to_string())
}

/// 控制台地址：优先用户配的 publicUrl（外网 / 内网穿透）；否则 host:port，
/// host 是 0.0.0.0 / 空 / 通配时换成本机局域网 IP（0.0.0.0 手机可连不上）；
/// 末尾带上访问令牌，手机点链接直接就能用控制台。
pub fn console_url_for(settings: &Value) -> String {
    let cfg = settings.get("mobile").cloned().unwrap_or_else(|| json!({}));
    let public_url = jstr(&cfg, "publicUrl");
    let port = cfg.get("port").and_then(|v| v.as_f64()).unwrap_or(8777.0) as i64;
    let mut url = if !public_url.is_empty() {
        public_url
    } else {
        let host_raw = jstr_or(&cfg, "host", "127.0.0.1");
        let host = if host_raw.is_empty() || host_raw == "0.0.0.0" || host_raw == "::" {
            lan_ipv4().unwrap_or_else(|| "127.0.0.1".to_string())
        } else {
            host_raw
        };
        format!("http://{}:{}/", host, port)
    };
    let token = jstr(&cfg, "authToken");
    if !token.is_empty() && !url.contains("token=") {
        url.push_str(if url.contains('?') { "&" } else { "?" });
        url.push_str("token=");
        url.push_str(&token);
    }
    url
}

/// 从 PermissionRequest hook 的 tool_input 里挑一句人话摘要
fn approval_summary(input: Option<&Value>) -> String {
    let Some(v) = input else { return String::new() };
    if !v.is_object() {
        return String::new();
    }
    for k in ["command", "file_path", "path", "notebook_path", "pattern", "url", "description"] {
        if let Some(s) = v.get(k).and_then(|x| x.as_str()) {
            if !s.trim().is_empty() {
                return s.trim().chars().take(140).collect();
            }
        }
    }
    let js = serde_json::to_string(v).unwrap_or_default();
    js.chars().take(140).collect()
}

pub struct RemoteRuntime {
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    stop_watch: watch::Sender<bool>,
}

impl RemoteRuntime {
    pub fn stop(&mut self) {
        let _ = self.stop_watch.send(true);
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
    }
}

impl Drop for RemoteRuntime {
    fn drop(&mut self) {
        self.stop();
    }
}

fn summary(view: &Value) -> Value {
    json!({
        "id": jstr(view, "id"),
        "name": jstr(view, "name"),
        "cwd": jstr(view, "cwd"),
        "tool": jstr(view, "tool"),
        "model": jstr(view, "model"),
        "supplier": jstr(view, "supplierName"),
        "status": jstr(view, "status"),
        "startedAt": view.get("startedAt").cloned().unwrap_or(Value::Null),
        "lastActivityAt": view.get("lastActivityAt").cloned().unwrap_or(Value::Null),
        "note": jstr(view, "note"),
        "pid": view.get("pid").cloned().unwrap_or(Value::Null),
        "pendingApproval": view.get("pendingApproval").cloned().unwrap_or(Value::Null)
    })
}

impl RemoteCtx {
    fn sessions(&self) -> Vec<Value> {
        let views = {
            let m = lock_safe(&self.manager);
            m.list()
        };
        as_array(Some(&views)).iter().map(summary).collect()
    }

    /// 有新输出 / 状态变化时，通知所有 SSE 客户端
    pub fn broadcast(&self, event: &str, data: Value) {
        let payload = serde_json::to_string(&data).unwrap_or_else(|_| "null".to_string());
        let _ = self.tx.send((event.to_string(), payload));
    }

    fn mobile_cfg(&self) -> Value {
        let settings = self.store.get_settings();
        settings.get("mobile").cloned().unwrap_or_else(|| json!({}))
    }



    /// 手机控制台地址：写进推送里，点通知直接进控制台
    pub fn console_url(&self) -> String {
        console_url_for(&self.store.get_settings())
    }

    /// 推送到手机（自动带上控制台地址）
    pub async fn push_to_phone(&self, msg: Value) -> Value {
        let cfg = self.mobile_cfg();
        if !cfg.get("enabled").map(truthy).unwrap_or(false) {
            return json!({ "ok": false, "error": "手机联动没开" });
        }
        let mut merged = Map::new();
        merged.insert("url".into(), json!(self.console_url()));
        if let Some(obj) = msg.as_object() {
            for (k, v) in obj {
                merged.insert(k.clone(), v.clone());
            }
        }
        notify::push(&cfg, &Value::Object(merged)).await
    }

    fn granularity(&self) -> &'static str {
        let cfg = self.mobile_cfg();
        if jstr(&cfg, "granularity") == "turn" {
            "turn"
        } else {
            "task"
        }
    }

    /// 这个会话是否开了推送？
    ///
    /// 注意：推送开关是按 **AgentHub 的会话 id**（`s_xxx`）存的，
    /// 但 hook 事件带来的是 **CLI 的 session_id**（Claude 是 UUID）——
    /// 两者不是一个东西，直接拿 hook 的 id 去查表永远查不到。
    /// 所以先用 cliSessionId 反查出会话 id，再判断。
    fn push_allowed(&self, session_id: &str) -> bool {
        let cfg = self.mobile_cfg();
        if !cfg.get("enabled").map(truthy).unwrap_or(false) {
            return false;
        }
        if cfg.get("allSessions").map(truthy).unwrap_or(false) {
            return true;
        }
        let sp = match cfg.get("sessionPush") {
            Some(v) => v,
            None => return false,
        };
        // 直接命中（hook 带来的就是 AgentHub 会话 id）
        if sp.get(session_id).map(truthy).unwrap_or(false) {
            return true;
        }
        // 反查：CLI 的 session_id → AgentHub 会话 id
        let views = {
            let m = lock_safe(&self.manager);
            m.list()
        };
        let list = as_array(Some(&views));
        if let Some(s) = list
            .iter()
            .find(|x| jstr(x, "cliSessionId") == session_id)
        {
            return sp.get(jstr(s, "id")).map(truthy).unwrap_or(false);
        }
        false
    }



    /// Claude Code hook 事件
    pub async fn handle_hook(&self, body: &Value) -> Value {
        let session_id = jstr(body, "session_id");
        let kind = {
            let k = jstr(body, "hook_event_name");
            if !k.is_empty() { k } else { jstr(body, "hook_event") }
        };
        let views = {
            let m = lock_safe(&self.manager);
            m.list()
        };
        let list = as_array(Some(&views));
        let s = list
            .iter()
            .find(|x| jstr(x, "cliSessionId") == session_id)
            .or_else(|| list.iter().find(|x| jstr(x, "id") == session_id))
            .cloned();
        let where_ = match &s {
            Some(v) => {
                let m = jstr(v, "model");
                let t = jstr(v, "tool");
                format!("{} · {}", jstr(v, "name"), if m.is_empty() { t } else { m })
            }
            None => {
                if session_id.is_empty() {
                    "未知会话".to_string()
                } else {
                    session_id.clone()
                }
            }
        };

        let (title, text, level, mut push) = match kind.as_str() {
            "Stop" => {
                // 这一轮结束了：之前挂着的待审批状态作废
                {
                    let mut m = lock_safe(&self.manager);
                    m.set_approval_by_cli(&session_id, None);
                }
                let last = body
                    .get("last_assistant_message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let cut: String = last.chars().take(800).collect();
                let text = if !cut.is_empty() {
                    cut
                } else {
                    format!("{} 已结束本轮", where_)
                };
                ("对话完成".to_string(), text, "active".to_string(), self.granularity() == "turn")
            }
            "PermissionRequest" => {
                let tool_name = {
                    let t = jstr(body, "tool_name");
                    if t.is_empty() { "工具".to_string() } else { t }
                };
                let summary = approval_summary(body.get("tool_input"));
                {
                    let mut m = lock_safe(&self.manager);
                    m.set_approval_by_cli(
                        &session_id,
                        Some(json!({ "tool": tool_name, "summary": summary, "at": now_ms() })),
                    );
                }
                (
                    "需要你确认".to_string(),
                    format!(
                        "{}\n{} 需要批准{}\n回复数字或 y/n 即可",
                        where_,
                        tool_name,
                        if summary.is_empty() { String::new() } else { format!("：{}", summary) }
                    ),
                    "timeSensitive".to_string(),
                    true,
                )
            }
            "Notification" => {
                let message = {
                    let m = jstr(body, "message");
                    if m.is_empty() { "终端在等你输入".to_string() } else { m }
                };
                (
                    "需要你看看".to_string(),
                    format!("{}\n{}", where_, message),
                    "active".to_string(),
                    true,
                )
            }
            _ => {
                let js = serde_json::to_string(body).unwrap_or_default();
                (
                    "AgentHub".to_string(),
                    js.chars().take(400).collect(),
                    "active".to_string(),
                    false,
                )
            }
        };

        // 允许推送的判断：优先用反查到的 AgentHub 会话 id；
        // 找不到会话时退回用 hook 带来的 id（这样「所有会话都推」仍然生效）
        let allow = match &s {
            Some(v) => self.push_allowed(&jstr(v, "id")),
            None => self.push_allowed(&session_id),
        };
        if !allow {
            push = false;
        }

        let at = now_ms();
        // 桌面端也要知道 hook 事件（完成提醒 / 待确认提醒）：单独 emit 给前端，手机推送开关不影响它
        let hub_id = s.as_ref().map(|v| jstr(v, "id")).unwrap_or_default();
        let _ = self.app.emit(
            "hook:event",
            json!({
                "kind": kind,
                "sessionId": hub_id,
                "cliSessionId": session_id,
                "title": title,
                "text": text,
                "at": at
            }),
        );
        self.broadcast(
            "hook",
            json!({ "kind": kind, "sessionId": session_id, "title": title, "text": text, "at": at, "pushed": push }),
        );
        if push {
            // 推送放到后台任务里跑 —— 绝不能阻塞 hook 响应：
            // Bark/ntfy 是公网请求，慢一点就会拖过 curl 的超时（Claude Code 会认为 hook 失败），
            // 「Stop」事件也会迟迟不返回。
            let cfg = self.mobile_cfg();
            let app = self.app.clone();
            // 带上控制台地址 + 会话 id：点通知直接落到对应会话，在手机上给会话下指令
            let mut push_url = self.console_url();
            let hub_id = s.as_ref().map(|v| jstr(v, "id")).unwrap_or_default();
            if !hub_id.is_empty() {
                push_url.push_str(if push_url.contains('?') { "&" } else { "?" });
                push_url.push_str("session=");
                push_url.push_str(&hub_id);
            }
            let payload = json!({
                "title": title, "body": text, "level": level,
                "tags": "robot", "group": "AgentHub",
                "url": push_url
            });
            let title_bg = title.clone();
            tauri::async_runtime::spawn(async move {
                let res = notify::push(&cfg, &payload).await;
                if !(res.get("ok").and_then(|v| v.as_bool()) == Some(true)) {
                    let reason = {
                        let e = jstr(&res, "error");
                        if !e.is_empty() { e } else { jstr(&res, "text") }
                    };
                    let reason = if reason.is_empty() { "未知原因".to_string() } else { reason };
                    let _ = app.emit(
                        "push:result",
                        json!({
                            "ok": false,
                            "msg": format!("{}：推送失败（{}）", title_bg, reason)
                        }),
                    );
                }
            });
        }
        json!({ "kind": kind, "sessionId": session_id, "title": title, "pushed": push })
    }

    /// 执行一条手机命令
    pub async fn run_command(&self, raw: &str) -> Value {
        let cmd = raw.trim().to_string();
        {
            let mut lc = lock_safe(&self.last_command);
            *lc = cmd.clone();
        }
        if cmd.is_empty() {
            return json!({ "reply": "（空命令）" });
        }
        let views = {
            let m = lock_safe(&self.manager);
            m.list()
        };
        let sessions = as_array(Some(&views));
        let running: Vec<&Value> = sessions
            .iter()
            .filter(|s| jstr(s, "status") == "running")
            .collect();
        let target: Option<Value> = running
            .last()
            .copied()
            .or_else(|| sessions.last())
            .cloned();

        // 目标会话已经退出了 → 先把它恢复回来，再把命令发进去。
        // （手机上点「继续」或直接发指令时，常常会话还没在跑）
        let mut target = target;
        if let Some(t) = &target {
            if jstr(t, "status") != "running" {
                let id = jstr(t, "id");
                let resumed = {
                    let mut m = lock_safe(&self.manager);
                    m.resume(&id, None, None)
                };
                match resumed {
                    Ok(v) if !v.is_null() => {
                        // 恢复成功 → 用新的会话信息当目标
                        let fresh = {
                            let views2 = {
                                let m = lock_safe(&self.manager);
                                m.list()
                            };
                            as_array(Some(&views2))
                                .into_iter()
                                .find(|x| jstr(x, "id") == id)
                        };
                        if let Some(f) = fresh {
                            target = Some(f);
                        }
                    }
                    Ok(_) => {}
                    Err(err) => {
                        return self
                            .reply(format!("恢复会话失败：{}", err))
                            .await;
                    }
                }
            }
        }

        // 状态
        if matches!(cmd.to_lowercase().as_str(), "状态" | "status" | "ls" | "列表") {
            let mut lines: Vec<String> = Vec::new();
            for s in &sessions {
                let id = jstr(s, "id");
                let tail_raw = {
                    let m = lock_safe(&self.manager);
                    m.tail(&id, 3)
                };
                let collapsed = regex::Regex::new(r"\s+")
                    .map(|re| re.replace_all(&tail_raw, " ").to_string())
                    .unwrap_or(tail_raw);
                let chars: Vec<char> = collapsed.chars().collect();
                let tail: String = chars[chars.len().saturating_sub(120)..].iter().collect();
                let model_or_tool = {
                    let m = jstr(s, "model");
                    if m.is_empty() { jstr(s, "tool") } else { m }
                };
                lines.push(format!(
                    "· {} [{}] {} @ {}\n  {}",
                    jstr(s, "name"),
                    jstr(s, "status"),
                    model_or_tool,
                    jstr(s, "cwd"),
                    tail
                ));
            }
            let text = if lines.is_empty() { "（还没有会话）".to_string() } else { lines.join("\n\n") };
            return self.reply(text).await;
        }

        // 停止
        if matches!(cmd.to_lowercase().as_str(), "停止" | "stop" | "kill") {
            let Some(t) = &target else { return self.reply("（没有会话）".into()).await };
            let id = jstr(t, "id");
            {
                let mut m = lock_safe(&self.manager);
                m.stop(&id);
            }
            return self
                .reply(format!("已停止：{}", jstr(t, "name")))
                .await;
        }

        // 新建
        if let Some(captures) = regex::Regex::new(r"^新建\s+(.+)$").ok().and_then(|re| re.captures(&cmd).map(|c| c.get(1).unwrap().as_str().trim().to_string())) {
            let cwd = captures;
            let res = {
                let mut m = lock_safe(&self.manager);
                m.start(&json!({ "cwd": cwd, "tool": "claude" }))
            };
            return match res {
                Ok(s) => self.reply(format!("已新建会话：{} @ {}", jstr(&s, "name"), cwd)).await,
                Err(err) => self.reply(format!("新建失败：{}", err)).await,
            };
        }

        // 选 N / 数字
        let mut picked: Option<String> = None;
        if let Ok(re) = regex::Regex::new(r"(?i)^(?:选|选择|answer)\s*([\d.]+)$") {
            if let Some(c) = re.captures(&cmd) {
                picked = Some(c.get(1).unwrap().as_str().to_string());
            }
        }
        if picked.is_none() {
            if let Ok(re) = regex::Regex::new(r"^(\d+)$") {
                if let Some(c) = re.captures(&cmd) {
                    picked = Some(c.get(1).unwrap().as_str().to_string());
                }
            }
        }
        if let Some(n) = picked {
            let Some(t) = &target else { return self.reply("（没有会话）".into()).await };
            let id = jstr(t, "id");
            {
                let mut m = lock_safe(&self.manager);
                m.write(&id, &format!("{}\r", n));
            }
            return self
                .reply(format!("已回复 {} 给 {}", n, jstr(t, "name")))
                .await;
        }

        let lower = cmd.to_lowercase();

        // 同意 / 拒绝 / 中断
        if matches!(lower.as_str(), "y" | "yes" | "同意" | "批准" | "ok") {
            let Some(t) = &target else { return self.reply("（没有会话）".into()).await };
            let id = jstr(t, "id");
            {
                let mut m = lock_safe(&self.manager);
                m.write(&id, "y\r");
            }
            return self.reply(format!("已同意：{}", jstr(t, "name"))).await;
        }
        if matches!(lower.as_str(), "n" | "no" | "拒绝" | "否") {
            let Some(t) = &target else { return self.reply("（没有会话）".into()).await };
            let id = jstr(t, "id");
            {
                let mut m = lock_safe(&self.manager);
                m.write(&id, "n\r");
            }
            return self.reply(format!("已拒绝：{}", jstr(t, "name"))).await;
        }
        if matches!(lower.as_str(), "esc" | "中断" | "ctrl+c") {
            let Some(t) = &target else { return self.reply("（没有会话）".into()).await };
            let id = jstr(t, "id");
            {
                let mut m = lock_safe(&self.manager);
                m.write(&id, "\x03");
            }
            return self.reply(format!("已中断：{}", jstr(t, "name"))).await;
        }

        // 继续 / 其它 → 当成输入
        let Some(t) = &target else { return self.reply("（没有会话）".into()).await };
        let text = if matches!(lower.as_str(), "继续" | "continue" | "go" | "继续吧") {
            "继续".to_string()
        } else {
            cmd.clone()
        };
        let id = jstr(t, "id");
        {
            let mut m = lock_safe(&self.manager);
            m.write(&id, &format!("{}\r", text));
        }
        self.reply(format!("已发给 {}：{}", jstr(t, "name"), text))
            .await
    }

    async fn reply(&self, text: String) -> Value {
        let _ = self
            .push_to_phone(json!({ "title": "AgentHub 回复", "body": text, "group": "AgentHub" }))
            .await;
        self.broadcast("reply", json!({ "text": text, "at": now_ms() }));
        json!({ "reply": text })
    }
}

/* ------------------------------------------------------------------ */
/* HTTP handlers                                                       */
/* ------------------------------------------------------------------ */


/// 给 JSON 响应补上 charset=utf-8
///
/// axum 的 `Json` 只写 `application/json`（没有 charset），
/// Windows PowerShell 之类的客户端会按本地编码解 → 中文变乱码。
async fn add_json_charset(
    req: axum::http::Request<axum::body::Body>,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let res = next.run(req).await;
    let ct = res.headers().get(axum::http::header::CONTENT_TYPE);
    let needs = match ct.and_then(|v| v.to_str().ok()) {
        Some(v) => v.starts_with("application/json") && !v.contains("charset"),
        None => false,
    };
    if !needs {
        return res;
    }
    let (mut parts, body) = res.into_parts();
    parts.headers.insert(
        axum::http::header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static("application/json; charset=utf-8"),
    );
    axum::response::Response::from_parts(parts, body)
}

/// 手机联动服务的访问令牌（settings.mobile.authToken）。
/// 空 = 不校验（兼容旧配置 / 单测）；正常首次启动时 main.rs 会自动生成一个。
fn expected_token(store: &Store) -> String {
    let settings = store.get_settings();
    settings
        .get("mobile")
        .and_then(|m| m.get("authToken"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

/// 极简 percent-decode（`?token=` 用；令牌本身是 base36，一般用不上）
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).ok();
            if let Some(v) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

/// 给 `/api/*` 加访问令牌校验（防本机任意网页越权往终端注入命令）。
///
/// 令牌可以放在 `Authorization: Bearer <token>` 头里，也可以放在 `?token=<token>`
/// 查询参数里（EventSource 不能自定义请求头，只能用查询参数）。
/// 首页 `/` 不校验：控制台页面本身不含敏感数据，页面里的 JS 会带令牌调接口。
async fn require_auth(
    State(ctx): State<Arc<RemoteCtx>>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let path = req.uri().path().to_string();
    if path.starts_with("/api/") {
        let need = expected_token(&ctx.store);
        if !need.is_empty() {
            let hdr = req
                .headers()
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.strip_prefix("Bearer "))
                .unwrap_or("")
                .to_string();
            let qry = req
                .uri()
                .query()
                .and_then(|q| {
                    q.split('&').find_map(|kv| {
                        let mut it = kv.splitn(2, '=');
                        match (it.next(), it.next()) {
                            (Some("token"), Some(v)) => Some(percent_decode(v)),
                            _ => None,
                        }
                    })
                })
                .unwrap_or_default();
            let got = if !hdr.is_empty() { hdr } else { qry };
            if got != need {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({
                        "ok": false,
                        "authRequired": true,
                        "error": "未授权：缺少或错误的访问令牌（token）"
                    })),
                )
                    .into_response();
            }
        }
    }
    next.run(req).await
}

async fn panel() -> Html<&'static str> {
    Html(include_str!("panel.html"))
}

async fn api_sessions(State(ctx): State<Arc<RemoteCtx>>) -> Json<Value> {
    Json(json!({ "ok": true, "sessions": ctx.sessions() }))
}

async fn api_session_detail(
    State(ctx): State<Arc<RemoteCtx>>,
    Path(id): Path<String>,
) -> Json<Value> {
    let found = {
        let m = lock_safe(&ctx.manager);
        let views = m.list();
        let list = as_array(Some(&views));
        list.iter()
            .find(|v| jstr(v, "id") == id)
            .cloned()
            .map(|v| (summary(&v), strip_ansi(&m.tail(&id, 200))))
    };
    match found {
        Some((sum, output)) => Json(json!({ "ok": true, "session": sum, "output": output })),
        None => Json(json!({ "ok": false, "error": "会话不存在" })),
    }
}

async fn api_session_input(
    State(ctx): State<Arc<RemoteCtx>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let text = jstr(&body, "text");
    let enter = body.get("enter").and_then(|v| v.as_bool()) != Some(false);
    // 幂等：带 requestId 的请求重试时不再往 PTY 里写第二遍
    let rid = jstr(&body, "requestId");
    if !rid.is_empty() {
        let seen = lock_safe(&ctx.recent_inputs);
        if seen.iter().any(|(sid, r)| sid == &id && r == &rid) {
            return Json(json!({ "ok": true, "deduped": true }));
        }
    }
    let payload = if enter { format!("{}\r", text) } else { text };
    let ok = {
        let mut m = lock_safe(&ctx.manager);
        m.write(&id, &payload)
    };
    if ok && !rid.is_empty() {
        let mut seen = lock_safe(&ctx.recent_inputs);
        seen.push_back((id.clone(), rid));
        while seen.len() > 200 {
            seen.pop_front();
        }
    }
    Json(json!({ "ok": ok, "error": if ok { "" } else { "会话不在了" } }))
}

/// 恢复一个已退出的会话（原地接回上次的对话）
async fn api_session_resume(
    State(ctx): State<Arc<RemoteCtx>>,
    Path(id): Path<String>,
) -> Json<Value> {
    let res = {
        let mut m = lock_safe(&ctx.manager);
        m.resume(&id, None, None)
    };
    match res {
        Ok(v) => {
            if v.is_null() {
                Json(json!({ "ok": false, "error": "会话不存在" }))
            } else {
                Json(json!({ "ok": true, "session": summary(&v) }))
            }
        }
        Err(err) => Json(json!({ "ok": false, "error": err })),
    }
}

async fn api_session_stop(
    State(ctx): State<Arc<RemoteCtx>>,
    Path(id): Path<String>,
) -> Json<Value> {
    let ok = {
        let mut m = lock_safe(&ctx.manager);
        m.stop(&id)
    };
    Json(json!({ "ok": ok }))
}

async fn api_sessions_start(
    State(ctx): State<Arc<RemoteCtx>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let payload = json!({
        "cwd": jstr(&body, "cwd"),
        "tool": jstr_or(&body, "tool", "claude"),
        "supplierId": jstr(&body, "supplierId"),
        "model": jstr(&body, "model"),
        "name": body.get("name").cloned().unwrap_or(Value::Null)
    });
    let res = {
        let mut m = lock_safe(&ctx.manager);
        m.start(&payload)
    };
    match res {
        Ok(view) => Json(json!({ "ok": true, "session": summary(&view) })),
        Err(err) => Json(json!({ "ok": false, "error": err })),
    }
}

async fn api_command(
    State(ctx): State<Arc<RemoteCtx>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let result = ctx.run_command(&jstr(&body, "cmd")).await;
    let mut out = Map::new();
    out.insert("ok".into(), json!(true));
    if let Some(obj) = result.as_object() {
        for (k, v) in obj {
            out.insert(k.clone(), v.clone());
        }
    }
    Json(Value::Object(out))
}

/// hook 事件入口。
///
/// 用 `Bytes` 而不是 `Json<Value>`：Json 提取器会按 Content-Type 决定怎么处理，
/// 少了 `Content-Type: application/json` 就直接 415 拒收（事件进不来）。
/// 这里自己解：不管来的是什么 Content-Type，只要 body 是 JSON 就当 JSON 解析。
async fn api_hook(State(ctx): State<Arc<RemoteCtx>>, body: axum::body::Bytes) -> Json<Value> {
    let body: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(err) => {
            eprintln!("[agenthub] hook 事件不是合法 JSON: {err}");
            return Json(json!({ "ok": false, "error": format!("bad json: {err}") }));
        }
    };
    let res = ctx.handle_hook(&body).await;
    let mut out = Map::new();
    out.insert("ok".into(), json!(true));
    if let Some(obj) = res.as_object() {
        for (k, v) in obj {
            out.insert(k.clone(), v.clone());
        }
    }
    Json(Value::Object(out))
}


async fn api_events(
    State(ctx): State<Arc<RemoteCtx>>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = ctx.tx.subscribe();
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        loop {
            match rx.recv().await {
                Ok((event, data)) => {
                    let ev = Event::default().event(event).data(data);
                    return Some((Ok::<Event, Infallible>(ev), rx));
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    });
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(25)))
}

async fn fallback() -> Response {
    (
        StatusCode::OK,
        Json(json!({ "ok": false, "error": "没有这个接口" })),
    )
        .into_response()
}

/* ------------------------------------------------------------------ */
/* 启动 / 停止                                                         */
/* ------------------------------------------------------------------ */

pub fn start_server(
    port: u16,
    host: String,
    manager: Arc<Mutex<SessionManager>>,
    store: Arc<Store>,
    app: tauri::AppHandle,
) -> Result<(Arc<RemoteCtx>, RemoteRuntime), String> {
    let (tx, _rx) = broadcast::channel::<(String, String)>(512);
    let ctx = Arc::new(RemoteCtx {
        manager,
        store,
        tx,
        app,
        last_command: Mutex::new(String::new()),
        ntfy_cursor: Mutex::new(None),
        recent_inputs: Mutex::new(VecDeque::new()),
    });

    let addr = format!("{}:{}", host, port);
    let std_listener = std::net::TcpListener::bind(&addr).map_err(|e| format!("bind {} 失败：{}", addr, e))?;
    let _ = std_listener.set_nonblocking(true);
    println!("[agenthub] 手机联动服务已启动: http://{}:{}", host, port);

    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let (stop_watch_tx, _stop_rx) = watch::channel(false);

    let router = Router::new()
        .route("/", get(panel))
        .route("/index.html", get(panel))
        .route("/api/sessions", get(api_sessions))
        .route("/api/sessions/start", post(api_sessions_start))
        .route("/api/sessions/{id}", get(api_session_detail))
        .route("/api/sessions/{id}/input", post(api_session_input))
        .route("/api/sessions/{id}/stop", post(api_session_stop))
        .route("/api/sessions/{id}/resume", post(api_session_resume))
        .route("/api/command", post(api_command))
        .route("/api/hook", post(api_hook))
        .route("/api/events", get(api_events))
        .fallback(fallback)
        // 访问令牌校验（/api/* 需要 Authorization: Bearer 或 ?token=）。
        // 不再开 CORS：控制台页面与接口同源，不需要跨域；开了反而让任意本机网页能调接口。
        .layer(axum::middleware::from_fn_with_state(ctx.clone(), require_auth))
        // 统一给 JSON 响应补 charset=utf-8：
        // axum 的 Json 只写 application/json（无 charset），
        // 部分客户端（Windows PowerShell 等）会按 ISO-8859-1 解码 → 中文乱码。
        .layer(axum::middleware::from_fn(add_json_charset))
        .with_state(ctx.clone());

    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(std_listener) {
            Ok(l) => l,
            Err(err) => {
                eprintln!("[agenthub] 手机联动服务启动失败: {err}");
                return;
            }
        };
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            })
            .await;
    });

    // ntfy 入站轮询（手机 ntfy App 往 topic 发消息 → 当命令执行）
    {
        let cfg = ctx.mobile_cfg();
        let enabled = cfg.get("enabled").map(truthy).unwrap_or(false);
        let channel = jstr_or(&cfg, "channel", "ntfy");
        let topic = jstr(&cfg, "topic");
        if enabled && channel == "ntfy" && !topic.is_empty() {
            let server = jstr(&cfg, "server");
            let base = if server.is_empty() {
                "https://ntfy.sh".to_string()
            } else {
                server.trim_end_matches('/').to_string()
            };
            let url = format!("{}/{}/json?poll=1&since=10m", base, topic);
            let token = jstr(&cfg, "token");
            let ctx2 = ctx.clone();
            let mut stop_rx = stop_watch_tx.subscribe();
            tauri::async_runtime::spawn(async move {
                // 第一次 4 秒后，之后每 12 秒
                if tokio::time::timeout(Duration::from_secs(4), stop_rx.changed())
                    .await
                    .is_ok()
                {
                    return;
                }
                loop {
                    ntfy_tick(&ctx2, &url, &token).await;
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(12)) => {}
                        _ = stop_rx.changed() => break,
                    }
                }
            });
        }
    }

    Ok((
        ctx,
        RemoteRuntime {
            shutdown: Some(shutdown_tx),
            stop_watch: stop_watch_tx,
        },
    ))
}

async fn ntfy_tick(ctx: &Arc<RemoteCtx>, url: &str, token: &str) {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
    {
        Ok(c) => c,
        Err(_) => return,
    };
    let mut req = client.get(url);
    if !token.is_empty() {
        req = req.header("Authorization", format!("Bearer {}", token));
    }
    let Ok(res) = req.send().await else { return };
    if !res.status().is_success() {
        return;
    }
    let Ok(text) = res.text().await else { return };
    for line in text.split('\n') {
        if !line.starts_with('{') {
            continue;
        }
        let Ok(ev) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if ev.get("event").and_then(|v| v.as_str()) != Some("message") {
            continue;
        }
        let id = ev
            .get("id")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty());
        {
            let mut cursor = lock_safe(&ctx.ntfy_cursor);
            if let (Some(ev_id), Some(cur)) = (&id, cursor.as_ref()) {
                if ev_id <= cur {
                    continue;
                }
            }
            if let Some(ev_id) = id {
                *cursor = Some(ev_id);
            }
        }
        let msg = ev
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if msg.is_empty() {
            continue;
        }
        println!("[agenthub] 收到手机命令: {}", msg);
        let _ = ctx.run_command(&msg).await;
    }
}
