// 验证：退出 App 再打开 → 会话和历史都在；点开会话 = 原地接着跑（不是新开一个）
import CDP from 'chrome-remote-interface';

const client = await CDP({ port: 9222 });
const { Runtime } = client; await Runtime.enable();

const ev = async (e) => {
  const r = await Runtime.evaluate({ expression: e, awaitPromise: true, returnByValue: true });
  return r.exceptionDetails ? { error: r.exceptionDetails.exception?.description } : r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (n, ok, x = '') => console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}  ${x}`);

// ---- 1. 退出后重开：会话和历史都还在 ----
const list = await ev(`window.api.sessions.list()`);
log('重开后旧会话还在', list.length > 0, `${list.length} 个`);
const s = list.find((x) => x.tool === 'claude') || list[0];
log('状态是已退出（不会自动起进程）', s.status === 'exited', s.status);
log('cliSessionId 还在', !!s.cliSessionId, s.cliSessionId);
log('备注还在', !!s.note, s.note || '(空)');

const hist = await ev(`window.api.sessions.history({cwd:${JSON.stringify(s.cwd)}, tool:${JSON.stringify(s.tool)}, cliSessionId:${JSON.stringify(s.cliSessionId)}})`);
log('历史对话读得到', !!(hist && hist.messages && hist.messages.length), `${hist?.messages?.length ?? 0} 条`);

const snap = await ev(`window.api.sessions.snapshot(${JSON.stringify(s.id)})`);
log('上次终端输出存着', !!snap && snap.length > 0, `${(snap || '').length} 字符`);

// ---- 2. 点开会话 = 原地接着跑 ----
await ev(`document.querySelector('.activity .act[data-view="sessions"]').click()`);
await sleep(400);
const beforeCount = (await ev(`window.api.sessions.list()`)).length;

await ev(`document.querySelector('.item[data-sid=${JSON.stringify(s.id)}]')?.click()`);
await sleep(5000);

const after = await ev(`window.api.sessions.list()`);
log('没有新开一个会话', after.length === beforeCount, `${beforeCount} → ${after.length}`);
const s2 = after.find((x) => x.id === s.id);
log('还是同一个会话 ID', !!s2, s2?.id);
log('会话变成运行中', s2?.status === 'running', s2?.status);
log('cliSessionId 没变（续的是同一条对话）', s2?.cliSessionId === s.cliSessionId, `${s.cliSessionId} → ${s2?.cliSessionId}`);
log('历史输出还留着', s2?.outputSize > 0, `outputSize=${s2?.outputSize}`);
log('进程真的起来了（有 pid）', !!s2?.pid, `pid=${s2?.pid}`);

// 终端里既有旧输出，也有这次恢复后的内容
const rows = await ev(`(() => {
  const h=document.querySelector('.term-host[data-sid=${JSON.stringify(s.id)}]');
  const rs=h.querySelectorAll('.xterm-rows > div');
  return Array.from(rs).map(r=>(r.textContent||'')).filter(t=>t.trim());
})()`);
const text = rows.join('\n');
log('终端渲染出了内容', text.length > 40, `${rows.length} 行 / ${text.length} 字`);
log('终端里能看到上次的对话（历史还在）', /Churned|recap|验证结果|建议再做/.test(text), text.slice(0, 60).replace(/\n/g, ' | '));

// 对话页：恢复之后仍然读得到完整历史
const hist2 = await ev(`window.api.sessions.history({cwd:${JSON.stringify(s.cwd)}, tool:${JSON.stringify(s.tool)}, cliSessionId:${JSON.stringify(s2.cliSessionId)}})`);
log('恢复后对话记录还在', !!(hist2 && hist2.messages && hist2.messages.length), `${hist2?.messages?.length ?? 0} 条`);

// 再点一次正在跑的会话：不该起第二个进程
await ev(`document.querySelector('.item[data-sid=${JSON.stringify(s.id)}]')?.click()`);
await sleep(1500);
const s3 = (await ev(`window.api.sessions.list()`)).find((x) => x.id === s.id);
log('再点一次不会起第二个进程', s3?.pid === s2?.pid, `pid ${s2?.pid} → ${s3?.pid}`);

await client.close();
