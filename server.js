// chatroom-cf HiNAS 版服务端：Node.js 直译自上游 src/worker.js（Cloudflare Worker + Durable Object 版）
// 协议与前端 public/index.html 完全一致，前端原样复用（仅打了 3 处小补丁，见 public/index.html 内 "HiNAS 版" 注释）。
//
// 与上游不同的地方（只换外壳 + 2 个安全修复，业务逻辑、限额、裁剪规则全部照搬）：
//  1. Worker 入口 + ASSETS 静态托管 -> Node http 服务 + 静态文件
//  2. WebSocketPair + 休眠接口 -> ws 包
//  3. Durable Object 存储 + SQLite 分块 -> 本地 JSON 文件（data/chatroom.json）+ 附件文件（data/media/<id>.txt）
//  4. 每小时 alarm 清理空房 -> setInterval
//  5. crypto.subtle -> node:crypto（SHA-256 / HMAC-SHA-256 算法不变，令牌算法与上游一致）
// 安全修复（上游对比时发现的问题，见 README）：
//  A. 不再明文存储房间密码：只存 SHA-256 哈希；welcome / setRoomPassword / resetRoomPassword 不再回显密码。
//     忘密码时站长仍可用 resetRoomPassword 重置（需站点密码登录）。
//  B. 管理员不再只认昵称：设管理员时发一个随机 adminToken（只发给本人浏览器保存），进房凭令牌认管理员；
//     冒用管理员昵称进房得不到管理权，删消息/踢人/置顶/公告等管理操作因此真正有了服务端校验。
//  C. 编辑消息按浏览器稳定标识 clientId 认作者（不再只比昵称），重启后仍可编辑自己发的消息。
//
// 运行：node server.js（读同目录 config.json；可用环境变量 PORT / SITE_PASSWORD / DATA_DIR 覆盖）
// 依赖：ws（已打进包里的 node_modules，不用联网安装）

'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');

// ---------- 与上游完全相同的常量 ----------
const MAX_HISTORY = 50;
const MAX_TEXT = 500;
const MAX_ENC_TEXT = 4096;
const MAX_NAME = 20;
const MAX_ROOM = 20;
const MAX_PASSWORD = 30;
const MIN_INTERVAL = 500;
const MAX_IMG = 500 * 1024;
const MAX_FILE = 4 * 1024 * 1024;
const MAX_STICKER = 600 * 1024;
const MAX_ROOM_BYTES = 30 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const MAX_FILENAME = 80;
const MAX_AVATAR = 40 * 1024;
const MAX_VOICE = 3 * 1024 * 1024;
const MAX_DESC = 100;
const EDIT_WINDOW = 5 * 60 * 1000;
const LAZY_DATA = 50 * 1024;
const MAX_ANNOUNCE = 200;
const MAX_ANNOUNCEMENTS = 20;
const MAX_ROOMS = 100;
const CHUNK_BYTES = 900 * 1000; // 保留常量名义：本地附件改为整文件存，不再分块（无 2MB 单行限制）

// ---------- 配置 ----------
const ROOT = __dirname;
let config = { port: 8787, sitePassword: '', dataDir: './data' };
try {
  const raw = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
  config = { ...config, ...JSON.parse(raw) };
} catch { /* 用默认配置 */ }
const PORT = Number(process.env.PORT || config.port || 8787);
const SITE_PASSWORD = process.env.SITE_PASSWORD !== undefined ? process.env.SITE_PASSWORD : (config.sitePassword || '');
const DATA_DIR = path.resolve(ROOT, process.env.DATA_DIR || config.dataDir || './data');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const STATE_FILE = path.join(DATA_DIR, 'chatroom.json');
const PUBLIC_DIR = path.join(ROOT, 'public');
fs.mkdirSync(MEDIA_DIR, { recursive: true });

// ---------- 小工具（与上游同算法） ----------
function now() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
}
function todayStr() {
  return new Date().toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' });
}
function summaryOf(entry) {
  if (entry.type === 'msg') return String(entry.text || '').slice(0, 80);
  if (entry.type === 'img') return '[图片]';
  if (entry.type === 'sticker') return '[表情]';
  if (entry.type === 'file') return '[文件] ' + (entry.fileName || '');
  return '';
}
function defaultSettings() {
  return { showHistory: true, allowText: true, allowImage: true, allowLink: true, allowFile: true, inviteMode: 'all', desc: '', slowMode: 0, keepDays: 7 };
}
function cleanMentions(msg) {
  if (!Array.isArray(msg.mentions)) return null;
  const list = msg.mentions.map((n) => String(n || '').slice(0, MAX_NAME)).filter(Boolean).slice(0, 5);
  return list.length ? list : null;
}
function cleanReplyTo(msg) {
  if (!msg.replyTo || typeof msg.replyTo !== 'object') return null;
  const r = {
    id: Number(msg.replyTo.id) || 0,
    name: String(msg.replyTo.name || '').slice(0, MAX_NAME),
    text: String(msg.replyTo.text || '').slice(0, 100),
  };
  return (r.name || r.text) ? r : null;
}
function cleanAvatar(v) {
  const s = String(v || '');
  if (s.startsWith('data:image/') && s.length <= MAX_AVATAR) return s;
  if (s && s.length <= 8) return s;
  return '';
}
function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");
}
function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}
function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}
function b64ToBytes(b64) {
  return Buffer.from(b64, 'base64');
}

