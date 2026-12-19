//! 从桌面上的 cmd manager（Rust + egui）导入数据（对齐 `src/migrate.js`）：
//! 供应商 / 会话模板 / 常用目录 / 备注，以及 llm_supplier.xlsx 的供应商 / 智能体参数 / 定时脚本。

use crate::suppliers;
use crate::util::{as_array, home_dir, jstr, truthy_key};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

fn read_json(file: &Path) -> Option<Value> {
    fs::read_to_string(file)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
}

fn claude_projects() -> PathBuf {
    home_dir().join(".claude").join("projects")
}

fn slug(s: &str) -> String {
    let lowered = s.to_lowercase();
    let mut out = String::new();
    let mut last_dash = false;
    for c in lowered.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() { "provider".to_string() } else { out }
}

fn host_of(base_url: &str) -> String {
    let stripped = base_url
        .trim_start_matches("https://")
        .trim_start_matches("http://");
    stripped.split('/').next().unwrap_or("").to_string()
}

pub fn detect_cmd_manager_dir() -> Option<PathBuf> {
    let home = home_dir();
    let candidates = vec![
        home.join("Desktop").join("cmd"),
        home.join("Desktop").join("cmd_manger"),
        PathBuf::from("D:\\").join("ljy_app").join("cmd_manger"),
        PathBuf::from("D:\\").join("ljy_app").join("cmd_manger").join("cmd_manger"),
        home.join("Desktop").join("myprojects").join("cmd_manger"),
    ];
    for dir in &candidates {
        if dir.join("lrjey_data").join("cmd_manager.json").exists() {
            return Some(dir.clone());
        }
    }
    if let Ok(rd) = fs::read_dir(home.join("Desktop")) {
        for entry in rd.flatten() {
            let dir = entry.path();
            if dir.join("lrjey_data").join("cmd_manager.json").exists() {
                return Some(dir);
            }
        }
    }
    None
}

fn collect_providers(sessions: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for s in sessions {
        let env = s
            .get("agent_provider")
            .and_then(|p| p.get("env"))
            .cloned()
            .unwrap_or_else(|| json!({}));
        let base_url = jstr(&env, "ANTHROPIC_BASE_URL");
        let token = jstr(&env, "ANTHROPIC_AUTH_TOKEN");
        let model = {
            let m = jstr(&env, "ANTHROPIC_MODEL");
            if !m.is_empty() { m } else { jstr(s, "model") }
        };
        if base_url.is_empty() && token.is_empty() && model.is_empty() {
            continue;
        }
        let key = format!("{}|{}|{}", base_url, token, model);
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        let host = if base_url.is_empty() {
            "官方".to_string()
        } else {
            let h = host_of(&base_url);
            if h.is_empty() { "官方".to_string() } else { h }
        };
        let name = if model.is_empty() { host.clone() } else { model.clone() };
        let id_src = if host == "官方" { model.clone() } else { host.clone() };
        out.push(json!({
            "id": slug(&id_src),
            "name": name,
            "host": host,
            "baseUrl": base_url,
            "token": token,
            "model": model,
            "effort": jstr(s, "reasoning_effort"),
            "contextLimit": env.get("CLAUDE_CODE_MAX_CONTEXT_TOKENS").cloned().unwrap_or(json!(""))
        }));
    }
    out
}

fn collect_window_providers(root: &Path) -> Vec<Value> {
    let dir = root.join("lrjey_data").join("cmd_manager_llm");
    let Ok(rd) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.ends_with(".json") {
            continue;
        }
        let Some(data) = read_json(&entry.path()) else {
            continue;
        };
        let Some(env) = data.get("env").filter(|v| v.is_object()) else {
            continue;
        };
        let model = {
            let m = jstr(env, "ANTHROPIC_MODEL");
            if !m.is_empty() { m } else { jstr(&data, "model") }
        };
        out.push(json!({
            "baseUrl": jstr(env, "ANTHROPIC_BASE_URL"),
            "token": jstr(env, "ANTHROPIC_AUTH_TOKEN"),
            "model": model,
            "effort": "",
            "contextLimit": env.get("CLAUDE_CODE_MAX_CONTEXT_TOKENS").cloned().unwrap_or(json!(""))
        }));
    }
    out
}

