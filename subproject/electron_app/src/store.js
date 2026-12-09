'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_SETTINGS = {
  tool: 'claude',
  model: '',
  effort: 'high',
  skipPermissions: true,
  provider: {
    baseUrl: '',
    token: '',
    model: '',
    contextLimit: '',
  },
  /** 供应商 / 模型配置（可多套，导入自 cmd manager） */
  providers: [],
  activeProviderId: '',
  activeSupplierId: '',
  /** 固定启动项：点一下图标直接起会话（目录 + 工具 + 供应商 + 模型） */
  pinnedLaunches: [],
  /** 手机联动 */
  mobile: {
    enabled: false,          // 推送总开关：默认关
    service: true,           // 本机控制台服务：默认开（和推送无关）
    granularity: 'task',     // task = 任务级（整个任务结束才推）| turn = 对话级（每轮结束都推）
    sessionPush: {},         // { [会话id]: true } 每个会话单独决定推不推
    allSessions: false,      // 一次给所有会话开推送
    channel: 'ntfy',        // ntfy / bark / webhook
    server: '',             // ntfy / bark 的服务地址
    topic: '',              // ntfy 的 topic
    token: '',              // bark 的设备码 / ntfy 的访问 token
    url: '',                // webhook 地址
    port: 8777,             // 本机 HTTP 服务端口
    host: '127.0.0.1',     // 监听地址（0.0.0.0 = 局域网可访问）
    notifyExit: true,       // 会话退出时也通知
    notifyIdle: false,      // 长时间没输出也通知
    idleMinutes: 10,
  },
  terminalFontSize: 13,
};

let file = null;
let data = { settings: {}, notes: {}, projects: [], templates: [], suppliers: [], agents: [], schedules: [] };

function init(userDataDir) {
  file = path.join(userDataDir, 'agenthub.json');
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    data = {};
  }
  data.settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
  data.settings.provider = { ...DEFAULT_SETTINGS.provider, ...(data.settings.provider || {}) };
  data.settings.providers = Array.isArray(data.settings.providers) ? data.settings.providers : [];
  data.notes = data.notes || {};
  data.projects = Array.isArray(data.projects) ? data.projects : [];
  data.templates = Array.isArray(data.templates) ? data.templates : [];
  data.suppliers = Array.isArray(data.suppliers) ? data.suppliers : [];
  data.agents = Array.isArray(data.agents) ? data.agents : [];
  data.settings.pinnedLaunches = Array.isArray(data.settings.pinnedLaunches) ? data.settings.pinnedLaunches : [];
  data.settings.mobile = { ...DEFAULT_SETTINGS.mobile, ...(data.settings.mobile || {}) };
  data.schedules = Array.isArray(data.schedules) ? data.schedules : [];

  loadUsage();
  dedupeSuppliers();
  // 去重后原来的 id 可能没了：挑一家启用的当默认
  if (!getSupplier(data.settings.activeSupplierId)) {
    const enabled = data.suppliers.find((s) => s.enabled !== false);
    data.settings.activeSupplierId = (enabled || data.suppliers[0] || {}).id || '';
  }

  // 早期版本把供应商存在 settings.providers 里，统一搬到 suppliers
  if (!data.suppliers.length && data.settings.providers.length) {
    data.suppliers = data.settings.providers.map((p) => ({
      id: p.id,
      codexId: p.id,
      name: p.name || p.model || p.id,
      console: '',
      token: p.token || '',
      enabled: true,
      baseUrl: p.baseUrl || '',
      model: p.model || '',
      effort: p.effort || '',
      contextLimit: p.contextLimit || '',
      models: p.model ? [{ name: p.model, enabled: true, topup: null, credit: null, planExpired: '', color: '' }] : [],
      companyConfigs: p.baseUrl ? [{ tool: 'claude-code', baseUrl: p.baseUrl, model: p.model || '', args: '' }] : [],
      score: null,
      note: '',
    }));
    persist();
  }
}

function persist() {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error('[agenthub] 持久化失败', err);
  }
}

function getSettings() {
  return data.settings;
}

function saveSettings(patch) {
  data.settings = { ...data.settings, ...(patch || {}) };
  if (patch && patch.provider) {
    data.settings.provider = { ...data.settings.provider, ...patch.provider };
  }
  persist();
  return data.settings;
}

/**
 * 备注按三层找：会话 ID → 工作目录 → 空。
 * （会话 ID 每次重开都会变，光按 ID 存会导致「备注不显示」。）
 */