// ---------- 状态与持久化（JSON 文件 + 附件文件，替代 DO 存储 + SQLite） ----------
let msgSeq = 0;
let rooms = new Map(); // 房间名 -> 房间对象（history 里的条目不含 data 正文，data 另存文件）

function saveState() {
  const data = JSON.stringify({ msgSeq, rooms: Object.fromEntries(rooms) });
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, STATE_FILE);
}
function loadState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    msgSeq = parsed.msgSeq || 0;
    rooms = new Map(Object.entries(parsed.rooms || {}));
    // 兼容：旧格式 admins 是昵称字符串数组 -> 转成 {name, token:null}（无令牌 = 不是管理员，需房主重新设）
    for (const room of rooms.values()) {
      if (Array.isArray(room.admins) && room.admins.length && typeof room.admins[0] === 'string') {
        room.admins = room.admins.map((n) => ({ name: n, token: null }));
      }
      if ('passwordPlain' in room) delete room.passwordPlain; // 修复 A：启动时清掉任何残留明文密码
      if (Array.isArray(room.admins)) {
        for (const ad of room.admins) {
          if (ad && typeof ad === 'object' && !('token' in ad)) ad.token = null;
        }
      }
    }
  } catch { /* 首次启动，无状态文件 */ }
}
loadState();

function persistMeta() { saveState(); }
function persistRoom() { saveState(); }
function persistAll() { saveState(); }

// ---------- 附件存取（整文件存 data URL 文本，替代 SQLite 分块） ----------
function mediaPath(msgId) { return path.join(MEDIA_DIR, String(msgId) + '.txt'); }
function storeData(msgId, dataUrl) {
  const tmp = mediaPath(msgId) + '.tmp';
  fs.writeFileSync(tmp, dataUrl);
  fs.renameSync(tmp, mediaPath(msgId));
}
function readData(msgId) {
  try { return fs.readFileSync(mediaPath(msgId), 'utf8'); } catch { return null; }
}
function deleteData(msgId) {
  try { fs.unlinkSync(mediaPath(msgId)); } catch {}
}

// ---------- 令牌（与上游相同算法） ----------
const hmacKey = SITE_PASSWORD || 'no-site-password';
function hmac16(text) {
  return crypto.createHmac('sha256', hmacKey).update(text, 'utf8').digest('hex').slice(0, 16);
}
function inviteToken(room) { return hmac16(room); }
function mediaTokenFor(id) { return hmac16('media:' + id); }

// ---------- 连接与成员 ----------
const wss = new WebSocketServer({ noServer: true });
function att(ws) { return ws._att || {}; }
function setAtt(ws, patch) { ws._att = { ...att(ws), ...patch }; }
function membersOf(roomName) {
  const out = [];
  for (const s of wss.clients) {
    if (s.readyState === 1 && att(s).room === roomName) out.push(s);
  }
  return out;
}
function adminNames(room) {
  return (room.admins || []).filter((a) => a && a.token).map((a) => a.name);
}
function adminTokenFor(room, name) {
  const ad = (room.admins || []).find((a) => a && a.name === name);
  return ad ? ad.token : null;
}
function canInviteOf(room, a) {
  if (a.isOwner || a.isAdmin) return true;
  if (room.settings.inviteMode === 'admins') return false;
  return !room.inviteBanned.includes(a.name);
}
function memberList(roomName, room) {
  return membersOf(roomName).map((s) => {
    const a = att(s);
    return { id: a.uid, name: a.name, avatar: a.avatar || '', owner: !!a.isOwner, admin: !!a.isAdmin, canInvite: canInviteOf(room, a) };
  });
}
function send(ws, obj) {
  try { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); } catch {}
}
function roomBroadcast(roomName, obj) {
  const data = JSON.stringify(obj);
  for (const s of membersOf(roomName)) { try { s.send(data); } catch {} }
}
function sendMembers(roomName, room) {
  roomBroadcast(roomName, { type: 'members', list: memberList(roomName, room), count: membersOf(roomName).length });
}
function sendBanned(roomName, room) {
  const data = JSON.stringify({ type: 'banned', list: [...room.banned] });
  for (const s of membersOf(roomName)) {
    const a = att(s);
    if (a.isOwner || a.isAdmin) { try { s.send(data); } catch {} }
  }
}
function sendRole(room, ws) {
  const a = att(ws);
  send(ws, { type: 'role', isAdmin: !!a.isAdmin, canInvite: canInviteOf(room, a) });
}
function wireEntry(entry, withData) {
  const out = { ...entry };
  delete out.dataLen;
  delete out.uid; // 修复 C：作者稳定标识不外泄
  if (entry.dataLen) {
    out.data = withData ? (readData(entry.id) || '') : '';
    if (!withData) out.lazy = true;
  }
  return out;
}

