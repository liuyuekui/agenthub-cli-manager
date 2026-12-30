//! 本地持久化（`%APPDATA%\AgentHub\agenthub.json`）：
//! 设置 / 备注 / 工程目录 / 模板 / 固定启动项 / 供应商 / 用量账本。
//! 数据模型和 Electron 版 `src/store.js` 完全兼容（同一份 JSON 文件）。

use crate::lockutil::*;
use crate::util::*;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub struct Store {
    file: Option<PathBuf>,
    data: Mutex<Value>,
}

fn default_mobile() -> Value {
    json!({
        "enabled": false,
        "service": true,
        "granularity": "task",
        "sessionPush": {},
        "allSessions": false,
        "channel": "ntfy",
        "server": "",
        "topic": "",
        "token": "",
        "url": "",
        "port": 8777,
        "host": "127.0.0.1",
        // 手机控制台/接口的访问令牌：首次启动自动生成（见 main.rs start_remote）
        "authToken": "",
        "notifyExit": true,
        "notifyIdle": false,
        "idleMinutes": 10
    })
}

fn default_provider() -> Value {
    json!({ "baseUrl": "", "token": "", "model": "", "contextLimit": "" })
}

fn default_settings() -> Value {
    json!({
        "tool": "claude",
        "model": "",
        "effort": "high",
        "skipPermissions": true,
        "provider": default_provider(),
        "providers": [],
        "activeProviderId": "",
        "activeSupplierId": "",
        "pinnedLaunches": [],
        "mobile": default_mobile(),
        "terminalFontSize": 13,
        // 启动时自动恢复上次跑着的会话（把对话接上）
        "autoResume": true,
        // 桌面提醒：后台会话完成 / 待确认时的提示音 + 任务栏闪烁 + 标题角标
        "desktopAlerts": true,
        // 侧栏宽度（可拖动调整）
        "sidebarWidth": 320
    })
}

fn note_key_for_cwd(cwd: &str) -> String {
    if cwd.is_empty() {
        return String::new();
    }
    format!("cwd:{}", cwd.replace('/', "\\").to_lowercase())
}

fn basename(p: &str) -> String {
    let path = Path::new(p);
    if let Some(name) = path.file_name() {
        let s = name.to_string_lossy().to_string();
        if !s.is_empty() {
            return s;
        }
    }
    p.to_string()
}

