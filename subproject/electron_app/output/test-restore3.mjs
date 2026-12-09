import CDP from 'chrome-remote-interface';
const client = await CDP({ port: 9222 });
const { Runtime, Page } = client; await Runtime.enable(); await Page.enable();
const ev = async (e) => { const r = await Runtime.evaluate({ expression: e, awaitPromise: true, returnByValue: true }); return r.exceptionDetails ? { error: r.exceptionDetails.exception?.description } : r.result.value; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (n, ok, x = '') => console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}  ${x}`);

const list = await ev(`window.api.sessions.list()`);
log('重启后会话还在', list.length > 0, `${list.length} 个`);
const restored = list.filter(x => x.tool === 'claude');
log('claude 会话被恢复', restored.length > 0, restored.map(x => x.name + ':' + x.status).join(','));
const s = restored[0];
log('恢复的会话是 exited 状态', s && s.status === 'exited', s && s.status);
log('恢复了 cliSessionId', !!(s && s.cliSessionId), s && s.cliSessionId);
log('恢复了输出快照', !!(s && s.outputSize > 0), s && ('outputSize=' + s.outputSize));

// 对话历史
const hist = await ev(`window.api.sessions.history({cwd:${JSON.stringify(s.cwd)}, tool:'claude', cliSessionId:${JSON.stringify(s.cliSessionId)}})`);
log('能读出历史对话', hist && hist.messages && hist.messages.length > 0, `${hist && hist.messages ? hist.messages.length : 0} 条`);

// 打开该会话的终端，检查历史输出是否回填
await ev(`document.querySelector('.activity .act[data-view="sessions"]').click()`);
await sleep(500);
await ev(`document.querySelector('.item[data-sid=${JSON.stringify(s.id)}]')?.click()`);
await sleep(2000);
const rows = await ev(`(() => { const h=document.querySelector('.term-host[data-sid=${JSON.stringify(s.id)}]'); const r=h&&h.querySelector('.xterm-rows'); return r ? (r.textContent||'').length : 0; })()`);
log('终端回填了历史输出', rows > 50, `rows chars=${rows}`);

await client.close();
