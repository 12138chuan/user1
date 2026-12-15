/* =========================================================
   胃安 · 问诊链路（用户端 / 医生端共用）
   ---------------------------------------------------------
   Link  ：WebSocket 长连接，自动重连；收发候诊队列与信令
   Call  ：RTCPeerConnection 点对点音视频
           医生端发起 offer，患者端只应答（perfect negotiation）

   依赖：只依赖浏览器原生 WebSocket 与 WebRTC，不引第三方库。
   ========================================================= */
(function (global) {
  'use strict';

  function noop() { }

  /* 问诊服务地址：默认和页面同源；两个网页分开部署时由 clinic.js 或 ?api= 指定 */
  function apiBase() {
    try {
      var q = new URLSearchParams(location.search).get('api');
      if (q) return String(q).replace(/\/+$/, '');
    } catch (e) { /* ignore */ }
    var c = global.WA_CLINIC || {};
    return String(c.base || '').replace(/\/+$/, '');
  }

  function apiUrl(path) {
    var b = apiBase();
    return (b || (location.protocol + '//' + location.host)) + path;
  }

  function wsUrl() {
    var b = apiBase();
    var host = location.host;
    var secure = location.protocol === 'https:';
    if (b) {
      try {
        var u = new URL(b);
        host = u.host;
        secure = u.protocol === 'https:';
      } catch (e) { /* 配置写错就退回同源 */ }
    }
    return (secure ? 'wss:' : 'ws:') + '//' + host + '/ws';
  }

  /* ---------------- 长连接 ---------------- */
  function Link(opts) {
    opts = opts || {};
    this.role = opts.role === 'doctor' ? 'doctor' : 'patient';
    this.name = opts.name || '';
    this.room = '';
    this.token = '';
    this.onMessage = opts.onMessage || noop;
    this.onState = opts.onState || noop;
    this.ws = null;
    this.ready = false;
    this.closed = false;
    this.tries = 0;
    this.outbox = [];
    this.clientId = '';
    this.reconnectTimer = null;
    this.connect();
  }

  Link.prototype.connect = function () {
    var self = this;
    if (self.closed) return;
    if (self.reconnectTimer) { clearTimeout(self.reconnectTimer); self.reconnectTimer = null; }
    self.onState('connecting');
    var ws;
    try { ws = new WebSocket(wsUrl()); } catch (e) { self.retry(); return; }
    self.ws = ws;
    ws.onopen = function () {
      self.ready = true;
      self.tries = 0;
      self.onState('open');
      self.hello();
      var queued = self.outbox.slice();
      self.outbox = [];
      queued.forEach(function (m) { self.send(m); });
    };
    ws.onmessage = function (ev) {
      var m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.t === 'pong') return;
      if (m.t === 'hello-ok') self.clientId = m.clientId || '';
      self.onMessage(m);
    };
    ws.onclose = function () {
      self.ready = false;
      self.onState('closed');
      self.retry();
    };
    ws.onerror = function () { /* onclose 会跟着来 */ };
  };

  Link.prototype.retry = function () {
    var self = this;
    if (self.closed) return;
    self.tries = Math.min(self.tries + 1, 6);
    var wait = Math.min(700 * Math.pow(1.7, self.tries), 5000);
    self.reconnectTimer = setTimeout(function () {
      self.reconnectTimer = null;
      if (!self.closed) self.connect();
    }, wait);
  };

  Link.prototype.hello = function () {
    var msg = { t: 'hello', role: this.role, name: this.name };
    if (this.role === 'patient') {
      msg.room = this.room || '';
      msg.token = this.token || '';
    }
    this.send(msg);
  };

  Link.prototype.send = function (obj) {
    if (this.ws && this.ready && this.ws.readyState === 1) {
      try { this.ws.send(JSON.stringify(obj)); return true; } catch (e) { /* 落到队列 */ }
    }
    this.outbox.push(obj);
    if (this.outbox.length > 40) this.outbox.shift();
    return false;
  };

  /* 记下诊室号和凭证，重连后 hello 会自动带上，服务端据此恢复订单 */
  Link.prototype.remember = function (room, token) {
    if (room) this.room = String(room);
    if (token) this.token = String(token);
  };

  Link.prototype.enter = function (room, extra) {
    this.room = String(room || this.room || '');
    var msg = { t: 'enter', room: this.room, token: this.token };
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) msg[k] = extra[k];
      }
    }
    this.send(msg);
  };

  Link.prototype.signal = function (room, data) {
    this.send({ t: 'signal', room: String(room || this.room), data: data });
  };

  Link.prototype.close = function () {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    try { if (this.ws) this.ws.close(); } catch (e) { /* ignore */ }
  };

  /* ---------------- 本地采集 ---------------- */
  function openMedia(wantVideo, facing) {
    return new Promise(function (resolve) {
      var md = navigator.mediaDevices;
      if (!md || !md.getUserMedia) {
        resolve({ stream: null, video: false, audio: false, reason: 'insecure' });
        return;
      }
      var tries = [];
      if (wantVideo !== false) {
        tries.push({ audio: true, video: { facingMode: facing || 'user', width: { ideal: 1280 }, height: { ideal: 720 } } });
      }
      tries.push({ audio: true, video: false });
      tries.push({ audio: false, video: false });
      var i = 0;
      function step() {
        if (i >= tries.length) { resolve({ stream: null, video: false, audio: false, reason: 'denied' }); return; }
        var c = tries[i++];
        md.getUserMedia(c).then(function (stream) {
          resolve({
            stream: stream,
            video: stream.getVideoTracks().length > 0,
            audio: stream.getAudioTracks().length > 0,
            reason: ''
          });
        }).catch(function () { step(); });
      }
      step();
    });
  }

  /* ---------------- 点对点通话 ---------------- */
  /* ICE 配置由服务端 /api/ice 下发（server/ice.json 可换 TURN，不用改前端） */
  var DEFAULT_ICE = [
    'stun:stun.miwifi.com:3478', 'stun:stun.qq.com:3478', 'stun:stun.l.google.com:19302',
    'stun:stun1.l.google.com:19302',
    'stun:stun.cloudflare.com:3478'
  ];
  var icePromise = null;
  function iceServers() {
    if (icePromise) return icePromise;
    var fallback = [{ urls: DEFAULT_ICE }];
    if (typeof fetch !== 'function') { icePromise = Promise.resolve(fallback); return icePromise; }
    icePromise = fetch(apiUrl('/api/ice'), { cache: 'no-store' }).then(function (r) {
      return r.json();
    }).then(function (j) {
      return (j && j.iceServers && j.iceServers.length) ? j.iceServers : fallback;
    }).catch(function () { return fallback; });
    return icePromise;
  }

  /* ?relay=1 强制走中继，用来验证 TURN 是否配好了 */
  function forceRelay() {
    try { return /[?&]relay=1/.test(location.search); } catch (e) { return false; }
  }

  function Call(opts) {
    opts = opts || {};
    this.role = opts.role === 'doctor' ? 'doctor' : 'patient';
    this.polite = this.role === 'patient';
    this.room = opts.room || '';
    this.send = opts.send || noop;
    this.onLocal = opts.onLocal || noop;
    this.onRemote = opts.onRemote || noop;
    this.onState = opts.onState || noop;
    this.onError = opts.onError || noop;
    this.local = null;
    this.remote = null;
    this.pc = null;
    this.pending = [];
    this.answerOnly = this.role === 'patient';
    this.canOffer = false;          // 医生端在患者进入诊室后才发起 offer
    this.makingOffer = false;
    this.ignoreOffer = false;
    this.lastOfferAt = 0;
    this.facing = 'user';
    this.micOn = true;
    this.camOn = true;
    this.retries = 0;
    this.closed = false;
    this.startedAt = 0;
    this.media = { video: false, audio: false, reason: '' };
  }

  Call.prototype.prepare = function () {
    var self = this;
    if (self.mediaPromise) return self.mediaPromise;
    self.mediaPromise = openMedia(true, self.facing).then(function (res) {
      self.media = res;
      self.local = res.stream || new MediaStream();
      self.onLocal(self.local);
      if (!res.stream) {
        self.onState('no-media');
      }
      return self;
    });
    return self.mediaPromise;
  };

  Call.prototype.begin = function () {
    var self = this;
    if (self.pc || self.closed) return Promise.resolve(self);
    var start = self.local ? Promise.resolve(self) : self.prepare();
    return start.then(function () {
      if (self.pc || self.closed) return self;
      return iceServers().then(function (servers) {
        if (self.pc || self.closed) return self;
        var pc;
        try {
          pc = new RTCPeerConnection({
            iceServers: servers,
            iceCandidatePoolSize: 2,
            bundlePolicy: 'max-bundle',
            iceTransportPolicy: forceRelay() ? 'relay' : 'all'
          });
        } catch (e) {
          self.onError({ code: 'rtc', error: e });
          self.onState('failed');
          return self;
        }
        self.pc = pc;
        self.iceServers = servers;
      self.startedAt = Date.now();

      (self.local.getTracks() || []).forEach(function (track) {
        try { pc.addTrack(track, self.local); } catch (e) { /* ignore */ }
      });

      pc.onnegotiationneeded = function () {
        if (self.closed || self.answerOnly) return;
        if (self.canOffer) self.kickOffer();
      };

      pc.onicecandidate = function (ev) {
        if (ev.candidate) self.send({ candidate: ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate });
      };

      pc.ontrack = function (ev) {
        var stream = (ev.streams && ev.streams[0]) || null;
        if (!stream) {
          if (!self.remote) self.remote = new MediaStream();
          self.remote.addTrack(ev.track);
          stream = self.remote;
        } else {
          self.remote = stream;
        }
        self.onRemote(stream);
      };

      pc.onconnectionstatechange = function () {
        watchState(self);
      };
      pc.oniceconnectionstatechange = function () {
        watchState(self);
      };

        if (!self.polite) self.onState('offering');
        self.flush();
        return self;
      });
    });
  };

  function cleanDesc(desc) {
    if (!desc) return null;
    return { type: desc.type, sdp: desc.sdp };
  }

  function watchState(self) {
    var pc = self.pc;
    if (!pc || self.closed) return;
    var cs = pc.connectionState;
    if (cs === 'connected') {
      self.retries = 0;
      self.onState('connected');
    } else if (cs === 'failed') {
      if (self.retries < 3) {
        self.retries++;
        self.onState('reconnecting');
        try { pc.restartIce(); } catch (e) { /* ignore */ }
        setTimeout(function () { if (self.pc === pc && !self.closed) watchState(self); }, 2500);
      } else {
        self.onState('failed');
      }
    }
  }

  /* 服务端转来的信令；PC 还没建好就先存着 */
  Call.prototype.signal = function (data) {
    if (!data) return;
    if (!this.pc) { this.pending.push(data); return; }
    this.handle(data);
  };

  /* 医生端：患者已经进诊室，可以发 offer 了 */
  Call.prototype.arm = function () {
    if (this.canOffer) return;
    this.canOffer = true;
    if (this.pc) this.kickOffer();
    else this.begin();
  };

  Call.prototype.kickOffer = function () {
    var self = this;
    var pc = self.pc;
    if (!pc || self.closed || !self.canOffer || self.makingOffer) return;
    self.makingOffer = true;
    self.onState('offering');
    pc.setLocalDescription().then(function () {
      self.lastOfferAt = Date.now();
      self.send({ description: cleanDesc(pc.localDescription) });
      self.flush();
    }).catch(function (e) {
      self.onError({ code: 'offer', error: e });
    }).then(function () {
      self.makingOffer = false;
    });
  };

  /* 没接通时重发一次（带 ICE 重启），对方晚到也能接上 */
  Call.prototype.retryOffer = function () {
    var self = this;
    var pc = self.pc;
    if (!pc || self.closed || !self.canOffer) return;
    if (pc.connectionState === 'connected') return;
    try { pc.restartIce(); } catch (e) { /* ignore */ }
    pc.createOffer({ iceRestart: true }).then(function (offer) {
      return pc.setLocalDescription(offer);
    }).then(function () {
      self.lastOfferAt = Date.now();
      self.send({ description: cleanDesc(pc.localDescription) });
      self.flush();
    }).catch(function () { /* 正在协商时忽略 */ });
  };

  Call.prototype.flush = function () {
    var list = this.pending.slice();
    this.pending = [];
    var self = this;
    list.forEach(function (d) { self.handle(d); });
  };

  Call.prototype.handle = function (data) {
    var self = this;
    var pc = self.pc;
    if (!pc || self.closed) return;
    if (data.description) {
      var desc = data.description;
      var collision = desc.type === 'offer' && (self.makingOffer || pc.signalingState !== 'stable');
      self.ignoreOffer = !self.polite && collision;
      if (self.ignoreOffer) return;
      var chain = Promise.resolve();
      if (collision) {
        chain = chain.then(function () { return pc.setLocalDescription({ type: 'rollback' }); }).catch(function () { });
      }
      chain.then(function () { return pc.setRemoteDescription(desc); }).then(function () {
        if (desc.type === 'offer') {
          self.answerOnly = false;
          return pc.setLocalDescription().then(function () {
            self.send({ description: cleanDesc(pc.localDescription) });
          });
        }
        return null;
      }).catch(function (e) {
        /* 重复的 answer 很常见（重连/重发），不当成错误 */
        if (String(e && e.name) !== 'InvalidStateError') self.onError({ code: 'signal', error: e });
      });
      return;
    }
    if (data.candidate) {
      pc.addIceCandidate(data.candidate).catch(function () { /* 早于远端描述时会被丢弃，正常 */ });
    }
  };

  Call.prototype.setMic = function (on) {
    this.micOn = on;
    try { (this.local || new MediaStream()).getAudioTracks().forEach(function (t) { t.enabled = on; }); } catch (e) { /* ignore */ }
  };

  Call.prototype.setCam = function (on) {
    this.camOn = on;
    try { (this.local || new MediaStream()).getVideoTracks().forEach(function (t) { t.enabled = on; }); } catch (e) { /* ignore */ }
  };

  Call.prototype.switchCamera = function () {
    var self = this;
    if (!self.pc) return Promise.resolve();
    var next = self.facing === 'user' ? 'environment' : 'user';
    return openMedia(true, next).then(function (res) {
      var track = res.stream && res.stream.getVideoTracks()[0];
      if (!track) return;
      self.facing = next;
      var sender = self.pc.getSenders().filter(function (s) { return s.track && s.track.kind === 'video'; })[0];
      if (sender) {
        sender.replaceTrack(track).catch(function () { });
      }
      var merged = new MediaStream();
      (self.local ? self.local.getTracks() : []).forEach(function (t) {
        if (t.kind === 'video') { try { t.stop(); } catch (e) { /* ignore */ } } else { merged.addTrack(t); }
      });
      merged.addTrack(track);
      self.local = merged;
      self.setMic(self.micOn);
      self.setCam(self.camOn);
      self.onLocal(merged);
    }).catch(function () { });
  };

  Call.prototype.close = function () {
    this.closed = true;
    var pc = this.pc;
    this.pc = null;
    if (pc) {
      try { pc.getSenders().forEach(function (s) { try { s.track && s.track.stop(); } catch (e) { } }); } catch (e) { /* ignore */ }
      try { pc.close(); } catch (e) { /* ignore */ }
    }
    if (this.local) {
      try { this.local.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
    }
    this.local = null;
    this.remote = null;
    this.onState('closed');
  };

  /* 取通话的真实链路信息：码流字节数 + 选中的候选地址（排查跨设备连不上时用） */
  Call.prototype.stats = function () {
    var self = this;
    if (!self.pc) return Promise.resolve(null);
    return self.pc.getStats().then(function (report) {
      var out = {
        outboundVideo: 0, inboundVideo: 0, outboundAudio: 0, inboundAudio: 0,
        pair: null, candidates: [], iceServers: (self.iceServers || []).length, forcedRelay: forceRelay()
      };
      var locals = {}, remotes = {};
      report.forEach(function (s) {
        if (s.type === 'outbound-rtp' && s.kind === 'video') out.outboundVideo += s.bytesSent || 0;
        if (s.type === 'inbound-rtp' && s.kind === 'video') out.inboundVideo += s.bytesReceived || 0;
        if (s.type === 'outbound-rtp' && s.kind === 'audio') out.outboundAudio += s.bytesSent || 0;
        if (s.type === 'inbound-rtp' && s.kind === 'audio') out.inboundAudio += s.bytesReceived || 0;
        if (s.type === 'local-candidate') locals[s.id] = s;
        if (s.type === 'remote-candidate') remotes[s.id] = s;
      });
      report.forEach(function (s) {
        if (s.type !== 'candidate-pair' || s.state !== 'succeeded' || !s.nominated) return;
        var l = locals[s.localCandidateId] || {};
        var r = remotes[s.remoteCandidateId] || {};
        out.pair = {
          local: { address: l.address || '', port: l.port || 0, type: l.candidateType || '', protocol: l.protocol || '' },
          remote: { address: r.address || '', port: r.port || 0, type: r.candidateType || '', protocol: r.protocol || '' }
        };
      });
      Object.keys(remotes).forEach(function (k) {
        var c = remotes[k];
        out.candidates.push((c.candidateType || '?') + '/' + (c.protocol || '?') + '/' + (c.address || '?'));
      });
      return out;
    });
  };

  /* ---------------- 环境自检 ---------------- */
  function diagnose() {
    return {
      secure: !!global.isSecureContext,
      protocol: location.protocol,
      host: location.host,
      mediaDevices: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
      rtc: typeof global.RTCPeerConnection === 'function',
      ws: typeof global.WebSocket === 'function'
    };
  }

  /* 探一下当前网络：能拿到 srflx 说明 STUN 通，能拿到 relay 说明 TURN 可用 */
  function probeIce() {
    return iceServers().then(function (servers) {
      return new Promise(function (resolve) {
        var out = { host: 0, srflx: 0, relay: 0, turnConfigured: false, error: '' };
        servers.forEach(function (s) {
          var u = String(s.urls || '');
          if (u.indexOf('turn:') === 0 || u.indexOf('turns:') === 0) out.turnConfigured = true;
        });
        var pc;
        try {
          pc = new RTCPeerConnection({ iceServers: servers, iceCandidatePoolSize: 0 });
        } catch (e) {
          out.error = String(e && e.message || e);
          resolve(out);
          return;
        }
        var done = false;
        function finish() {
          if (done) return;
          done = true;
          try { pc.close(); } catch (e) { /* ignore */ }
          resolve(out);
        }
        pc.onicecandidate = function (ev) {
          if (!ev.candidate) { finish(); return; }
          var t = ev.candidate.type || '';
          if (t === 'host') out.host++;
          else if (t === 'srflx' || t === 'prflx') out.srflx++;
          else if (t === 'relay') out.relay++;
        };
        try {
          pc.createDataChannel('probe');
          pc.createOffer().then(function (o) { return pc.setLocalDescription(o); }).catch(function () { });
        } catch (e) { /* ignore */ }
        setTimeout(finish, 5000);
      });
    });
  }

  global.WA_LIVE = {
    Link: Link,
    Call: Call,
    openMedia: openMedia,
    diagnose: diagnose,
    wsUrl: wsUrl,
    apiUrl: apiUrl,
    apiBase: apiBase,
    iceServers: iceServers,
    probeIce: probeIce
  };
})(window);