impl Store {
    pub fn new(user_data_dir: &Path) -> Self {
        let file = user_data_dir.join("agenthub.json");
        let raw = fs::read_to_string(&file)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .unwrap_or_else(|| json!({}));
        let mut data = if raw.is_object() { raw } else { json!({}) };

        // settings = { ...DEFAULT_SETTINGS, ...(loaded.settings || {}) }
        let loaded_settings = data
            .get("settings")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let mut settings = default_settings();
        merge_top(&mut settings, &loaded_settings);
        // settings.provider = { ...DEFAULT_PROVIDER, ...(loaded.provider || {}) }
        let mut provider = default_provider();
        if let Some(p) = loaded_settings.get("provider") {
            merge_top(&mut provider, p);
        }
        settings["provider"] = provider;
        if !settings.get("providers").map(|v| v.is_array()).unwrap_or(false) {
            settings["providers"] = json!([]);
        }
        if !settings.get("pinnedLaunches").map(|v| v.is_array()).unwrap_or(false) {
            settings["pinnedLaunches"] = json!([]);
        }
        // mobile 默认值与用户值合并
        let mut mobile = default_mobile();
        if let Some(m) = loaded_settings.get("mobile") {
            merge_top(&mut mobile, m);
        }
        settings["mobile"] = mobile;
        data["settings"] = settings;

        if !data.get("notes").map(|v| v.is_object()).unwrap_or(false) {
            data["notes"] = json!({});
        }
        for key in ["projects", "templates", "suppliers", "agents", "schedules"] {
            if !data.get(key).map(|v| v.is_array()).unwrap_or(false) {
                data[key] = json!([]);
            }
        }
        // 工作区元数据：{ "<归一化目录键>": { "alias": "...", "pinned": true } }
        if !data.get("workspaces").map(|v| v.is_object()).unwrap_or(false) {
            data["workspaces"] = json!({});
        }

        // usage 账本
        let mut usage = data.get("usage").cloned().unwrap_or_else(|| json!({}));
        if !usage.is_object() {
            usage = json!({});
        }
        for key in ["byModel", "byDay", "bySupplier"] {
            if !usage.get(key).map(|v| v.is_object()).unwrap_or(false) {
                usage[key] = json!({});
            }
        }
        data["usage"] = usage;

        let store = Store {
            file: Some(file),
            data: Mutex::new(data),
        };
        {
            let mut d = lock_safe(&store.data);
            Self::dedupe_suppliers(&mut d);

            // 活动供应商失效 → 挑一家启用的当默认
            let active = jstr(&d["settings"], "activeSupplierId");
            let list = as_array(d.get("suppliers"));
            let exists = !active.is_empty() && list.iter().any(|s| jstr(s, "id") == active);
            if !exists {
                let enabled = list
                    .iter()
                    .find(|s| s.get("enabled").and_then(|v| v.as_bool()) != Some(false));
                let new_id = enabled
                    .or_else(|| list.first())
                    .map(|s| jstr(s, "id"))
                    .unwrap_or_default();
                d["settings"]["activeSupplierId"] = json!(new_id);
            }

            // 早期版本把供应商存在 settings.providers 里 → 搬到 suppliers
            let providers = as_array(d["settings"].get("providers"));
            let migrated = list.is_empty() && !providers.is_empty();
            if migrated {
                let mut out = Vec::new();
                for p in &providers {
                    let model = jstr(p, "model");
                    let base_url = jstr(p, "baseUrl");
                    let mut models = Vec::new();
                    if !model.is_empty() {
                        models.push(json!({
                            "name": model, "enabled": true, "topup": Value::Null,
                            "credit": Value::Null, "planExpired": "", "color": ""
                        }));
                    }
                    let mut cfgs = Vec::new();
                    if !base_url.is_empty() {
                        cfgs.push(json!({
                            "tool": "claude-code", "baseUrl": base_url,
                            "model": model, "args": ""
                        }));
                    }
                    let name = {
                        let n = jstr(p, "name");
                        if !n.is_empty() { n }
                        else if !model.is_empty() { model.clone() }
                        else { jstr(p, "id") }
                    };
                    out.push(json!({
                        "id": jstr(p, "id"),
                        "codexId": jstr(p, "id"),
                        "name": name,
                        "console": "",
                        "token": jstr(p, "token"),
                        "enabled": true,
                        "baseUrl": base_url,
                        "model": model,
                        "effort": jstr(p, "effort"),
                        "contextLimit": jstr(p, "contextLimit"),
                        "models": models,
                        "companyConfigs": cfgs,
                        "score": Value::Null,
                        "note": ""
                    }));
                }
                d["suppliers"] = Value::Array(out);
                drop(d);
                store.persist();
            }
        }
        store
    }

    pub fn file_path(&self) -> Option<PathBuf> {
        self.file.clone()
    }

    pub fn persist(&self) {
        let Some(file) = &self.file else { return };
        let data = lock_safe(&self.data).clone();
        if let Some(parent) = file.parent() {
            let _ = fs::create_dir_all(parent);
        }
        match serde_json::to_string_pretty(&data) {
            Ok(text) => {
                if let Err(err) = fs::write(file, text) {
                    eprintln!("[agenthub] 持久化失败: {err}");
                }
            }
            Err(err) => eprintln!("[agenthub] 持久化序列化失败: {err}"),
        }
    }

    /* ---------------------------- 设置 ---------------------------- */

    pub fn get_settings(&self) -> Value {
        let d = lock_safe(&self.data);
        d.get("settings").cloned().unwrap_or_else(|| json!({}))
    }

    pub fn save_settings(&self, patch: &Value) -> Value {
        let mut d = lock_safe(&self.data);
        if let Some(settings) = d.get_mut("settings") {
            merge_top(settings, patch);
            if let Some(p) = patch.get("provider") {
                if p.is_object() {
                    let mut provider = settings.get("provider").cloned().unwrap_or_else(default_provider);
                    merge_top(&mut provider, p);
                    settings["provider"] = provider;
                }
            }
        }
        drop(d);
        self.persist();
        self.get_settings()
    }

    /* ---------------------------- 备注 ---------------------------- */

    pub fn get_note(&self, id: &str, cwd: &str) -> String {
        let d = lock_safe(&self.data);
        let notes = d.get("notes");
        let get = |key: &str| -> String {
            notes
                .and_then(|n| n.get(key))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        };
        if !id.is_empty() {
            let own = get(id);
            if !own.is_empty() {
                return own;
            }
            if !cwd.is_empty() {
                return get(&note_key_for_cwd(cwd));
            }
            return String::new();
        }
        if !cwd.is_empty() {
            return get(&note_key_for_cwd(cwd));
        }
        String::new()
    }