function noteKeyForCwd(cwd) {
  if (!cwd) return '';
  // 统一分隔符 + 小写：同一个目录不论写成 C:/a/b 还是 C:\a\b 都算同一个
  return `cwd:${String(cwd).replace(/\//g, '\\').toLowerCase()}`;
}

function getNote(id, cwd) {
  if (!id) {
    return (cwd && data.notes[noteKeyForCwd(cwd)]) || '';
  }
  return data.notes[id] || (cwd && data.notes[noteKeyForCwd(cwd)]) || '';
}

/**
 * 保存备注：有会话 ID 就存会话自己的（这样同目录下多个会话互不覆盖）；
 * 没有 ID 时才写目录默认值。
 */
function setNote(id, note, cwd) {
  const text = String(note || '');
  if (id) data.notes[id] = text;
  else if (cwd) data.notes[noteKeyForCwd(cwd)] = text;
  persist();
  return text;
}

/** 新会话继承目录默认备注（快照一份，之后各自独立） */
function seedNoteFromCwd(id, cwd) {
  if (!id || !cwd) return;
  if (Object.prototype.hasOwnProperty.call(data.notes, id)) return;
  const def = data.notes[noteKeyForCwd(cwd)];
  if (def) data.notes[id] = def;
}

function listProjects() {
  return data.projects.slice().sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
}

function addProject(dir) {
  if (!dir) return listProjects();
  const name = path.basename(dir) || dir;
  const found = data.projects.find((p) => p.path === dir);
  if (found) {
    found.lastUsed = Date.now();
  } else {
    data.projects.push({ path: dir, name, lastUsed: Date.now() });
  }
  persist();
  return listProjects();
}

function removeProject(dir) {
  data.projects = data.projects.filter((p) => p.path !== dir);
  persist();
  return listProjects();
}

/* ------------------------------------------------------------------ */
/* 供应商（多家 API）                                                  */
/* ------------------------------------------------------------------ */

function suppliers() {
  return data.suppliers;
}

function listSuppliers() {
  return suppliers();
}

function getSupplier(id) {
  return suppliers().find((s) => s.id === id) || null;
}

function getActiveSupplier() {
  const id = data.settings.activeSupplierId;
  return getSupplier(id) || suppliers()[0] || null;
}

function setActiveSupplier(id) {
  data.settings.activeSupplierId = id;
  persist();
  return getActiveSupplier();
}

/** 新增 / 修改一家供应商（按 id 合并） */
function upsertSupplier(supplier) {
  if (!supplier || !supplier.id) throw new Error('缺少供应商 id');
  const i = suppliers().findIndex((s) => s.id === supplier.id);
  const clean = {
    ...supplier,
    models: Array.isArray(supplier.models) ? supplier.models : [],
    companyConfigs: Array.isArray(supplier.companyConfigs) ? supplier.companyConfigs : [],
  };
  if (i >= 0) suppliers()[i] = { ...suppliers()[i], ...clean };
  else suppliers().push(clean);
  persist();
  return getSupplier(supplier.id);
}

function removeSupplier(id) {
  data.suppliers = suppliers().filter((s) => s.id !== id);
  if (data.settings.activeSupplierId === id) {
    data.settings.activeSupplierId = suppliers()[0]?.id || '';
  }
  persist();
  return listSuppliers();
}

/**
 * 合并重复供应商：token 相同（或名字 + 控制台相同）视为同一家。
 * 早期从旧格式迁移过来的记录会和 xlsx 导入的重复，这里以信息更全的那份为准。
 */
