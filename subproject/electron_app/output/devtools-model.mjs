import CDP from 'chrome-remote-interface';
const client = await CDP({ port: 9222 });
const { Runtime, Page } = client; await Runtime.enable(); await Page.enable();
const ev = async (e) => { const r = await Runtime.evaluate({ expression: e, awaitPromise: true, returnByValue: true }); return r.exceptionDetails ? { error: r.exceptionDetails.exception?.description } : r.result.value; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (n, ok, x='') => console.log(`${ok?'PASS':'FAIL'}  ${n}  ${x}`);

// 用固定图标起一个 claude 会话（minimax / MiniMax-M3.1-Flash）
await ev(`(() => { const b=[...document.querySelectorAll('.pin-btn')].find(x=>x.textContent.includes('Desktop')); if(b) b.click(); })()`);
await sleep(10000);
const list = await ev(`window.api.sessions.list()`);
const s = list[list.length-1];
const termText = `(() => { const h=document.querySelector('.term-host[data-sid="${s.id}"]'); return (h?.innerText||''); })()`;
console.log('切换前终端含 M3.1-Flash:', (await ev(termText)).includes('MiniMax-M3.1-Flash'));

// 换成 deepseek（跨供应商 -> 重启）
await ev(`window.api.sessions.setModel('${s.id}', {supplierId:'deepseek', model:'deepseek-v4-flash'})`);
await sleep(9000);
const t2 = await ev(termText);
log('换供应商后终端自动重开', t2.includes('deepseek-v4-flash'), (t2.match(/deepseek[^\n]{0,40}/) || [''])[0]);
const st = await ev(`(async () => (await window.api.sessions.list()).find(x=>x.id==='${s.id}'))()`);
log('状态仍是运行中', st.status === 'running', st.status);
log('模型/供应商已更新', st.model === 'deepseek-v4-flash' && st.supplierName === 'deepseek', `${st.supplierName}/${st.model}`);
await ev(`window.api.sessions.remove('${s.id}')`);
await client.close();