    pub fn set_note(&self, id: &str, note: &str, cwd: &str) -> String {
        let text = note.to_string();
        {
            let mut d = lock_safe(&self.data);
            if d.get("notes").map(|n| n.is_object()).unwrap_or(false) {
                if !id.is_empty() {
                    d["notes"][id] = json!(text);
                } else if !cwd.is_empty() {
                    d["notes"][note_key_for_cwd(cwd)] = json!(text);
                }
            }
        }
        self.persist();
        text
    }

    /// 新会话本来该继承目录默认备注 —— 但那会让「你没写过备注」的会话
    /// 也显示上一条备注（同目录下开几个会话就全是同一个备注），分不清。
    /// 所以这里**不再自动继承**：备注只在该会话自己被写过时才显示。
    pub fn seed_note_from_cwd(&self, _id: &str, _cwd: &str) {
        // 故意留空：见上面的说明
    }

    /* ---------------------------- 工程目录 ---------------------------- */

    pub fn list_projects(&self) -> Value {
        let d = lock_safe(&self.data);
        let mut list = as_array(d.get("projects"));
        list.sort_by(|a, b| {
            let x = a.get("lastUsed").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let y = b.get("lastUsed").and_then(|v| v.as_f64()).unwrap_or(0.0);
            y.partial_cmp(&x).unwrap_or(std::cmp::Ordering::Equal)
        });
        Value::Array(list)
    }

    pub fn add_project(&self, dir: &str) -> Value {
        if dir.is_empty() {
            return self.list_projects();
        }
        {
            let mut d = lock_safe(&self.data);
            let mut list = as_array(d.get("projects"));
            let now = now_ms();
            if let Some(found) = list.iter_mut().find(|p| jstr(p, "path") == dir) {
                found["lastUsed"] = json!(now);
            } else {
                list.push(json!({ "path": dir, "name": basename(dir), "lastUsed": now }));
            }
            d["projects"] = Value::Array(list);
        }
        self.persist();
        self.list_projects()
    }

    pub fn remove_project(&self, dir: &str) -> Value {
        {
            let mut d = lock_safe(&self.data);
            let list: Vec<Value> = as_array(d.get("projects"))
                .into_iter()
                .filter(|p| jstr(p, "path") != dir)
                .collect();
            d["projects"] = Value::Array(list);
        }
        self.persist();
        self.list_projects()
    }

    /* ---------------------------- 工作区（分组别名 / 置顶） ---------------------------- */

    pub fn get_workspaces(&self) -> Value {
        let d = lock_safe(&self.data);
        d.get("workspaces").cloned().unwrap_or_else(|| json!({}))
    }

    /// 更新一个工作区的元数据（key = 归一化后的目录键：小写 + `/` 分隔）
    pub fn set_workspace(&self, key: &str, patch: &Value) -> Value {
        if key.is_empty() {
            return self.get_workspaces();
        }
        {
            let mut d = lock_safe(&self.data);
            if !d.get("workspaces").map(|v| v.is_object()).unwrap_or(false) {
                d["workspaces"] = json!({});
            }
            let mut entry = d["workspaces"].get(key).cloned().unwrap_or_else(|| json!({}));
            if !entry.is_object() {
                entry = json!({});
            }
            if let Some(alias) = patch.get("alias") {
                let alias = alias.as_str().unwrap_or("").trim().to_string();
                if alias.is_empty() {
                    if let Some(obj) = entry.as_object_mut() {
                        obj.remove("alias");
                    }
                } else {
                    entry["alias"] = json!(alias);
                }
            }
            if let Some(pinned) = patch.get("pinned").and_then(|v| v.as_bool()) {
                if pinned {
                    entry["pinned"] = json!(true);
                } else if let Some(obj) = entry.as_object_mut() {
                    obj.remove("pinned");
                }
            }
            if entry.as_object().map(|o| o.is_empty()).unwrap_or(true) {
                if let Some(obj) = d["workspaces"].as_object_mut() {
                    obj.remove(key);
                }
            } else {
                d["workspaces"][key] = entry;
            }
        }
        self.persist();
        self.get_workspaces()
    }

    /* ---------------------------- 定时任务 ---------------------------- */

