/* =========================================================
   胃安 · 纯静态问诊的 MQTT 信令（PeerJS 兼容接口）
   ---------------------------------------------------------
   为什么不用 PeerJS 公共云：
     · 有些网络会拦 wss://0.peerjs.com，页面一直“连接中”；
     · 这里改用公共 MQTT-over-WebSocket 服务器（默认 broker.emqx.io）
       做“候诊台 / 患者”之间的消息通道，视频仍然是浏览器原生
       WebRTC 点对点。
     · 只对外暴露 PeerJS 的那一小部分接口（new Peer / connect /
       on / send），wa-peer.js 里的订单、候诊、接诊、信令逻辑不用改。
   ========================================================= */
(function (global) {
  'use strict';

  if (!global.mqtt || typeof global.mqtt.connect !== 'function') {
    if (global.console) console.warn('[wa-mqtt] mqtt.min.js 未加载，静态问诊无法连接');
    return;
  }

  var conf = global.WA_CLINIC || {};
  var BROKER = conf.broker || 'wss://broker.emqx.io:8084/mqtt';
  var DESK_ID = conf.deskId || 'wsv-desk-weian-2026';
  var ROOT = 'weisafety/v1/' + DESK_ID;
  var DESK_TOPIC = ROOT + '/desk';
  var QOS = 1;
  var OPEN_TIMEOUT = 5000;

  function patientTopic(id) { return ROOT + '/p/' + id; }
  function rid() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); }
  function env(from, to, kind, data) {
    var m = { __weisafety: 1, from: from, to: to || '', kind: kind };
    if (data !== undefined) m.data = data;
    try { return JSON.stringify(m); } catch (e) { return JSON.stringify({ __weisafety: 1, from: from, to: to || '', kind: kind }); }
  }

  function Emitter() { this._ev = {}; }
  Emitter.prototype.on = function (type, fn) {
    if (typeof fn !== 'function') return this;
    (this._ev[type] = this._ev[type] || []).push(fn);
    return this;
  };
  Emitter.prototype._emit = function (type, data) {
    var list = (this._ev[type] || []).slice();
    for (var i = 0; i < list.length; i++) {
      try { list[i](data); } catch (e) { if (global.console) console.warn('[wa-mqtt]', e); }
    }
  };

  /* ---------------- DataConnection（兼容 PeerJS 的极简实现） ---------------- */
  function DataConn(peer, remoteId, openNow) {
    Emitter.call(this);
    this._peer = peer;
    this.peer = String(remoteId);
    this.open = !!openNow;
    this._closed = false;
    this._timer = null;
  }
  DataConn.prototype = Object.create(Emitter.prototype);
  DataConn.prototype.constructor = DataConn;

  DataConn.prototype._startOpenTimer = function () {
    var self = this;
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(function () {
      self._timer = null;
      if (self.open || self._closed) return;
      self._peer._emit('error', { type: 'peer-unavailable', message: 'doctor desk is offline' });
      self._remoteClose();
    }, OPEN_TIMEOUT);
  };
  DataConn.prototype._ack = function () {
    if (this._closed) return;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    if (!this.open) {
      this.open = true;
      this._emit('open');
    }
  };
  DataConn.prototype._deliver = function (data) {
    if (!this._closed) this._emit('data', data);
  };
  DataConn.prototype._remoteClose = function () {
    if (this._closed) return;
    this._closed = true;
    this.open = false;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    var p = this._peer;
    if (p && p._conns && p._conns[this.peer] === this) delete p._conns[this.peer];
    this._emit('close');
  };
  DataConn.prototype.send = function (msg) {
    if (this._closed || !this.open) return false;
    return this._peer._sendTo(this.peer, 'data', msg);
  };
  DataConn.prototype.close = function () {
    if (this._closed) return;
    this._closed = true;
    this.open = false;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    this._peer._sendTo(this.peer, 'close');
    var p = this._peer;
    if (p && p._conns && p._conns[this.peer] === this) delete p._conns[this.peer];
    this._emit('close');
  };

  /* ---------------- Peer（只实现 wa-peer.js 用到的那部分） ---------------- */
  function Peer(id, opts) {
    Emitter.call(this);
    opts = opts || {};
    this.id = id ? String(id) : ('p-' + rid());
    this.isDesk = String(this.id) === DESK_ID;
    this.open = false;
    this.disconnected = true;
    this.destroyed = false;
    this._conns = {};
    this._client = null;
    this._connecting = false;
    this._connect();
  }
  Peer.prototype = Object.create(Emitter.prototype);
  Peer.prototype.constructor = Peer;

  Peer.prototype._connect = function () {
    var self = this;
    if (this.destroyed || this._connecting) return;
    this._connecting = true;
    this._setDown();
    this._emit('state', 'connecting');
    var client;
    try {
      client = global.mqtt.connect(BROKER, {
        clientId: 'wa-' + rid(),
        clean: true,
        keepalive: 30,
        connectTimeout: 6000,
        reconnectPeriod: 1500,
        protocolVersion: 4,
        resubscribe: true
      });
    } catch (e) {
      this._connecting = false;
      this._emit('error', { type: 'mqtt', error: e });
      return;
    }
    this._client = client;

    client.on('connect', function () {
      if (self.destroyed) return;
      self._connecting = false;
      var topic = self.isDesk ? DESK_TOPIC : patientTopic(self.id);
      client.subscribe(topic, { qos: QOS }, function (err) {
        if (self.destroyed) return;
        if (err) {
          self._emit('error', { type: 'subscribe', error: err });
          return;
        }
        self.open = true;
        self.disconnected = false;
        self._emit('open');
      });
    });
    client.on('message', function (topic, payload) {
      self._onMqttMessage(topic, payload);
    });
    client.on('offline', function () {
      if (!self.destroyed) { self._setDown(); self._emit('disconnected'); }
    });
    client.on('close', function () {
      if (!self.destroyed) { self._setDown(); self._emit('disconnected'); }
    });
    client.on('error', function (e) {
      if (global.console) console.warn('[wa-mqtt]', (e && e.message) || e);
    });
  };

  Peer.prototype._setDown = function () {
    this.open = false;
    this.disconnected = true;
    /* 信令断开时，旧连接也一起断掉，wa-peer 会重新建立 */
    var keys = Object.keys(this._conns);
    for (var i = 0; i < keys.length; i++) {
      var c = this._conns[keys[i]];
      if (c && !c._closed) c._remoteClose();
    }
  };

  Peer.prototype._sendTo = function (to, kind, data) {
    if (!this._client || !this.open) return false;
    var topic = (this.isDesk || String(to) !== DESK_ID) ? patientTopic(to) : DESK_TOPIC;
    try {
      this._client.publish(topic, env(this.id, to, kind, data), { qos: QOS });
      return true;
    } catch (e) { return false; }
  };

  Peer.prototype._publishOpen = function (to) {
    if (!this._client || !this.open) return false;
    var topic = String(to) === DESK_ID ? DESK_TOPIC : patientTopic(to);
    try {
      this._client.publish(topic, env(this.id, to, 'open'), { qos: QOS });
      return true;
    } catch (e) { return false; }
  };

  Peer.prototype._onMqttMessage = function (topic, payload) {
    var text = '';
    try {
      if (payload && typeof payload.toString === 'function') text = payload.toString();
    } catch (e) { return; }
    var m;
    try { m = JSON.parse(text); } catch (e) { return; }
    if (!m || m.__weisafety !== 1) return;
    if (m.from === this.id) return;

    if (this.isDesk) {
      /* 医生端：患者主动发 open / data / close 到 desk 主题 */
      if (m.kind === 'open') {
        this._ensureConn(m.from, true);
        this._sendTo(m.from, 'ack');
      } else if (m.kind === 'data') {
        var c = this._ensureConn(m.from, true);
        c._deliver(m.data);
      } else if (m.kind === 'close') {
        var old = this._conns[m.from];
        if (old) old._remoteClose();
      } else if (m.kind === 'ping') {
        this._sendTo(m.from, 'ack');
      }
      return;
    }

    /* 患者端：只认医生端发到自己的消息 */
    if (String(m.from) !== DESK_ID) return;
    var conn = this._conns[DESK_ID];
    if (m.kind === 'ack') {
      if (conn) conn._ack();
    } else if (m.kind === 'data') {
      if (conn) conn._deliver(m.data);
    } else if (m.kind === 'close') {
      if (conn) conn._remoteClose();
    }
  };

  Peer.prototype._ensureConn = function (remoteId, openNow) {
    var id = String(remoteId);
    if (this._conns[id] && !this._conns[id]._closed) return this._conns[id];
    var conn = new DataConn(this, id, openNow);
    this._conns[id] = conn;
    this._emit('connection', conn);
    return conn;
  };

  Peer.prototype.connect = function (targetId, opts) {
    if (this.destroyed) return null;
    var target = String(targetId || DESK_ID);
    var conn = new DataConn(this, target, false);
    this._conns[target] = conn;
    conn._startOpenTimer();
    this._publishOpen(target);
    return conn;
  };

  Peer.prototype.on = function (type, fn) { return Emitter.prototype.on.call(this, type, fn); };
  Peer.prototype._emit = function (type, data) { return Emitter.prototype._emit.call(this, type, data); };

  Peer.prototype.reconnect = function () {
    if (this.destroyed) return;
    try { if (this._client) this._client.reconnect(); } catch (e) { /* ignore */ }
    if (!this._client) this._connect();
  };

  Peer.prototype.destroy = function () {
    if (this.destroyed) return;
    this.destroyed = true;
    this.open = false;
    this.disconnected = true;
    var keys = Object.keys(this._conns);
    for (var i = 0; i < keys.length; i++) {
      var c = this._conns[keys[i]];
      if (c && !c._closed) c._remoteClose();
    }
    try { if (this._client) this._client.end(true); } catch (e) { /* ignore */ }
    this._emit('close');
  };

  /* wa-peer.js 仍然像使用 PeerJS 一样使用 window.Peer；这里直接用 MQTT 版本 */
  global.Peer = Peer;
  global.WA_MQTT_PEER = { Peer: Peer, broker: BROKER, deskId: DESK_ID };
})(window);