fn parse_remarks(root: &Path) -> HashMap<String, String> {
    let mut out: HashMap<String, String> = HashMap::new();
    let Ok(text) = fs::read_to_string(root.join("session_setting.toml")) else {
        return out;
    };
    let mut in_remarks = false;
    for raw in text.split('\n') {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') {
            let section = line.trim_matches(|c| c == '[' || c == ']').trim();
            in_remarks = section == "remarks";
            continue;
        }
        if !in_remarks {
            continue;
        }
        if let Some(eq) = line.find('=') {
            let key = line[..eq].trim();
            let val = line[eq + 1..].trim();
            let key_ok = !key.is_empty()
                && key.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
            if key_ok && val.len() >= 2 && val.starts_with('"') && val.ends_with('"') {
                out.insert(key.to_string(), val[1..val.len() - 1].to_string());
            }
        }
    }
    out
}

fn cwd_of_claude_session(session_id: &str) -> String {
    let root = claude_projects();
    let Ok(rd) = fs::read_dir(&root) else {
        return String::new();
    };
    for entry in rd.flatten() {
        let file = entry.path().join(format!("{}.jsonl", session_id));
        if !file.exists() {
            continue;
        }
        let Ok(mut f) = fs::File::open(&file) else {
            continue;
        };
        let mut buf = vec![0u8; 64 * 1024];
        let Ok(n) = f.read(&mut buf) else {
            continue;
        };
        let text = String::from_utf8_lossy(&buf[..n]);
        for line in text.split('\n') {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let Ok(j) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let cwd = jstr(&j, "cwd");
            if !cwd.is_empty() {
                return cwd;
            }
        }
    }
    String::new()
}

fn basename(p: &str) -> String {
    let path = Path::new(p);
    if let Some(n) = path.file_name() {
        let s = n.to_string_lossy().to_string();
        if !s.is_empty() {
            return s;
        }
    }
    p.to_string()
}