    pub fn list_schedules(&self) -> Value {
        let d = lock_safe(&self.data);
        Value::Array(as_array(d.get("schedules")))
    }

    /// 新增或更新一条定时任务（没有 id 就当新增）；返回更新后的完整列表
    pub fn save_schedule(&self, sch: &Value) -> Value {
        if !sch.is_object() {
            return self.list_schedules();
        }
        {
            let mut d = lock_safe(&self.data);
            let mut list = as_array(d.get("schedules"));
            let id_in = jstr(sch, "id");
            let id = if id_in.is_empty() {
                format!("sch_{}", uuid::Uuid::new_v4().simple())
            } else {
                id_in
            };
            // 只保留我们认识的字段，防止把迁移来的其它结构写坏
            let mut clean = Map::new();
            clean.insert("id".to_string(), json!(id));
            for k in ["sessionId", "sessionName", "prompt", "rule", "enabled", "createdAt", "lastRunAt", "history"] {
                if let Some(v) = sch.get(k) {
                    clean.insert(k.to_string(), v.clone());
                }
            }
            let mut entry = Value::Object(clean);
            if entry.get("history").map(|h| !h.is_array()).unwrap_or(true) {
                entry["history"] = json!([]);
            }
            if entry.get("enabled").and_then(|v| v.as_bool()).is_none() {
                entry["enabled"] = json!(true);
            }
            if let Some(pos) = list.iter().position(|x| jstr(x, "id") == id) {
                // 编辑时没带运行记录 / 上次执行时间 → 沿用旧的
                if entry.get("history").and_then(|h| h.as_array()).map(|a| a.is_empty()).unwrap_or(true) {
                    if let Some(old_hist) = list[pos].get("history") {
                        entry["history"] = old_hist.clone();
                    }
                }
                if entry.get("lastRunAt").map(|v| v.is_null()).unwrap_or(true) {
                    if let Some(old_last) = list[pos].get("lastRunAt") {
                        if !old_last.is_null() {
                            entry["lastRunAt"] = old_last.clone();
                        }
                    }
                }
                if entry.get("createdAt").map(|v| v.is_null()).unwrap_or(true) {
                    if let Some(old_created) = list[pos].get("createdAt") {
                        entry["createdAt"] = old_created.clone();
                    }
                }
                list[pos] = entry;
            } else {
                if entry.get("createdAt").map(|v| v.is_null()).unwrap_or(true) {
                    entry["createdAt"] = json!(now_ms());
                }
                list.push(entry);
            }
            d["schedules"] = Value::Array(list);
        }
        self.persist();
        self.list_schedules()
    }

    pub fn delete_schedule(&self, id: &str) -> Value {
        {
            let mut d = lock_safe(&self.data);
            let list: Vec<Value> = as_array(d.get("schedules"))
                .into_iter()
                .filter(|x| jstr(x, "id") != id)
                .collect();
            d["schedules"] = Value::Array(list);
        }
        self.persist();
        self.list_schedules()
    }

    /// 记录一次定时任务的执行结果（由 scheduler 调用）
    pub fn touch_schedule_run(&self, id: &str, ok: bool, err: &str) {
        {
            let mut d = lock_safe(&self.data);
            let mut list = as_array(d.get("schedules"));
            if let Some(item) = list.iter_mut().find(|x| jstr(x, "id") == id) {
                let now = now_ms();
                item["lastRunAt"] = json!(now);
                let mut hist = item
                    .get("history")
                    .and_then(|h| h.as_array())
                    .cloned()
                    .unwrap_or_default();
                hist.push(json!({ "at": now, "ok": ok, "error": err }));
                if hist.len() > 20 {
                    let cut = hist.len() - 20;
                    hist.drain(0..cut);
                }
                item["history"] = Value::Array(hist);
                // 一次性任务跑完就自动停用
                let is_once = jstr(item.get("rule").unwrap_or(&Value::Null), "type") == "once";
                if is_once {
                    item["enabled"] = json!(false);
                }
            }
            d["schedules"] = Value::Array(list);
        }
        self.persist();
    }

    /* ---------------------------- 模板 ---------------------------- */

    pub fn list_templates(&self) -> Value {
        let d = lock_safe(&self.data);
        Value::Array(as_array(d.get("templates")))
    }

    /* ---------------------------- 固定启动项 ---------------------------- */

