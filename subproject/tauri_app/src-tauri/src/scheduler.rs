//! 定时任务：每隔 30 秒扫一遍 agenthub.json 里的 schedules，到点就往对应会话里发 prompt。
//!
//! 规则（rule）三种：
//!   { "type": "daily",    "time": "08:30" }   每天本地时间 HH:MM
//!   { "type": "interval", "minutes": 30 }     每隔 N 分钟（最小 5）
//!   { "type": "once",     "at": <ms> }        一次性
//!
//! 迁移自 cmd manager 的旧记录没有 rule / sessionId —— 直接跳过，原样保留。

use crate::lockutil::*;
use crate::sessions::SessionManager;
use crate::store::Store;
use crate::util::{as_array, jstr, now_ms};
use chrono::{Local, TimeZone};
use serde_json::Value;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// 下一次应该触发的时间（毫秒时间戳）；返回值 <= now 表示现在就该跑。
/// 规则不合法或不会再触发（比如已经跑过的一次性任务）返回 None。
pub fn next_fire(rule: &Value, last_run: Option<i64>, created: i64, now: i64) -> Option<i64> {
    let kind = jstr(rule, "type");
    match kind.as_str() {
        "daily" => {
            let t = jstr(rule, "time");
            let mut parts = t.split(':');
            let h: u32 = parts.next()?.trim().parse().ok()?;
            let m: u32 = parts.next()?.trim().parse().ok()?;
            if h > 23 || m > 59 {
                return None;
            }
            let now_dt = Local.timestamp_millis_opt(now).single()?;
            let date = now_dt.date_naive();
            let today_target = Local
                .from_local_datetime(&date.and_hms_opt(h, m, 0)?)
                .single()?
                .timestamp_millis();
            // 今天这次已经跑过（lastRunAt >= 今天的目标时间）→ 排到明天
            if last_run.map(|lr| lr >= today_target).unwrap_or(false) {
                let tomorrow = date.succ_opt()?;
                return Some(
                    Local
                        .from_local_datetime(&tomorrow.and_hms_opt(h, m, 0)?)
                        .single()?
                        .timestamp_millis(),
                );
            }
            // 否则今天这次还没跑：目标时间可能还没到（未来），也可能已经过了（补跑一次）
            Some(today_target)
        }
        "interval" => {
            let minutes = rule.get("minutes").and_then(|v| v.as_i64()).unwrap_or(0);
            if minutes < 1 {
                return None;
            }
            let base = last_run.unwrap_or(created);
            Some(base + minutes * 60_000)
        }
        "once" => {
            if last_run.is_some() {
                return None;
            }
            let at = rule.get("at").and_then(|v| v.as_i64()).unwrap_or(0);
            if at <= 0 {
                return None;
            }
            Some(at)
        }
        _ => None,
    }
}

fn run_one(manager: &Arc<Mutex<SessionManager>>, session_id: &str, prompt: &str) -> Result<(), String> {
    let (status, exists) = {
        let m = lock_safe(manager);
        let views = m.list();
        let list = as_array(Some(&views));
        match list.iter().find(|x| jstr(x, "id") == session_id) {
            Some(v) => (jstr(v, "status"), true),
            None => (String::new(), false),
        }
    };
    if !exists {
        return Err("会话已不存在".to_string());
    }
    if status != "running" {
        let res = {
            let mut m = lock_safe(manager);
            m.resume(session_id, None, None)
        };
        match res {
            Ok(v) if v.is_null() => return Err("会话不存在".to_string()),
            Ok(_) => {}
            Err(err) => return Err(format!("恢复会话失败：{}", err)),
        }
        // 给 CLI 一点启动时间（不占着 manager 锁）
        std::thread::sleep(Duration::from_millis(1200));
    }
    let text = prompt.replace("\r\n", "\n").replace('\r', "\n");
    let payload = format!("{}\r", text);
    let ok = {
        let mut m = lock_safe(manager);
        m.write(session_id, &payload)
    };
    if ok {
        Ok(())
    } else {
        Err("写入会话失败（终端没开）".to_string())
    }
}

/// 扫一遍到期的定时任务（由后台线程每 30 秒调用；也可单独调用做测试）
pub fn tick(store: &Arc<Store>, manager: &Arc<Mutex<SessionManager>>) {
    let now = now_ms();
    let Value::Array(list) = store.list_schedules() else {
        return;
    };
    for sch in list {
        let enabled = sch.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
        if !enabled {
            continue;
        }
        // 迁移来的记录没有 rule / sessionId / prompt：跳过，原样保留
        let rule = sch.get("rule").cloned().unwrap_or(Value::Null);
        if !rule.is_object() {
            continue;
        }
        let id = jstr(&sch, "id");
        let session_id = jstr(&sch, "sessionId");
        let prompt = jstr(&sch, "prompt");
        if id.is_empty() || session_id.is_empty() || prompt.is_empty() {
            continue;
        }
        let last_run = sch.get("lastRunAt").and_then(|v| v.as_i64());
        let created = sch.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(now);
        let Some(due) = next_fire(&rule, last_run, created, now) else {
            continue;
        };
        if due > now {
            continue;
        }
        // 兜底：上一次刚跑过（lastRunAt 是这一毫秒）就不重复
        if last_run == Some(now) {
            continue;
        }
        match run_one(manager, &session_id, &prompt) {
            Ok(()) => store.touch_schedule_run(&id, true, ""),
            Err(err) => store.touch_schedule_run(&id, false, &err),
        }
    }
}

/// 起后台线程：启动后等 6 秒再开始，之后每 30 秒扫一次
pub fn spawn(store: Arc<Store>, manager: Arc<Mutex<SessionManager>>) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(6000));
        loop {
            tick(&store, &manager);
            std::thread::sleep(Duration::from_secs(30));
        }
    });
}
