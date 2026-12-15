/* =========================================================
   胃安 · 在线问诊服务（零依赖，Node 内置模块）
   ---------------------------------------------------------
   一个进程同时做三件事：
     1) 静态托管：患者端 /  医生端 /doctor/
     2) 信令与候诊队列：WebSocket /ws
     3) 已支付订单落盘：server/data/orders.json

   为什么不再用 PeerJS 公共云：
     - 公共信令服务器在教育网 / 移动网络下经常连不上；
     - 固定 peer id（wsv-desk）是全局唯一的，开第二个窗口就
       "值班台被占用"，别人先占了你也永远占不上；
     - 公共云不保证可用，也没有订单概念。
   换成同机信令后，诊室号只在本服务内唯一，医生端可以有
   多个连接同时在值班，谁先接诊谁锁单。

   用法：node server.js [--port 8080] [--https-port 8443]
   ========================================================= */
'use strict';

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

/* 两套用法都要能找到两个网页目录：
   · 胃安/server/server.js             → 上一级是胃安/（源码布局）
   · 胃安_用户端.../本地服务/server.js  → 上两级是交付根目录（两个项目并排）
   也可以用 CLINIC_ROOT 显式指定。 */
const PARENT_DIR = path.join(__dirname, '..');
const APPS_BESIDE_SERVER = fs.existsSync(path.join(PARENT_DIR, '胃安_用户端_v5.9_A_全高德')) &&
  fs.existsSync(path.join(PARENT_DIR, '胃安_医生端_v1'));
const ROOT = process.env.CLINIC_ROOT
  ? path.resolve(process.env.CLINIC_ROOT)
  : (APPS_BESIDE_SERVER ? PARENT_DIR : path.join(__dirname, '..', '..'));
const PATIENT_DIR = path.join(ROOT, '胃安_用户端_v5.9_A_全高德');
const DOCTOR_DIR = path.join(ROOT, '胃安_医生端_v1');
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'orders.json');
const CERT_DIR = path.join(__dirname, 'cert');
const CERT_PFX = path.join(CERT_DIR, 'cert.pfx');
const CERT_PEM = path.join(CERT_DIR, 'cert.pem');
const CERT_PASS = 'weian-clinic';

const argv = process.argv.slice(2);
const argVal = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const HTTP_PORT = Number(argVal('port', 8080));
const HTTPS_PORT = Number(argVal('https-port', 8443));

/* =========================================================
   1. 订单仓库（内存 + 落盘）
   ========================================================= */
const ORDERS = new Map();          // room -> order
const ROOMS = new Map();           // room -> Set<client>  （仅信令房间成员）
let saveTimer = null;

const ACTIVE = new Set(['waiting', 'accepted', 'live']);

function now() { return Date.now(); }
function roomCode() {
  for (let i = 0; i < 200; i++) {
    const code = String(crypto.randomInt(100000, 1000000));
    if (!ORDERS.has(code)) return code;
  }
  return String(crypto.randomInt(100000, 1000000));
}
function token() { return crypto.randomBytes(12).toString('hex'); }

function loadOrders() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    (raw.orders || []).forEach((o) => {
      if (!o || !o.room) return;
      if (!o.id) o.id = 'live-' + o.room;
      ORDERS.set(String(o.room), o);
    });
    console.log('[store] 已恢复 ' + ORDERS.size + ' 条历史预约');
  } catch (e) { /* 首次运行没有文件 */ }
}

function saveOrders() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const list = [...ORDERS.values()].filter((o) => now() - (o.updatedAt || o.createdAt || 0) < 3 * 864e5);
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(DATA_FILE, JSON.stringify({ savedAt: now(), orders: list }, null, 1));
    } catch (e) { console.error('[store] 写入失败', e.message); }
  }, 250);
  saveTimer.unref && saveTimer.unref();
}

/* 患者连接后重进同一个诊室时，用 token 认领自己的订单 */
function verifyPatient(order, tok) {
  return !!order && !!tok && order.token === tok;
}

function publicOrder(o, role, tok) {
  if (!o) return null;
  const copy = JSON.parse(JSON.stringify(o));
  delete copy.token;
  copy.mine = role === 'patient' && tok === o.token;
  /* 只把自己的凭证发还给患者本人，重连时用得上 */
  if (copy.mine) copy.token = o.token;
  return copy;
}

