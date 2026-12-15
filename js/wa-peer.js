/* =========================================================
   胃安 · 纯静态直连（MQTT-over-WebSocket 公共信令）
   ---------------------------------------------------------
   用于 GitHub Pages 这种只能放静态文件的空间：
     · 医生端页面自己充当「候诊台」：订单、接诊、房间都存在
       医生端浏览器里（localStorage 可恢复）；
     · 患者端通过公共 MQTT 服务器连接到医生端的固定 topic；
     · 视频画面仍由 wa-live.js 的 WebRTC Call 点对点传输。
   不需要第三个「问诊服务」包，和旧版一样直接部署两个网站就能用。

   只要 clinic.js 里 base 留空且 mode 是 peer，就自动启用本文件。
   如果之后想用最终部署里的 Python/Node 问诊服务，把 base 填成服务
   地址（或 mode 改成 server）即可切回 WebSocket 模式。
   ========================================================= */
(function (global) {
  'use strict';

  var LIVE = global.WA_LIVE;
  if (!LIVE) return;

  var conf = global.WA_CLINIC || {};
  var q = null;
  try { q = new URLSearchParams(global.location.search); } catch (e) { q = null; }

  /* 有 base 或 ?api= 就继续用原来的 WebSocket 问诊服务 */
  if (conf.mode && conf.mode !== 'peer') return;
  if (conf.base) return;
  if (q && q.get('api')) return;
  if (typeof global.Peer !== 'function') {
    if (global.console) console.warn('[wa-peer] mqtt.min.js / wa-mqtt-peer.js 未加载');
    return;
  }

  var DESK_ID = conf.deskId || 'wsv-desk-weian-2026';
  var DOCTOR_STORE = 'wa.peer.desk.v1.' + DESK_ID;
  var PATIENT_STORE = 'wa.peer.patient.v1.' + DESK_ID;
  var ACTIVE = { waiting: 1, accepted: 1, live: 1 };
  var TTL = 12 * 3600 * 1000;

  function now() { return Date.now(); }
  function clone(o) { try { return JSON.parse(JSON.stringify(o)); } catch (e) { return o; } }
  function isActive(s) { return !!ACTIVE[s]; }
  function genRoom() { return String(Math.floor(100000 + Math.random() * 900000)); }
  function genToken() { return Math.random().toString(36).slice(2, 10) + now().toString(36); }
  function sget(k) { try { var v = global.localStorage.getItem(k); return v ? JSON.parse(v) : null; } catch (e) { return null; } }
  function sset(k, v) { try { global.localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } }
  function sdel(k) { try { global.localStorage.removeItem(k); } catch (e) { /* ignore */ } }

  function PeerLink(opts) {
    opts = opts || {};
    this.role = opts.role === 'doctor' ? 'doctor' : 'patient';
    this.name = opts.name || '';
    this.onMessage = opts.onMessage || function () { };
    this.onState = opts.onState || function () { };

    this.room = '';
    this.token = '';
    this.ready = false;
    this.closed = false;
    this.clientId = '';
    this.peer = null;
    this.conn = null;              // 患者端到候诊台的 DataConnection
    this.deskReady = false;
    this.deskConnecting = false;
    this.deskRetryTimer = null;
    this.peerRetryTimer = null;
    this.lastState = '';
    this.wantEnter = false;
    this.order = null;             // 患者端本机保存的完整订单
    this.bookedLocally = false;
    this.outbox = [];

    this.patients = [];            // 医生端：所有患者连接
    this.orders = {};              // 医生端：room -> order
    this.rooms = {};               // 医生端：room -> { patient: conn, doctor: bool }
    this.doctorRoom = '';          // 医生端当前所在诊室

    if (this.role === 'doctor') this._loadOrders();
    else this._loadPatientOrder();

    this.connect();
  }

  PeerLink.prototype._setState = function (st) {
    if (this.lastState === st) return;
    this.lastState = st;
    try { this.onState(st); } catch (e) { /* ignore */ }
  };
  PeerLink.prototype._emit = function (msg) {
    try { this.onMessage(msg); } catch (e) { if (global.console) console.warn('[wa-peer]', e); }
  };

  /* ================= 患者端 ================= */

  PeerLink.prototype._loadPatientOrder = function () {
    var o = sget(PATIENT_STORE);
    if (!o || !o.room) return;
    if (o.updatedAt && now() - o.updatedAt > TTL) { sdel(PATIENT_STORE); return; }
    this.order = o;
    this.room = String(o.room || '');
    this.token = String(o.token || '');
  };

  PeerLink.prototype._savePatientOrder = function () {
    if (!this.order) { sdel(PATIENT_STORE); return; }
    this.order.updatedAt = now();
    sset(PATIENT_STORE, this.order);
  };

  PeerLink.prototype._connectPatient = function () {
    var self = this;
    if (this.peer && !this.peer.destroyed) {
      try {
        if (this.peer.disconnected) this.peer.reconnect();
        if (this.peer.open) this._ensureDesk();
      } catch (e) { /* ignore */ }
      return;
    }
    this._setState('connecting');
    try {
      this.peer = new global.Peer(undefined, { debug: 0 });
    } catch (e) {
      this._retryPeer();
      return;
    }
    this.peer.on('open', function () {
      if (self.closed) return;
      self.ready = true;
      self._setState('open');
      self._ensureDesk();
    });
    this.peer.on('error', function (err) { self._onPeerError(err); });
    this.peer.on('disconnected', function () {
      self.ready = false;
      self._setState('connecting');
    });
    this.peer.on('close', function () {
      if (!self.closed) {
        self.ready = false;
        self._setState('offline');
        self._retryPeer();
      }
    });
  };

  PeerLink.prototype._onPeerError = function (err) {
    var self = this;
    var type = err && err.type;
    if (type === 'peer-unavailable') {
      /* 医生端还没开，或者刚断线：继续重试，患者端仍是“在线”，可以先下单 */
      if (this.role === 'patient') {
        this._dropDesk();
        this._emit({ t: 'presence', doctors: 0 });
        this._scheduleDesk();
        return;
      }
      this._setState('connecting');
      this._retryPeer();
      return;
    }
    if (type === 'unavailable-id' && this.role === 'doctor') {
      /* 同一时间只能开一个医生端候诊台 */
      this._setState('offline');
      this._retryPeer();
      return;
    }
    this._setState('offline');
    this._retryPeer();
  };

  PeerLink.prototype._retryPeer = function () {
    var self = this;
    if (self.closed || self.peerRetryTimer) return;
    self.peerRetryTimer = global.setTimeout(function () {
      self.peerRetryTimer = null;
      if (self.closed) return;
      if (self.peer && !self.peer.destroyed) {
        if (self.peer.disconnected) {
          try { self.peer.reconnect(); } catch (e) { /* ignore */ }
        } else if (!self.peer.open) {
          try { self.peer.destroy(); } catch (e) { /* ignore */ }
          self.peer = null;
          self.connect();
        }
      } else {
        self.peer = null;
        self.connect();
      }
    }, 2500);
  };

  PeerLink.prototype._scheduleDesk = function () {
    var self = this;
    if (self.deskRetryTimer) return;
    self.deskRetryTimer = global.setTimeout(function () {
      self.deskRetryTimer = null;
      if (!self.closed) self._ensureDesk();
    }, 3000);
  };

  PeerLink.prototype._ensureDesk = function () {
    var self = this;
    if (this.closed || this.role !== 'patient') return;
    if (!this.peer || !this.peer.open || !this.ready) { return; }
    if (this.conn && (this.deskReady || this.deskConnecting)) return;
    this.deskConnecting = true;
    var c;
    try {
      c = this.peer.connect(DESK_ID, { reliable: true });
    } catch (e) {
      this.deskConnecting = false;
      this._scheduleDesk();
      return;
    }
    this.conn = c;
    c.on('open', function () {
      if (self.conn !== c) return;
      self.deskConnecting = false;
      self.deskReady = true;
      self._onDeskOpen();
    });
    c.on('data', function (m) { self._onDeskData(m); });
    c.on('close', function () {
      if (self.conn === c) {
        self.conn = null;
        self.deskReady = false;
        self.deskConnecting = false;
      }
      self._onDeskClose();
    });
    c.on('error', function () { /* peer 的 peer-unavailable 会处理 */ });
  };

  PeerLink.prototype._dropDesk = function () {
    if (this.conn) {
      try { this.conn.close(); } catch (e) { /* ignore */ }
    }
    this.conn = null;
    this.deskReady = false;
    this.deskConnecting = false;
  };

  PeerLink.prototype._sendRaw = function (msg) {
    if (!this.conn || !this.deskReady || !this.conn.open) return false;
    try { this.conn.send(msg); return true; } catch (e) { return false; }
  };

  PeerLink.prototype._onDeskOpen = function () {
    var self = this;
    this._sendRaw({ t: 'hello', role: 'patient', room: this.room || '', token: this.token || '' });
    if (this.order && this.order.status === 'waiting') {
      this._sendRaw({ t: 'book', order: this.order });
    }
    if (this.wantEnter && this.order && isActive(this.order.status) && this.room) {
      this._sendRaw({ t: 'enter', room: this.room, token: this.token });
    }
    var list = this.outbox.slice();
    this.outbox = [];
    list.forEach(function (m) { self._sendRaw(m); });
    this._emit({ t: 'presence', doctors: 1 });
  };

  PeerLink.prototype._onDeskClose = function () {
    if (this.closed) return;
    this._emit({ t: 'presence', doctors: 0 });
    this._emit({ t: 'peer', event: 'left', role: 'doctor' });
    this._scheduleDesk();
  };

  PeerLink.prototype._takeOrder = function (o) {
    if (!o || !o.room) return;
    this.order = o;
    this.room = String(o.room || this.room || '');
    if (o.token) this.token = String(o.token);
    this._savePatientOrder();
  };

  PeerLink.prototype._onDeskData = function (m) {
    if (typeof m === 'string') { try { m = JSON.parse(m); } catch (e) { return; } }
    if (!m) return;
    if (m.t === 'resumed' || m.t === 'order' || m.t === 'booked') {
      if (m.order) this._takeOrder(m.order);
    }
    if (m.t === 'booked' && this.bookedLocally && m.order && this.order && m.order.room === this.order.room) {
      /* 患者在离线时已经先看到本机订单；医生端补回了同一条，不再弹一次“支付成功” */
      this.bookedLocally = false;
      this._emit({ t: 'order', order: m.order });
      return;
    }
    if (m.t === 'booked') this.bookedLocally = false;
    if (m.t === 'hello-ok') this.clientId = m.clientId || '';
    this._emit(m);
  };

  PeerLink.prototype._bookLocal = function (msg) {
    var payload = (msg && msg.order) ? msg.order : {};
    var o;
    if (this.order && isActive(this.order.status)) {
      o = this.order;
    } else {
      var room = String(payload.room || '').replace(/\D/g, '');
      if (room.length !== 6) room = genRoom();
      var token = payload.token || genToken();
      o = clone(payload);
      o.id = o.id || ('live-' + room);
      o.room = room;
      o.token = token;
      o.status = 'waiting';
      o.paid = true;
      o.price = Number(o.price || 0);
      o.createdAt = o.createdAt || now();
      o.updatedAt = now();
      o.patientOnline = true;
      o.doctorOnline = false;
      o.acceptedBy = '';
      o.refunded = false;
      this.order = o;
      this._savePatientOrder();
    }
    this.room = String(o.room || '');
    this.token = String(o.token || '');
    this.wantEnter = true;

    if (this.deskReady && this._sendRaw({ t: 'book', order: o })) {
      /* 候诊台在线：等服务端（医生端）回 booked */
    } else {
      /* 医生端暂时没开：本机先建诊室，医生端上线后自动补发 */
      this.bookedLocally = true;
      this._emit({ t: 'booked', order: o });
      this._scheduleDesk();
    }
    return true;
  };

  PeerLink.prototype.send = function (obj) {
    if (!obj || this.closed) return false;
    if (this.role === 'doctor') { this._doctorSend(obj); return true; }
    switch (obj.t) {
      case 'book':
        return this._bookLocal(obj);
      case 'enter': {
        this.room = String(obj.room || this.room || '');
        this.wantEnter = true;
        if (this.deskReady) return this._sendRaw(obj);
        return false;
      }
      case 'cancel': {
        this.wantEnter = false;
        if (this.order) { this.order.status = 'cancelled'; this.order.refunded = true; this.order.endedAt = now(); this._savePatientOrder(); }
        if (this.deskReady) return this._sendRaw(obj);
        this.outbox.push(obj);
        this._scheduleDesk();
        return false;
      }
      case 'resume': {
        if (this.deskReady) return this._sendRaw(obj);
        this.outbox.push(obj);
        this._scheduleDesk();
        return false;
      }
      case 'signal':
      case 'live':
      case 'leave':
        if (this.deskReady) return this._sendRaw(obj);
        return false;
      default:
        return this.deskReady ? this._sendRaw(obj) : false;
    }
  };

  PeerLink.prototype.remember = function (room, token) {
    if (room) this.room = String(room);
    if (token) this.token = String(token);
  };

  PeerLink.prototype.enter = function (room, extra) {
    this.room = String(room || this.room || '');
    this.wantEnter = true;
    var msg = { t: 'enter', room: this.room, token: this.token };
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) msg[k] = extra[k];
      }
    }
    if (this.deskReady) this._sendRaw(msg);
  };

  PeerLink.prototype.signal = function (room, data) {
    this.send({ t: 'signal', room: String(room || this.room), data: data });
  };

  PeerLink.prototype.hello = function () {
    if (this.role === 'patient' && this.deskReady) {
      this._sendRaw({ t: 'hello', role: 'patient', room: this.room || '', token: this.token || '' });
    }
  };

  PeerLink.prototype.close = function () {
    this.closed = true;
    if (this.deskRetryTimer) global.clearTimeout(this.deskRetryTimer);
    if (this.peerRetryTimer) global.clearTimeout(this.peerRetryTimer);
    this.deskRetryTimer = null;
    this.peerRetryTimer = null;
    this._dropDesk();
    try { if (this.peer) this.peer.destroy(); } catch (e) { /* ignore */ }
    this.peer = null;
  };

  /* ================= 医生端（候诊台） ================= */

  PeerLink.prototype._loadOrders = function () {
    var data = sget(DOCTOR_STORE);
    if (!Array.isArray(data)) return;
    var self = this;
    data.forEach(function (o) {
      if (!o || !o.room) return;
      if (o.updatedAt && now() - o.updatedAt > TTL && !isActive(o.status)) return;
      o.patientOnline = false;
      o.doctorOnline = false;
      self.orders[String(o.room)] = o;
    });
  };

  PeerLink.prototype._persistOrders = function () {
    var list = [];
    for (var k in this.orders) {
      if (Object.prototype.hasOwnProperty.call(this.orders, k)) list.push(this.orders[k]);
    }
    sset(DOCTOR_STORE, list);
  };

  PeerLink.prototype._stats = function () {
    var dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    var start = dayStart.getTime();
    var doneToday = 0, paidToday = 0, waiting = 0, total = 0;
    for (var k in this.orders) {
      if (!Object.prototype.hasOwnProperty.call(this.orders, k)) continue;
      var o = this.orders[k];
      total++;
      if (o.status === 'done' && Number(o.endedAt || 0) >= start) {
        doneToday++;
        paidToday += Number(o.price || 0);
      }
      if (o.status === 'waiting') waiting++;
    }
    return { doneToday: doneToday, paidToday: paidToday, waiting: waiting, total: total };
  };

  PeerLink.prototype._publicOrder = function (o, role, token) {
    var copy = clone(o);
    delete copy.token;
    copy.mine = !!(role === 'patient' && token && token === o.token);
    if (copy.mine) copy.token = o.token;
    return copy;
  };

  PeerLink.prototype._emitQueue = function () {
    var list = [];
    for (var k in this.orders) {
      if (!Object.prototype.hasOwnProperty.call(this.orders, k)) continue;
      var o = this.orders[k];
      if (isActive(o.status)) list.push(this._publicOrder(o));
    }
    list.sort(function (a, b) { return Number(b.createdAt || 0) - Number(a.createdAt || 0); });
    this._emit({ t: 'queue', orders: list, stats: this._stats(), at: now() });
  };

  PeerLink.prototype._connectDoctor = function () {
    var self = this;
    if (this.peer && !this.peer.destroyed) {
      try {
        if (this.peer.disconnected) this.peer.reconnect();
        if (this.peer.open) {
          this.ready = true;
          this._setState('open');
          this._ensureDeskListeners();
        }
      } catch (e) { /* ignore */ }
      return;
    }
    this._setState('connecting');
    this._deskListeners = false;
    try {
      this.peer = new global.Peer(DESK_ID, { debug: 0 });
    } catch (e) {
      this._retryPeer();
      return;
    }
    this._ensureDeskListeners();
    this.peer.on('open', function () {
      if (self.closed) return;
      self.ready = true;
      self._setState('open');
      self._emitQueue();
    });
    this.peer.on('error', function (err) { self._onPeerError(err); });
    this.peer.on('disconnected', function () {
      self.ready = false;
      self._setState('connecting');
    });
    this.peer.on('close', function () {
      if (!self.closed) {
        self.ready = false;
        self._setState('offline');
        self._retryPeer();
      }
    });
  };

  PeerLink.prototype._ensureDeskListeners = function () {
    var self = this;
    if (!this.peer || this._deskListeners) return;
    this._deskListeners = true;
    this.peer.on('connection', function (conn) { self._onPatientConn(conn); });
  };

  PeerLink.prototype._onPatientConn = function (conn) {
    var self = this;
    conn.room = '';
    conn.name = '';
    this.patients.push(conn);
    if (global.console) console.log('[wa-peer] 患者连接', conn.peer);
    conn.on('data', function (m) { self._onPatientMessage(conn, m); });
    conn.on('close', function () {
      self._leaveConn(conn);
      var i = self.patients.indexOf(conn);
      if (i >= 0) self.patients.splice(i, 1);
    });
    conn.on('error', function () { /* ignore */ });
  };

  PeerLink.prototype._toConn = function (conn, msg) {
    if (!conn || !conn.open) return false;
    try { conn.send(msg); return true; } catch (e) { return false; }
  };
  PeerLink.prototype._toPatient = function (room, msg) {
    var r = this.rooms[room];
    if (!r || !r.patient) return false;
    return this._toConn(r.patient, msg);
  };
  PeerLink.prototype._newRoom = function () {
    for (var i = 0; i < 200; i++) {
      var code = genRoom();
      if (!this.orders[code]) return code;
    }
    return genRoom();
  };

  PeerLink.prototype._joinPatient = function (conn, room) {
    if (!conn || !room) return;
    if (conn.room && conn.room !== room) this._leaveConn(conn);
    var r = this.rooms[room];
    if (!r) { r = this.rooms[room] = {}; }
    var already = conn.room === room && r.patient === conn;
    conn.room = room;
    r.patient = conn;
    if (this.doctorRoom === room && !already) {
      this._emit({ t: 'peer', event: 'join', role: 'patient', name: conn.name || '' });
    }
    this._toConn(conn, { t: 'room', room: room, peers: this.doctorRoom === room ? ['doctor'] : [] });
  };

  PeerLink.prototype._joinDoctor = function (room) {
    if (this.doctorRoom && this.doctorRoom !== room) this._leaveDoctorRoom();
    var r = this.rooms[room];
    if (!r) { r = this.rooms[room] = {}; }
    var already = this.doctorRoom === room;
    this.doctorRoom = room;
    r.doctor = true;
    if (!already && r.patient) {
      this._toConn(r.patient, { t: 'peer', event: 'join', role: 'doctor' });
    }
    if (!already) {
      this._emit({ t: 'room', room: room, peers: r.patient ? ['patient'] : [] });
    }
  };

  PeerLink.prototype._leaveDoctorRoom = function () {
    var room = this.doctorRoom;
    if (!room) return;
    this.doctorRoom = '';
    var r = this.rooms[room];
    if (r) {
      r.doctor = false;
      if (r.patient) this._toConn(r.patient, { t: 'peer', event: 'left', role: 'doctor' });
    }
  };

  PeerLink.prototype._leaveConn = function (conn) {
    var room = conn.room;
    if (!room) return;
    var r = this.rooms[room];
    if (r && r.patient === conn) {
      delete r.patient;
      if (this.doctorRoom === room) {
        this._emit({ t: 'peer', event: 'left', role: 'patient' });
      }
    }
    conn.room = '';
  };

  PeerLink.prototype._onPatientMessage = function (conn, m) {
    if (typeof m === 'string') { try { m = JSON.parse(m); } catch (e) { return; } }
    if (!m) return;
    var self = this;
    switch (m.t) {
      case 'hello': {
        conn.name = String(m.name || '').slice(0, 24);
        this._toConn(conn, { t: 'hello-ok', clientId: conn.peer || ('p' + now()), role: 'patient', serverTime: now() });
        this._toConn(conn, { t: 'presence', doctors: 1 });
        var helloRoom = String(m.room || '');
        var helloToken = String(m.token || '');
        if (helloRoom && helloToken) {
          var ho = this.orders[helloRoom];
          if (ho && ho.token === helloToken) {
            ho.patientOnline = true;
            ho.updatedAt = now();
            this._persistOrders();
            this._toConn(conn, { t: 'resumed', order: this._publicOrder(ho, 'patient', ho.token) });
            if (ho.status === 'accepted' || ho.status === 'live') this._joinPatient(conn, helloRoom);
            this._toConn(conn, { t: 'order', order: this._publicOrder(ho, 'patient', ho.token) });
            this._emitQueue();
          }
        }
        return;
      }
      case 'book': {
        var payload = m.order || {};
        var room = String(payload.room || '').replace(/\D/g, '');
        var token = String(payload.token || '');
        var o = room && this.orders[room] ? this.orders[room] : null;
        if (o && token && o.token !== token) { o = null; room = ''; }
        if (!o) {
          if (room.length !== 6) room = this._newRoom();
          if (!token) token = genToken();
          o = clone(payload);
          o.id = o.id || ('live-' + room);
          o.room = room;
          o.token = token;
          o.status = 'waiting';
          o.paid = true;
          o.price = Number(o.price || 0);
          o.createdAt = o.createdAt || now();
          o.updatedAt = now();
          o.patientOnline = true;
          o.doctorOnline = false;
          o.acceptedBy = '';
          o.refunded = false;
          this.orders[room] = o;
        }
        o.patientOnline = true;
        o.updatedAt = now();
        this._persistOrders();
        this._toConn(conn, { t: 'booked', order: this._publicOrder(o, 'patient', o.token) });
        this._joinPatient(conn, room);
        this._emitQueue();
        return;
      }
      case 'enter': {
        var eroom = String(m.room || '');
        if (!eroom) return;
        var eo = this.orders[eroom];
        if (eo && m.token && m.token !== eo.token) {
          this._toConn(conn, { t: 'error', code: 'token', room: eroom });
          return;
        }
        this._joinPatient(conn, eroom);
        if (eo) {
          eo.patientOnline = true;
          eo.updatedAt = now();
          this._persistOrders();
          this._toConn(conn, { t: 'order', order: this._publicOrder(eo, 'patient', eo.token) });
          if (m.rejoin) {
            var cp = (eo.case && eo.case.patient) || eo.patient || {};
            this._emit({ t: 'patient-back', room: eroom, name: cp.name || '患者', status: eo.status });
          }
          this._emitQueue();
        }
        return;
      }
      case 'resume': {
        var rroom = String(m.room || '');
        var ro = this.orders[rroom];
        /* byCode 是页面上的「输入诊室号重进」：号码正确且面诊仍进行中时可重进 */
        var rOk = !!ro && (String(m.token || '') === ro.token || (m.byCode && isActive(ro.status)));
        if (!rOk) {
          this._toConn(conn, { t: 'resume-fail', room: rroom, reason: ro ? 'token' : 'not-found' });
          return;
        }
        ro.patientOnline = true;
        ro.updatedAt = now();
        this._persistOrders();
        this._joinPatient(conn, rroom);
        this._toConn(conn, { t: 'resumed', order: this._publicOrder(ro, 'patient', ro.token) });
        this._emitQueue();
        return;
      }
      case 'signal': {
        if (!this.doctorRoom || conn.room !== this.doctorRoom) return;
        this._emit({ t: 'signal', from: 'patient', data: m.data });
        return;
      }
      case 'cancel': {
        var croom = String(m.room || '');
        var co = this.orders[croom];
        if (!co) return;
        if (m.token && m.token !== co.token) return;
        if (co.status === 'done') return;
        if (co.status !== 'waiting') return; /* 医生接诊后，只能由医生结束 */
        co.status = 'cancelled';
        co.refunded = true;
        co.endedAt = now();
        co.patientOnline = false;
        co.updatedAt = now();
        this._persistOrders();
        this._toConn(conn, { t: 'order', order: this._publicOrder(co, 'patient', co.token) });
        this._emit({ t: 'order', order: this._publicOrder(co) });
        this._emitQueue();
        return;
      }
      case 'live': {
        var lroom = String(m.room || conn.room || '');
        var lo = this.orders[lroom];
        if (lo && lo.status !== 'done') {
          lo.status = 'live';
          lo.updatedAt = now();
          this._persistOrders();
          this._toPatient(lroom, { t: 'order', order: this._publicOrder(lo, 'patient', lo.token) });
          this._emitQueue();
        }
        return;
      }
      case 'leave': {
        if (conn.room && this.doctorRoom === conn.room) {
          this._emit({ t: 'peer', event: 'left', role: 'patient' });
        }
        return;
      }
      case 'ping': {
        this._toConn(conn, { t: 'pong', at: now() });
        return;
      }
      default: return;
    }
  };

  PeerLink.prototype._doctorAccept = function (room, name) {
    var o = this.orders[room];
    if (!o) { this._emit({ t: 'error', code: 'not-found', room: room }); return; }
    if (o.status === 'done' || o.status === 'cancelled') {
      this._emit({ t: 'error', code: 'closed', room: room });
      return;
    }
    o.status = 'accepted';
    o.acceptedBy = name || this.name || '值班医生';
    o.acceptedAt = o.acceptedAt || now();
    o.updatedAt = now();
    this._persistOrders();
    this._joinDoctor(room);
    this._emit({ t: 'accepted', order: this._publicOrder(o) });
    this._toPatient(room, { t: 'order', order: this._publicOrder(o, 'patient', o.token) });
    this._emitQueue();
  };

  PeerLink.prototype._doctorEnter = function (room) {
    this._joinDoctor(room);
    var o = this.orders[room];
    if (o) this._emit({ t: 'order', order: this._publicOrder(o) });
  };

  PeerLink.prototype._doctorSend = function (msg) {
    if (!msg) return;
    var room = String(msg.room || this.doctorRoom || '');
    switch (msg.t) {
      case 'accept':
        this._doctorAccept(room, msg.name || this.name);
        return;
      case 'enter':
        this._doctorEnter(room);
        return;
      case 'signal': {
        var so = this.orders[room];
        this._toPatient(room, { t: 'signal', from: 'doctor', data: msg.data });
        if (!so) {
          var r = this.rooms[room];
          if (r && r.patient) this._toConn(r.patient, { t: 'signal', from: 'doctor', data: msg.data });
        }
        return;
      }
      case 'live': {
        var lo = this.orders[room];
        if (lo && lo.status !== 'done') {
          lo.status = 'live';
          lo.updatedAt = now();
          this._persistOrders();
          this._toPatient(room, { t: 'order', order: this._publicOrder(lo, 'patient', lo.token) });
          this._emitQueue();
        }
        return;
      }
      case 'end': {
        var eo = this.orders[room];
        if (eo && eo.status !== 'cancelled') {
          eo.status = 'done';
          eo.endedAt = now();
          eo.endedBy = 'doctor';
          eo.patientOnline = false;
          eo.updatedAt = now();
          this._persistOrders();
          this._toPatient(room, { t: 'order', order: this._publicOrder(eo, 'patient', eo.token) });
          this._emit({ t: 'order', order: this._publicOrder(eo) });
          this._emitQueue();
        }
        return;
      }
      case 'leave': {
        this._leaveDoctorRoom();
        return;
      }
      default:
        return;
    }
  };

  PeerLink.prototype.resetOrders = function () {
    var removed = 0;
    for (var k in this.orders) {
      if (!Object.prototype.hasOwnProperty.call(this.orders, k)) continue;
      if (this.orders[k].status !== 'done') {
        delete this.orders[k];
        removed++;
      }
    }
    this._persistOrders();
    this._emitQueue();
    return removed;
  };

  PeerLink.prototype.connect = function () {
    if (this.closed) return;
    if (this.role === 'doctor') this._connectDoctor();
    else this._connectPatient();
  };

  /* 覆盖 WebSocket 版本：consult.js / doctor.js 里的 LIVE.Link 会拿到这个类 */
  global.WA_PEER_MODE = true;
  LIVE.Link = PeerLink;
  LIVE.peerMode = true;
  if (LIVE.apiUrl) {
    /* 静态模式下不访问 /api/*，避免 GitHub Pages 上出现 404 */
    var oldApiUrl = LIVE.apiUrl;
    LIVE.apiUrl = function (path) {
      if (global.WA_PEER_MODE) return path; /* 调用方大多有 catch，不会影响页面 */
      return oldApiUrl(path);
    };
  }
})(window);
