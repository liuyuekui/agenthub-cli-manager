'use strict';

/**
 * 供应商套餐余量（参考桌面的 minimax_token_info.py）。
 *
 * 接口：GET /v1/coding_plan/remains
 * 返回每个模型分组的「5 小时滚动窗口」+「周窗口」的剩余百分比、计数与重置时间。
 *
 * Node 版实现（Python 脚本的同款逻辑）：
 *  - 依次尝试多个端点，第一个能解析出 model_remains 的就算成功
 *  - 归一化成 { groups: [{ model, label, interval: {...}, weekly: {...} }] }
 */

const MODEL_LABEL = {
  general: '通用 (文本/对话)',
  video: '视频',
  image: '图片',
  music: '音乐',
  voice: '语音',
  file: '文件',
};

/** 依次尝试，直到某个端点返回可解析的 JSON */
function endpointsFor(baseUrl) {
  const list = [];
  const push = (u) => { if (u && !list.includes(u)) list.push(u); };

  push('https://api.minimaxi.com/v1/coding_plan/remains');
  push('https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains');
  push('https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains');
  push('https://www.minimax.cn/v1/token_plan/remains');

  // 从供应商自己的端点推导（比如 https://api.minimaxi.com/anthropic → 同源的 /v1/coding_plan/remains）
  if (baseUrl) {
    try {
      const u = new URL(baseUrl);
      push(`${u.origin}/v1/coding_plan/remains`);
      push(`${u.origin}/v1/api/openplatform/coding_plan/remains`);
    } catch { /* 忽略 */ }
  }
  return list;
}

async function fetchJson(url, apiKey, timeout = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'agenthub/1.0',
      },
    });
    const body = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}: ${body.slice(0, 160)}`);
    }
    let data;
    try { data = JSON.parse(body); } catch { throw new Error(`返回的不是 JSON：${body.slice(0, 160)}`); }
    const base = data.base_resp || {};
    if (base.status_code != null && base.status_code !== 0) {
      throw new Error(`接口返回错误 ${base.status_code}: ${base.status_msg || ''}`);
    }
    if (!data.model_remains) throw new Error('响应里没有 model_remains 字段');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** 把一个分组的余量信息整理成结构化数据 */
function describe(entry) {
  const name = entry.model_name || 'unknown';
  const total = entry.current_interval_total_count;
  const usage = entry.current_interval_usage_count;
  const wTotal = entry.current_weekly_total_count;
  const wUsage = entry.current_weekly_usage_count;

  const interval = {
    percent: entry.current_interval_remaining_percent ?? null,
    status: entry.current_interval_status ?? '',
    start: entry.start_time ?? null,
    end: entry.end_time ?? null,
    remainsMs: entry.remains_time ?? null,
    totalCount: total || 0,
    remainingCount: usage ?? null,
    usedCount: total && usage != null ? total - usage : null,
    countable: !!total,
  };
  const weekly = {
    percent: entry.current_weekly_remaining_percent ?? null,
    status: entry.current_weekly_status ?? '',
    start: entry.weekly_start_time ?? null,
    end: entry.weekly_end_time ?? null,
    remainsMs: entry.weekly_remains_time ?? null,
    totalCount: wTotal || 0,
    remainingCount: wUsage ?? null,
    usedCount: wTotal && wUsage != null ? wTotal - wUsage : null,
    countable: !!wTotal,
  };
  return { model: name, label: MODEL_LABEL[name] || name, interval, weekly };
}

/**
 * 查某家供应商的套餐余量。
 * @param {{token?:string, baseUrl?:string}} supplier
 */
async function fetchQuota(supplier) {
  const token = (supplier && supplier.token) || '';
  if (!token) return { ok: false, error: '这家供应商没有配置 API Key' };

  const baseUrl = (supplier && supplier.baseUrl) || '';
  const urls = endpointsFor(baseUrl);
  let lastErr = null;

  for (const url of urls) {
    try {
      const data = await fetchJson(url, token);
      const groups = (data.model_remains || []).map(describe);
      return {
        ok: true,
        endpoint: url,
        at: Date.now(),
        groups,
        raw: data,
      };
    } catch (err) {
      lastErr = err;
    }
  }
  return { ok: false, error: `所有余量接口都失败了：${lastErr ? lastErr.message : '未知错误'}` };
}

module.exports = { fetchQuota, endpointsFor, describe, MODEL_LABEL };