function dedupeSuppliers() {
  const byKey = new Map();
  const out = [];
  const richness = (s) =>
    (s.models || []).length * 2 + (s.companyConfigs || []).length + (s.console ? 1 : 0) +
    (s.token ? 1 : 0) + (s.note ? 1 : 0) + (s.score != null ? 1 : 0);

  for (const s of data.suppliers) {
    const key = s.token ? `t:${s.token}` : `n:${String(s.name || '').toLowerCase()}|${s.console || ''}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, s);
      out.push(s);
      continue;
    }
    const keep = richness(s) > richness(prev) ? s : prev;
    const drop = keep === s ? prev : s;
    // 合并字段：保留更全的，但把缺的补齐
    keep.models = mergeModels(keep.models, drop.models);
    keep.companyConfigs = keep.companyConfigs && keep.companyConfigs.length ? keep.companyConfigs : drop.companyConfigs || [];
    for (const k of ['console', 'token', 'note', 'codexId']) {
      if (!keep[k] && drop[k]) keep[k] = drop[k];
    }
    if (keep.score == null) keep.score = drop.score;
    const i = out.indexOf(drop);
    if (i >= 0) out.splice(i, 1);
    byKey.set(key, keep);
  }

  // 第二遍：没 token 的「壳」如果模型被别家全覆盖，就并过去
  const final = [];
  for (const s of out) {
    if (s.token) { final.push(s); continue; }
    const names = new Set((s.models || []).map((m) => m.name));
    const host = out.find((o) => o !== s && o.token && (o.name === s.name ||
      [...names].every((n) => (o.models || []).some((m) => m.name === n))));
    if (host && names.size) {
      host.models = mergeModels(host.models, s.models);
      if (!host.note && s.note) host.note = s.note;
      if (host.score == null) host.score = s.score;
    } else {
      final.push(s);
    }
  }
  data.suppliers = final;
}

function mergeModels(a = [], b = []) {
  const map = new Map();
  for (const m of [...a, ...b]) {
    if (!m || !m.name) continue;
    const prev = map.get(m.name);
    if (!prev) { map.set(m.name, { ...m }); continue; }
    // 颜色 / 金额以非空为准
    for (const k of ['color', 'planExpired']) if (!prev[k] && m[k]) prev[k] = m[k];
    for (const k of ['topup', 'credit']) if (prev[k] == null && m[k] != null) prev[k] = m[k];
    if (prev.enabled === false && m.enabled !== false) prev.enabled = true;
  }
  return [...map.values()];
}

/** 某家供应商下所有启用的模型 */
function modelsOf(supplierId) {
  const s = getSupplier(supplierId);
  if (!s) return [];
  return (s.models || []).filter((m) => m.enabled !== false && m.name);
}

/** 模型在所有供应商里查一遍（给甘特图配色 / 用量统计用） */
function modelColor(modelName) {
  for (const s of suppliers()) {
    const m = (s.models || []).find((x) => x.name === modelName);
    if (m && m.color) return m.color;
  }
  return '';
}

/* ------------------------------------------------------------------ */
/* 手机推送开关（按会话）                                                */
/* ------------------------------------------------------------------ */

/** 这个会话要不要推送到手机？总开关关了就是都不推 */
function pushEnabledFor(sessionId) {
  const m = data.settings.mobile || {};
  if (!m.enabled) return false;
  if (m.allSessions) return true;
  return !!(m.sessionPush && m.sessionPush[sessionId]);
}

function setSessionPush(sessionId, on) {
  const m = data.settings.mobile || (data.settings.mobile = { ...DEFAULT_SETTINGS.mobile });
  m.sessionPush = m.sessionPush || {};
  if (on) m.sessionPush[sessionId] = true;
  else delete m.sessionPush[sessionId];
  persist();
  return pushEnabledFor(sessionId);
}

function listSessionPush() {
  const m = data.settings.mobile || {};
  return { all: !!m.allSessions, map: m.sessionPush || {} };
}

/* ------------------------------------------------------------------ */
/* 固定启动项（点图标直接起）                                            */
/* ------------------------------------------------------------------ */

function listPinned() {
  return data.settings.pinnedLaunches || [];
}

/** 同一个「目录+工具+供应商+模型」只固定一次 */
function pinKey(spec) {
  return [spec.cwd, spec.tool, spec.supplierId || '', spec.model || ''].join('|');
}

function addPinned(spec) {
  const list = listPinned();
  const key = pinKey(spec);
  if (list.some((p) => pinKey(p) === key)) return list;
  const id = `pin_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  list.push({ id, ...spec });
  data.settings.pinnedLaunches = list;
  persist();
  return list;
}

function removePinned(id) {
  data.settings.pinnedLaunches = listPinned().filter((p) => p.id !== id);
  persist();
  return data.settings.pinnedLaunches;
}

/* ------------------------------------------------------------------ */
/* 模板                                                                */
/* ------------------------------------------------------------------ */

function listTemplates() {
  return data.templates || [];
}

/**
 * 把 cmd manager 扫出来的数据并进来：
 *  - 供应商按 id 合并
 *  - 会话模板按 cwd+tool 去重后合并（保留备注）
 *  - 常用目录并进工程列表
 */
function applyImport(scan) {
  let added = 0;
  for (const s of scan.suppliers || []) {
    const i = suppliers().findIndex((x) => x.id === s.id);
    if (i >= 0) suppliers()[i] = { ...suppliers()[i], ...s };
    else { suppliers().push(s); added++; }
  }

  if (!data.settings.activeSupplierId && suppliers().length) {
    data.settings.activeSupplierId = suppliers()[0].id;
  }
  dedupeSuppliers();

  const templates = listTemplates().slice();
  for (const t of scan.templates || []) {
    const dup = templates.find((x) => x.cwd === t.cwd && x.tool === t.tool);
    if (dup) {
      if (!dup.note && t.note) dup.note = t.note;
      if (!dup.model && t.model) dup.model = t.model;
    } else {
      templates.push(t);
    }
    // 备注同时按目录存一份：之后在这个目录新建的会话能直接看到
    if (t.note && t.cwd && !data.notes[noteKeyForCwd(t.cwd)]) {
      data.notes[noteKeyForCwd(t.cwd)] = t.note;
    }
  }
  data.templates = templates;

  for (const dir of scan.projects || []) {
    if (!data.projects.find((p) => p.path === dir)) {
      data.projects.push({ path: dir, name: path.basename(dir) || dir, lastUsed: Date.now() });
    }
  }

  if (Array.isArray(scan.agents) && scan.agents.length) data.agents = scan.agents;
  if (Array.isArray(scan.schedules) && scan.schedules.length) data.schedules = scan.schedules;
  if (scan.prefs && scan.prefs.fontSize) data.settings.terminalFontSize = scan.prefs.fontSize;

  persist();
  return {
    suppliers: suppliers().length,
    added,
    templates: templates.length,
    projects: data.projects.length,
  };
}

/* ------------------------------------------------------------------ */
/* API Token 用量                                                      */
/* ------------------------------------------------------------------ */

/**
 * 结构：
 *   usage = {
 *     byModel:   { 'MiniMax-M3.1-Flash': { input, output, cacheRead, cacheWrite, requests, lastAt } },
 *     byDay:     { '2026-12-06': { input, output, cacheRead, cacheWrite, requests } },
 *     bySupplier:{ supplierId: { ... } },
 *   }
 */
let usage = { byModel: {}, byDay: {}, bySupplier: {} };

function loadUsage() {
  usage = data.usage && typeof data.usage === 'object' ? data.usage : { byModel: {}, byDay: {}, bySupplier: {} };
  usage.byModel = usage.byModel || {};
  usage.byDay = usage.byDay || {};
  usage.bySupplier = usage.bySupplier || {};
  data.usage = usage;
}

function zero() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, lastAt: 0 };
}

