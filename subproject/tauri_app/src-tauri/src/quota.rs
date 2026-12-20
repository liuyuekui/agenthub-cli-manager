//! 供应商套餐余量（对齐 `src/quota.js`）：GET /v1/coding_plan/remains。

use crate::util::{jstr, now_ms, truthy};
use serde_json::{json, Value};

fn model_label(name: &str) -> String {
    match name {
        "general" => "通用 (文本/对话)".to_string(),
        "video" => "视频".to_string(),
        "image" => "图片".to_string(),
        "music" => "音乐".to_string(),
        "voice" => "语音".to_string(),
        "file" => "文件".to_string(),
        other => other.to_string(),
    }
}

fn push_unique(list: &mut Vec<String>, u: &str) {
    if !u.is_empty() && !list.iter().any(|x| x == u) {
        list.push(u.to_string());
    }
}

fn origin_of(base_url: &str) -> Option<String> {
    let idx = base_url.find("://")?;
    let scheme = &base_url[..idx];
    let rest = &base_url[idx + 3..];
    let host = rest.split('/').next().unwrap_or("");
    if host.is_empty() {
        return None;
    }
    Some(format!("{}://{}", scheme, host))
}

pub fn endpoints_for(base_url: &str) -> Vec<String> {
    let mut list: Vec<String> = Vec::new();
    push_unique(&mut list, "https://api.minimaxi.com/v1/coding_plan/remains");
    push_unique(&mut list, "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains");
    push_unique(&mut list, "https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains");
    push_unique(&mut list, "https://www.minimax.cn/v1/token_plan/remains");
    if !base_url.is_empty() {
        if let Some(origin) = origin_of(base_url) {
            push_unique(&mut list, &format!("{}/v1/coding_plan/remains", origin));
            push_unique(&mut list, &format!("{}/v1/api/openplatform/coding_plan/remains", origin));
        }
    }
    list
}

async fn fetch_json(url: &str, api_key: &str) -> Result<Value, String> {
    // 走代理：这台机器上外网要经过 Clash Verge（HTTP_PROXY / HTTPS_PROXY），
    // reqwest 默认不读这两个环境变量，直连会被 TLS 卡住。
    let client = crate::notify::build_client(20).map_err(|e| e.to_string())?;
    let res = client
        .get(url)
        .header("Authorization", format!("Bearer {}", api_key))
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("User-Agent", "agenthub/1.0")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status();
    let status_text = status.canonical_reason().unwrap_or("");
    let body = res.text().await.unwrap_or_default();
    if !status.is_success() {
        let snippet: String = body.chars().take(160).collect();
        return Err(format!("HTTP {} {}: {}", status.as_u16(), status_text, snippet));
    }
    let data: Value = serde_json::from_str(&body).map_err(|_| {
        let snippet: String = body.chars().take(160).collect();
        format!("返回的不是 JSON：{}", snippet)
    })?;
    if let Some(base) = data.get("base_resp") {
        if let Some(code) = base.get("status_code").filter(|v| !v.is_null()) {
            let code_num = code.as_f64().unwrap_or(0.0);
            if code_num != 0.0 {
                return Err(format!(
                    "接口返回错误 {}: {}",
                    code,
                    jstr(base, "status_msg")
                ));
            }
        }
    }
    let has_remains = data
        .get("model_remains")
        .map(|v| !v.is_null())
        .unwrap_or(false);
    if !has_remains {
        return Err("响应里没有 model_remains 字段".to_string());
    }
    Ok(data)
}

fn nullable(entry: &Value, key: &str) -> Value {
    entry.get(key).cloned().unwrap_or(Value::Null)
}

fn describe(entry: &Value) -> Value {
    let name = {
        let n = jstr(entry, "model_name");
        if n.is_empty() { "unknown".to_string() } else { n }
    };
    let total = entry.get("current_interval_total_count").cloned().unwrap_or(Value::Null);
    let usage = entry.get("current_interval_usage_count").cloned().unwrap_or(Value::Null);
    let w_total = entry.get("current_weekly_total_count").cloned().unwrap_or(Value::Null);
    let w_usage = entry.get("current_weekly_usage_count").cloned().unwrap_or(Value::Null);

    let total_count = if truthy(&total) { total.clone() } else { json!(0) };
    let remaining = if usage.is_null() { Value::Null } else { usage.clone() };
    let used = if truthy(&total) && !usage.is_null() {
        let t = total.as_f64().unwrap_or(0.0);
        let u = usage.as_f64().unwrap_or(0.0);
        json!(t - u)
    } else {
        Value::Null
    };
    let interval = json!({
        "percent": nullable(entry, "current_interval_remaining_percent"),
        "status": entry.get("current_interval_status").cloned().unwrap_or(json!("")),
        "start": nullable(entry, "start_time"),
        "end": nullable(entry, "end_time"),
        "remainsMs": nullable(entry, "remains_time"),
        "totalCount": total_count,
        "remainingCount": remaining,
        "usedCount": used,
        "countable": truthy(&total)
    });

    let w_total_count = if truthy(&w_total) { w_total.clone() } else { json!(0) };
    let w_remaining = if w_usage.is_null() { Value::Null } else { w_usage.clone() };
    let w_used = if truthy(&w_total) && !w_usage.is_null() {
        let t = w_total.as_f64().unwrap_or(0.0);
        let u = w_usage.as_f64().unwrap_or(0.0);
        json!(t - u)
    } else {
        Value::Null
    };
    let weekly = json!({
        "percent": nullable(entry, "current_weekly_remaining_percent"),
        "status": entry.get("current_weekly_status").cloned().unwrap_or(json!("")),
        "start": nullable(entry, "weekly_start_time"),
        "end": nullable(entry, "weekly_end_time"),
        "remainsMs": nullable(entry, "weekly_remains_time"),
        "totalCount": w_total_count,
        "remainingCount": w_remaining,
        "usedCount": w_used,
        "countable": truthy(&w_total)
    });
    json!({ "model": name, "label": model_label(&name), "interval": interval, "weekly": weekly })
}

pub async fn fetch_quota(token: &str, base_url: &str) -> Value {
    if token.is_empty() {
        return json!({ "ok": false, "error": "这家供应商没有配置 API Key" });
    }
    let urls = endpoints_for(base_url);
    let mut last_err = String::new();
    for url in &urls {
        match fetch_json(url, token).await {
            Ok(data) => {
                let groups: Vec<Value> = data
                    .get("model_remains")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().map(describe).collect())
                    .unwrap_or_default();
                return json!({
                    "ok": true,
                    "endpoint": url,
                    "at": now_ms(),
                    "groups": groups,
                    "raw": data
                });
            }
            Err(err) => last_err = err,
        }
    }
    json!({
        "ok": false,
        "error": format!("所有余量接口都失败了：{}", if last_err.is_empty() { "未知错误".to_string() } else { last_err })
    })
}