/// 扫描 cmd manager，返回可导入的内容（不写任何东西）
pub fn scan(root: Option<&str>) -> Value {
    let dir = match root {
        Some(r) if !r.is_empty() => Some(PathBuf::from(r)),
        _ => detect_cmd_manager_dir(),
    };
    let Some(dir) = dir else {
        return json!({ "ok": false, "error": "没找到 cmd manager 的数据目录" });
    };
    let data_dir = dir.join("lrjey_data");
    let settings = read_json(&data_dir.join("cmd_manager.json")).unwrap_or_else(|| json!({}));
    let current = read_json(&data_dir.join("cmd_manager_current.json")).unwrap_or_else(|| json!({}));
    let sessions = as_array(current.get("sessions"));

    // 供应商：会话里的 + 每个窗口里的
    let mut providers = collect_providers(&sessions);
    for p in collect_window_providers(&dir) {
        let base_url = jstr(&p, "baseUrl");
        let model = jstr(&p, "model");
        if base_url.is_empty() && model.is_empty() {
            continue;
        }
        let dup_idx = providers
            .iter()
            .position(|x| jstr(x, "baseUrl") == base_url && jstr(x, "model") == model);
        if let Some(i) = dup_idx {
            if jstr(&providers[i], "token").is_empty() && !jstr(&p, "token").is_empty() {
                providers[i]["token"] = json!(jstr(&p, "token"));
            }
            if jstr(&providers[i], "contextLimit").is_empty() && truthy_key(&p, "contextLimit") {
                providers[i]["contextLimit"] = p["contextLimit"].clone();
            }
            continue;
        }
        let host = host_of(&base_url);
        let name = if model.is_empty() { base_url.clone() } else { model.clone() };
        let id_src = if host.is_empty() { model.clone() } else { host.clone() };
        providers.push(json!({
            "id": slug(&id_src),
            "name": name,
            "host": host,
            "baseUrl": base_url,
            "token": jstr(&p, "token"),
            "model": model,
            "effort": jstr(&p, "effort"),
            "contextLimit": p.get("contextLimit").cloned().unwrap_or(json!(""))
        }));
    }

    // 备注：按会话 ID → 工作目录
    let remarks = parse_remarks(&dir);
    let mut remark_by_cwd: HashMap<String, String> = HashMap::new();
    for (sid, text) in &remarks {
        let cwd = cwd_of_claude_session(sid);
        if !cwd.is_empty() {
            remark_by_cwd.insert(cwd.to_lowercase(), text.clone());
        }
    }

    // 会话模板
    let mut templates: Vec<Value> = Vec::new();
    for (i, s) in sessions.iter().enumerate() {
        let path = jstr(s, "path");
        if path.is_empty() {
            continue;
        }
        let cmd_key = jstr(s, "command_key");
        let name = {
            let b = basename(&path);
            if !b.is_empty() { b } else if !cmd_key.is_empty() { cmd_key.clone() } else { "会话".to_string() }
        };
        let tool = if cmd_key == "codex" { "codex" } else { "claude" };
        let note = remark_by_cwd.get(&path.to_lowercase()).cloned().unwrap_or_default();
        templates.push(json!({
            "id": format!("tpl_{}_{}", i, slug(&basename(if path.is_empty() { "x" } else { &path }))),
            "name": name,
            "cwd": path,
            "tool": tool,
            "model": jstr(s, "model"),
            "effort": jstr(s, "reasoning_effort"),
            "pinned": truthy_key(s, "pinned"),
            "command": jstr(s, "command"),
            "note": note
        }));
    }

    // 常用目录
    let mut projects: Vec<String> = Vec::new();
    for p in as_array(settings.get("freq_paths")) {
        if let Some(s) = p.as_str() {
            if !s.is_empty() && !projects.iter().any(|x| x == s) {
                projects.push(s.to_string());
            }
        }
    }
    for t in &templates {
        let cwd = jstr(t, "cwd");
        if !cwd.is_empty() && !projects.iter().any(|x| *x == cwd) {
            projects.push(cwd);
        }
    }
    let projects: Vec<Value> = projects
        .into_iter()
        .filter(|p| !p.is_empty() && Path::new(p).exists())
        .map(|p| json!(p))
        .collect();

    // 提示词历史
    let mut prompt_history = 0i64;
    let csv = data_dir.join("cmd_manager").join("prompt_history.csv");
    if csv.exists() {
        if let Ok(text) = fs::read_to_string(&csv) {
            let n = text.split('\n').filter(|l| !l.trim().is_empty()).count();
            prompt_history = n as i64 - 1;
        }
    }

    // 模型供应商工作簿
    let mut sup_list: Vec<Value> = Vec::new();
    let mut agents: Vec<Value> = Vec::new();
    let mut schedules: Vec<Value> = Vec::new();
    let mut supplier_source = String::new();
    if let Some(book) = suppliers::find_workbook(Some(&dir.to_string_lossy())) {
        let wb = suppliers::read_workbook(&book);
        if wb.get("ok").and_then(|v| v.as_bool()) == Some(true) {
            sup_list = as_array(wb.get("suppliers"));
            agents = as_array(wb.get("agents"));
            schedules = as_array(wb.get("schedules"));
            supplier_source = book.to_string_lossy().to_string();
        }
    }

    let prefs = json!({
        "fontSize": settings.get("font_size").and_then(|v| v.as_f64()).unwrap_or(0.0),
        "terminalHeight": settings.get("terminal_height").and_then(|v| v.as_f64()).unwrap_or(0.0),
        "llmShortcut": settings.get("llm_shortcut").cloned().unwrap_or_else(|| json!([])),
        "textEditShortcut": settings.get("text_edit_shortcut").cloned().unwrap_or_else(|| json!([])),
        "textEditPath": jstr(&settings, "text_edit_path"),
        "vscodeAgents": settings.get("vscode_agents").cloned().unwrap_or_else(|| json!([]))
    });

    json!({
        "ok": true,
        "source": dir.to_string_lossy(),
        "providers": providers,
        "suppliers": sup_list,
        "supplierSource": supplier_source,
        "agents": agents,
        "schedules": schedules,
        "templates": templates,
        "projects": projects,
        "remarks": remarks.len(),
        "promptHistory": prompt_history,
        "prefs": prefs
    })
}