function stats() {
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  let doneToday = 0, paidToday = 0, waiting = 0;
  ORDERS.forEach((o) => {
    const t = o.createdAt || 0;
    if (o.status === 'done' && o.endedAt && o.endedAt >= dayStart.getTime()) {
      doneToday++; paidToday += o.price || 0;
    }
    if (o.status === 'waiting') waiting++;
  });
  return { doneToday, paidToday, waiting, total: ORDERS.size };
}

function queueSnapshot() {
  const orders = [...ORDERS.values()]
    .filter((o) => ACTIVE.has(o.status))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .map((o) => publicOrder(o, 'doctor'));
  return { t: 'queue', orders, stats: stats(), at: now() };
}

/* =========================================================
   2. WebSocket（RFC6455 最小实现，只处理文本 + 心跳）
   ========================================================= */
const clients = new Set();   // { socket, role, id, room, name, alive, send(), close() }

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 4 * 1024 * 1024;

function wsFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2); head[1] = len;
  } else if (len < 65536) {
    head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = 0x80 | opcode;
  return Buffer.concat([head, payload]);
}

function attachSocket(socket) {
  const client = {
    socket, role: null, id: crypto.randomBytes(6).toString('hex'),
    room: null, name: '', alive: true, fragments: [], fragOp: 0,
    send(obj) {
      if (socket.destroyed) return;
      try { socket.write(wsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'))); } catch (e) { /* ignore */ }
    },
    close() { try { socket.write(wsFrame(0x8, Buffer.alloc(0))); } catch (e) { /* ignore */ } try { socket.destroy(); } catch (e) { /* ignore */ } }
  };
  clients.add(client);
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 15000);

  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0], b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let offset = 2, len = b1 & 0x7f;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2); offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) { client.close(); return; }
        len = Number(big); offset = 10;
      }
      if (len > MAX_FRAME) { client.close(); return; }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (buf.length < offset + len) return;
      let payload = buf.subarray(offset, offset + len);
      if (masked) {
        const mask = buf.subarray(maskOffset, maskOffset + 4);
        const out = Buffer.from(payload);
        for (let i = 0; i < out.length; i++) out[i] ^= mask[i % 4];
        payload = out;
      }
      buf = buf.subarray(offset + len);
      if (!fin) { client.fragOp = client.fragOp || opcode; client.fragments.push(payload); continue; }
      let full = payload;
      let frameOp = opcode;
      if (client.fragments.length) {
        client.fragments.push(payload);
        full = Buffer.concat(client.fragments);
        frameOp = client.fragOp || 0x1;
        client.fragments = []; client.fragOp = 0;
      }
      handleFrame(client, frameOp, full);
      if (socket.destroyed) return;
    }
  });
  socket.on('close', () => { dropClient(client); });
  socket.on('error', () => { dropClient(client); });
}

function handleFrame(client, opcode, payload) {
  if (opcode === 0x8) { client.close(); return; }
  if (opcode === 0x9) { try { client.socket.write(wsFrame(0xA, payload)); } catch (e) { /* ignore */ } return; }
  if (opcode !== 0x1 && opcode !== 0x2) return;
  let msg;
  try { msg = JSON.parse(payload.toString('utf8')); } catch (e) { return; }
  if (!msg || typeof msg.t !== 'string') return;
  client.alive = true;
  onMessage(client, msg);
}

function dropClient(client) {
  if (!clients.has(client)) return;
  const wasDoctor = client.role === 'doctor';
  clients.delete(client);
  leaveRoom(client);
  broadcastQueue();
  if (wasDoctor) broadcastPresence();
}

function upgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || !/^\/ws(\?|$)/.test(req.url || '')) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'); socket.destroy(); return;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  attachSocket(socket);
}

/* 心跳：20 秒 ping 一轮，两轮没回就断开 */
setInterval(() => {
  clients.forEach((c) => {
    if (!c.alive) { c.close(); return; }
    c.alive = false;
    try { c.socket.write(wsFrame(0x9, Buffer.alloc(0))); } catch (e) { /* ignore */ }
  });
}, 20000).unref();