    pub fn list_pinned(&self) -> Value {
        let d = lock_safe(&self.data);
        Value::Array(as_array(d.get("settings").and_then(|s| s.get("pinnedLaunches"))))
    }

    fn pin_key(spec: &Value) -> String {
        [
            jstr(spec, "cwd"),
            jstr(spec, "tool"),
            jstr(spec, "supplierId"),
            jstr(spec, "model"),
        ]
        .join("|")
    }

    pub fn add_pinned(&self, spec: &Value) -> Value {
        {
            let mut d = lock_safe(&self.data);
            let mut list = as_array(d.get("settings").and_then(|s| s.get("pinnedLaunches")));
            let key = Self::pin_key(spec);
            if !list.iter().any(|p| Self::pin_key(p) == key) {
                let id = format!("pin_{}{}", base36(now_ms() as u64), pin_rand4());
                let mut obj = Map::new();
                obj.insert("id".to_string(), json!(id));
                if let Some(m) = spec.as_object() {
                    for (k, v) in m {
                        obj.insert(k.clone(), v.clone());
                    }
                }
                list.push(Value::Object(obj));
                d["settings"]["pinnedLaunches"] = Value::Array(list);
            }
        }
        self.persist();
        self.list_pinned()
    }

    pub fn remove_pinned(&self, id: &str) -> Value {
        {
            let mut d = lock_safe(&self.data);
            let list: Vec<Value> = as_array(d.get("settings").and_then(|s| s.get("pinnedLaunches")))
                .into_iter()
                .filter(|p| jstr(p, "id") != id)
                .collect();
            d["settings"]["pinnedLaunches"] = Value::Array(list);
        }
        self.persist();
        self.list_pinned()
    }

    /* ---------------------------- 推送开关 ---------------------------- */

