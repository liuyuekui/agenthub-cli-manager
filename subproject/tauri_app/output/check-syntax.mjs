// 语法自检：主进程 / preload / src 是 CommonJS，renderer 是 ES Module，
// 两种模块的语法检查方式不一样（ESM 要存成 .mjs 再 --check）。
//
// 用法：node output/check-syntax.mjs [应用目录]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const appDir = path.resolve(process.argv[2] || '.');
const tmp = fs.mkdtempSync(path.join(process.env.TEMP || '.', 'agenthub-check-'));

const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    // target / gen 是 cargo 的构建产物（里面也有 .js 资源，但不是源码）
    if (e.name === 'node_modules' || e.name === 'target' || e.name === 'gen' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(js|mjs|cjs)$/.test(e.name)) files.push(p);
  }
})(appDir);

let fail = 0;
for (const f of files) {
  const text = fs.readFileSync(f, 'utf8');
  const isEsm = /^\s*(import\s|export\s)/m.test(text);
  let target = f;
  if (isEsm && !f.endsWith('.mjs')) {
    target = path.join(tmp, path.basename(f).replace(/\.js$/, '.mjs'));
    fs.writeFileSync(target, text, 'utf8');
  }
  try {
    execFileSync(process.execPath, ['--check', target], { stdio: 'pipe' });
  } catch (err) {
    fail += 1;
    console.error(`FAIL  ${path.relative(appDir, f)}`);
    console.error(String((err.stderr || '') + (err.stdout || '')).trim());
  }
}

console.log(fail ? `✗ ${fail} / ${files.length} 个文件有语法错误` : `✓ ${files.length} 个文件语法检查通过`);
process.exit(fail ? 1 : 0);