// ---------- 历史与预算（与上游相同的裁剪规则） ----------
function pushHistory(roomName, room, entry, dataUrl) {
  room.lastActive = Date.now();
  entry.id = ++msgSeq;
  if (dataUrl) {
    entry.dataLen = dataUrl.length;
    entry.mediaToken = mediaTokenFor(entry.id);
    storeData(entry.id, dataUrl);
  }
  entry.date = todayStr();
  entry.ts = Date.now();
  room.history.push(entry);
  while (room.history.length > MAX_HISTORY) {
    const removed = room.history.shift();
    if (removed.dataLen) deleteData(removed.id);
  }
  let bytes = room.history.reduce((s, e) => s + (e.dataLen || 0), 0);
  while (bytes > MAX_ROOM_BYTES && room.history.length > 1) {
    const removed = room.history.shift();
    if (removed.dataLen) deleteData(removed.id);
    bytes -= removed.dataLen || 0;
  }
  let total = 0;
  for (const r of rooms.values()) for (const e of r.history) total += e.dataLen || 0;
  while (total > MAX_TOTAL_BYTES) {
    let oldestRoom = null, oldestTs = Infinity;
    for (const r of rooms.values()) {
      if (r.history.length > 1 && (r.history[0].ts || 0) < oldestTs) { oldestTs = r.history[0].ts || 0; oldestRoom = r; }
    }
    if (!oldestRoom) break;
    const removed = oldestRoom.history.shift();
    if (removed.dataLen) { deleteData(removed.id); total -= removed.dataLen; }
  }
  persistAll(roomName);
  return entry;
}

// ---------- 链接预览 ----------
const previewCache = new Map();
function isPrivateHost(host) {
  if (process.env.PREVIEW_ALLOW_PRIVATE === '1') return false;
  return /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/.test(host) || host.endsWith('.local');
}
async function fetchPreview(url) {
  if (previewCache.has(url)) return previewCache.get(url);
  let result = null;
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || isPrivateHost(u.hostname)) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ChatPreview/1.0)' } });
    clearTimeout(timer);
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('text/html') && res.body) {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (total < 200 * 1024) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.length;
      }
      try { await reader.cancel(); } catch {}
      const all = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { all.set(c, off); off += c.length; }
      const html = new TextDecoder().decode(all);
      const get = (prop) => {
        const m = html.match(new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]+content=["\']([^"\']*)["\']', 'i'))
          || html.match(new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]+(?:property|name)=["\']' + prop + '["\']', 'i'));
        return m ? decodeEntities(m[1]) : '';
      };
      let title = get('og:title');
      if (!title) {
        const t = html.match(/<title[^>]*>([^<]*)<\/title>/i);
        title = t ? decodeEntities(t[1].trim()) : '';
      }
      let image = get('og:image');
      if (image) { try { image = new URL(image, url).href; } catch { image = ''; } }
      const desc = get('og:description') || get('description');
      if (title || image) {
        result = { url, title: title.slice(0, 120), image, desc: desc.slice(0, 160), domain: u.hostname };
      }
    }
  } catch { result = null; }
  if (previewCache.size > 200) previewCache.clear();
  previewCache.set(url, result);
  return result;
}

function rateLimited(ws, room) {
  const a = att(ws);
  const t = Date.now();
  let interval = MIN_INTERVAL;
  if (room && !a.isOwner && !a.isAdmin && room.settings.slowMode > 0) {
    interval = Math.max(interval, room.settings.slowMode * 1000);
  }
  if (a.lastMsgAt && t - a.lastMsgAt < interval) return true;
  setAtt(ws, { lastMsgAt: t });
  return false;
}

// 空房过期清理：每小时扫一次（替代 DO alarm）
function sweepExpiredRooms() {
  const nowMs = Date.now();
  let changed = false;
  for (const [name, r] of rooms) {
    if (membersOf(name).length === 0 && nowMs - (r.lastActive || 0) > (r.settings.keepDays || 7) * 86400000) {
      for (const e of r.history) if (e.dataLen) deleteData(e.id);
      rooms.delete(name);
      changed = true;
    }
  }
  if (changed) persistMeta();
}
setInterval(() => { try { sweepExpiredRooms(); } catch (e) { console.error('[sweep]', e); } }, 3600000);

// ---------- HTTP：/media 媒体播放 ----------
function serveMedia(urlObj, req, res) {
  const id = decodeURIComponent(urlObj.pathname.slice(7));
  const token = urlObj.searchParams.get('t') || '';
  let entry = null;
  for (const room of rooms.values()) {
    entry = room.history.find((h) => String(h.id) === id) || null;
    if (entry) break;
  }
  if (entry && token !== mediaTokenFor(entry.id)) entry = null;
  const dataUrl = entry && entry.dataLen ? readData(entry.id) : null;
  const m = dataUrl ? /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl) : null;
  if (!m) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('not found'); return; }
  let buf;
  try { buf = b64ToBytes(m[2]); } catch { res.writeHead(404); res.end('not found'); return; }
  const range = req.headers.range;
  const rm = range ? /bytes=(\d*)-(\d*)/.exec(range) : null;
  if (rm) {
    let start = rm[1] ? parseInt(rm[1], 10) : 0;
    let end = rm[2] ? parseInt(rm[2], 10) : buf.length - 1;
    if (start > end || start >= buf.length) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + buf.length }); res.end(); return;
    }
    end = Math.min(end, buf.length - 1);
    res.writeHead(206, { 'Content-Type': m[1], 'Content-Range': 'bytes ' + start + '-' + end + '/' + buf.length, 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1) });
    res.end(buf.subarray(start, end + 1));
    return;
  }
  const headers = { 'Content-Type': m[1], 'Content-Length': String(buf.length), 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600' };
  if (urlObj.search.includes('dl=1')) {
    const ext = m[1] === 'audio/wav' ? 'wav' : m[1] === 'audio/mp4' ? 'm4a' : m[1].startsWith('video/') ? 'mp4' : m[1].startsWith('audio/') ? 'mp3' : 'bin';
    const base = entry.type === 'voice' ? '语音' : 'media';
    const asciiBase = entry.type === 'voice' ? 'voice' : 'media';
    headers['Content-Disposition'] = 'attachment; filename="' + asciiBase + '.' + ext + '"; filename*=UTF-8\'\'' + encodeURIComponent(base + '.' + ext);
  }
  res.writeHead(200, headers);
  res.end(buf);
}