/* =========================================================
   3. 业务消息
   ========================================================= */
function sendTo(client, obj) { if (client) client.send(obj); }

function doctors() { return [...clients].filter((c) => c.role === 'doctor'); }

function broadcast(obj, filter) {
  clients.forEach((c) => { if (!filter || filter(c)) c.send(obj); });
}

function broadcastQueue() {
  const snap = queueSnapshot();
  doctors().forEach((c) => c.send(snap));
}

/* 让患者知道「现在有没有值班医生」，避免以为订单丢了 */
function broadcastPresence() {
  const n = doctors().length;
  clients.forEach((c) => { if (c.role === 'patient') c.send({ t: 'presence', doctors: n }); });
}

function roomMembers(room) {
  if (!ROOMS.has(room)) ROOMS.set(room, new Set());
  return ROOMS.get(room);
}

function joinRoom(client, room) {
  if (!room) return;
  if (client.room && client.room !== room) leaveRoom(client);
  client.room = String(room);
  const set = roomMembers(client.room);
  const others = [...set].filter((c) => c !== client);
  set.add(client);
  others.forEach((c) => c.send({ t: 'peer', event: 'join', role: client.role, name: client.name || '' }));
  client.send({ t: 'room', room: client.room, peers: others.map((c) => c.role) });
  // 对方已经在这个房间里：补发一次 join，避免它错过新进来的人
  others.forEach((c) => { /* 由上面的广播负责 */ });
}

function leaveRoom(client) {
  if (!client.room) return;
  const set = ROOMS.get(client.room);
  if (set) {
    set.delete(client);
    if (!set.size) ROOMS.delete(client.room);
    set.forEach((c) => c.send({ t: 'peer', event: 'left', role: client.role, name: client.name || '' }));
  }
  client.room = null;
}

