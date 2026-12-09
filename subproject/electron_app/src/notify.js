'use strict';

/**
 * 推送通道：Bark / ntfy / 自定义 Webhook。
 *
 * - Bark   ：iPhone 原生 App，穿透静音与勿扰（critical alert），可自建
 * - ntfy   ：免费无需账号，且**收发一体**（电脑订阅 topic 就能收手机发来的命令）
 * - webhook：任何自定义 HTTP 端点（POST JSON）
 */

const DEFAULT_TIMEOUT = 15000;

function mask(text) {
  const s = String(text || '');
  if (s.length <= 10) return s;
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

async function postJson(url, body, headers = {}, timeout = DEFAULT_TIMEOUT) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text().catch(() => '');
    return { ok: res.ok, status: res.status, text };
  } catch (err) {
    return { ok: false, status: 0, text: String((err && err.message) || err) };
  } finally {
    clearTimeout(timer);
  }
}

/** Bark：POST https://api.day.app/<key>  {title, body, group, level, url} */
async function pushBark(cfg, msg) {
  const base = String(cfg.server || 'https://api.day.app').replace(/\/+$/, '');
  const key = cfg.token || '';
  if (!key) return { ok: false, error: '没填 Bark 的设备码' };
  const body = {
    title: msg.title || 'AgentHub',
    body: msg.body || '',
    group: msg.group || 'AgentHub',
    level: msg.level || 'active',        // active / timeSensitive / critical
    sound: msg.sound || '',
    url: msg.url || '',
    isArchive: 1,
  };
  return postJson(`${base}/${key}`, body);
}

/** ntfy：POST https://ntfy.sh/<topic>，正文即消息内容 */
async function pushNtfy(cfg, msg) {
  const base = String(cfg.server || 'https://ntfy.sh').replace(/\/+$/, '');
  const topic = cfg.topic || '';
  if (!topic) return { ok: false, error: '没填 ntfy 的 topic' };
  const headers = {
    Title: msg.title || 'AgentHub',
    Priority: String(msg.priority || 3),
    Tags: msg.tags || 'robot',
  };
  if (msg.click) headers.Click = msg.click;
  if (msg.token) headers.Authorization = `Bearer ${msg.token}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), DEFAULT_TIMEOUT);
  try {
    const res = await fetch(`${base}/${topic}`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers },
      body: msg.body || '',
    });
    const text = await res.text().catch(() => '');
    return { ok: res.ok, status: res.status, text };
  } catch (err) {
    return { ok: false, status: 0, text: String((err && err.message) || err) };
  } finally {
    clearTimeout(timer);
  }
}

/** 自定义 webhook */
async function pushWebhook(cfg, msg) {
  const url = cfg.url || '';
  if (!url) return { ok: false, error: '没填 webhook 地址' };
  return postJson(url, {
    title: msg.title,
    body: msg.body,
    group: msg.group,
    level: msg.level,
    url: msg.url,
    time: Date.now(),
  }, cfg.headers || {});
}

const PUSHERS = { bark: pushBark, ntfy: pushNtfy, webhook: pushWebhook };

/**
 * 发一条通知。
 * @param {Object} cfg  {channel, token, topic, server, url}
 * @param {Object} msg {title, body, tags, priority, level, url}
 */
async function push(cfg, msg) {
  const channel = (cfg && cfg.channel) || 'ntfy';
  const fn = PUSHERS[channel];
  if (!fn) return { ok: false, error: `未知的推送通道：${channel}` };
  const res = await fn(cfg || {}, msg || {});
  if (!res.ok) console.error(`[agenthub] 推送失败(${channel})`, res.error || res.text || res.status);
  else console.log(`[agenthub] 已推送(${channel}): ${msg && msg.title}`);
  return res;
}

module.exports = { push, PUSHERS, mask };
