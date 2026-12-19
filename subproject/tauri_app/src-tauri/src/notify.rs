//! 推送通道：Bark / ntfy / 自定义 Webhook（对齐 `src/notify.js`）。

use crate::util::now_ms;
use serde_json::{json, Map, Value};
use std::time::Duration;

fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("")
}

fn trim_end_slashes(v: &str) -> String {
    v.trim_end_matches('/').to_string()
}

async fn post_json(url: &str, body: &Value, headers: &[(String, String)]) -> Value {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
    {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "status": 0, "text": e.to_string() }),
    };
    let mut req = client
        .post(url)
        .header("Content-Type", "application/json")
        .json(body);
    for (k, v) in headers {
        req = req.header(k, v);
    }
    match req.send().await {
        Ok(res) => {
            let status = res.status();
            let text = res.text().await.unwrap_or_default();
            json!({ "ok": status.is_success(), "status": status.as_u16(), "text": text })
        }
        Err(e) => json!({ "ok": false, "status": 0, "text": e.to_string() }),
    }
}

async fn push_bark(cfg: &Value, msg: &Value) -> Value {
    let server = s(cfg, "server");
    let base = trim_end_slashes(if server.is_empty() { "https://api.day.app" } else { server });
    let key = s(cfg, "token");
    if key.is_empty() {
        return json!({ "ok": false, "error": "没填 Bark 的设备码" });
    }
    let body = json!({
        "title": if s(msg, "title").is_empty() { "AgentHub" } else { s(msg, "title") },
        "body": s(msg, "body"),
        "group": if s(msg, "group").is_empty() { "AgentHub" } else { s(msg, "group") },
        "level": if s(msg, "level").is_empty() { "active" } else { s(msg, "level") },
        "sound": s(msg, "sound"),
        "url": s(msg, "url"),
        "isArchive": 1
    });
    post_json(&format!("{}/{}", base, key), &body, &[]).await
}

async fn push_ntfy(cfg: &Value, msg: &Value) -> Value {
    let server = s(cfg, "server");
    let base = trim_end_slashes(if server.is_empty() { "https://ntfy.sh" } else { server });
    let topic = s(cfg, "topic");
    if topic.is_empty() {
        return json!({ "ok": false, "error": "没填 ntfy 的 topic" });
    }
    let title = if s(msg, "title").is_empty() { "AgentHub" } else { s(msg, "title") };
    let priority = match msg.get("priority") {
        Some(Value::Null) | None => "3".to_string(),
        Some(Value::String(x)) => x.clone(),
        Some(other) => other.to_string(),
    };
    let tags = if s(msg, "tags").is_empty() { "robot" } else { s(msg, "tags") };
    let mut headers: Vec<(String, String)> = vec![
        ("Title".into(), title.into()),
        ("Priority".into(), priority),
        ("Tags".into(), tags.into()),
    ];
    if let Some(click) = msg.get("click").and_then(|v| v.as_str()) {
        if !click.is_empty() {
            headers.push(("Click".into(), click.into()));
        }
    }
    if let Some(token) = msg.get("token").and_then(|v| v.as_str()) {
        if !token.is_empty() {
            headers.push(("Authorization".into(), format!("Bearer {}", token)));
        }
    }
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
    {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "status": 0, "text": e.to_string() }),
    };
    let mut req = client
        .post(format!("{}/{}", base, topic))
        .header("Content-Type", "text/plain; charset=utf-8")
        .body(s(msg, "body").to_string());
    for (k, v) in &headers {
        req = req.header(k, v);
    }
    match req.send().await {
        Ok(res) => {
            let status = res.status();
            let text = res.text().await.unwrap_or_default();
            json!({ "ok": status.is_success(), "status": status.as_u16(), "text": text })
        }
        Err(e) => json!({ "ok": false, "status": 0, "text": e.to_string() }),
    }
}

async fn push_webhook(cfg: &Value, msg: &Value) -> Value {
    let url = s(cfg, "url");
    if url.is_empty() {
        return json!({ "ok": false, "error": "没填 webhook 地址" });
    }
    let body = json!({
        "title": msg.get("title").cloned().unwrap_or(Value::Null),
        "body": msg.get("body").cloned().unwrap_or(Value::Null),
        "group": msg.get("group").cloned().unwrap_or(Value::Null),
        "level": msg.get("level").cloned().unwrap_or(Value::Null),
        "url": msg.get("url").cloned().unwrap_or(Value::Null),
        "time": now_ms()
    });
    let mut headers: Vec<(String, String)> = Vec::new();
    if let Some(Value::Object(map)) = cfg.get("headers") {
        for (k, v) in map {
            if let Some(s) = v.as_str() {
                headers.push((k.clone(), s.to_string()));
            }
        }
    }
    post_json(url, &body, &headers).await
}

pub async fn push(cfg: &Value, msg: &Value) -> Value {
    let channel = {
        let c = s(cfg, "channel");
        if c.is_empty() { "ntfy".to_string() } else { c.to_string() }
    };
    let cfg = if cfg.is_object() { cfg.clone() } else { Value::Object(Map::new()) };
    let msg = if msg.is_object() { msg.clone() } else { Value::Object(Map::new()) };
    let res = match channel.as_str() {
        "bark" => push_bark(&cfg, &msg).await,
        "ntfy" => push_ntfy(&cfg, &msg).await,
        "webhook" => push_webhook(&cfg, &msg).await,
        _ => return json!({ "ok": false, "error": format!("未知的推送通道：{}", channel) }),
    };
    res
}
