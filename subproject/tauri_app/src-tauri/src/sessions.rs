//! 会话管理：每个会话一个独立 ConPTY 伪终端（portable-pty），
//! 对齐 Electron 版 `src/sessions.js` 的全部行为（原地恢复、换供应商重启、代次号等）。

use crate::lockutil::*;
use crate::commands::{
    build_command, build_hooks, env_from_provider, model_switch_command, write_env_settings,
    BuildSession,
};
use crate::history;
use crate::store::Store;
use crate::util::*;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::thread;
use std::time::Duration;

const MAX_OUTPUT: usize = 256 * 1024;
const SAVED_OUTPUT: usize = 64 * 1024;

pub type EventSink = Arc<dyn Fn(Value) + Send + Sync>;

pub struct ProcHandle {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Arc<Mutex<Box<dyn Child + Send + Sync>>>,
}

pub struct Session {
    pub id: String,
    pub name: String,
    pub cwd: String,
    pub tool: String,
    pub model: String,
    pub start_model: String,
    pub effort: String,
    pub skip_permissions: bool,
    pub settings_path: String,
    pub cli_session_id: String,
    pub resume_id: String,
    pub supplier_id: String,
    pub supplier: Option<Value>,
    pub status: String,
    pub pid: Option<u32>,
    pub started_at: i64,
    pub last_activity_at: i64,
    pub exit_code: Option<i32>,
    pub output: String,
    pub restored: bool,
    pub cols: u16,
    pub rows: u16,
    pub gen: u64,
    pub model_switch_log: Vec<Value>,
    pub removed: bool,
    /// 上次退出时这个会话是不是在跑 —— 启动时据此自动恢复
    pub was_running: bool,
    /// 用户自定义的名字（优先于目录 basename 显示）
    pub custom_name: String,
    /// 这一轮空闲提醒是不是已经推过了（有新输出时清零）
    pub idle_notified: bool,
    /// CLI 正在等用户批准某个工具调用（来自 PermissionRequest hook；没有就是 None）
    pub pending_approval: Option<Value>,
    /// 这个会话是「分叉」出来的（Claude：--resume <id> --fork-session）
    pub fork_session: bool,
    pub proc: Option<ProcHandle>,
}

pub struct SessionManager {
    store: Arc<Store>,
    sink: EventSink,
    save_file: Option<PathBuf>,
    sessions: Vec<Session>,
    self_ref: Weak<Mutex<SessionManager>>,
    /// 会话输出变了（还没落盘）
    dirty: bool,
    /// 最近一次输出变化的时间（据此等输出静置后再落盘）
    last_dirty_at: i64,
    /// 最近一次落盘的时间（输出一直不停时也定期兜底存一次，免得崩溃丢太多）
    last_save_at: i64,
}

fn fs_exists(p: &str) -> bool {
    !p.is_empty() && std::path::Path::new(p).exists()
}

fn basename(p: &str) -> String {
    std::path::Path::new(p)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| p.to_string())
}

fn append_output(cur: &str, data: &str) -> String {
    let mut next = String::with_capacity(cur.len() + data.len());
    next.push_str(cur);
    next.push_str(data);
    if next.len() > MAX_OUTPUT * 2 {
        let mut start = next.len() - MAX_OUTPUT;
        while start < next.len() && !next.is_char_boundary(start) {
            start += 1;
        }
        return next[start..].to_string();
    }
    next
}

fn tail_str(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut start = s.len() - max_bytes;
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    s[start..].to_string()
}

/// 增量 UTF-8 解码：避免 ConPTY 分块把多字节汉字切断
struct Utf8Buf {
    pending: Vec<u8>,
}

impl Utf8Buf {
    fn new() -> Self {
        Utf8Buf { pending: Vec::new() }
    }
    fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(s) => {
                    out.push_str(s);
                    self.pending.clear();
                    break;
                }
                Err(e) => {
                    let valid = e.valid_up_to();
                    if valid > 0 {
                        if let Ok(s) = std::str::from_utf8(&self.pending[..valid]) {
                            out.push_str(s);
                        }
                    }
                    match e.error_len() {
                        Some(len) => {
                            let bad = &self.pending[valid..valid + len];
                            out.push_str(&String::from_utf8_lossy(bad));
                            self.pending.drain(..valid + len);
                        }
                        None => {
                            self.pending.drain(..valid);
                            break;
                        }
                    }
                }
            }
        }
        out
    }
}

fn mobile_port(store: &Store) -> u16 {
    let settings = store.get_settings();
    let mobile = settings.get("mobile").cloned().unwrap_or_else(|| json!({}));
    let enabled = mobile.get("enabled").map(truthy).unwrap_or(false);
    if !enabled {
        return 0;
    }
    let port = mobile.get("port").and_then(|v| v.as_f64()).unwrap_or(0.0) as i64;
    if port <= 0 || port > 65535 {
        0
    } else {
        port as u16
    }
}

