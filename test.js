// 本地验证脚本：node test.js（需先起服务：PORT=18787 DATA_DIR=./test-data node server.js）
const WS = require('ws');
const fs = require('fs');
const PORT = 18787;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}
function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WS(`ws://127.0.0.1:${PORT}/`);
    const msgs = [];
    ws.on('message', (d) => { const m = JSON.parse(d.toString()); msgs.push(m); if (ws._wait) ws._wait(m); });
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
    ws._msgs = msgs;
    ws.waitFor = (pred, timeout = 3000) => new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('timeout waiting for ' + pred)), timeout);
      const found = msgs.find(pred);
      if (found) { clearTimeout(t); return res(found); }
      ws._wait = (m) => { if (pred(m)) { clearTimeout(t); ws._wait = null; res(m); } };
    });
    ws.sendObj = (o) => ws.send(JSON.stringify(o));
  });
}
(async () => {
  // Alice 建房（带密码）
  const alice = await connect();
  await alice.waitFor((m) => m.type === 'hello');
  check('hello needAuth=false（未设站点密码）', alice._msgs[0].needAuth === false);
  alice.sendObj({ type: 'join', room: '测试房', password: 'roompw123', name: 'Alice', avatar: '', ownerToken: '', clientId: 'client-alice', encrypted: false });
  const welcome = await alice.waitFor((m) => m.type === 'welcome');
  check('Alice 是房主', welcome.isOwner === true);
  check('修复A：welcome 不含 roomPassword 明文', !('roomPassword' in welcome));
  check('welcome 带 ownerToken', !!welcome.ownerToken);
  const ownerToken = welcome.ownerToken;
  await sleep(600);
  alice.sendObj({ type: 'msg', text: '你好 HiNAS' });
  const got = await alice.waitFor((m) => m.type === 'msg' && m.text === '你好 HiNAS');
  check('发消息广播回自己', !!got && got.name === 'Alice');
  check('修复C：消息条目不外泄 uid', !('uid' in got));
  const msgId = got.id;
  await sleep(600);
  // Bob 密码错误进不去
  const bobBad = await connect();
  await bobBad.waitFor((m) => m.type === 'hello');
  bobBad.sendObj({ type: 'join', room: '测试房', password: 'wrong', name: 'Bob', clientId: 'client-bob' });
  const err = await bobBad.waitFor((m) => m.type === 'error');
  check('密码错误被拒', /不对/.test(err.message));
  bobBad.close();
  // Bob 正确进房
  const bob = await connect();
  await bob.waitFor((m) => m.type === 'hello');
  bob.sendObj({ type: 'join', room: '测试房', password: 'roompw123', name: 'Bob', clientId: 'client-bob' });
  const bobWelcome = await bob.waitFor((m) => m.type === 'welcome');
  check('Bob 进房看到历史', bobWelcome.history.some((h) => h.text === '你好 HiNAS'));
  check('Bob 不是管理员', bobWelcome.isAdmin === false);
  const bobId = bobWelcome.selfId;
  // Bob 冒用 Alice 昵称改 Alice 的消息 -> 应被拒绝
  const mallory = await connect();
  await mallory.waitFor((m) => m.type === 'hello');
  mallory.sendObj({ type: 'join', room: '测试房', password: 'roompw123', name: 'Alice', clientId: 'client-mallory' });
  await mallory.waitFor((m) => m.type === 'welcome');
  await sleep(600);
  mallory.sendObj({ type: 'edit', msgId, text: '被冒充改掉了' });
  await sleep(800);
  check('修复C：冒用昵称改不了别人的消息', !alice._msgs.some((m) => m.type === 'edited' && m.msgId === msgId));
  // Alice 本人编辑 -> 成功
  alice.sendObj({ type: 'edit', msgId, text: '你好 HiNAS（已编辑）' });
  const edited = await alice.waitFor((m) => m.type === 'edited' && m.msgId === msgId);
  check('作者本人可编辑', edited.text === '你好 HiNAS（已编辑）');
  // Mallory 冒用 Bob 昵称想删消息 -> 不是管理员，应被忽略
  await sleep(600);
  mallory.sendObj({ type: 'delete', msgId });
  await sleep(800);
  check('修复B：冒用昵称删不了消息', !alice._msgs.some((m) => m.type === 'deleted' && m.msgId === msgId));
  // Alice 设 Bob 为管理员 -> Bob 收到 adminToken
  alice.sendObj({ type: 'setAdmin', targetId: bobId, admin: true });
  const tok = await bob.waitFor((m) => m.type === 'adminToken');
  check('设管理员下发 adminToken（只给本人）', !!tok.token && tok.token.length === 32);
  check('其他人收不到 adminToken', !mallory._msgs.some((m) => m.type === 'adminToken'));
  const adminToken = tok.token;
  // Bob 断线重连，凭令牌认管理员
  bob.close();
  const bob2 = await connect();
  await bob2.waitFor((m) => m.type === 'hello');
  bob2.sendObj({ type: 'join', room: '测试房', password: 'roompw123', name: 'Bob', clientId: 'client-bob', adminToken });
  const bob2Welcome = await bob2.waitFor((m) => m.type === 'welcome');
  check('凭 adminToken 重连认管理员', bob2Welcome.isAdmin === true);
  // Bob（管理员）删消息 -> 成功
  await sleep(600);
  bob2.sendObj({ type: 'delete', msgId });
  const deleted = await alice.waitFor((m) => m.type === 'deleted' && m.msgId === msgId);
  check('管理员可删消息', !!deleted);
  // Mallory 冒用 Bob 昵称、无令牌进房 -> 不是管理员
  mallory.close();
  const mallory2 = await connect();
  await mallory2.waitFor((m) => m.type === 'hello');
  mallory2.sendObj({ type: 'join', room: '测试房', password: 'roompw123', name: 'Bob', clientId: 'client-mallory2' });
  const m2w = await mallory2.waitFor((m) => m.type === 'welcome');
  check('修复B：冒用管理员昵称、无令牌 = 不是管理员', m2w.isAdmin === false);
  // 再发一条文本留给重启测试（上一条已被管理员删掉）
  await sleep(600);
  alice.sendObj({ type: 'msg', text: '重启前留下的消息' });
  await alice.waitFor((m) => m.type === 'msg' && m.text === '重启前留下的消息');
  // 图片 + fetchData + /media
  await sleep(600);
  const imgData = 'data:image/png;base64,' + Buffer.from('fake-png-bytes').toString('base64');
  alice.sendObj({ type: 'img', data: imgData });
  const imgMsg = await alice.waitFor((m) => m.type === 'img');
  check('图片消息带 mediaToken', !!imgMsg.mediaToken);
  check('刚发的图片直接带数据广播（与上游一致）', imgMsg.data === imgData && !imgMsg.lazy);
  // >50KB 大图：后进房者只拿到懒加载标记，fetchData 再取
  const bigData = 'data:image/png;base64,' + Buffer.alloc(60000, 'x').toString('base64');
  await sleep(600);
  alice.sendObj({ type: 'img', data: bigData });
  const bigMsg = await alice.waitFor((m) => m.type === 'img' && m.data && m.data.length > 50000);
  const late = await connect();
  await late.waitFor((m) => m.type === 'hello');
  late.sendObj({ type: 'join', room: '测试房', password: 'roompw123', name: 'Late', clientId: 'client-late' });
  const lateWelcome = await late.waitFor((m) => m.type === 'welcome');
  const lazyEntry = lateWelcome.history.find((h) => h.id === bigMsg.id);
  check('大图历史懒加载（不带数据）', lazyEntry && lazyEntry.lazy === true && !lazyEntry.data);
  late.sendObj({ type: 'fetchData', msgId: bigMsg.id });
  const fetched = await late.waitFor((m) => m.type === 'data' && m.msgId === bigMsg.id);
  check('fetchData 取回大图', fetched.data === bigData);
  late.close();
  const mediaRes = await fetch(`http://127.0.0.1:${PORT}/media/${imgMsg.id}?t=${imgMsg.mediaToken}`);
  check('/media 凭 token 可取', mediaRes.status === 200 && (await mediaRes.text()) === 'fake-png-bytes');
  const badMedia = await fetch(`http://127.0.0.1:${PORT}/media/${imgMsg.id}?t=0000000000000000`);
  check('/media 错 token 404', badMedia.status === 404);
  // 投票 + 置顶
  await sleep(600);
  alice.sendObj({ type: 'poll', question: '今晚吃什么？', options: ['面', '饭'] });
  const poll = await alice.waitFor((m) => m.type === 'poll');
  await sleep(600);
  bob2.sendObj({ type: 'vote', msgId: poll.id, option: 1 });
  const vu = await alice.waitFor((m) => m.type === 'pollUpdate' && m.msgId === poll.id);
  check('投票生效', vu.votes['1'] && vu.votes['1'].includes('Bob'));
  bob2.sendObj({ type: 'pin', msgId: poll.id });
  const pinned = await alice.waitFor((m) => m.type === 'pinned' && m.pinned);
  check('管理员可置顶', pinned.pinned.id === poll.id);
  // 房主改房间密码 -> 不回显；状态文件里没有明文密码
  alice.sendObj({ type: 'setRoomPassword', password: 'newroompw' });
  const rpw = await alice.waitFor((m) => m.type === 'roomPassword');
  check('修复A：setRoomPassword 不回显密码', rpw.password === '');
  const state = fs.readFileSync('./test-data/chatroom.json', 'utf8');
  check('修复A：状态文件无明文房间密码', !state.includes('roompw123') && !state.includes('newroompw'));
  check('修复A：状态文件无 passwordPlain 字段', !state.includes('passwordPlain'));
  // 静态文件 + health
  const health = await fetch(`http://127.0.0.1:${PORT}/health`);
  check('/health ok', (await health.text()) === 'ok');
  const idx = await fetch(`http://127.0.0.1:${PORT}/`);
  const html = await idx.text();
  check('首页返回前端', idx.status === 200 && html.includes('聊天室') && html.includes('getClientId'));
  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试异常', e); process.exit(1); });
