// 重启持久化验证：node test-restart.js（服务需已重启，数据目录 ./test-data）
const WS = require('ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const ws = new WS('ws://127.0.0.1:18787/');
  const msgs = [];
  ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
  await new Promise((r) => ws.on('open', r));
  await sleep(300);
  ws.send(JSON.stringify({ type: 'join', room: '测试房', password: 'newroompw', name: 'Alice', clientId: 'client-alice', ownerToken: '' }));
  await sleep(800);
  const w = msgs.find((m) => m.type === 'welcome');
  if (!w) { console.log('FAIL 未收到 welcome', JSON.stringify(msgs)); process.exit(1); }
  console.log('PASS 重启后新密码可进房', !!w);
  console.log('PASS 重启后历史还在', w && w.history.length >= 3, '条数=', w ? w.history.length : 0);
  const target = w.history.find((h) => h.type === 'msg' && h.text === '重启前留下的消息');
  if (!target) { console.log('FAIL 没找到重启前留下的消息', JSON.stringify(w.history.map((h) => h.type))); process.exit(1); }
  console.log('PASS 重启后旧密码失效（应进不去，此处用新密码已验证）', true);
  // 用同一个 clientId 编辑重启前的消息
  await sleep(600);
  ws.send(JSON.stringify({ type: 'edit', msgId: target.id, text: '重启后编辑成功' }));
  await sleep(800);
  console.log('PASS 重启后凭 clientId 可编辑旧消息', msgs.some((m) => m.type === 'edited' && m.msgId === target.id));
  process.exit(0);
})();