function onMessage(client, msg) {
  switch (msg.t) {
    case 'hello': {
      client.role = msg.role === 'doctor' ? 'doctor' : 'patient';
      client.name = String(msg.name || '').slice(0, 24);
      client.send({ t: 'hello-ok', clientId: client.id, role: client.role, serverTime: now() });
      if (client.role === 'doctor') {
        client.send(queueSnapshot());
        broadcastPresence();
        return;
      }
      client.send({ t: 'presence', doctors: doctors().length });
      /* 患者端带着 room + token 回来 = 恢复到自己的订单 */
      const room = String(msg.room || '').slice(0, 12);
      const order = ORDERS.get(room);
      if (order && verifyPatient(order, msg.token)) {
        order.patientOnline = true;
        order.updatedAt = now();
        saveOrders();
        client.send({ t: 'resumed', order: publicOrder(order, 'patient', msg.token) });
        if (order.status === 'accepted' || order.status === 'live') {
          joinRoom(client, room);
          client.send({ t: 'order', order: publicOrder(order, 'patient', msg.token) });
        }
        broadcastQueue();
      }
      return;
    }

    /* 患者：支付成功后下单 */
    case 'book': {
      if (client.role !== 'patient') return;
      const payload = msg.order || {};
      const room = roomCode();
      const order = {
        id: 'live-' + room,
        room,
        token: token(),
        status: 'waiting',
        paid: true,
        price: Number(payload.price) || 0,
        tier: payload.tier || { name: '普通门诊', title: '主治医师', minutes: 15 },
        doctor: payload.doctor || { name: '王海宁', title: '主治医师', dept: '消化内科' },
        slot: payload.slot || { label: '尽快安排', start: '' },
        patient: payload.patient || { name: '患者' },
        case: payload.case || null,
        createdAt: now(),
        updatedAt: now(),
        patientOnline: true,
        doctorOnline: false,
        acceptedBy: '',
        refunded: false
      };
      ORDERS.set(room, order);
      client.orderRoom = room;
      client.patientToken = order.token;
      client.send({ t: 'booked', order: publicOrder(order, 'patient', order.token) });
      joinRoom(client, room);
      broadcastQueue();
      saveOrders();
      console.log('[book] 诊室 ' + room + ' · ' + (order.doctor.name || '') + ' · ¥' + order.price + ' · 已支付');
      return;
    }

    case 'resume': {
      if (client.role !== 'patient') return;
      const room = String(msg.room || '');
      const order = ORDERS.get(room);
      if (!order) { client.send({ t: 'resume-fail', room, reason: 'not-found' }); return; }
      /* token 是患者的长期凭证；byCode 是页面上的「输入诊室号重进」。
         诊室号正确且面诊仍进行中，就允许重新进入（医生还没确认结束）。 */
      if (!verifyPatient(order, msg.token) && !(msg.byCode && ACTIVE.has(order.status))) {
        client.send({ t: 'resume-fail', room, reason: 'token' });
        return;
      }
      order.patientOnline = true;
      order.updatedAt = now();
      client.orderRoom = room;
      client.patientToken = order.token;
      joinRoom(client, room);
      client.send({ t: 'resumed', order: publicOrder(order, 'patient', order.token) });
      broadcastQueue();
      saveOrders();
      return;
    }

    /* 医生接诊：第一个点到的人锁单，其他人看到状态变化 */
    case 'accept': {
      if (client.role !== 'doctor') return;
      const room = String(msg.room || '');
      const order = ORDERS.get(room);
      if (!order) { client.send({ t: 'error', code: 'not-found', room }); return; }
      if (order.status === 'done' || order.status === 'cancelled') {
        client.send({ t: 'error', code: 'closed', room });
        return;
      }
      if (order.acceptedBy && order.acceptedBy !== (client.name || '') && order.doctorClient && order.doctorClient !== client.id) {
        client.send({ t: 'error', code: 'taken', room, by: order.acceptedBy });
        return;
      }
      order.status = 'accepted';
      order.acceptedBy = client.name || '值班医生';
      order.doctorClient = client.id;
      order.acceptedAt = order.acceptedAt || now();
      order.updatedAt = now();
      client.activeRoom = room;
      joinRoom(client, room);
      client.send({ t: 'accepted', order: publicOrder(order, 'doctor') });
      roomMembers(room).forEach((c) => {
        if (c === client) return;
        c.send({ t: 'order', order: publicOrder(order, c.role, c.role === 'patient' ? order.token : '') });
      });
      broadcastQueue();
      saveOrders();
      console.log('[accept] 诊室 ' + room + ' 由 ' + order.acceptedBy + ' 接诊');
      return;
    }

    /* 医生按诊室号直接进房（患者重新连上时也能接） */
    case 'enter': {
      const room = String(msg.room || '');
      if (!room) return;
      joinRoom(client, room);
      const order = ORDERS.get(room);
      if (order && client.role === 'doctor') {
        client.send({ t: 'order', order: publicOrder(order, 'doctor') });
      }
      if (order && client.role === 'patient') {
        if (!verifyPatient(order, msg.token)) { client.send({ t: 'error', code: 'token', room }); return; }
        order.patientOnline = true;
        order.updatedAt = now();
        saveOrders();
        /* 补一次当前状态：刷新回来时可能错过了“已接诊” */
        client.send({ t: 'order', order: publicOrder(order, 'patient', order.token) });
        /* 患者从底部入口重新进来：提醒值班医生 */
        if (msg.rejoin) {
          const p = (order.case && order.case.patient) || order.patient || {};
          doctors().forEach((d) => d.send({
            t: 'patient-back', room, name: p.name || '患者', status: order.status
          }));
        }
      }
      broadcastQueue();
      return;
    }

    /* WebRTC 信令：只在房间内转发给对方 */
    case 'signal': {
      const room = String(msg.room || client.room || '');
      if (!room) return;
      const set = ROOMS.get(room);
      if (!set) return;
      set.forEach((c) => {
        if (c === client) return;
        if (c.role === client.role) return;
        c.send({ t: 'signal', from: client.role, data: msg.data });
      });
      return;
    }

    /* 患者挂断 / 离开页面：订单保留，只通知医生 */
    case 'leave': {
      const room = String(msg.room || '');
      if (client.role === 'patient') {
        roomMembers(room).forEach((c) => {
          if (c !== client) c.send({ t: 'peer', event: 'left', role: 'patient' });
        });
      }
      return;
    }

    case 'live': {
      const order = ORDERS.get(String(msg.room || ''));
      if (order && order.status !== 'done') {
        order.status = 'live';
        order.updatedAt = now();
        saveOrders();
        broadcastQueue();
      }
      return;
    }

    /* 面诊结束：只有医生确认才算结束；患者挂断走 leave */
    case 'end': {
      if (client.role !== 'doctor') return;
      const room = String(msg.room || '');
      const order = ORDERS.get(room);
      if (order && order.status !== 'cancelled') {
        order.status = 'done';
        order.endedAt = now();
        order.updatedAt = now();
        order.endedBy = client.role;
        order.patientOnline = false;
        /* 房间里可能有多个页面（同一个患者开了两个窗口），全部通知 */
        [...(ROOMS.get(room) || [])].forEach((c) => {
          c.send({ t: 'order', order: publicOrder(order, c.role, c.role === 'patient' ? order.token : '') });
        });
        saveOrders();
        broadcastQueue();
        console.log('[end] 诊室 ' + room + ' 完成');
      }
      return;
    }

    /* 患者取消：全额退款，从候诊队列撤下 */
    case 'cancel': {
      const room = String(msg.room || '');
      const order = ORDERS.get(room);
      if (!order) return;
      if (client.role === 'patient' && !verifyPatient(order, msg.token)) return;
      if (order.status === 'done') return;
      /* 接诊后不再由患者单方面取消 */
      if (client.role === 'patient' && order.status !== 'waiting') return;
      order.status = 'cancelled';
      order.refunded = true;
      order.endedAt = now();
      order.updatedAt = now();
      order.patientOnline = false;
      [...(ROOMS.get(room) || [])].forEach((c) => {
        c.send({ t: 'order', order: publicOrder(order, c.role, c.role === 'patient' ? order.token : '') });
      });
      saveOrders();
      broadcastQueue();
      return;
    }

    case 'ping': client.send({ t: 'pong', at: now() }); return;
    default: return;
  }
}