/// 手机联动服务的访问令牌（hook 的 curl 请求要带上它）
fn mobile_auth_token(store: &Store) -> String {
    let settings = store.get_settings();
    settings
        .get("mobile")
        .and_then(|m| m.get("authToken"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

impl SessionManager {
    pub fn new(store: Arc<Store>, sink: EventSink, save_file: Option<PathBuf>) -> Self {
        let mut mgr = SessionManager {
            store,
            sink,
            save_file,
            sessions: Vec::new(),
            self_ref: Weak::new(),
            dirty: false,
            last_dirty_at: 0,
            last_save_at: 0,
        };
        mgr.load_saved();
        mgr
    }

    pub fn bind_self(&mut self, weak: Weak<Mutex<SessionManager>>) {
        self.self_ref = weak.clone();
        // 会话输出是边跑边长的，不定时落盘的话，重开 App 之后终端里是空的
        // （只有「对话」页签还能从 CLI 自己的 transcript 里读到之前聊了什么）。
        //
        // 落盘时机：输出变化后等它静置 2 秒再整份写 sessions.json。
        // 以前是「只要脏就每 2 秒重写一次」—— 会话一直输出时等于不停地序列化+写盘；
        // 静置 2 秒再写，写盘次数少得多。输出一直不停（没机会静置）时每 15 秒兜底存一次，
        // 这样即使进程被强杀，也不会丢太多输出。
        let weak_save = weak.clone();
        thread::spawn(move || loop {
            thread::sleep(Duration::from_secs(1));
            let Some(arc) = weak_save.upgrade() else { break; };
            let mut m = match arc.lock() {
                Ok(g) => g,
                Err(_) => break,
            };
            if !m.dirty {
                continue;
            }
            let now = now_ms();
            let quiet = now - m.last_dirty_at >= 2000;
            let overdue = now - m.last_save_at >= 15000;
            if !quiet && !overdue {
                continue;
            }
            m.dirty = false;
            m.save_now();
        });

        // 空闲提醒：会话静默超过 idleMinutes 分钟且开了 notifyIdle 时，发一条 idle 事件
        // （真正推不推由 main.rs 的 sink 按「是否开启推送 + 这个会话有没有开铃铛」决定）。
        // 每轮空闲只提醒一次，有新输出（idle_notified 清零）后重新计时。
        let weak_idle = weak;
        thread::spawn(move || loop {
            thread::sleep(Duration::from_secs(15));
            let Some(arc) = weak_idle.upgrade() else { break; };
            let (events, sink) = {
                let mut m = match arc.lock() {
                    Ok(g) => g,
                    Err(_) => break,
                };
                let st = m.store.get_settings();
                let mob = st.get("mobile").cloned().unwrap_or_else(|| json!({}));
                let on = mob.get("notifyIdle").map(truthy).unwrap_or(false);
                let mins = mob.get("idleMinutes").and_then(|v| v.as_f64()).unwrap_or(10.0);
                let sink = m.sink.clone();
                if !on || mins <= 0.0 {
                    (Vec::new(), sink)
                } else {
                    let now = now_ms();
                    let threshold = (mins * 60_000.0) as i64;
                    let mut events: Vec<Value> = Vec::new();
                    for s in m.sessions.iter_mut() {
                        if s.status != "running" || s.idle_notified || s.last_activity_at <= 0 {
                            continue;
                        }
                        if now - s.last_activity_at >= threshold {
                            s.idle_notified = true;
                            events.push(json!({
                                "type": "idle", "id": s.id, "name": s.name,
                                "model": s.model, "tool": s.tool,
                                "minutes": mins.round() as i64
                            }));
                        }
                    }
                    (events, sink)
                }
            };
            for evt in events {
                sink(evt);
            }
        });
    }

    fn load_saved(&mut self) {
        let Some(file) = &self.save_file else { return };
        let Ok(raw) = fs::read_to_string(file) else { return };
        let Ok(list) = serde_json::from_str::<Value>(&raw) else { return };
        let Some(arr) = list.as_array() else { return };
        for x in arr {
            let id = jstr(x, "id");
            if id.is_empty() {
                continue;
            }
            let exit_code = x.get("exitCode").and_then(|v| v.as_i64()).map(|n| n as i32);
            let log = match x.get("modelSwitchLog").and_then(|v| v.as_array()) {
                Some(a) => a.clone(),
                None => Vec::new(),
            };
            self.sessions.push(Session {
                id,
                name: jstr(x, "name"),
                cwd: jstr(x, "cwd"),
                tool: {
                    let t = jstr(x, "tool");
                    if t.is_empty() { "claude".to_string() } else { t }
                },
                model: jstr(x, "model"),
                start_model: jstr(x, "startModel"),
                effort: jstr(x, "effort"),
                skip_permissions: true,
                settings_path: String::new(),
                cli_session_id: jstr(x, "cliSessionId"),
                resume_id: jstr(x, "resumeId"),
                supplier_id: jstr(x, "supplierId"),
                supplier: None,
                status: "exited".to_string(),
                was_running: x.get("wasRunning").map(truthy).unwrap_or(false),
                custom_name: jstr(x, "customName"),
                idle_notified: false,
                pending_approval: None,
                fork_session: false,
                pid: None,
                started_at: x.get("startedAt").and_then(|v| v.as_i64()).unwrap_or(0),
                last_activity_at: x.get("lastActivityAt").and_then(|v| v.as_i64()).unwrap_or(0),
                exit_code,
                output: jstr(x, "output"),
                restored: true,
                cols: 100,
                rows: 30,
                gen: 0,
                model_switch_log: log,
                removed: false,
                proc: None,
            });
        }
        if !self.sessions.is_empty() {
            println!("[agenthub] 已恢复 {} 个历史会话", self.sessions.len());
        }
    }

    pub fn save_now(&mut self) {
        self.last_save_at = now_ms();
        let Some(file) = &self.save_file else { return };
        let mut list: Vec<Value> = Vec::new();
        for s in &self.sessions {
            let log_start = s.model_switch_log.len().saturating_sub(20);
            let log: Vec<Value> = s.model_switch_log[log_start..].to_vec();
            let status = if s.status == "running" { "exited" } else { &s.status };
            list.push(json!({
                "id": s.id,
                "name": s.name,
                "cwd": s.cwd,
                "tool": s.tool,
                "model": s.model,
                "effort": s.effort,
                "supplierId": s.supplier_id,
                "cliSessionId": s.cli_session_id,
                "resumeId": s.resume_id,
                "startModel": s.start_model,
                "startedAt": s.started_at,
                "lastActivityAt": s.last_activity_at,
                "status": status,
                "wasRunning": s.status == "running",
                "customName": s.custom_name,
                "exitCode": s.exit_code,
                "modelSwitchLog": log,
                "output": tail_str(&s.output, SAVED_OUTPUT)
            }));
        }
        if let Some(parent) = file.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(text) = serde_json::to_string(&Value::Array(list)) {
            if let Err(err) = fs::write(file, text) {
                eprintln!("[agenthub] 保存会话失败: {err}");
            }
        }
    }

    fn emit(&self, evt: Value) {
        (self.sink)(evt);
    }

    pub fn snapshot(&self, id: &str) -> String {
        self.sessions
            .iter()
            .find(|s| s.id == id)
            .map(|s| s.output.clone())
            .unwrap_or_default()
    }

    pub fn public_view(&self, s: &Session) -> Value {
        let supplier = self
            .store
            .get_supplier(&s.supplier_id)
            .or_else(|| self.store.get_active_supplier());
        let uses_model = s.tool == "claude" || s.tool == "codex";
        let model = if !s.model.is_empty() {
            s.model.clone()
        } else if uses_model {
            supplier
                .as_ref()
                .and_then(|sup| sup.get("models"))
                .and_then(|m| m.as_array())
                .and_then(|a| a.first())
                .map(|m| jstr(m, "name"))
                .unwrap_or_default()
        } else {
            String::new()
        };
        let supplier_name = supplier.as_ref().map(|x| jstr(x, "name")).unwrap_or_default();
        json!({
            "id": s.id,
            "name": s.name,
            "customName": s.custom_name,
            "cwd": s.cwd,
            "tool": s.tool,
            "model": model,
            "startModel": s.start_model,
            "modelColor": self.store.model_color(&model),
            "effort": s.effort,
            "status": s.status,
            "pid": s.pid,
            "startedAt": s.started_at,
            "lastActivityAt": s.last_activity_at,
            "cliSessionId": s.cli_session_id,
            "resumeId": s.resume_id,
            "supplierId": s.supplier_id,
            "supplierName": supplier_name,
            "push": self.store.push_enabled_for(&s.id),
            "note": self.store.get_note(&s.id, &s.cwd),
            "outputSize": s.output.chars().count(),
            "restored": s.restored,
            "exitCode": s.exit_code,
            "modelSwitchLog": s.model_switch_log,
            "pendingApproval": s.pending_approval
        })
    }

    pub fn list(&self) -> Value {
        Value::Array(self.sessions.iter().map(|s| self.public_view(s)).collect())
    }

    /// 启动一个会话
    pub fn start(&mut self, payload: &Value) -> Result<Value, String> {
        let cwd = jstr(payload, "cwd");
        let tool = jstr_or(payload, "tool", "claude");
        let model = jstr(payload, "model");
        let effort = jstr(payload, "effort");
        let skip_permissions = payload
            .get("skipPermissions")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        // 分叉：用 resumeId 指向原会话 + fork 标志（Claude 会生成新的 session id，原会话不受影响）
        let fork_session = payload.get("forkSession").and_then(|v| v.as_bool()).unwrap_or(false);
        let mut cli_id = jstr(payload, "cliSessionId");
        let mut effective_resume = jstr(payload, "resumeId");
        if !effective_resume.is_empty() && !history::has_conversation(&effective_resume, &cwd) {
            effective_resume.clear();
        }
        if cli_id.is_empty() && effective_resume.is_empty() && tool == "claude" {
            cli_id = uuid::Uuid::new_v4().to_string();
        }
        if cwd.is_empty() || !fs_exists(&cwd) {
            return Err(format!("目录不存在：{}", cwd));
        }
        let supplier_id_in = {
            let s = jstr(payload, "supplierId");
            if !s.is_empty() { s } else { jstr(payload, "providerId") }
        };
        let supplier = self
            .store
            .get_supplier(&supplier_id_in)
            .or_else(|| self.store.get_active_supplier());
        let supplier_id = supplier.as_ref().map(|s| jstr(s, "id")).unwrap_or_default();
        let name = {
            let n = jstr(payload, "name");
            if !n.is_empty() { n } else { basename(&cwd) }
        };
        let cols = payload.get("cols").and_then(|v| v.as_u64()).unwrap_or(100) as u16;
        let rows = payload.get("rows").and_then(|v| v.as_u64()).unwrap_or(30) as u16;
        let id = uid("s");
        let now = now_ms();
        let session = Session {
            id: id.clone(),
            name,
            cwd: cwd.clone(),
            tool,
            model,
            start_model: String::new(),
            effort,
            skip_permissions,
            settings_path: String::new(),
            cli_session_id: cli_id,
            resume_id: effective_resume,
            supplier_id,
            supplier,
            status: "running".to_string(),
            was_running: true,
            custom_name: String::new(),
            idle_notified: false,
            pending_approval: None,
            fork_session,
            pid: None,
            started_at: now,
            last_activity_at: now,
            exit_code: None,
            output: String::new(),
            restored: false,
            cols: cols.max(1),
            rows: rows.max(1),
            gen: 0,
            model_switch_log: Vec::new(),
            removed: false,
            proc: None,
        };
        self.sessions.push(session);
        let idx = self.sessions.len() - 1;
        if let Err(err) = self.launch(idx) {
            self.sessions.remove(idx);
            return Err(err);
        }
        if fork_session {
            // 分叉出来的会话：Claude 会生成新的 session id，后台去项目目录里认领
            self.watch_fork_session_id(&id, &cwd, now);
        }
        self.store.seed_note_from_cwd(&id, &cwd);
        let view = self.public_view(&self.sessions[idx]);
        self.emit(json!({ "type": "update", "session": view }));
        self.save_now();
        Ok(view)
    }

    /// 分叉会话启动后，Claude 会生成一个新的 session id（不是我们传的）：
    /// 后台盯一会儿项目目录，把新出现的 transcript 文件名认领成这个会话的 cli_session_id。
    fn watch_fork_session_id(&self, sid: &str, cwd: &str, since: i64) {
        if self.self_ref.strong_count() == 0 {
            return;
        }
        let weak = self.self_ref.clone();
        let sid = sid.to_string();
        let cwd = cwd.to_string();
        thread::spawn(move || {
            for _ in 0..45 {
                thread::sleep(Duration::from_millis(2000));
                let Some(arc) = weak.upgrade() else { return };
                let mut m = lock_safe(&arc);
                let Some(pos) = m.sessions.iter().position(|s| s.id == sid) else { return };
                if m.sessions[pos].status != "running" || !m.sessions[pos].fork_session {
                    return;
                }
                let mut exclude: Vec<String> = vec![m.sessions[pos].resume_id.clone()];
                for (i, s) in m.sessions.iter().enumerate() {
                    if i != pos && !s.cli_session_id.is_empty() {
                        exclude.push(s.cli_session_id.clone());
                    }
                }
                let Some(new_id) = history::newest_claude_session_id(&cwd, since, &exclude) else {
                    continue;
                };
                {
                    let s = &mut m.sessions[pos];
                    s.cli_session_id = new_id;
                    s.resume_id = String::new();
                    s.fork_session = false;
                }
                let view = m.public_view(&m.sessions[pos]);
                m.emit(json!({ "type": "update", "session": view }));
                m.save_now();
                return;
            }
        });
    }

    /// 准备环境、构建命令、打开 PTY 并挂上读写/退出线程。调用前 session 字段（cwd/tool/model/...）要已填好。
    fn launch(&mut self, idx: usize) -> Result<(), String> {
        let (tool, cwd, model, effort, cli_session_id, resume_id, cols, rows, supplier) = {
            let s = &self.sessions[idx];
            (
                s.tool.clone(),
                s.cwd.clone(),
                s.model.clone(),
                s.effort.clone(),
                s.cli_session_id.clone(),
                s.resume_id.clone(),
                s.cols,
                s.rows,
                s.supplier.clone(),
            )
        };
        let supplier = supplier.unwrap_or(Value::Null);
        let skip_permissions = self.sessions[idx].skip_permissions;
        let fork_session = self.sessions[idx].fork_session;

        let provider_env = env_from_provider(&supplier, &model);
        let settings_path = if tool == "claude" {
            let port = mobile_port(&self.store);
            let token = mobile_auth_token(&self.store);
            let hooks = build_hooks(port, &token);
            write_env_settings(&provider_env, hooks)
        } else {
            String::new()
        };
        let agents = self.store.list_agents();
        let spec = build_command(
            &BuildSession {
                tool: &tool,
                model: &model,
                effort: &effort,
                skip_permissions,
                cli_session_id: &cli_session_id,
                resume_id: &resume_id,
                fork: fork_session,
                settings_path: &settings_path,
                supplier: if supplier.is_object() { Some(&supplier) } else { None },
                mcp_extra_args: &[],
            },
            &agents,
        );

        {
            let s = &mut self.sessions[idx];
            s.settings_path = settings_path;
            // 重启 / 恢复后，之前挂着的待审批状态已经作废
            s.pending_approval = None;
        }

        let pair = native_pty_system()
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("openpty 失败：{e}"))?;
        let mut cmd = CommandBuilder::new(&spec.file);
        for a in &spec.args {
            cmd.arg(a);
        }
        cmd.cwd(&cwd);
        for (k, v) in &provider_env {
            cmd.env(k, v);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("AGENTHUB", "1");

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("启动失败：{e}"))?;
        let pid = child.process_id();
        let master = pair.master;
        let reader = master
            .try_clone_reader()
            .map_err(|e| format!("pty reader 失败：{e}"))?;
        let writer = master
            .take_writer()
            .map_err(|e| format!("pty writer 失败：{e}"))?;
        drop(pair.slave);

        let child_arc: Arc<Mutex<Box<dyn Child + Send + Sync>>> = Arc::new(Mutex::new(child));
        let gen = {
            let s = &mut self.sessions[idx];
            s.gen += 1;
            s.status = "running".to_string();
            s.exit_code = None;
            s.pid = pid;
            s.restored = false;
            s.proc = Some(ProcHandle {
                master,
                writer,
                child: child_arc.clone(),
            });
            s.gen
        };
        let session_id = self.sessions[idx].id.clone();

        // ---- 输出读取线程：解码后先放进待发送缓冲（由聚合线程批量发）----
        let pending_buf: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        let reader_done = Arc::new(AtomicBool::new(false));
        {
            let pending = pending_buf.clone();
            let done = reader_done.clone();
            thread::spawn(move || {
                let mut reader = reader;
                let mut dec = Utf8Buf::new();
                let mut buf = [0u8; 8192];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let data = dec.push(&buf[..n]);
                            if data.is_empty() {
                                continue;
                            }
                            if let Ok(mut p) = pending.lock() {
                                p.push_str(&data);
                            }
                        }
                        Err(_) => break,
                    }
                }
                done.store(true, Ordering::SeqCst);
            });
        }

        // ---- 输出聚合线程：每 16ms 把这一批输出合并成一条 session:event 发给前端 ----
        // 逐 8KB 块 emit 时，像 `cat` 大文件 / 长篇回复会瞬间产生成百上千次 IPC，
        // WebView 每条事件都要 JSON 编解码 + xterm.write 一次，明显掉帧。
        {
            let weak = self.self_ref.clone();
            let sid = session_id.clone();
            let pending = pending_buf.clone();
            let done = reader_done.clone();
            thread::spawn(move || loop {
                thread::sleep(Duration::from_millis(16));
                let data = match pending.lock() {
                    Ok(mut p) => {
                        if p.is_empty() {
                            String::new()
                        } else {
                            std::mem::take(&mut *p)
                        }
                    }
                    Err(_) => String::new(),
                };
                if data.is_empty() {
                    if done.load(Ordering::SeqCst) {
                        break;
                    }
                    continue;
                }
                let Some(arc) = weak.upgrade() else { break };
                let (sink, evt) = {
                    let mut m = lock_safe(&arc);
                    let now = now_ms();
                    let Some(s) = m
                        .sessions
                        .iter_mut()
                        .find(|s| s.id == sid && s.gen == gen)
                    else {
                        break;
                    };
                    s.last_activity_at = now;
                    // 有新输出 → 空闲提醒重新计时
                    s.idle_notified = false;
                    s.output = append_output(&s.output, &data);
                    let sink = m.sink.clone();
                    // 输出变了：标个脏，后台线程会（等输出静置后）落盘
                    m.dirty = true;
                    m.last_dirty_at = now;
                    (sink, json!({ "type": "data", "id": sid, "data": data }))
                };
                sink(evt);
            });
        }

        // ---- 退出监视线程（轮询 try_wait，避免和 kill 抢 Child 的锁）----
        {
            let weak = self.self_ref.clone();
            let sid = session_id.clone();
            let child_arc = child_arc.clone();
            thread::spawn(move || {
                let mut code: i32 = -1;
                loop {
                    thread::sleep(Duration::from_millis(120));
                    let status = {
                        let mut c = match child_arc.lock() {
                            Ok(g) => g,
                            Err(_) => break,
                        };
                        match c.try_wait() {
                            Ok(Some(st)) => Some(st.exit_code() as i32),
                            Ok(None) => None,
                            Err(_) => Some(-1),
                        }
                    };
                    if let Some(st) = status {
                        code = st;
                        break;
                    }
                }
                let Some(arc) = weak.upgrade() else { return };
                let (sink, evts) = {
                    let mut m = lock_safe(&arc);
                    let Some(pos) = m
                        .sessions
                        .iter()
                        .position(|s| s.id == sid && s.gen == gen)
                    else {
                        return;
                    };
                    let name;
                    let model;
                    let tool;
                    {
                        let s = &mut m.sessions[pos];
                        s.status = "exited".to_string();
                        s.exit_code = Some(code);
                        s.last_activity_at = now_ms();
                        name = s.name.clone();
                        model = s.model.clone();
                        tool = s.tool.clone();
                    }
                    let view = m.public_view(&m.sessions[pos]);
                    let sink = m.sink.clone();
                    // 状态变了：标脏，等 2 秒静置后落盘（退出时还会再存一次）
                    m.dirty = true;
                    m.last_dirty_at = now_ms();
                    (
                        sink,
                        vec![
                            json!({
                                "type": "exit", "id": sid, "exitCode": code, "signal": Value::Null,
                                "name": name, "model": model, "tool": tool
                            }),
                            json!({ "type": "update", "session": view }),
                        ],
                    )
                };
                for e in evts {
                    sink(e);
                }
            });
        }
        Ok(())
    }

    /// 原地恢复一个已退出的会话
    pub fn resume(
        &mut self,
        id: &str,
        supplier_id: Option<&str>,
        model: Option<&str>,
    ) -> Result<Value, String> {
        let Some(idx) = self.sessions.iter().position(|s| s.id == id) else {
            return Ok(Value::Null);
        };
        if self.sessions[idx].status == "running" {
            return Ok(self.public_view(&self.sessions[idx]));
        }
        let cwd = self.sessions[idx].cwd.clone();
        if !fs_exists(&cwd) {
            return Err(format!("目录不存在：{}", cwd));
        }
        let supplier = supplier_id
            .and_then(|sid| self.store.get_supplier(sid))
            .or_else(|| self.store.get_supplier(&self.sessions[idx].supplier_id))
            .or_else(|| self.sessions[idx].supplier.clone())
            .or_else(|| self.store.get_active_supplier());
        let next_model = match model {
            Some(m) if !m.is_empty() => m.to_string(),
            _ => self.sessions[idx].model.clone(),
        };
        self.respawn(idx, supplier, next_model)?;
        Ok(self.public_view(&self.sessions[idx]))
    }

    /// 进程是不是「刚启动就退出了」？
    ///
    /// 用来发现「Session ID already in use」这类秒退错误：
    /// 启动后不到 2 秒就退出、且退出码非 0。
    fn exited_immediately(&self, idx: usize) -> bool {
        let Some(s) = self.sessions.get(idx) else { return false };
        if s.status != "exited" {
            return false;
        }
        let code = s.exit_code.unwrap_or(0);
        if code == 0 {
            return false;
        }
        let started = s.started_at;
        let ended = s.last_activity_at;
        ended.saturating_sub(started) < 2000
    }

    fn resumable(&self, s: &Session) -> bool {
        if s.tool != "claude" && s.tool != "codex" {
            return false;
        }
        history::has_conversation(&s.cli_session_id, &s.cwd)
    }

    /// 原地重启（切换供应商 / 恢复会话）：有上文才 --resume，没有就同 ID 重新开始
    fn respawn(&mut self, idx: usize, supplier: Option<Value>, model: String) -> Result<(), String> {
        let (next_resume_id, next_cli, old_model, resumed_flag) = {
            let s = &self.sessions[idx];
            let can_resume = self.resumable(s);
            let resume_src = if !s.cli_session_id.is_empty() {
                s.cli_session_id.clone()
            } else {
                s.resume_id.clone()
            };
            let next_resume_id = if can_resume { resume_src.clone() } else { String::new() };
            let stale_id = !can_resume && history::session_exists(&s.cli_session_id, &s.cwd);
            let next_cli = if stale_id {
                uuid::Uuid::new_v4().to_string()
            } else {
                resume_src
            };
            let old_model = s.model.clone();
            let resumed_flag = !next_resume_id.is_empty();
            (next_resume_id, next_cli, old_model, resumed_flag)
        };
        {
            let s = &mut self.sessions[idx];
            if let Some(sup) = &supplier {
                s.supplier_id = jstr(sup, "id");
            }
            s.supplier = supplier;
            s.model = model.clone();
            s.resume_id = next_resume_id;
            s.cli_session_id = next_cli;
            s.status = "running".to_string();
            s.exit_code = None;
        }
        self.launch(idx)?;
        // 秒退检测：Claude Code 报「Session ID ... is already in use」时会立刻退出。
        // 这种情况（重启时旧进程还没退干净）换一个全新的 UUID 重来一次，
        // 否则「自动恢复」就会静默失败，对话接不上。
        if resumed_flag && self.exited_immediately(idx) {
            let fresh = uuid::Uuid::new_v4().to_string();
            if let Some(s) = self.sessions.get_mut(idx) {
                s.cli_session_id = fresh;
                s.resume_id = String::new();
            }
            // 旧进程退干净了再试
            std::thread::sleep(std::time::Duration::from_millis(1200));
            if let Err(err) = self.launch(idx) {
                eprintln!("[agenthub] 自动恢复重试失败: {err}");
            }
        }
        {
            let s = &mut self.sessions[idx];
            s.model_switch_log.push(json!({
                "from": old_model, "model": model, "at": now_ms(),
                "restarted": true, "resumed": resumed_flag
            }));
        }
        let view = self.public_view(&self.sessions[idx]);
        self.emit(json!({ "type": "update", "session": view }));
        self.save_now();
        Ok(())
    }

    /// 会话内切换模型
    pub fn set_model(&mut self, id: &str, supplier_id: &str, model: &str) -> Value {
        let Some(idx) = self.sessions.iter().position(|s| s.id == id) else {
            return Value::Null;
        };
        let next_supplier = if !supplier_id.is_empty() {
            self.store
                .get_supplier(supplier_id)
                .or_else(|| self.sessions[idx].supplier.clone())
        } else {
            self.sessions[idx].supplier.clone()
        };
        let next_model = if !model.is_empty() {
            model.to_string()
        } else {
            self.sessions[idx].model.clone()
        };
        let cur_supplier_id = self.sessions[idx].supplier_id.clone();
        if let Some(sup) = &next_supplier {
            let next_id = jstr(sup, "id");
            if !cur_supplier_id.is_empty() && next_id != cur_supplier_id {
                if let Err(err) = self.respawn(idx, Some(sup.clone()), next_model) {
                    eprintln!("[agenthub] 切换供应商失败: {err}");
                    return Value::Null;
                }
                return self.public_view(&self.sessions[idx]);
            }
        }
        let from = self.sessions[idx].model.clone();
        let now = now_ms();
        {
            let s = &mut self.sessions[idx];
            s.model = next_model.clone();
            if s.start_model.is_empty() {
                s.start_model = from.clone();
            }
            if let Some(sup) = &next_supplier {
                s.supplier_id = jstr(sup, "id");
                s.supplier = Some(sup.clone());
            }
            if s.status == "running" {
                if let Some(cmd) = model_switch_command(&s.tool, &next_model) {
                    if let Some(proc) = s.proc.as_mut() {
                        let _ = proc.writer.write_all(cmd.as_bytes());
                        let _ = proc.writer.flush();
                    }
                }
            }
            s.model_switch_log.push(json!({ "from": from, "model": next_model, "at": now }));
        }
        let view = self.public_view(&self.sessions[idx]);
        self.emit(json!({ "type": "update", "session": view.clone() }));
        self.save_now();
        view
    }

    pub fn stop(&mut self, id: &str) -> bool {
        let Some(idx) = self.sessions.iter().position(|s| s.id == id) else {
            return false;
        };
        if let Some(proc) = self.sessions[idx].proc.as_ref() {
            if let Ok(mut c) = proc.child.lock() {
                let _ = c.kill();
            }
        }
        self.sessions[idx].status = "exited".to_string();
        self.sessions[idx].pending_approval = None;
        let view = self.public_view(&self.sessions[idx]);
        self.emit(json!({ "type": "update", "session": view }));
        true
    }

    pub fn write(&mut self, id: &str, data: &str) -> bool {
        let Some(idx) = self.sessions.iter().position(|s| s.id == id) else {
            return false;
        };
        // 用户往终端里敲了东西（包括手机上的「允许 / 拒绝」）→ 待审批状态作废。
        // 但 xterm 的焦点上报序列（\x1b[I / \x1b[O）不算用户输入 —— 终端聚焦 / 恢复会话时
        // 会自动补发，要是把它也当成「用户已经答了」，审批条和待确认角标就会莫名消失。
        let is_focus_report = !data.is_empty()
            && data.contains("\x1b[")
            && data
                .split("\x1b[")
                .all(|p| p.is_empty() || p == "I" || p == "O");
        let had_pending = !is_focus_report && self.sessions[idx].pending_approval.is_some();
        if had_pending {
            self.sessions[idx].pending_approval = None;
        }
        let ok = {
            let s = &mut self.sessions[idx];
            match s.proc.as_mut() {
                Some(proc) => {
                    proc.writer.write_all(data.as_bytes()).is_ok() && proc.writer.flush().is_ok()
                }
                None => false,
            }
        };
        if had_pending {
            let view = self.public_view(&self.sessions[idx]);
            self.emit(json!({ "type": "update", "session": view }));
        }
        ok
    }

    /// PermissionRequest hook 到了 / 结束了：给对应会话挂上或清掉待审批状态。
    /// 返回是否找到了会话。
    pub fn set_approval_by_cli(&mut self, cli_session_id: &str, approval: Option<Value>) -> bool {
        if cli_session_id.is_empty() {
            return false;
        }
        let Some(idx) = self
            .sessions
            .iter()
            .position(|s| s.cli_session_id == cli_session_id)
        else {
            return false;
        };
        if self.sessions[idx].pending_approval == approval {
            return true;
        }
        self.sessions[idx].pending_approval = approval;
        let view = self.public_view(&self.sessions[idx]);
        self.emit(json!({ "type": "update", "session": view }));
        true
    }

    pub fn resize(&mut self, id: &str, cols: u16, rows: u16) -> bool {
        let Some(s) = self.sessions.iter_mut().find(|s| s.id == id) else {
            return false;
        };
        s.cols = cols;
        s.rows = rows;
        let Some(proc) = s.proc.as_ref() else {
            return false;
        };
        proc.master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .is_ok()
    }

    /// 最近 n 行输出（给手机控制台用）
    pub fn tail(&self, id: &str, n: usize) -> String {
        let Some(s) = self.sessions.iter().find(|s| s.id == id) else {
            return String::new();
        };
        let lines: Vec<&str> = s.output.split('\n').map(|l| l.trim_end_matches('\r')).collect();
        let start = lines.len().saturating_sub(n);
        lines[start..].join("\n")
    }

    /// 给会话改个自定义名字（侧栏右键「重命名」）
    ///
    /// 自定义名比「目录 basename」有辨识度得多 ——
    /// 同一个目录下开好几个会话时，靠它区分。
    pub fn rename(&mut self, id: &str, name: &str) -> Result<Value, String> {
        let Some(idx) = self.sessions.iter().position(|s| s.id == id) else {
            return Err("会话不存在".to_string());
        };
        let clean = name.trim().to_string();
        {
            let s = &mut self.sessions[idx];
            if !clean.is_empty() {
                s.custom_name = clean;
            } else {
                s.custom_name.clear();
            }
        }
        let view = self.public_view(&self.sessions[idx]);
        self.emit(json!({ "type": "update", "session": view }));
        self.save_now();
        Ok(view)
    }

    pub fn notify_note(&mut self, id: &str) {
        if let Some(idx) = self.sessions.iter().position(|s| s.id == id) {
            let view = self.public_view(&self.sessions[idx]);
            self.emit(json!({ "type": "update", "session": view }));
        }
    }

    pub fn notify_update(&mut self, id: &str) {
        if let Some(idx) = self.sessions.iter().position(|s| s.id == id) {
            let view = self.public_view(&self.sessions[idx]);
            self.emit(json!({ "type": "update", "session": view }));
        }
    }

    /// 删除会话：结束进程并从列表里移除（备注按目录保留）
    pub fn remove(&mut self, id: &str) -> bool {
        let Some(idx) = self.sessions.iter().position(|s| s.id == id) else {
            return false;
        };
        if let Some(proc) = self.sessions[idx].proc.as_ref() {
            if let Ok(mut c) = proc.child.lock() {
                let _ = c.kill();
            }
        }
        self.sessions[idx].gen += 1;
        self.sessions[idx].removed = true;
        self.sessions.remove(idx);
        self.emit(json!({ "type": "removed", "id": id }));
        self.save_now();
        true
    }

    /**
     * 启动时自动把上次跑着的会话恢复回来。
     *
     * 场景：AgentHub 开着会话 A（Claude Code 正在跑），用户关掉应用 / 应用崩溃。
     * 下次打开时，如果只是把会话列出来标成「已退出」，对话就断了 ——
     * 得手动点一下、重新 --resume 才能接上。
     *
     * 这里自动做：把存档里 was_running 的会话用 --resume 拉起来，
     * CLI 接着上次的对话继续跑（会话 ID 不变，对话不断）。
     *
     * 只会恢复「有对话内容」的会话；没有内容的新会话不恢复
     * （否则 --resume 会报 "No conversation found"）。
     */
    pub fn auto_resume(&mut self) -> Vec<String> {
        let mut resumed: Vec<String> = Vec::new();
        let candidates: Vec<String> = self
            .sessions
            .iter()
            .filter(|s| s.was_running && s.status == "exited" && !s.cli_session_id.is_empty())
            .map(|s| s.id.clone())
            .collect();
        for id in candidates {
            // 没有对话内容 → 不恢复（新会话，--resume 会报错）
            if !self.resumable_by_id(&id) {
                continue;
            }
            // resume() 内部会：找供应商 → 判断有没有上文 → 带 --resume 拉起
            match self.resume(&id, None, None) {
                Ok(_) => resumed.push(id),
                Err(err) => eprintln!("[agenthub] 自动恢复会话 {id} 失败: {err}"),
            }
        }
        resumed
    }

    fn resumable_by_id(&self, id: &str) -> bool {
        match self.sessions.iter().find(|s| s.id == id) {
            Some(s) => self.resumable(s),
            None => false,
        }
    }

    /// 正在运行的会话数（关闭窗口前确认用）
    pub fn running_count(&self) -> usize {
        self.sessions
            .iter()
            .filter(|s| s.status == "running" && !s.removed)
            .count()
    }

    pub fn kill_all(&mut self) {
        for s in &self.sessions {
            if let Some(proc) = s.proc.as_ref() {
                if let Ok(mut c) = proc.child.lock() {
                    let _ = c.kill();
                }
            }
        }
    }
}
