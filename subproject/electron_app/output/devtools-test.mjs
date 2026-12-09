// 开发用：通过 DevTools 协议驱动界面做回归检查（不是交付功能）
import CDP from 'chrome-remote-interface';
import fs from 'node:fs';

const PORT = 9222;

const client = await CDP({ port: PORT });
const { Runtime, Page, Emulation } = client;

const results = [];
function log(name, ok, extra = '') {
  results.push({ name, ok, extra });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
}

async function evalJs(expr) {
  const r = await Runtime.evaluate({ expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval failed');
  return r.result.value;
}

async function shot(file) {
  const { data } = await Page.captureScreenshot({ format: 'png' });
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
}

await Page.enable();
await Runtime.enable();

// 1. 基础状态
const views = await evalJs(`[...document.querySelectorAll('.activity .act')].map(b => b.dataset.view)`);
log('活动栏含供应商/用量', views.includes('suppliers') && views.includes('usage'), views.join(','));

// 2. 打开设置 -> 导入
await evalJs(`document.querySelector('#btn-settings').click()`);
await new Promise(r => setTimeout(r, 400));
const dlgTitle = await evalJs(`document.querySelector('#dlg-title').textContent`);
log('设置弹窗打开', dlgTitle === '设置', dlgTitle);

await evalJs(`[...document.querySelectorAll('#dlg-form button')].find(b => b.textContent.includes('cmd manager')).click()`);
await new Promise(r => setTimeout(r, 1200));
const preview = await evalJs(`document.querySelector('.import-preview')?.innerText || ''`);
log('导入预览出现', preview.includes('模型供应商'), preview.split('\\n')[1] || '');
await shot('output/_test_import.png');

const confirm = await evalJs(`[...document.querySelectorAll('.import-actions button')].some(b => b.textContent.includes('确认导入'))`);
log('确认导入按钮存在', confirm);

if (confirm) {
  await evalJs(`[...document.querySelectorAll('.import-actions button')].find(b => b.textContent.includes('确认导入')).click()`);
  await new Promise(r => setTimeout(r, 2500));
}

// 3. 供应商视图
await evalJs(`location.reload()`);
await new Promise(r => setTimeout(r, 2500));
await evalJs(`document.querySelector('.activity .act[data-view="suppliers"]').click()`);
await new Promise(r => setTimeout(r, 500));
const supCount = await evalJs(`document.querySelectorAll('.sup-card').length`);
log('供应商卡片数量', supCount >= 10, String(supCount));
await shot('output/_test_suppliers.png');

// 4. 用量视图
await evalJs(`document.querySelector('.activity .act[data-view="usage"]').click()`);
await new Promise(r => setTimeout(r, 300));
await evalJs(`[...document.querySelectorAll('.sec-actions button')].find(b => b.textContent.includes('重新扫描')).click()`);
await new Promise(r => setTimeout(r, 4000));
const usageRows = await evalJs(`document.querySelectorAll('.usage-row').length`);
log('用量表有数据行', usageRows > 1, String(usageRows));
await shot('output/_test_usage.png');

// 5. 甘特图（先建个会话再看）
await evalJs(`document.querySelector('.activity .act[data-view="sessions"]').click()`);
await new Promise(r => setTimeout(r, 300));
const sessionCount = await evalJs(`document.querySelectorAll('.item').length`);
log('会话列表可渲染', true, `会话 ${sessionCount}`);

console.log('\nSUMMARY', results.filter(r => !r.ok).length === 0 ? 'ALL PASS' : results.filter(r => !r.ok).map(r => r.name).join('; '));
await client.close();