/* 患者掉线 / 医生掉线时，把在线状态标出来，但订单保留 */
setInterval(() => {
  ORDERS.forEach((o) => {
    if (!ACTIVE.has(o.status)) return;
    const members = ROOMS.get(o.room);
    const p = members ? [...members].some((c) => c.role === 'patient') : false;
    const d = members ? [...members].some((c) => c.role === 'doctor') : false;
    if (o.patientOnline !== p || o.doctorOnline !== d) {
      o.patientOnline = p; o.doctorOnline = d;
      if (o.status === 'live' && o.acceptedAt && !p) o.updatedAt = now();
    }
    /* 等待超过 3 小时没人接：标记过期（不删除，留档） */
    if (o.status === 'waiting' && now() - (o.createdAt || 0) > 3 * 3600 * 1000) {
      o.status = 'expired';
      o.updatedAt = now();
    }
  });
  broadcastQueue();
}, 15000).unref();

/* =========================================================
   3.5 ICE / 公网地址
   ---------------------------------------------------------
   - /api/ice 把 STUN / TURN 配置下发给两端，换 TURN 不用改前端；
   - 启动后用一个 STUN Binding 请求探测本机的「公网映射地址」，
     方便判断能不能用端口转发做跨网络；
   - TURN 为空时，跨网络靠 STUN 打洞，对称 NAT 会失败（见 README_跨网络.md）。
   ========================================================= */
const ICE_FILE = path.join(__dirname, 'ice.json');
const DEFAULT_ICE = {
  stun: [
    'stun:stun.l.google.com:19302',
    'stun:stun1.l.google.com:19302',
    'stun:stun.cloudflare.com:3478'
  ],
  turn: []
};
let iceCache = null;
let iceCacheAt = 0;

function loadIce() {
  const envTurn = process.env.TURN_URL ? [{
    urls: process.env.TURN_URL,
    username: process.env.TURN_USER || '',
    credential: process.env.TURN_PASS || ''
  }] : [];
  let raw = DEFAULT_ICE;
  try {
    if (fs.existsSync(ICE_FILE)) {
      raw = JSON.parse(fs.readFileSync(ICE_FILE, 'utf8'));
    }
  } catch (e) {
    console.warn('[ice] ice.json 解析失败，用默认 STUN：' + e.message);
    raw = DEFAULT_ICE;
  }
  const stun = Array.isArray(raw.stun) ? raw.stun.filter(Boolean) : DEFAULT_ICE.stun;
  const turn = (Array.isArray(raw.turn) ? raw.turn : []).filter((t) => t && t.urls);
  const servers = [];
  if (stun.length) servers.push({ urls: stun });
  turn.forEach((t) => servers.push({
    urls: t.urls,
    username: t.username || '',
    credential: t.credential || ''
  }));
  envTurn.forEach((t) => servers.push(t));
  return { iceServers: servers, hasTurn: servers.some((s) => String(s.urls).indexOf('turn:') === 0 || String(s.urls).indexOf('turns:') === 0) };
}

