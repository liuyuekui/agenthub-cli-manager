//! 读取 cmd manager 的「模型供应商」工作簿（llm_supplier.xlsx）。
//!
//! 表结构（sheet「模型供应商」）：
//!   名称 | 控制台 | token | 是否启用 | 充值金额 | 到账金额 | code-plan失效
//!        | 模型公司配置 | 模型配置 | 评分 | 备注
//!
//! 两个多值单元格里用全角竖线 ｜ 分隔、换行分隔多条：
//!   模型公司配置：工具｜BaseURL｜模型(可空)｜附加参数(可空)
//!   模型配置：    模型｜是否启用｜充值金额｜到账金额｜code-plan失效｜#颜色
//!
//! 另外两张表：「智能体参数」「定时脚本」。

use crate::util::home_dir;
use calamine::{open_workbook_auto, Reader};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// 把多值单元格拆成若干条，每条再按 ｜ / | 拆成字段
pub fn split_entries(cell: &str) -> Vec<Vec<String>> {
    let text = cell.replace("_x000D_", "");
    text.split(|c| c == '\n')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|line| {
            line.split(|c| c == '｜' || c == '|')
                .map(|f| f.trim().to_string())
                .collect::<Vec<String>>()
        })
        .collect()
}

fn num(v: &str) -> Option<f64> {
    let cleaned: String = v
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '.' || *c == '-')
        .collect();
    if cleaned.is_empty() {
        return None;
    }
    cleaned.parse::<f64>().ok().filter(|n| n.is_finite())
}

fn bool_val(v: &str) -> bool {
    matches!(
        v.trim().to_lowercase().as_str(),
        "true" | "1" | "yes" | "是"
    )
}

/// ASCII 安全的短标识（给 codex 的 model_provider 用）
fn ascii_id(name: &str, used: &mut HashSet<String>) -> String {
    let mut base: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    while base.contains("--") {
        base = base.replace("--", "-");
    }
    let base = base.trim_matches('-').to_string();
    let base = if base.is_empty() { "provider".to_string() } else { base };
    let mut id = base.clone();
    let mut i = 2;
    while used.contains(&id) {
        id = format!("{}-{}", base, i);
        i += 1;
    }
    used.insert(id.clone());
    id
}

/// 供应商名 → AgentHub 内部 id（保留中文，重名加序号）
fn supplier_id(name: &str, used: &mut HashSet<String>) -> String {
    let base = if name.trim().is_empty() { "supplier".to_string() } else { name.trim().to_string() };
    let mut out = base.clone();
    let mut i = 2;
    while used.contains(&out) {
        out = format!("{}-{}", base, i);
        i += 1;
    }
    used.insert(out.clone());
    out
}

fn cell_str(c: &calamine::Data) -> String {
    match c {
        calamine::Data::Empty => String::new(),
        other => other.to_string(),
    }
}

fn sheet_rows(
    wb: &mut calamine::Sheets<std::io::BufReader<std::fs::File>>,
    name: &str,
) -> Vec<Vec<String>> {
    match wb.worksheet_range(name) {
        Ok(range) => range
            .rows()
            .map(|r| r.iter().map(cell_str).collect::<Vec<String>>())
            .collect(),
        Err(_) => Vec::new(),
    }
}

fn get<'a>(row: &'a [String], idx: Option<usize>) -> &'a str {
    match idx {
        Some(i) => row.get(i).map(|s| s.as_str()).unwrap_or(""),
        None => "",
    }
}

fn col_idx(header: &[String], name: &str) -> Option<usize> {
    header.iter().position(|h| h.trim() == name)
}

