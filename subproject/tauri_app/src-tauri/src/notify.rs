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

/// 按环境变量里的代理设置构造 client。
///
/// 这台机器上外网要走 Clash Verge（HTTP_PROXY / HTTPS_PROXY 指向 127.0.0.1:7897），
/// 而 reqwest **默认不读这两个环境变量** —— 直连会被 TLS 握手卡死
/// （curl 报 exit 35 / HTTP=000，症状是「推送偶尔失败」）。
/// 所以这里显式把它们读出来用上。
pub fn build_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(timeout_secs));

    // 代理策略：**默认直连**，只有明确配置了 AGENTHUB_PROXY 才走代理。
    //
    // 为什么要显式覆盖：reqwest 会**自动读环境变量里的 HTTPS_PROXY**，
    // 而这台机器上 Clash Verge 把 HTTPS_PROXY 指向 127.0.0.1:7897。
    // 那些站点在 Clash 里是直连规则，强行走代理反而连不上
    // （症状：reqwest 报 "tls handshake eof"，而 curl --noproxy "*" / PowerShell 都正常）。
    //
    // reqwest 没有「关闭环境代理」的开关，只能用 Proxy::custom 覆盖：
    // 传一个「不使用环境变量」的自定义 Proxy 就等于禁用自动代理。
    // AGENTHUB_PROXY 显式指定才走代理（默认直连）
    if let Ok(p) = std::env::var("AGENTHUB_PROXY") {
        let p = p.trim();
        if !p.is_empty() {
            builder = builder.proxy(reqwest::Proxy::all(p).map_err(|e| e.to_string())?);
        }
    }
    builder.build().map_err(|e| e.to_string())
}

/// 关掉 reqwest 的「自动读环境变量代理」。
///
/// reqwest 默认会读 HTTPS_PROXY / ALL_PROXY，而这台机器上 Clash Verge 把
/// HTTPS_PROXY 指向 127.0.0.1:7897 —— 那些站点在 Clash 里是直连规则，
/// 走代理反而连不上（reqwest 报 "tls handshake eof"，
/// 而 curl --noproxy "*" / PowerShell 都正常）。
///
/// reqwest 没有开关能直接关掉它，只能把这些环境变量从进程里摘掉。
pub fn disable_env_proxy() {
    for key in [
        "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy",
        "ALL_PROXY", "all_proxy",
    ] {
        std::env::remove_var(key);
    }
}

async fn post_json(url: &str, body: &Value, headers: &[(String, String)]) -> Value {
    let client = match build_client(15) {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "status": 0, "text": format!("client: {}", e) }),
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
            // Bark 成功时 HTTP 200 且 body 里 code=200；
            // 只看 HTTP 状态码会把「HTTP 200 但 code!=200」误判成成功。
            let body_ok = serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| v.get("code").and_then(|c| c.as_i64()))
                .map(|c| c == 200)
                .unwrap_or(true);
            json!({
                "ok": status.is_success() && body_ok,
                "status": status.as_u16(),
                "text": text
            })
        }
        Err(e) => {
            // 把错误链展开：reqwest 的顶层错误只说 "error sending request"，
            // 真正的原因（DNS/连接/TLS 证书）在 source 里。
            let mut detail = e.to_string();
            let mut src: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(&e);
            while let Some(s) = src {
                detail.push_str(" <- ");
                detail.push_str(&s.to_string());
                src = s.source();
            }
            json!({ "ok": false, "status": 0, "text": detail })
        }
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
    let client = match build_client(15) {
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
    // 记一笔发了什么：推送不出问题时，第一时间能看出 payload 对不对
    // （GUI 程序没有 stderr，写进日志文件；url 在不在这里一目了然）
    crate::util::log_line(&format!(
        "推送[{}] 代理={} title={} url={} body={} → {} | HTTP={} resp={}",
        channel,
        std::env::var("HTTPS_PROXY").unwrap_or_default(),
        s(&msg, "title"),
        s(&msg, "url"),
        s(&msg, "body"),
        if res.get("ok").and_then(|v| v.as_bool()) == Some(true) { "成功" } else { "失败" },
        res.get("status").map(|v| v.to_string()).unwrap_or_default(),
        res.get("text").and_then(|v| v.as_str()).unwrap_or("").chars().take(200).collect::<String>()
    ));
    res
}