function iceConfig() {
  if (!iceCache || now() - iceCacheAt > 5000) {
    iceCache = loadIce();
    iceCacheAt = now();
  }
  return iceCache;
}

/* 最小 STUN Binding 客户端：拿到本机在公网侧看到的地址 */
function stunQuery(host, port, timeoutMs) {
  return new Promise((resolve) => {
    let sock;
    try { sock = dgram.createSocket('udp4'); } catch (e) { resolve(null); return; }
    const file = crypto.randomBytes(12);
    const msg = Buffer.alloc(20);
    msg.writeUInt16BE(0x0001, 0);
    msg.writeUInt16BE(0, 2);
    msg.writeUInt32BE(0x2112A442, 4);
    file.copy(msg, 8);
    let done = false;
    const finish = (ip) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.close(); } catch (e) { /* ignore */ }
      resolve(ip);
    };
    const timer = setTimeout(() => finish(null), timeoutMs || 2200);
    sock.on('message', (buf) => {
      if (buf.length < 20 || buf.readUInt16BE(0) !== 0x0101) return;
      let off = 20;
      while (off + 4 <= buf.length) {
        const type = buf.readUInt16BE(off);
        const len = buf.readUInt16BE(off + 2);
        const val = off + 4;
        if (val + len <= buf.length && (type === 0x0020 || type === 0x0001)) {
          const family = buf[val + 1];
          if (family === 0x01 && len >= 8) {
            let addr;
            if (type === 0x0020) {
              const x = buf.readUInt32BE(val + 4) ^ 0x2112A442;
              addr = [(x >>> 24) & 255, (x >>> 16) & 255, (x >>> 8) & 255, x & 255].join('.');
            } else {
              addr = [buf[val + 4], buf[val + 5], buf[val + 6], buf[val + 7]].join('.');
            }
            finish(addr);
            return;
          }
        }
        off = val + len + ((4 - (len % 4)) % 4);
      }
    });
    sock.on('error', () => finish(null));
    sock.send(msg, 0, msg.length, port, host, (err) => { if (err) finish(null); });
  });
}

let PUBLIC_IP = '';
async function discoverPublicIp() {
  const targets = [
    ['stun.l.google.com', 19302],
    ['stun1.l.google.com', 19302],
    ['stun.cloudflare.com', 3478]
  ];
  for (const t of targets) {
    const ip = await stunQuery(t[0], t[1], 2200);
    if (ip) return ip;
  }
  return '';
}

/* =========================================================
   4. 静态文件
   ========================================================= */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8'
};

function lanIPs() {
  const out = [];
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach((name) => {
    (nets[name] || []).forEach((n) => {
      if (n.family !== 'IPv4' || n.internal) return;
      if (/^169\.254\./.test(n.address)) return;
      out.push(n.address);
    });
  });
  return out;
}

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    /* 用户端 / 医生端可能部署在别的域名，接口要允许跨域访问 */
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400'
  });
  res.end(body);
}

function serveFile(req, res, file) {
  let stat;
  try { stat = fs.statSync(file); } catch (e) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404 页面不存在：' + req.url); return; }
  if (stat.isDirectory()) file = path.join(file, 'index.html');
  try { stat = fs.statSync(file); } catch (e) { res.writeHead(404); res.end('404'); return; }
  const ext = path.extname(file).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const headers = {
    'Content-Type': type,
    'Cache-Control': 'no-store, must-revalidate',
    'Access-Control-Allow-Origin': '*'
  };
  /* 简单的 Range 支持（3D 模型和视频需要） */
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      let start = m[1] ? Number(m[1]) : 0;
      let end = m[2] ? Number(m[2]) : stat.size - 1;
      if (isNaN(start) || isNaN(end) || start > end || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size });
        res.end();
        return;
      }
      res.writeHead(206, Object.assign(headers, {
        'Content-Range': 'bytes ' + start + '-' + end + '/' + stat.size,
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes'
      }));
      fs.createReadStream(file, { start, end }).pipe(res);
      return;
    }
  }
  headers['Content-Length'] = stat.size;
  headers['Accept-Ranges'] = 'bytes';
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(file).pipe(res);
}