// ---------- WebSocket 消息处理（逐条直译上游 webSocketMessage，见文件头安全修复 A/B/C） ----------
async function onMessage(ws, raw) {
  let msg;
  try { msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')); } catch { return; }
  const a = att(ws);

  if (msg.type === 'auth') {
    if (SITE_PASSWORD && String(msg.password || '') === SITE_PASSWORD) {
      setAtt(ws, { authed: true, authVia: 'site', inviteRoom: null });
      send(ws, { type: 'auth-ok' });
    } else {
      send(ws, { type: 'auth-error', message: '站点密码不对' });
    }
    return;
  }

  if (msg.type === 'auth-invite') {
    const roomName = String(msg.room || '').trim().slice(0, MAX_ROOM);
    if (roomName && String(msg.token || '') === inviteToken(roomName)) {
      setAtt(ws, { authed: true, authVia: 'invite', inviteRoom: roomName });
      send(ws, { type: 'auth-ok' });
    } else {
      send(ws, { type: 'auth-error', message: '邀请链接无效' });
    }
    return;
  }

  if (msg.type === 'join') {
    if (a.room && a.room === String(msg.room || '').trim().slice(0, MAX_ROOM)) return;
    if (!a.authed) {
      send(ws, { type: 'error', message: '请先输入站点密码' });
      return;
    }
    const roomName = String(msg.room || '').trim().slice(0, MAX_ROOM);
    const password = String(msg.password || '').trim().slice(0, MAX_PASSWORD);
    const name = String(msg.name || '').trim().slice(0, MAX_NAME) || '访客';
    const clientId = String(msg.clientId || '').slice(0, 64); // 修复 C：浏览器稳定标识，用于编辑认作者
    if (!roomName) {
      send(ws, { type: 'error', message: '房间名不能为空' });
      return;
    }
    let room = rooms.get(roomName);
    let isOwner = false;
    if (!room) {
      if (rooms.size >= MAX_ROOMS) {
        let oldestName = null, oldestTs = Infinity;
        for (const [n, r] of rooms) {
          if (membersOf(n).length === 0 && (r.lastActive || 0) < oldestTs) { oldestTs = r.lastActive || 0; oldestName = n; }
        }
        if (oldestName) {
          const old = rooms.get(oldestName);
          for (const e of old.history) if (e.dataLen) deleteData(e.id);
          rooms.delete(oldestName);
        }
      }
      room = {
        passwordHash: password ? sha256Hex(password) : null,
        // 修复 A：不存 passwordPlain 明文密码
        encrypted: !!msg.encrypted && !!password,
        encSalt: (msg.encrypted && password) ? randomHex(16) : null,
        ownerToken: randomHex(16),
        history: [],
        settings: defaultSettings(),
        admins: [],
        inviteBanned: [],
        banned: [],
        pinned: null,
        announcements: [],
        lastActive: Date.now(),
      };
      rooms.set(roomName, room);
      isOwner = true;
    } else {
      if (room.passwordHash && sha256Hex(password) !== room.passwordHash) {
        send(ws, { type: 'error', message: password ? '房间密码不对，请重新输入' : '该房间已加锁，请输入房间密码' });
        return;
      }
      isOwner = !!msg.ownerToken && msg.ownerToken === room.ownerToken;
      if (!isOwner && a.authVia !== 'site' && room.banned.includes(name)) {
        send(ws, { type: 'error', message: '你已被该房间拉黑' });
        return;
      }
    }
    if (a.room && a.room !== roomName) {
      const oldRoom = rooms.get(a.room);
      if (oldRoom) {
        const oldName = a.room;
        setAtt(ws, { room: null });
        oldRoom.lastActive = Date.now();
        persistRoom(oldName);
        roomBroadcast(oldName, { type: 'system', text: `${a.name} 离开了聊天室`, count: membersOf(oldName).length });
      }
    }
    const isOwnerEff = isOwner || a.authVia === 'site';
    // 修复 B：管理员凭令牌认定（msg.adminToken 与房间里该昵称的令牌比对），不再只认昵称
    const adminToken = String(msg.adminToken || '');
    const isAdmin = isOwnerEff || (!!adminToken && adminTokenFor(room, name) === adminToken);
    setAtt(ws, { name, avatar: cleanAvatar(msg.avatar), room: roomName, isOwner: isOwnerEff, isAdmin, clientId });
    const me = att(ws);
    send(ws, {
      type: 'welcome',
      room: roomName,
      count: membersOf(roomName).length,
      history: room.settings.showHistory ? room.history.map((e) => wireEntry(e, !(e.dataLen && e.dataLen > LAZY_DATA))) : [],
      settings: room.settings,
      isOwner: me.isOwner,
      isAdmin: me.isAdmin,
      canInvite: canInviteOf(room, me),
      announcements: room.announcements,
      pinned: room.pinned,
      banned: (me.isOwner || me.isAdmin) ? [...room.banned] : undefined,
      ownerToken: isOwner ? room.ownerToken : undefined,
      // 修复 A：不再下发 roomPassword 明文
      encrypted: !!room.encrypted,
      encSalt: room.encSalt || undefined,
      inviteToken: inviteToken(roomName),
      selfId: me.uid,
      members: memberList(roomName, room),
    });
    persistAll(roomName);
    roomBroadcast(roomName, { type: 'system', text: name + ' 进入了聊天室', count: membersOf(roomName).length });
    sendMembers(roomName, room);
    return;
  }

  if (msg.type === 'rooms') {
    if (!a.authed) return;
    sweepExpiredRooms();
    const siteOwner = a.authVia === 'site';
    const myTokens = new Set(Array.isArray(msg.ownerTokens) ? msg.ownerTokens.slice(0, 100).map(String) : []);
    const list = [...rooms.entries()]
      .filter(([, r]) => siteOwner || myTokens.has(r.ownerToken))
      .sort(([na, ra], [nb, rb]) => (membersOf(nb).length - membersOf(na).length) || ((rb.lastActive || 0) - (ra.lastActive || 0)))
      .map(([n, r]) => ({ name: n, count: membersOf(n).length, locked: !!r.passwordHash, encrypted: !!r.encrypted }));
    const alive = (Array.isArray(msg.recent) ? msg.recent.slice(0, 20).map(String) : []).filter((n) => rooms.has(n));
    send(ws, { type: 'roomList', rooms: list, siteOwner, alive });
    return;
  }

  if (msg.type === 'resetRoomPassword') {
    if (a.authVia !== 'site') return;
    const rn = String(msg.room || '').trim().slice(0, MAX_ROOM);
    const target = rooms.get(rn);
    if (!target) { send(ws, { type: 'error', message: '房间不存在' }); return; }
    const pw = String(msg.password || '').trim().slice(0, MAX_PASSWORD);
    target.passwordHash = pw ? sha256Hex(pw) : null;
    // 修复 A：不存明文、不回显密码（站长在自己浏览器里刚输入过，前端用输入值显示）
    persistRoom(rn);
    send(ws, { type: 'roomPasswordReset', room: rn, password: '' });
    roomBroadcast(rn, { type: 'system', text: pw ? '站长重置了房间密码' : '站长取消了房间密码（房间已解锁）', count: membersOf(rn).length });
    return;
  }

  if (!a.room) return;
  const roomName = a.room;
  const room = rooms.get(roomName);
  if (!room) return;

  if (msg.type === 'msg') {
    const isEnc = !!room.encrypted && msg.enc === true && typeof msg.iv === 'string';
    const text = String(msg.text || '').trim().slice(0, isEnc ? MAX_ENC_TEXT : MAX_TEXT);
    if (!text) return;
    if (!a.isOwner) {
      if (!room.settings.allowText) {
        send(ws, { type: 'notice', message: '房主已禁止发送文本' });
        return;
      }
      if (!isEnc && !room.settings.allowLink && /https?:\/\//i.test(text)) {
        send(ws, { type: 'notice', message: '房主已禁止发送链接' });
        return;
      }
    }
    if (rateLimited(ws, room)) return;
    const entry = pushHistory(roomName, room, { type: 'msg', name: a.name || '访客', avatar: a.avatar || '', uid: a.clientId || '', text, ...(isEnc ? { enc: true, iv: String(msg.iv).slice(0, 64) } : {}), time: now(), replyTo: cleanReplyTo(msg), mentions: cleanMentions(msg) }, null);
    roomBroadcast(roomName, wireEntry(entry, false));
    const urlMatch = isEnc ? null : text.match(/https?:\/\/[^\s<]+/);
    if (urlMatch && !/youtube\.com|youtu\.be|bilibili\.com|\.(mp4|webm)(\?|$)/i.test(urlMatch[0])) {
      const cleanUrl = urlMatch[0].replace(/[.,!?;:，。！？；：、）)\]]+$/, '');
      fetchPreview(cleanUrl).then(async (preview) => {
        if (preview) {
          entry.preview = preview;
          persistRoom(roomName);
          roomBroadcast(roomName, { type: 'preview', msgId: entry.id, preview });
        }
      }).catch(() => {});
    }
    return;
  }

  if (msg.type === 'img' || msg.type === 'sticker') {
    const data = String(msg.data || '');
    const cap = msg.type === 'img' ? MAX_IMG : MAX_STICKER;
    if (!/^data:image\/(jpeg|png|gif|webp);base64,/.test(data) || data.length > cap) return;
    if (!a.isOwner && !room.settings.allowImage) {
      send(ws, { type: 'notice', message: '房主已禁止发送图片' });
      return;
    }
    if (rateLimited(ws, room)) return;
    const entry = pushHistory(roomName, room, { type: msg.type, name: a.name || '访客', avatar: a.avatar || '', uid: a.clientId || '', time: now(), replyTo: cleanReplyTo(msg), mentions: cleanMentions(msg) }, data);
    const wire = wireEntry(entry, false);
    wire.data = data; delete wire.lazy;
    roomBroadcast(roomName, wire);
    return;
  }

  if (msg.type === 'file') {
    const data = String(msg.data || '');
    const fileName = String(msg.fileName || '文件').slice(0, MAX_FILENAME);
    if (!data.startsWith('data:') || data.length > MAX_FILE) return;
    if (!a.isOwner && !room.settings.allowFile) {
      send(ws, { type: 'notice', message: '房主已禁止发送文件' });
      return;
    }
    if (rateLimited(ws, room)) return;
    const entry = pushHistory(roomName, room, { type: 'file', name: a.name || '访客', avatar: a.avatar || '', uid: a.clientId || '', fileName, time: now(), replyTo: cleanReplyTo(msg), mentions: cleanMentions(msg) }, data);
    const wire = wireEntry(entry, false);
    wire.data = data; delete wire.lazy;
    roomBroadcast(roomName, wire);
    return;
  }

  if (msg.type === 'voice') {
    const data = String(msg.data || '');
    if (!/^data:audio\/[^;,]+(;[^;,]+)*;base64,/i.test(data) || data.length > MAX_VOICE) return;
    if (!a.isOwner && !room.settings.allowFile) {
      send(ws, { type: 'notice', message: '房主已禁止发送文件' });
      return;
    }
    if (rateLimited(ws, room)) return;
    const duration = Math.min(120, Math.max(1, Math.round(Number(msg.duration) || 1)));
    const entry = pushHistory(roomName, room, { type: 'voice', name: a.name || '访客', avatar: a.avatar || '', uid: a.clientId || '', duration, time: now(), replyTo: cleanReplyTo(msg), mentions: cleanMentions(msg) }, data);
    const wire = wireEntry(entry, false);
    wire.data = data; delete wire.lazy;
    roomBroadcast(roomName, wire);
    return;
  }

  if (msg.type === 'edit') {
    const entry = room.history.find((e) => e.id === msg.msgId);
    if (!entry || entry.type !== 'msg') return;
    // 修复 C：按 clientId 认作者；无 uid 的老条目才退回昵称比对
    if (entry.uid ? entry.uid !== a.clientId : entry.name !== a.name) return;
    if (Date.now() - (entry.ts || 0) > EDIT_WINDOW) return;
    const isEnc = !!room.encrypted && msg.enc === true && typeof msg.iv === 'string';
    const text = String(msg.text || '').trim().slice(0, isEnc ? MAX_ENC_TEXT : MAX_TEXT);
    if (!text) return;
    entry.text = text;
    if (isEnc) { entry.enc = true; entry.iv = String(msg.iv).slice(0, 64); } else { delete entry.enc; delete entry.iv; }
    entry.edited = true;
    persistRoom(roomName);
    roomBroadcast(roomName, { type: 'edited', msgId: entry.id, text, ...(isEnc ? { enc: true, iv: entry.iv } : {}) });
    return;
  }

  if (msg.type === 'poll') {
    const question = String(msg.question || '').trim().slice(0, 100);
    const options = (Array.isArray(msg.options) ? msg.options : []).map((o) => String(o || '').trim().slice(0, 50)).filter(Boolean).slice(0, 6);
    if (!question || options.length < 2) return;
    if (rateLimited(ws, room)) return;
    const entry = pushHistory(roomName, room, { type: 'poll', name: a.name || '访客', avatar: a.avatar || '', uid: a.clientId || '', question, options, votes: {}, time: now() }, null);
    roomBroadcast(roomName, wireEntry(entry, false));
    return;
  }

  if (msg.type === 'vote') {
    const entry = room.history.find((e) => e.id === msg.msgId);
    if (!entry || entry.type !== 'poll') return;
    const opt = Number(msg.option);
    if (!Number.isInteger(opt) || opt < 0 || opt >= entry.options.length) return;
    entry.votes = entry.votes || {};
    for (const k of Object.keys(entry.votes)) {
      entry.votes[k] = entry.votes[k].filter((n) => n !== a.name);
      if (!entry.votes[k].length) delete entry.votes[k];
    }
    entry.votes[opt] = entry.votes[opt] || [];
    entry.votes[opt].push(a.name);
    persistRoom(roomName);
    roomBroadcast(roomName, { type: 'pollUpdate', msgId: entry.id, votes: entry.votes });
    return;
  }

  if (msg.type === 'fetchData') {
    const entry = room.history.find((e) => e.id === msg.msgId);
    if (!entry || !entry.dataLen) return;
    const data = readData(entry.id);
    if (data) send(ws, { type: 'data', msgId: entry.id, data });
    return;
  }

  if (msg.type === 'typing') {
    roomBroadcast(roomName, { type: 'typing', name: a.name || '访客' });
    return;
  }

  if (msg.type === 'react') {
    const emoji = String(msg.emoji || '').slice(0, 8);
    if (!emoji) return;
    const entry = room.history.find((e) => e.id === msg.msgId);
    if (!entry) return;
    entry.reactions = entry.reactions || {};
    const list = entry.reactions[emoji] || [];
    const idx = list.indexOf(a.name);
    if (idx >= 0) list.splice(idx, 1);
    else list.push(a.name);
    if (list.length) entry.reactions[emoji] = list;
    else delete entry.reactions[emoji];
    persistRoom(roomName);
    roomBroadcast(roomName, { type: 'reaction', msgId: entry.id, reactions: entry.reactions });
    return;
  }

  // 以下为管理操作：房主和管理员可做（管理员不能动房主和其他管理员）
  // 修复 B：isAdmin 现在凭令牌认定，冒用昵称进房者到不了这里
  if (!a.isOwner && !a.isAdmin) return;

  const findTarget = (targetId) => {
    for (const s of membersOf(roomName)) {
      const ta = att(s);
      if (ta.uid === targetId && s !== ws) return { sock: s, att: ta };
    }
    return null;
  };

  if (msg.type === 'kick') {
    const t = findTarget(msg.targetId);
    if (!t) return;
    if (!a.isOwner && (t.att.isOwner || t.att.isAdmin)) return;
    setAtt(t.sock, { kicked: true, room: null });
    send(t.sock, { type: 'kicked' });
    try { t.sock.close(); } catch {}
    roomBroadcast(roomName, { type: 'system', text: (t.att.name || '访客') + ' 被移出房间', count: membersOf(roomName).length });
    sendMembers(roomName, room);
    return;
  }

  if (msg.type === 'delete') {
    const victim = room.history.find((e) => e.id === msg.msgId);
    if (victim && victim.dataLen) deleteData(victim.id);
    room.history = room.history.filter((e) => e.id !== msg.msgId);
    persistRoom(roomName);
    roomBroadcast(roomName, { type: 'deleted', msgId: msg.msgId });
    return;
  }

  if (msg.type === 'ban') {
    const t = findTarget(msg.targetId);
    if (!t) return;
    if (!a.isOwner && (t.att.isOwner || t.att.isAdmin)) return;
    if (t.att.isOwner) return;
    if (!room.banned.includes(t.att.name)) room.banned.push(t.att.name);
    setAtt(t.sock, { kicked: true, room: null });
    send(t.sock, { type: 'kicked' });
    try { t.sock.close(); } catch {}
    persistRoom(roomName);
    roomBroadcast(roomName, { type: 'system', text: (t.att.name || '访客') + ' 被拉黑移出房间', count: membersOf(roomName).length });
    sendMembers(roomName, room);
    sendBanned(roomName, room);
    return;
  }

  if (msg.type === 'unban') {
    room.banned = room.banned.filter((n) => n !== String(msg.name || ''));
    persistRoom(roomName);
    sendBanned(roomName, room);
    return;
  }

  if (msg.type === 'pin') {
    const entry = room.history.find((e) => e.id === msg.msgId);
    if (!entry) return;
    room.pinned = { id: entry.id, name: entry.name, text: summaryOf(entry), time: entry.time };
    persistRoom(roomName);
    roomBroadcast(roomName, { type: 'pinned', pinned: room.pinned });
    return;
  }

  if (msg.type === 'unpin') {
    room.pinned = null;
    persistRoom(roomName);
    roomBroadcast(roomName, { type: 'pinned', pinned: null });
    return;
  }

  if (msg.type === 'announce') {
    const text = String(msg.text || '').trim().slice(0, MAX_ANNOUNCE);
    if (!text) return;
    const entry = { id: ++msgSeq, text, by: a.name || '访客', time: now() };
    room.announcements.push(entry);
    if (room.announcements.length > MAX_ANNOUNCEMENTS) room.announcements.shift();
    persistAll(roomName);
    roomBroadcast(roomName, { type: 'announcement', announcement: entry });
    return;
  }

  if (msg.type === 'setInviteBan') {
    const t = findTarget(msg.targetId);
    if (!t) return;
    if (!a.isOwner && (t.att.isOwner || t.att.isAdmin)) return;
    if (t.att.isOwner) return;
    if (msg.banned) { if (!room.inviteBanned.includes(t.att.name)) room.inviteBanned.push(t.att.name); }
    else room.inviteBanned = room.inviteBanned.filter((n) => n !== t.att.name);
    persistRoom(roomName);
    sendRole(room, t.sock);
    sendMembers(roomName, room);
    return;
  }

  // 以下为房主专属操作
  if (!a.isOwner) return;

  if (msg.type === 'setAdmin') {
    const t = findTarget(msg.targetId);
    if (!t || t.att.isOwner) return;
    if (msg.admin) {
      // 修复 B：发随机令牌给被设为管理员的人（只发给他本人），进房凭令牌认管理员
      const token = randomHex(16);
      const existing = (room.admins || []).find((x) => x && x.name === t.att.name);
      if (existing) existing.token = token;
      else room.admins.push({ name: t.att.name, token });
      setAtt(t.sock, { isAdmin: true });
      send(t.sock, { type: 'adminToken', token });
    } else {
      room.admins = (room.admins || []).filter((x) => !x || x.name !== t.att.name);
      setAtt(t.sock, { isAdmin: false });
      send(t.sock, { type: 'adminToken', token: '' });
    }
    persistRoom(roomName);
    sendRole(room, t.sock);
    sendMembers(roomName, room);
    roomBroadcast(roomName, { type: 'system', text: (t.att.name || '访客') + (msg.admin ? ' 被设为管理员' : ' 被取消管理员'), count: membersOf(roomName).length });
    return;
  }

  if (msg.type === 'deleteRoom') {
    const deletedName = roomName;
    for (const s of membersOf(deletedName)) {
      if (s === ws) continue;
      send(s, { type: 'roomDeleted' });
      setAtt(s, { kicked: true });
      try { s.close(); } catch {}
    }
    for (const e of room.history) if (e.dataLen) deleteData(e.id);
    setAtt(ws, { room: null, isOwner: false, isAdmin: false });
    rooms.delete(deletedName);
    persistMeta();
    send(ws, { type: 'roomDeletedByMe', room: deletedName });
    return;
  }

  if (msg.type === 'setRoomPassword') {
    const pw = String(msg.password || '').trim().slice(0, MAX_PASSWORD);
    room.passwordHash = pw ? sha256Hex(pw) : null;
    // 修复 A：不存明文、不回显（房主刚输入过，前端用输入值重算加密密钥）
    persistRoom(roomName);
    send(ws, { type: 'roomPassword', password: '' });
    roomBroadcast(roomName, { type: 'system', text: pw ? '房主修改了房间密码' : '房主取消了房间密码（房间已解锁）', count: membersOf(roomName).length });
    return;
  }

  if (msg.type === 'settings') {
    const s = msg.settings || {};
    for (const k of ['showHistory', 'allowText', 'allowImage', 'allowLink', 'allowFile']) {
      if (k in s) room.settings[k] = !!s[k];
    }
    if (s.inviteMode === 'all' || s.inviteMode === 'admins') room.settings.inviteMode = s.inviteMode;
    if (typeof s.desc === 'string') room.settings.desc = s.desc.trim().slice(0, MAX_DESC);
    if ([0, 3, 5, 10, 30].includes(Number(s.slowMode))) room.settings.slowMode = Number(s.slowMode);
    const kd = Number(s.keepDays);
    if (kd >= 1 && kd <= 3650) room.settings.keepDays = Math.floor(kd);
    persistRoom(roomName);
    roomBroadcast(roomName, { type: 'settings', settings: room.settings });
    for (const s2 of membersOf(roomName)) sendRole(room, s2);
    roomBroadcast(roomName, { type: 'system', text: '房主更新了房间设置', count: membersOf(roomName).length });
    return;
  }
}