function bump(bucket, entry, cost) {
  const b = bucket[entry] || (bucket[entry] = zero());
  b.input += cost.input || 0;
  b.output += cost.output || 0;
  b.cacheRead += cost.cacheRead || 0;
  b.cacheWrite += cost.cacheWrite || 0;
  b.requests += 1;
  b.lastAt = Math.max(b.lastAt || 0, cost.at || Date.now());
}

let usagePersistTimer = null;

/** 记一次模型调用（由 usage 扫描器调用）；写盘做了防抖 */
function recordUsage({ model, supplierId, at, input, output, cacheRead, cacheWrite, day }) {
  const cost = { input, output, cacheRead, cacheWrite, at: at || Date.now() };
  bump(usage.byModel, model || '未知模型', cost);
  if (day) bump(usage.byDay, day, cost);
  if (supplierId) bump(usage.bySupplier, supplierId, cost);

  clearTimeout(usagePersistTimer);
  usagePersistTimer = setTimeout(persist, 1500);
}

function getUsage() {
  return usage;
}

function resetUsage() {
  usage = { byModel: {}, byDay: {}, bySupplier: {} };
  data.usage = usage;
  persist();
}

module.exports = {
  init, getSettings, saveSettings, getNote, setNote, listProjects, addProject, removeProject,
  listTemplates, applyImport, persist, seedNoteFromCwd,
  listPinned, addPinned, removePinned,
  pushEnabledFor, setSessionPush, listSessionPush,
  listAgents: () => data.agents || [],
  // 供应商
  listSuppliers, getSupplier, getActiveSupplier, setActiveSupplier, upsertSupplier, removeSupplier,
  modelsOf, modelColor,
  // 用量
  loadUsage, recordUsage, getUsage, resetUsage,
  // 兼容旧接口
  listProviders: listSuppliers,
  getActiveProvider: getActiveSupplier,
};
