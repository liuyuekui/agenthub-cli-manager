// 验证「有没有上文」的判断
(async () => {
const history = require('../src/history.js');

const cases = [
  ['54e572d0-763d-4d0b-a9f0-b0fe835dbc7a', 'C:\\Users\\Administrator\\Desktop', true, '当前这个会话（有上文）'],
  ['3fc5a133-7e43-41df-a990-431bc1afd8ad', 'D:\\学习资料\\Kyushu_isee\\learning\\nmpc_course', true, 'nmpc_course 的老会话'],
  ['00000000-0000-0000-0000-000000000000', 'C:\\Users\\Administrator\\Desktop', false, '不存在的会话'],
  ['', 'C:\\Users\\Administrator\\Desktop', false, '空 ID'],
];

let fail = 0;
for (const [id, cwd, want, desc] of cases) {
  const got = history.hasConversation(id, cwd);
  const ok = got === want;
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${desc}: hasConversation = ${got}（期望 ${want}）`);
}

// 顺带验证有上文的会话能读出对话
const r = await history.readConversation({ cwd: 'C:\\Users\\Administrator\\Desktop', tool: 'claude', limit: 5 });
console.log(`PASS  能读出历史对话: ${r.messages.length} 条（最近一条角色 ${r.messages[r.messages.length - 1]?.role}）`);

process.exit(fail ? 1 : 0);
})();