function onClose(ws) {
  const a = att(ws);
  if (!a.room || a.kicked) return;
  const room = rooms.get(a.room);
  if (!room) return;
  room.lastActive = Date.now();
  persistRoom(a.room);
  const remaining = membersOf(a.room).filter((s) => s !== ws);
  if (remaining.length > 0) {
    const data = JSON.stringify({ type: 'system', text: (a.name || '访客') + ' 离开了聊天室', count: remaining.length });
    for (const s of remaining) { try { s.send(data); } catch {} }
    const list = remaining.map((s) => {
      const x = att(s);
      return { id: x.uid, name: x.name, avatar: x.avatar || '', owner: !!x.isOwner, admin: !!x.isAdmin, canInvite: canInviteOf(room, x) };
    });
    const mdata = JSON.stringify({ type: 'members', list, count: remaining.length });
    for (const s of remaining) { try { s.send(mdata); } catch {} }
  }
}

// ---------- HTTP 服务：静态文件 + /health + /media + WebSocket 升级 ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};
function serveStatic(req, res) {
  const urlObj = new URL(req.url, 'http://localhost');
  let pathname = decodeURIComponent(urlObj.pathname);
  if (pathname === '/') pathname = '/index.html';
  const file = path.join(PUBLIC_DIR, pathname);
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url, 'http://localhost');
  if (urlObj.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (urlObj.pathname.startsWith('/media/')) { serveMedia(urlObj, req, res); return; }
  serveStatic(req, res);
});

server.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws._att = {
      uid: crypto.randomUUID(),
      authed: !SITE_PASSWORD,
      authVia: 'none',
      inviteRoom: null,
      name: '', avatar: '', room: null, isOwner: false, isAdmin: false, lastMsgAt: 0, kicked: false, clientId: '',
    };
    wss.emit('connection', ws, req);
    send(ws, { type: 'hello', needAuth: !!SITE_PASSWORD });
  });
});

wss.on('connection', (ws) => {
  ws.on('message', (raw) => { onMessage(ws, raw).catch((e) => console.error('[message]', e)); });
  ws.on('close', () => { try { onClose(ws); } catch (e) { console.error('[close]', e); } });
  ws.on('error', () => { try { ws.close(); } catch {} });
});

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
function shutdown() {
  try { saveState(); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000);
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[chatroom-cf-hinas] listening on http://0.0.0.0:${PORT} (data: ${DATA_DIR}, site password ${SITE_PASSWORD ? 'set' : 'not set'})`);
});