    pub fn push_enabled_for(&self, session_id: &str) -> bool {
        let d = lock_safe(&self.data);
        let m = d.get("settings").and_then(|s| s.get("mobile"));
        let Some(m) = m else { return false };
        if !m.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false) {
            return false;
        }
        if m.get("allSessions").and_then(|v| v.as_bool()).unwrap_or(false) {
            return true;
        }
        m.get("sessionPush")
            .and_then(|sp| sp.get(session_id))
            .map(truthy)
            .unwrap_or(false)
    }

    pub fn set_session_push(&self, session_id: &str, on: bool) -> bool {
        {
            let mut d = lock_safe(&self.data);
            if !d["settings"]["mobile"].is_object() {
                d["settings"]["mobile"] = default_mobile();
            }
            if !d["settings"]["mobile"]["sessionPush"].is_object() {
                d["settings"]["mobile"]["sessionPush"] = json!({});
            }
            if on {
                d["settings"]["mobile"]["sessionPush"][session_id] = json!(true);
            } else if let Some(sp) = d["settings"]["mobile"]["sessionPush"].as_object_mut() {
                sp.remove(session_id);
            }
        }
        self.persist();
        self.push_enabled_for(session_id)
    }

    pub fn list_session_push(&self) -> Value {
        let d = lock_safe(&self.data);
        let m = d.get("settings").and_then(|s| s.get("mobile"));
        let all = m
            .and_then(|x| x.get("allSessions"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let map = m
            .and_then(|x| x.get("sessionPush"))
            .cloned()
            .unwrap_or_else(|| json!({}));
        json!({ "all": all, "map": map })
    }

    /* ---------------------------- 智能体参数 ---------------------------- */

    pub fn list_agents(&self) -> Vec<Value> {
        let d = lock_safe(&self.data);
        as_array(d.get("agents"))
    }

    /* ---------------------------- 供应商 ---------------------------- */

    pub fn list_suppliers(&self) -> Value {
        let d = lock_safe(&self.data);
        Value::Array(as_array(d.get("suppliers")))
    }

    pub fn get_supplier(&self, id: &str) -> Option<Value> {
        if id.is_empty() {
            return None;
        }
        let d = lock_safe(&self.data);
        as_array(d.get("suppliers"))
            .into_iter()
            .find(|s| jstr(s, "id") == id)
    }

    pub fn get_active_supplier(&self) -> Option<Value> {
        let d = lock_safe(&self.data);
        let list = as_array(d.get("suppliers"));
        let id = jstr(&d["settings"], "activeSupplierId");
        if let Some(s) = list.iter().find(|s| jstr(s, "id") == id) {
            return Some(s.clone());
        }
        list.into_iter().next()
    }

    pub fn set_active_supplier(&self, id: &str) -> Option<Value> {
        {
            let mut d = lock_safe(&self.data);
            d["settings"]["activeSupplierId"] = json!(id);
        }
        self.persist();
        self.get_active_supplier()
    }

    pub fn upsert_supplier(&self, supplier: &Value) -> Result<Value, String> {
        let id = jstr(supplier, "id");
        if id.is_empty() {
            return Err("缺少供应商 id".to_string());
        }
        let mut clean = supplier.clone();
        if !clean.get("models").map(|v| v.is_array()).unwrap_or(false) {
            clean["models"] = json!([]);
        }
        if !clean
            .get("companyConfigs")
            .map(|v| v.is_array())
            .unwrap_or(false)
        {
            clean["companyConfigs"] = json!([]);
        }
        {
            let mut d = lock_safe(&self.data);
            let mut list = as_array(d.get("suppliers"));
            if let Some(pos) = list.iter().position(|s| jstr(s, "id") == id) {
                let mut merged = list[pos].clone();
                merge_top(&mut merged, &clean);
                list[pos] = merged;
            } else {
                list.push(clean);
            }
            d["suppliers"] = Value::Array(list);
        }
        self.persist();
        self.get_supplier(&id)
            .ok_or_else(|| "供应商保存后未找到".to_string())
    }

    pub fn remove_supplier(&self, id: &str) -> Value {
        {
            let mut d = lock_safe(&self.data);
            let list: Vec<Value> = as_array(d.get("suppliers"))
                .into_iter()
                .filter(|s| jstr(s, "id") != id)
                .collect();
            let active = jstr(&d["settings"], "activeSupplierId");
            if active == id {
                let first = list.first().map(|s| jstr(s, "id")).unwrap_or_default();
                d["settings"]["activeSupplierId"] = json!(first);
            }
            d["suppliers"] = Value::Array(list);
        }
        self.persist();
        self.list_suppliers()
    }

    pub fn model_color(&self, model: &str) -> String {
        let d = lock_safe(&self.data);
        for s in as_array(d.get("suppliers")) {
            for m in as_array(s.get("models")) {
                if jstr(&m, "name") == model {
                    let color = jstr(&m, "color");
                    if !color.is_empty() {
                        return color;
                    }
                }
            }
        }
        String::new()
    }

    pub fn dedupe_suppliers(data: &mut Value) {
        let suppliers = as_array(data.get("suppliers"));
        if suppliers.is_empty() {
            return;
        }
        let richness = |s: &Value| -> i64 {
            let models = s
                .get("models")
                .and_then(|v| v.as_array())
                .map(|a| a.len() as i64)
                .unwrap_or(0);
            let cfgs = s
                .get("companyConfigs")
                .and_then(|v| v.as_array())
                .map(|a| a.len() as i64)
                .unwrap_or(0);
            let mut r = models * 2 + cfgs;
            if !jstr(s, "console").is_empty() {
                r += 1;
            }
            if !jstr(s, "token").is_empty() {
                r += 1;
            }
            if !jstr(s, "note").is_empty() {
                r += 1;
            }
            if s.get("score").map(|v| !v.is_null()).unwrap_or(false) {
                r += 1;
            }
            r
        };

        let mut out: Vec<Value> = Vec::new();
        let mut keys: Vec<(String, usize)> = Vec::new();
        for s in suppliers {
            let token = jstr(&s, "token");
            let key = if !token.is_empty() {
                format!("t:{}", token)
            } else {
                format!("n:{}|{}", jstr(&s, "name").to_lowercase(), jstr(&s, "console"))
            };
            if let Some((_, idx)) = keys.iter().find(|(k, _)| *k == key).cloned() {
                let prev = out[idx].clone();
                let keep_is_new = richness(&s) > richness(&prev);
                let (mut keep, drop) = if keep_is_new {
                    (s.clone(), prev)
                } else {
                    (prev, s.clone())
                };
                let keep_models = as_array(keep.get("models"));
                let drop_models = as_array(drop.get("models"));
                keep["models"] = Value::Array(Self::merge_models(&keep_models, &drop_models));
                let keep_cfgs = as_array(keep.get("companyConfigs"));
                if keep_cfgs.is_empty() {
                    keep["companyConfigs"] = json!(as_array(drop.get("companyConfigs")));
                }
                for k in ["console", "token", "note", "codexId"] {
                    if jstr(&keep, k).is_empty() && !jstr(&drop, k).is_empty() {
                        keep[k] = json!(jstr(&drop, k));
                    }
                }
                if keep.get("score").map(|v| v.is_null()).unwrap_or(true) {
                    if let Some(sc) = drop.get("score") {
                        keep["score"] = sc.clone();
                    }
                }
                out[idx] = keep;
            } else {
                keys.push((key, out.len()));
                out.push(s);
            }
        }

        // 第二遍：没 token 的「壳」如果模型被别家全覆盖，就并过去
        let mut final_list: Vec<Value> = Vec::new();
        for s in &out {
            let has_token = !jstr(s, "token").is_empty();
            if has_token {
                final_list.push(s.clone());
                continue;
            }
            let names: Vec<String> = as_array(s.get("models"))
                .iter()
                .map(|m| jstr(m, "name"))
                .collect();
            let host_idx = out.iter().position(|o| {
                o as *const _ != s as *const _
                    && !jstr(o, "token").is_empty()
                    && (jstr(o, "name") == jstr(s, "name")
                        || (!names.is_empty()
                            && names.iter().all(|n| {
                                as_array(o.get("models"))
                                    .iter()
                                    .any(|m| jstr(m, "name") == *n)
                            })))
            });
            if let Some(hi) = host_idx {
                // 找到 host 在 final_list / out 里的对应项：按 id 定位
                let host_id = jstr(&out[hi], "id");
                let host_models = as_array(out[hi].get("models"));
                let host_models =
                    Self::merge_models(&host_models, &as_array(s.get("models")));
                for item in final_list.iter_mut() {
                    if jstr(item, "id") == host_id {
                        item["models"] = Value::Array(host_models.clone());
                        if jstr(item, "note").is_empty() && !jstr(s, "note").is_empty() {
                            item["note"] = json!(jstr(s, "note"));
                        }
                        if item.get("score").map(|v| v.is_null()).unwrap_or(true) {
                            if let Some(sc) = s.get("score") {
                                item["score"] = sc.clone();
                            }
                        }
                    }
                }
            } else if !names.is_empty() || !jstr(s, "id").is_empty() {
                final_list.push(s.clone());
            }
        }
        data["suppliers"] = Value::Array(final_list);
    }

    fn merge_models(a: &[Value], b: &[Value]) -> Vec<Value> {
        let mut out: Vec<Value> = Vec::new();
        for m in a.iter().chain(b.iter()) {
            let name = jstr(m, "name");
            if name.is_empty() {
                continue;
            }
            if let Some(prev) = out.iter_mut().find(|x| jstr(x, "name") == name) {
                for k in ["color", "planExpired"] {
                    if jstr(prev, k).is_empty() && !jstr(m, k).is_empty() {
                        prev[k] = json!(jstr(m, k));
                    }
                }
                for k in ["topup", "credit"] {
                    let prev_null = prev.get(k).map(|v| v.is_null()).unwrap_or(true);
                    let m_val = m.get(k);
                    if prev_null {
                        if let Some(mv) = m_val {
                            if !mv.is_null() {
                                prev[k] = mv.clone();
                            }
                        }
                    }
                }
                if prev.get("enabled").and_then(|v| v.as_bool()) == Some(false)
                    && m.get("enabled").and_then(|v| v.as_bool()) != Some(false)
                {
                    prev["enabled"] = json!(true);
                }
            } else {
                out.push(m.clone());
            }
        }
        out
    }

    /* ---------------------------- 导入合并 ---------------------------- */

    pub fn apply_import(&self, scan: &Value) -> Value {
        let mut added = 0i64;
        let mut d = lock_safe(&self.data);

        let mut suppliers = as_array(d.get("suppliers"));
        for s in as_array(scan.get("suppliers")) {
            let id = jstr(&s, "id");
            if let Some(pos) = suppliers.iter().position(|x| jstr(x, "id") == id) {
                let mut merged = suppliers[pos].clone();
                merge_top(&mut merged, &s);
                suppliers[pos] = merged;
            } else {
                suppliers.push(s);
                added += 1;
            }
        }
        d["suppliers"] = Value::Array(suppliers);
        if jstr(&d["settings"], "activeSupplierId").is_empty() {
            let first = as_array(d.get("suppliers"))
                .first()
                .map(|s| jstr(s, "id"))
                .unwrap_or_default();
            if !first.is_empty() {
                d["settings"]["activeSupplierId"] = json!(first);
            }
        }
        Self::dedupe_suppliers(&mut d);

        // 会话模板
        let mut templates = as_array(d.get("templates"));
        for t in as_array(scan.get("templates")) {
            let cwd = jstr(&t, "cwd");
            let tool = jstr(&t, "tool");
            if let Some(dup) = templates
                .iter_mut()
                .find(|x| jstr(x, "cwd") == cwd && jstr(x, "tool") == tool)
            {
                if jstr(dup, "note").is_empty() && !jstr(&t, "note").is_empty() {
                    dup["note"] = json!(jstr(&t, "note"));
                }
                if jstr(dup, "model").is_empty() && !jstr(&t, "model").is_empty() {
                    dup["model"] = json!(jstr(&t, "model"));
                }
            } else {
                templates.push(t.clone());
            }
            let note = jstr(&t, "note");
            if !note.is_empty() && !cwd.is_empty() {
                let key = note_key_for_cwd(&cwd);
                if jstr(d.get("notes").unwrap_or(&Value::Null), &key).is_empty() {
                    d["notes"][key] = json!(note);
                }
            }
        }
        d["templates"] = Value::Array(templates.clone());

        // 常用目录
        let mut projects = as_array(d.get("projects"));
        for dir in as_array(scan.get("projects")) {
            let dir_s = dir.as_str().unwrap_or("").to_string();
            if dir_s.is_empty() {
                continue;
            }
            if !projects.iter().any(|p| jstr(p, "path") == dir_s) {
                projects.push(json!({
                    "path": dir_s, "name": basename(&dir_s), "lastUsed": now_ms()
                }));
            }
        }
        d["projects"] = Value::Array(projects.clone());

        if let Some(agents) = scan.get("agents").and_then(|v| v.as_array()) {
            if !agents.is_empty() {
                d["agents"] = Value::Array(agents.clone());
            }
        }
        if let Some(schedules) = scan.get("schedules").and_then(|v| v.as_array()) {
            if !schedules.is_empty() {
                d["schedules"] = Value::Array(schedules.clone());
            }
        }
        if let Some(fs) = scan
            .get("prefs")
            .and_then(|p| p.get("fontSize"))
            .and_then(|v| v.as_f64())
        {
            if fs > 0.0 {
                d["settings"]["terminalFontSize"] = json!(fs);
            }
        }
        let suppliers_len = as_array(d.get("suppliers")).len();
        drop(d);
        self.persist();
        json!({
            "suppliers": suppliers_len,
            "added": added,
            "templates": templates.len(),
            "projects": projects.len()
        })
    }

    /* ---------------------------- 用量账本 ---------------------------- */

    pub fn record_usage(&self, model: &str, day: &str, at: i64, input: f64, output: f64, cache_read: f64, cache_write: f64) {
        let mut d = lock_safe(&self.data);
        let usage = &mut d["usage"];
        let bump = |bucket: &mut Value, key: &str| {
            if !bucket.is_object() {
                *bucket = json!({});
            }
            let entry = bucket
                .get_mut(key)
                .filter(|v| v.is_object())
                .cloned()
                .unwrap_or_else(|| json!({"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"requests":0,"lastAt":0}));
            let mut e = entry;
            let num = |e: &Value, k: &str| e.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
            e["input"] = json!(num(&e, "input") + input);
            e["output"] = json!(num(&e, "output") + output);
            e["cacheRead"] = json!(num(&e, "cacheRead") + cache_read);
            e["cacheWrite"] = json!(num(&e, "cacheWrite") + cache_write);
            e["requests"] = json!(num(&e, "requests") + 1.0);
            e["lastAt"] = json!(num(&e, "lastAt").max(at as f64));
            bucket[key] = e;
        };
        let model_key = if model.is_empty() { "未知模型" } else { model };
        bump(&mut usage["byModel"], model_key);
        if !day.is_empty() {
            bump(&mut usage["byDay"], day);
        }
    }

    pub fn persist_usage(&self) {
        self.persist();
    }

    pub fn get_usage(&self) -> Value {
        let d = lock_safe(&self.data);
        d.get("usage").cloned().unwrap_or_else(|| json!({}))
    }

    pub fn reset_usage(&self) -> Value {
        {
            let mut d = lock_safe(&self.data);
            d["usage"] = json!({ "byModel": {}, "byDay": {}, "bySupplier": {} });
        }
        self.persist();
        self.get_usage()
    }
}