function requestHandler(req, res) {
  let url;
  try { url = decodeURIComponent((req.url || '/').split('?')[0]); } catch (e) { url = '/'; }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400'
    });
    res.end();
    return;
  }
  if (url === '/api/health') {
    return json(res, 200, {
      ok: true, time: now(), orders: ORDERS.size, stats: stats(),
      doctors: doctors().length, rooms: ROOMS.size, ips: lanIPs(),
      httpPort: HTTP_PORT, httpsPort: HTTPS_PORT,
      publicIp: PUBLIC_IP, turn: iceConfig().hasTurn
    });
  }
  if (url === '/api/ice') {
    return json(res, 200, iceConfig());
  }
  if (url === '/api/orders') {
    return json(res, 200, { orders: [...ORDERS.values()].map((o) => publicOrder(o, 'doctor')), stats: stats() });
  }
  if (url === '/api/reset' && req.method === 'POST') {
    let removed = 0;
    [...ORDERS.keys()].forEach((room) => {
      const o = ORDERS.get(room);
      if (!o || o.status !== 'done') { ORDERS.delete(room); removed++; }
    });
    saveOrders();
    broadcastQueue();
    return json(res, 200, { ok: true, removed });
  }

  let root = PATIENT_DIR, rel = url;
  if (url === '/doctor') { res.writeHead(302, { Location: '/doctor/' }); res.end(); return; }
  if (url.startsWith('/doctor/')) { root = DOCTOR_DIR; rel = url.slice('/doctor'.length); }
  if (url === '/' || url === '') rel = '/index.html';
  if (rel === '/' || rel === '') rel = '/index.html';

  let file = path.normalize(path.join(root, rel));
  if (!file.startsWith(root)) { res.writeHead(403); res.end('403'); return; }
  serveFile(req, res, file);
}

/* =========================================================
   5. 启动
   ========================================================= */
function makeCert() {
  const ps1 = path.join(__dirname, 'make-cert.ps1');
  if (!fs.existsSync(ps1)) return false;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], { stdio: 'inherit', timeout: 60000 });
  } catch (e) {
    console.warn('[cert] 证书生成失败：' + e.message + '，将只开 HTTP。');
    return false;
  }
  return fs.existsSync(CERT_PFX) && fs.existsSync(CERT_PEM);
}

/* 证书里是否已经包含本机当前的每个 IPv4 */
function certCoversIps(certPem) {
  try {
    const san = new crypto.X509Certificate(certPem).subjectAltName || '';
    return lanIPs().every((ip) => san.includes('IP Address:' + ip));
  } catch (e) { return false; }
}

function ensureCert() {
  if (!fs.existsSync(CERT_PFX) || !fs.existsSync(CERT_PEM)) {
    console.log('[cert] 首次启动，正在生成本地 HTTPS 证书（手机摄像头需要）…');
    return makeCert();
  }
  /* 换 Wi-Fi / 开机后 IP 变了：自动重新生成，省得手机提示证书错误 */
  const pem = fs.readFileSync(CERT_PEM, 'utf8');
  if (!certCoversIps(pem)) {
    console.log('[cert] 本机 IP 有变化，正在重新生成证书…');
    return makeCert();
  }
  return true;
}

