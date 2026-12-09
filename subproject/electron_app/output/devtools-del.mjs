import CDP from 'chrome-remote-interface';
const client = await CDP({ port: 9222 });
const { Runtime, Page } = client; await Runtime.enable(); await Page.enable();
const ev = async (e) => { const r = await Runtime.evaluate({ expression: e, awaitPromise: true, returnByValue: true }); return r.exceptionDetails ? { error: r.exceptionDetails.exception?.description } : r.result.value; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (n, ok, x='') => console.log(`${ok?'PASS':'FAIL'}  ${n}  ${x}`);

// 1) 起两个会话
const a = await ev("window.api.sessions.start({cwd:'C:/Users/Administrator/Desktop', tool:'cmd', skipPermissions:true})");
const b = await ev("window.api.sessions.start({cwd:'C:/Users/Administrator/Desktop', tool:'cmd', skipPermissions:true})");
await sleep(1500);
let list = await ev(`window.api.sessions.list()`);
log('两个会话都在', list.length === 2, String(list.length));

// 2) 删除其中一个
await ev(`window.api.sessions.remove('${a.id}')`);
await sleep(2000);
list = await ev(`window.api.sessions.list()`);
log('删除后只剩一个', list.length === 1, JSON.stringify(list.map(s=>s.id)));
log('删掉的那个不在列表里', !list.find(s=>s.id===a.id));
const items = await ev(`[...document.querySelectorAll('.item')].length`);
log('侧边栏也只剩一条', items === 1, String(items));

// 3) 换模型（同供应商 -> /model；跨供应商 -> 重启）
const s2 = list[0];
const before = await ev(`(async () => (await window.api.sessions.list())[0].status)()`);
await ev(`window.api.sessions.setModel('${s2.id}', {supplierId:'minimax', model:'MiniMax-M4'})`);
await sleep(2500);
const after = await ev(`(async () => (await window.api.sessions.list()).find(s=>s.id==='${s2.id}'))()`);
log('换模型后仍是运行中', after.status === 'running', `status=${after.status}`);
log('模型已更新', after.model === 'MiniMax-M4', after.model);

// 4) 跨供应商换（会重启进程）
await ev(`window.api.sessions.setModel('${s2.id}', {supplierId:'deepseek', model:'deepseek-v4-flash'})`);
await sleep(3000);
const after2 = await ev(`(async () => (await window.api.sessions.list()).find(s=>s.id==='${s2.id}'))()`);
log('换供应商后仍是运行中', after2.status === 'running', `status=${after2.status}`);
log('供应商已切换', after2.supplierName === 'deepseek', after2.supplierName + ' / ' + after2.model);
log('会话没有多出来', (await ev(`window.api.sessions.list()`)).length === 1);

await ev(`window.api.sessions.remove('${b.id}')`);
await ev(`window.api.sessions.remove('${s2.id}')`);
await client.close();