/// 读取工作簿，返回 { ok, suppliers, agents, schedules, source }。
pub fn read_workbook(file: &Path) -> Value {
    if !file.exists() {
        return json!({ "ok": false, "error": format!("找不到 {}", file.display()) });
    }
    let mut wb = match open_workbook_auto(file) {
        Ok(w) => w,
        Err(err) => return json!({ "ok": false, "error": format!("读取工作簿失败：{err}") }),
    };
    let names: Vec<String> = wb.sheet_names().to_vec();
    let sheet_name = if names.iter().any(|n| n == "模型供应商") {
        "模型供应商".to_string()
    } else {
        names.first().cloned().unwrap_or_default()
    };

    let mut suppliers: Vec<Value> = Vec::new();
    let mut agents: Vec<Value> = Vec::new();
    let mut schedules: Vec<Value> = Vec::new();

    if !sheet_name.is_empty() {
        let rows = sheet_rows(&mut wb, &sheet_name);
        if !rows.is_empty() {
            let header: Vec<String> = rows[0].iter().map(|h| h.trim().to_string()).collect();
            let i_name = col_idx(&header, "名称");
            let i_console = col_idx(&header, "控制台");
            let i_token = col_idx(&header, "token");
            let i_enabled = col_idx(&header, "是否启用");
            let i_topup = col_idx(&header, "充值金额");
            let i_credit = col_idx(&header, "到账金额");
            let i_expired = col_idx(&header, "code-plan失效");
            let i_company = col_idx(&header, "模型公司配置");
            let i_models = col_idx(&header, "模型配置");
            let i_score = col_idx(&header, "评分");
            let i_note = col_idx(&header, "备注");

            let mut used_ids: HashSet<String> = HashSet::new();
            let mut used_codex: HashSet<String> = HashSet::new();

            for row in rows.iter().skip(1) {
                let name = get(row, i_name).trim().to_string();
                if name.is_empty() {
                    continue;
                }
                let models: Vec<Value> = split_entries(get(row, i_models))
                    .into_iter()
                    .filter_map(|f| {
                        let mname = f.first().cloned().unwrap_or_default();
                        if mname.is_empty() {
                            return None;
                        }
                        let enabled = bool_val(f.get(1).map(|s| s.as_str()).unwrap_or(""));
                        let topup = num(f.get(2).map(|s| s.as_str()).unwrap_or(""));
                        let credit = num(f.get(3).map(|s| s.as_str()).unwrap_or(""));
                        let plan_expired = f.get(4).cloned().unwrap_or_default();
                        let color_raw = f.get(5).cloned().unwrap_or_default();
                        let color = if color_raw.starts_with('#') { color_raw } else { String::new() };
                        Some(json!({
                            "name": mname,
                            "enabled": enabled,
                            "topup": topup.map(|n| json!(n)).unwrap_or(Value::Null),
                            "credit": credit.map(|n| json!(n)).unwrap_or(Value::Null),
                            "planExpired": plan_expired,
                            "color": color
                        }))
                    })
                    .collect();
                let company_configs: Vec<Value> = split_entries(get(row, i_company))
                    .into_iter()
                    .filter_map(|f| {
                        let tool = f.first().cloned().unwrap_or_default();
                        if tool.is_empty() {
                            return None;
                        }
                        Some(json!({
                            "tool": tool,
                            "baseUrl": f.get(1).cloned().unwrap_or_default(),
                            "model": f.get(2).cloned().unwrap_or_default(),
                            "args": f.get(3).cloned().unwrap_or_default()
                        }))
                    })
                    .collect();
                suppliers.push(json!({
                    "id": supplier_id(&name, &mut used_ids),
                    "codexId": ascii_id(&name, &mut used_codex),
                    "name": name,
                    "console": get(row, i_console).trim().to_string(),
                    "token": get(row, i_token).trim().to_string(),
                    "enabled": bool_val(get(row, i_enabled)),
                    "topup": num(get(row, i_topup)).map(|n| json!(n)).unwrap_or(Value::Null),
                    "credit": num(get(row, i_credit)).map(|n| json!(n)).unwrap_or(Value::Null),
                    "planExpired": get(row, i_expired).trim().to_string(),
                    "score": num(get(row, i_score)).map(|n| json!(n)).unwrap_or(Value::Null),
                    "note": get(row, i_note).trim().to_string(),
                    "models": models,
                    "companyConfigs": company_configs
                }));
            }
        }
    }

    // 智能体参数
    if names.iter().any(|n| n == "智能体参数") {
        let rows = sheet_rows(&mut wb, "智能体参数");
        for row in rows.iter().skip(1) {
            let tool = row.first().map(|s| s.trim().to_string()).unwrap_or_default();
            if tool.is_empty() {
                continue;
            }
            let command = row.get(1).map(|s| s.trim().to_string()).unwrap_or_default();
            let effort_options: Vec<String> = split_entries(row.get(2).map(|s| s.as_str()).unwrap_or(""))
                .into_iter()
                .map(|f| f.join("｜"))
                .collect();
            agents.push(json!({
                "tool": tool,
                "command": command,
                "effortOptions": effort_options
            }));
        }
    }

    // 定时脚本
    if names.iter().any(|n| n == "定时脚本") {
        let rows = sheet_rows(&mut wb, "定时脚本");
        for row in rows.iter().skip(1) {
            let script = row.first().map(|s| s.trim().to_string()).unwrap_or_default();
            if script.is_empty() {
                continue;
            }
            schedules.push(json!({
                "script": script,
                "cron": row.get(1).map(|s| s.trim().to_string()).unwrap_or_default()
            }));
        }
    }

    json!({
        "ok": true,
        "suppliers": suppliers,
        "agents": agents,
        "schedules": schedules,
        "source": file.to_string_lossy()
    })
}

/// 默认在 cmd manager 目录里找 llm_supplier.xlsx
pub fn find_workbook(cmd_manager_dir: Option<&str>) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = cmd_manager_dir {
        if !dir.is_empty() {
            candidates.push(Path::new(dir).join("llm_supplier.xlsx"));
        }
    }
    candidates.push(home_dir().join("Desktop").join("cmd").join("llm_supplier.xlsx"));
    candidates.into_iter().find(|p| p.exists())
}
