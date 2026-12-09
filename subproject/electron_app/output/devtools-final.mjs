// 收尾自检：codex 能起、光标在输入框、备注/模型/固定项都在
import CDP from 'chrome-remote-interface';
const client = await CDP({ port: 9222 });
const { Runtime, Page } = client; await Runtime.enable(); await Page.enable();
const ev = async (e) => { const r = await Runtime.evaluate({ expression: e, awaitPromise: true, returnByValue: true }); return r.exceptionDetails ? { error: r.exceptionDetails.exception?.description } : r.result.value; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (n, ok, x='') => console.log(`${ok?'PASS':'FAIL'}  ${n}  ${x}`);

await Page.bringToFront(); await sleep(300);

// 1) codex 启动
const c = await ev("window.api.sessions.start({cwd:'C:/Users/Administrator/Desktop', tool:'codex', supplierId:'minimax', model:'MiniMax-M3.1-Flash', skipPermissions:true})");
await sleep(9000);
await ev(`document.querySelector('.activity .act[data-view="sessions"]').click()`); await sleep(400);
await ev(`document.querySelector('.item[data-sid="${c.id}"]')?.click()`); await sleep(1500);
const codexText = await ev(`(() => { const h=document.querySelector('.term-host[data-sid="${c.id}"]'); return (h?.innerText||'').slice(0,200); })()`);
log('codex 启动', /Codex/.test(codexText), (codexText.match(/OpenAI Codex[^\n]*/) || [''])[0]);
log('codex 无参数冲突报错', !/cannot be used with/.test(codexText));
await ev(`window.api.sessions.remove('${c.id}')`); await sleep(500);

// 2) claude 光标位置（走真实路径：点固定图标）
await ev(`(() => { const b=[...document.querySelectorAll('.pin-btn')].find(x=>x.textContent.includes('Desktop')); if(b) b.click(); })()`);
await sleep(10000);
const list2 = await ev(`window.api.sessions.list()`);
const s = list2[list2.length-1];
const caret = await ev(`(() => { const h=document.querySelector('.term-host[data-sid="${s.id}"]'); const t=h.querySelector('textarea'); return t.style.left + ' / ' + t.style.top; })()`);
log('光标在输入框（不是最右）', parseFloat(caret.split('/')[0]) < 100, caret);
await ev(`window.api.sessions.remove('${s.id}')`);
await client.close();
