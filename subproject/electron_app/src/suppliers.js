'use strict';

/**
 * 读取 cmd manager 的「模型供应商」工作簿（llm_supplier.xlsx）。
 *
 * 表结构（sheet「模型供应商」）：
 *   名称 | 控制台 | token | 是否启用 | 充值金额 | 到账金额 | code-plan失效
 *        | 模型公司配置 | 模型配置 | 评分 | 备注
 *
 * 两个多值单元格里用全角竖线 ｜ 分隔、换行分隔多条：
 *   模型公司配置：工具｜BaseURL｜模型(可空)｜附加参数(可空)
 *                  例：claude-code｜https://api.minimaxi.com/anthropic｜｜--effort max
 *   模型配置：    模型｜是否启用｜充值金额｜到账金额｜code-plan失效｜#颜色
 *                  例：MiniMax-M3.1-Flash｜true｜0.1｜1｜｜#ec7c79
 *
 * 另外两张表：
 *   「智能体参数」：agent工具｜启动命令｜思考深度选项
 *   「定时脚本」：  脚本路径｜时间设置(cron)
 */

const fs = require('node:fs');
const path = require('node:path');

const SEP = /[｜|]/;

/** 把多值单元格拆成若干条，每条再按 ｜ 拆成字段 */
function splitEntries(cell) {
  if (cell == null) return [];
  const text = String(cell).replace(/_x000D_/g, '');
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((line) => line.split(SEP).map((f) => f.trim()));
}

function num(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[^\d.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function bool(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes' || s === '是';
}

/** ASCII 安全的短标识（给 codex 的 model_provider 用） */
function asciiId(name, used) {
  let base = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!base) base = 'provider';
  let id = base;
  let i = 2;
  while (used.has(id)) id = `${base}-${i++}`;
  used.add(id);
  return id;
}

/** 供应商名 → AgentHub 内部 id（保留中文，重名加序号） */
function supplierId(name, used) {
  let id = String(name || '').trim() || 'supplier';
  let out = id;
  let i = 2;
  while (used.has(out)) out = `${id}-${i++}`;
  used.add(out);
  return out;
}

/**
 * 读取工作簿，返回 { suppliers, agents, schedules, source }。
 */
function readWorkbook(file) {
  const XLSX = require('xlsx');
  if (!fs.existsSync(file)) return { ok: false, error: `找不到 ${file}` };

  const wb = XLSX.readFile(file, { cellDates: false });
  const out = { suppliers: [], agents: [], schedules: [], source: file };

  const sheet = wb.Sheets['模型供应商'] || wb.Sheets[wb.SheetNames[0]];
  if (sheet) {
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false });
    const header = (rows[0] || []).map((h) => String(h).trim());
    const col = (name) => header.indexOf(name);
    const iName = col('名称');
    const iConsole = col('控制台');
    const iToken = col('token');
    const iEnabled = col('是否启用');
    const iTopup = col('充值金额');
    const iCredit = col('到账金额');
    const iExpired = col('code-plan失效');
    const iCompany = col('模型公司配置');
    const iModels = col('模型配置');
    const iScore = col('评分');
    const iNote = col('备注');

    const usedIds = new Set();
    const usedCodex = new Set();

    for (let r = 1; r < rows.length; r++) {
      const row = rows[r] || [];
      const name = String(row[iName] || '').trim();
      if (!name) continue;

      const models = splitEntries(row[iModels]).map((f) => ({
        name: f[0] || '',
        enabled: bool(f[1]),
        topup: num(f[2]),
        credit: num(f[3]),
        planExpired: f[4] || '',
        color: (f[5] || '').startsWith('#') ? f[5] : '',
      })).filter((m) => m.name);

      const companyConfigs = splitEntries(row[iCompany]).map((f) => ({
        tool: f[0] || '',
        baseUrl: f[1] || '',
        model: f[2] || '',
        args: f[3] || '',
      })).filter((c) => c.tool);

      out.suppliers.push({
        id: supplierId(name, usedIds),
        codexId: asciiId(name, usedCodex),
        name,
        console: String(row[iConsole] || '').trim(),
        token: String(row[iToken] || '').trim(),
        enabled: bool(row[iEnabled]),
        topup: num(row[iTopup]),
        credit: num(row[iCredit]),
        planExpired: String(row[iExpired] || '').trim(),
        score: num(row[iScore]),
        note: String(row[iNote] || '').trim(),
        models,
        companyConfigs,
      });
    }
  }

  const agentSheet = wb.Sheets['智能体参数'];
  if (agentSheet) {
    const rows = XLSX.utils.sheet_to_json(agentSheet, { header: 1, defval: '', raw: false });
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r] || [];
      const tool = String(row[0] || '').trim();
      if (!tool) continue;
      out.agents.push({
        tool,
        command: String(row[1] || '').trim(),
        effortOptions: splitEntries(row[2]).map((f) => f.join(SEP)).filter(Boolean),
      });
    }
  }

  const schedSheet = wb.Sheets['定时脚本'];
  if (schedSheet) {
    const rows = XLSX.utils.sheet_to_json(schedSheet, { header: 1, defval: '', raw: false });
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r] || [];
      const script = String(row[0] || '').trim();
      if (!script) continue;
      out.schedules.push({ script, cron: String(row[1] || '').trim() });
    }
  }

  out.ok = true;
  return out;
}

/** 默认在 cmd manager 目录里找 llm_supplier.xlsx */
function findWorkbook(cmdManagerDir) {
  const candidates = [
    cmdManagerDir && path.join(cmdManagerDir, 'llm_supplier.xlsx'),
    path.join(process.env.USERPROFILE || '', 'Desktop', 'cmd', 'llm_supplier.xlsx'),
  ].filter(Boolean);
  for (const f of candidates) if (fs.existsSync(f)) return f;
  return null;
}

module.exports = { readWorkbook, findWorkbook, splitEntries, asciiId };