function start() {
  const httpServer = http.createServer(requestHandler);
  httpServer.on('upgrade', (req, socket) => upgrade(req, socket));
  httpServer.on('clientError', (err, socket) => { try { socket.destroy(); } catch (e) { /* ignore */ } });
  httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
    console.log('');
    console.log('  胃安 · 在线问诊服务已启动（HTTP）');
    console.log('  ------------------------------------------------');
    console.log('  患者端   http://127.0.0.1:' + HTTP_PORT + '/');
    console.log('  医生端   http://127.0.0.1:' + HTTP_PORT + '/doctor/');
    lanIPs().forEach((ip) => {
      console.log('  局域网   http://' + ip + ':' + HTTP_PORT + '/  (医生端加 /doctor/)');
    });
    console.log('');
  });

  /* 探测公网映射地址：用来判断能不能靠端口转发做跨网络 */
  discoverPublicIp().then((ip) => {
    if (!ip) return;
    PUBLIC_IP = ip;
    console.log('  公网映射 ' + ip + '（本机在公网侧看到的地址）');
    if (!iceConfig().hasTurn) {
      console.log('  想跨网络（手机用 4G / 别的 Wi-Fi）：把路由器 TCP ' + HTTP_PORT + '、' + HTTPS_PORT +
        ' 端口转发到本机，手机用 https://' + ip + ':' + HTTPS_PORT + '/');
      console.log('  转发后仍打不开，说明宽带是运营商 NAT，需要公网服务器 + TURN，见 README_跨网络.md');
    } else {
      console.log('  已配置 TURN，跨网络 / 对称 NAT 会走中继：https://' + ip + ':' + HTTPS_PORT + '/');
    }
    console.log('');
  });

  if (!ensureCert()) {
    console.log('  提示：没有证书，只能走 http。手机 / 平板要开摄像头必须用 https。');
    console.log('  先运行 server\\make-cert.ps1 再启动即可。');
    console.log('');
    return;
  }

  let pfx, certPem;
  try {
    pfx = fs.readFileSync(CERT_PFX);
    certPem = fs.readFileSync(CERT_PEM).toString('utf8');
  } catch (e) {
    console.warn('[cert] 读取失败：' + e.message);
    return;
  }

  const httpsServer = https.createServer({ pfx, passphrase: CERT_PASS }, requestHandler);
  httpsServer.on('upgrade', (req, socket) => upgrade(req, socket));
  httpsServer.on('tlsClientError', () => { /* 手机第一次拒绝证书时会走到这里，属正常 */ });
  httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
    console.log('  安全地址（手机 / 平板请用这个，摄像头才允许）');
    lanIPs().forEach((ip) => {
      console.log('  https://' + ip + ':' + HTTPS_PORT + '/   → 医生端 https://' + ip + ':' + HTTPS_PORT + '/doctor/');
    });
    console.log('  第一次打开会提示“证书不受信任”，点“高级 → 继续访问”即可。');
    try {
      const san = new crypto.X509Certificate(certPem).subjectAltName || '';
      const missing = lanIPs().filter((ip) => !san.includes('IP Address:' + ip));
      if (missing.length) {
        console.log('  ⚠ 当前 IP（' + missing.join(', ') + '）不在证书里，手机会提示证书错误；');
        console.log('    运行「重新生成证书.bat」后再启动即可。');
      }
    } catch (e) { /* ignore */ }
    console.log('  ------------------------------------------------');
    console.log('  订单落盘：server/data/orders.json');
    console.log('  按 Ctrl+C 停止服务');
    console.log('');
    if (!certPem.includes('BEGIN CERTIFICATE')) console.log('  （证书文件格式异常，https 可能不可用）');
  });

  /* 运行中换了 Wi-Fi / 重连热点，IP 会变：自动重签证书并热更新，不用重启 */
  let lastCertTry = Date.now();
  setInterval(() => {
    let pem;
    try { pem = fs.readFileSync(CERT_PEM, 'utf8'); } catch (e) { return; }
    if (certCoversIps(pem)) return;
    if (Date.now() - lastCertTry < 60000) return;
    lastCertTry = Date.now();
    if (!makeCert()) return;
    try {
      httpsServer.setSecureContext({ pfx: fs.readFileSync(CERT_PFX), passphrase: CERT_PASS });
      console.log('\n[cert] 检测到本机 IP 变化，证书已自动更新。手机请改用：');
      lanIPs().forEach((ip) => {
        console.log('  https://' + ip + ':' + HTTPS_PORT + '/   （医生端加 doctor/）');
      });
      console.log('');
    } catch (e) {
      console.warn('[cert] 热更新失败：' + e.message);
    }
  }, 20000).unref();
}

loadOrders();
start();
