/* =========================================================
   胃安 · 用户端「在线医生」
   流程：选医生 → 选预约时间 → 支付 → 拿到 6 位诊室号 → 等医生接诊 → 视频

   两条通路，任何一条通都算成功：
     1) 同机「问诊服务」把已支付订单推给医生端的候诊台（自动，推荐）
     2) 诊室号：患者把号码给医生，医生在医生端输入同一号码接入
   订单在服务端落盘，断线 / 刷新 / 换页面后回到同一诊室即可继续。
   ========================================================= */
(function () {
  'use strict';

  var WA = window.WA;
  var LIVE = window.WA_LIVE || null;
  var L = function (zh, en) { return WA.L(zh, en); };
  var esc = WA.esc;

  /* 问诊服务地址（两个网页分开部署时由 clinic.js 的 base 指定） */
  function apiUrl(path) {
    return (LIVE && LIVE.apiUrl) ? LIVE.apiUrl(path) : path;
  }

  /* 患者端自己的接口优先：页面由患者端后端托管时，医生/时段从它取；
     静态部署（GitHub Pages）下 404，再退回问诊服务。 */
  function fetchLocal(path) {
    /* 纯静态 MQTT 模式没有后端接口，直接用页面内置的医生 / 时段数据 */
    if (window.WA_PEER_MODE) return Promise.reject(new Error('peer mode'));
    return fetch(path, { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('http ' + r.status);
      return r.json();
    }).catch(function () {
      return fetch(apiUrl(path), { cache: 'no-store' }).then(function (r) { return r.json(); });
    });
  }

  var STORE_KEY = 'wa.consult.v3';

  var DOCTORS = [
    {
      id: 'wang', name: '王海宁', title: '主治医师', tier: '普通门诊', price: 99, minutes: 15,
      tags: '胃炎 · 反酸 · 幽门螺杆菌', note: '适合常见胃部不适、复查开药', color: '#2f5a4a'
    },
    {
      id: 'li', name: '李静', title: '副主任医师', tier: '专家门诊', price: 199, minutes: 20,
      tags: '反复腹胀 · 胃镜报告解读', note: '适合反复反酸、胀气、报告解读', color: '#8a5a16'
    },
    {
      id: 'chen', name: '陈立', title: '主任医师', tier: '知名专家', price: 399, minutes: 20,
      tags: '久治不愈 · 中西医结合', note: '适合久治不愈、需要明确方案', color: '#6b3f63'
    }
  ];

  /* 上面这份只是离线兜底；正常从 Python 后端 /api/doctors 取 */
  function loadDoctors() {
    fetchLocal('/api/doctors').then(function (j) {
      if (!j || !Array.isArray(j.doctors) || !j.doctors.length) return;
      var keep = S.doctor && S.doctor.id;
      DOCTORS.length = 0;
      j.doctors.forEach(function (d) { DOCTORS.push(d); });
      S.doctor = DOCTORS.filter(function (d) { return d.id === keep; })[0] || DOCTORS[0];
      repaint();
    }).catch(function () { });
  }

  var LABELS = {
    chief: { bloating: '胀满', pain: '隐痛', burning: '灼痛', cramp: '绞痛', fullness: '早饱', nausea: '恶心', reflux: '反酸', belch: '打嗝', shoulder: '肩背放射痛', unsure: '说不清' },
    location: {
      epigastric: '心窝（上腹正中）', right_upper: '右上腹', left_upper: '左上腹',
      right_flank: '右侧腹', periumbilical: '脐周', left_flank: '左侧腹',
      right_lower: '右下腹', lower: '下腹', left_lower: '左下腹', neck_shoulder: '肩颈', diffuse: '整个肚子 / 说不清'
    },
    duration: { today: '今天开始', days: '2–3 天', weeks: '1–2 周', month: '1 个月以上', recurrent: '反复 3 个月以上' },
    meal: { before: '餐前加重', after: '餐后加重', night: '夜间痛醒', none: '与进食无关' },
    stool: { normal: '正常', loose: '偏稀', hard: '偏硬', alternating: '交替', black: '黑便' },
    diet: { coffee: '咖啡', alcohol: '酒', spicy: '辛辣', fatty: '油腻', dairy: '乳制品', bean: '豆制品', late: '夜宵', none: '无特殊' },
    mood: { stable: '平稳', stress: '压力大', irritable: '易怒', low: '低落 / 思虑多', grief: '悲伤' },
    sleep: { good: '睡得好', hard: '入睡困难', dream: '多梦易醒', early: '早醒', sleepy: '白天嗜睡' },
    tongueColor: { normal: '舌淡红', red: '舌红', pale: '舌淡', purple: '舌紫暗' },
    tongueCoat: { none: '少苔', thin: '苔薄白', thick: '苔厚腻', yellow: '苔黄' }
  };

  var STATUS_TEXT = {
    waiting: '等待医生接诊',
    accepted: '医生已接诊，正在接通',
    live: '视频面诊进行中',
    done: '面诊已结束',
    cancelled: '已取消并退款',
    expired: '预约已过期'
  };

  var S = {
    step: 'doctor',           // doctor | slot | pay | creating | wait | done
    doctor: DOCTORS[0],
    day: 0,
    slot: { label: '尽快安排', start: '', end: '', date: '', immediate: true },
    paying: false,
    net: 'connecting',        // connecting | online | offline
    link: null,
    order: null,
    room: '',
    token: '',
    entered: false,
    call: null,
    callPhase: 'idle',        // idle | ringing | connected | failed | ended
    seconds: 0,
    timer: null,
    doctorsOnline: -1,
    bookTimer: null,
    bookError: '',
    secure: (typeof window.isSecureContext === 'boolean') ? window.isSecureContext : true,
    httpsPort: 8443
  };

  /* 手机用 http://192.168.x.x 打开时，浏览器不允许摄像头。
     这里算一个 https 地址给用户一键切换。 */
  function httpsUrl() {
    if (S.secure) return '';
    var host = location.hostname;
    if (!host || host === 'localhost' || host === '127.0.0.1') return '';
    return 'https://' + host + ':' + S.httpsPort + '/';
  }

  function netbarHTML() {
    if (S.secure) return '';
    var url = httpsUrl();
    if (!url) return '';
    return '<div class="od-netbar">' +
      '<strong>' + L('当前是 http 地址，手机摄像头用不了', 'This page is http, so the phone camera is blocked') + '</strong>' +
      '<span>' + L('换到安全地址打开，视频才能通：', 'Open the secure address to make video work: ') +
        '<a href="' + esc(url) + '">' + esc(url) + '</a>' + L('（第一次提示证书不安全，点“高级 → 继续访问”）', ' (accept the certificate warning once)') + '</span>' +
    '</div>';
  }

  function isActive(status) { return status === 'waiting' || status === 'accepted' || status === 'live'; }

  /* ---------------- 把已有数据整理成医生端要的结构 ---------------- */
  function mapList(map, keys) {
    return (keys || []).map(function (k) { return map[k] || k; }).join('、');
  }

  function buildCase() {
    var p = WA.state.profile || {};
    var r = WA.state.result || {};
    var a = (WA.state.mild && WA.state.mild.answers) || {};
    var cond = r.condition || (WA.CONDITIONS && WA.CONDITIONS[r.conditionId]) || {};
    var comp = (WA.state.location && WA.state.location.components) || {};
    var city = [comp.province, comp.city, comp.district].filter(Boolean).join(' ') ||
      (WA.state.profile && WA.state.profile.address) || '';
    var urgency = r.urgency || 'green';
    var label = urgency === 'green' ? L('目前没有急症信号', 'No emergency signal') :
      urgency === 'amber' ? L('建议尽快就医', 'See a doctor soon') : L('需要立即处理', 'Needs immediate care');
    var timing = urgency === 'green' ? L('可以先观察，但要复查', 'Observe and review') :
      urgency === 'amber' ? L('今天到 3 天内', 'Today to 3 days') : L('立即', 'Now');
    var sev = a.severity == null ? '' : (a.severity + '/10');
    var localPhotos = WA.localPhotoItems ? WA.localPhotoItems() : [];
    var photoItems = localPhotos.map(function (p) {
      return { kind: p.kind, label: p.label, data: p.thumb || p.data };
    });
    var historyMeta = (p.records || []).slice(0, 3).map(function (r, i) {
      return {
        date: WA.formatDate ? WA.formatDate(r.ts) : '',
        title: r.name || L('病历照片', 'Record photo') + ' ' + (i + 1)
      };
    });
    return {
      patient: {
        name: p.name || L('匿名患者', 'Anonymous'),
        sex: p.sex === 'female' ? L('女', 'F') : (p.sex === 'male' ? L('男', 'M') : '—'),
        age: p.age || '—',
        blood: p.bloodType || L('不清楚', 'unknown'),
        phone: p.phone || p.contactPhone || '',
        city: city
      },
      triage: {
        urgency: urgency,
        label: label,
        timing: timing,
        direction: cond.name ? WA.tx(cond.name) : L('待医生判断', 'To be assessed'),
        dept: cond.dept ? WA.tx(cond.dept) : L('消化内科', 'Gastroenterology'),
        match: r.matchLabel || '',
        reasons: (r.reasons || []).slice(0, 6),
        summary: (r.reasons && r.reasons.length ? r.reasons.join('、') : '') + '。' +
          (cond.short ? WA.tx(cond.short) : '')
      },
      intake: {
        chief: mapList(LABELS.chief, a.chief) || '—',
        location: LABELS.location[a.location] || '—',
        duration: LABELS.duration[a.duration] || '—',
        severity: sev || '—',
        meal: LABELS.meal[a.meal] || '—',
        night: a.nightPain === 'yes' ? L('会夜间痛醒', 'Wakes at night') : L('不影响睡眠', 'No night pain'),
        stool: LABELS.stool[a.stool] || '—',
        diet: mapList(LABELS.diet, a.diet) || '—',
        mood: LABELS.mood[a.mood] || '—',
        sleep: LABELS.sleep[a.sleep] || '—',
        tongue: [LABELS.tongueColor[a.tongueColor], LABELS.tongueCoat[a.tongueCoat]].filter(Boolean).join('、') || '—'
      },
      meds: (p.meds || []).filter(function (x) { return x && x !== 'none'; }),
      allergies: p.allergies || L('无', 'None'),
      history: historyMeta,
      photos: photoItems.length,
      photoItems: photoItems,
      consult: {
        tier: S.doctor.tier,
        doctor: S.doctor.title,
        price: S.doctor.price,
        minutes: S.doctor.minutes,
        paid: true
      }
    };
  }

  /* ---------------- 预约时间 ---------------- */
  function pad(n) { return n < 10 ? '0' + n : String(n); }

  /* 日期拆成两行：小屏上「今天 12/10 周四」会被截断 */
  function dayParts(offset) {
    var d = new Date();
    d.setDate(d.getDate() + offset);
    return {
      head: offset === 0 ? L('今天', 'Today') : offset === 1 ? L('明天', 'Tomorrow') : L('后天', 'In 2 days'),
      sub: (d.getMonth() + 1) + '/' + d.getDate() + ' ' +
        [L('周日', 'Sun'), L('周一', 'Mon'), L('周二', 'Tue'), L('周三', 'Wed'), L('周四', 'Thu'), L('周五', 'Fri'), L('周六', 'Sat')][d.getDay()]
    };
  }

  /* 当天门诊时间已经过了，就自动落到下一个有空档的日子 */
  function ensureDay() {
    if (slotsFor(S.day).some(function (s) { return !s.past; })) return;
    for (var d = 0; d < 3; d++) {
      if (slotsFor(d).some(function (s) { return !s.past; })) { S.day = d; return; }
    }
    S.day = 1;
  }

  /* 时段默认由前端算（立刻能渲染），同时向 Python 后端要一份；
     后端返回就以后端为准（/api/slots），拿不到就用本地这份。 */
  var slotCache = {};

  function slotsFor(offset) {
    return slotCache[offset] || localSlots(offset);
  }

  function loadSlots(offset) {
    fetchLocal('/api/slots?day=' + offset).then(function (j) {
      if (!j || !Array.isArray(j.slots) || !j.slots.length) return;
      slotCache[offset] = j.slots.map(function (s) {
        return { value: s.value, label: s.label, date: s.date, past: !!s.past };
      });
      if (S.step === 'slot' && S.day === offset) repaint();
    }).catch(function () { });
  }

  function localSlots(offset) {
    var out = [];
    var now = new Date();
    var nowMin = now.getHours() * 60 + now.getMinutes();
    var d = new Date();
    d.setDate(d.getDate() + offset);
    var dateStr = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    [[9, 0, 11, 40], [14, 0, 17, 20]].forEach(function (range) {
      var startMin = range[0] * 60 + range[1];
      var endMin = range[2] * 60 + range[3];
      for (var t = startMin; t + 20 <= endMin; t += 20) {
        var h = Math.floor(t / 60), m = t % 60;
        var past = offset === 0 && t <= nowMin + 40;
        out.push({
          value: pad(h) + ':' + pad(m),
          label: pad(h) + ':' + pad(m) + '–' + pad(Math.floor((t + 20) / 60)) + ':' + pad((t + 20) % 60),
          date: dateStr,
          past: past
        });
      }
    });
    return out;
  }

  /* ---------------- 面板 ---------------- */
  function stepsHTML() {
    var order = ['doctor', 'slot', 'pay'];
    var current = S.step === 'wait' || S.step === 'creating' || S.step === 'done' ? 2 : order.indexOf(S.step);
    var names = [L('选医生', 'Doctor'), L('选时间', 'Time'), L('支付', 'Pay')];
    return '<div class="od-steps">' + order.map(function (k, i) {
      var cls = i < current ? 'is-done' : (i === current ? 'is-on' : '');
      return '<span class="od-step ' + cls + '"><i>' + (i < current ? '✓' : (i + 1)) + '</i>' + names[i] + '</span>' +
        (i < order.length - 1 ? '<span class="od-step-line"></span>' : '');
    }).join('') + '</div>';
  }

  function doctorCardHTML(d) {
    var on = d.id === S.doctor.id ? ' is-on' : '';
    return '<button type="button" class="od-doc' + on + '" style="--doc:' + d.color + '" data-od-doc="' + d.id + '">' +
      '<span class="od-avatar">' + esc(d.name.slice(0, 1)) + '</span>' +
      '<span class="od-doc-main">' +
        '<span class="od-doc-line"><strong>' + esc(d.name) + '</strong><span class="od-doc-title">' + esc(d.title) + '</span></span>' +
        '<span class="od-doc-tags">' + esc(d.tags) + '</span>' +
        '<span class="od-doc-meta">' + d.minutes + L(' 分钟视频 · ', ' min video · ') + esc(d.note) + '</span>' +
      '</span>' +
      '<span class="od-doc-price"><b>¥' + d.price + '</b><small>' + esc(d.tier) + '</small></span>' +
    '</button>';
  }

  function stepDoctorHTML() {
    return '<p class="od-intro">' + L('选一位消化内科医生。你的分诊结果和问卷会随预约一起发给医生，面诊时不用再重复描述。', 'Pick a gastroenterologist. Your triage result and questionnaire go with the booking, so you will not repeat it all again.') + '</p>' +
      '<div class="od-doc-list">' + DOCTORS.map(doctorCardHTML).join('') + '</div>' +
      '<div class="od-roomjoin">' +
        '<span>' + L('已有诊室号？', 'Have a room code?') + '</span>' +
        '<input id="od-room-input" inputmode="numeric" maxlength="6" placeholder="' + L('6 位诊室号', '6-digit code') + '">' +
        '<button type="button" data-od-join-room="1">' + L('进入', 'Enter') + '</button>' +
      '</div>' +
      '<div class="od-actions">' +
        '<button type="button" class="btn btn-ghost" data-od-close="1">' + L('再看看', 'Not now') + '</button>' +
        '<button type="button" class="btn btn-primary" data-od-next="1">' + L('下一步 · 选时间', 'Next · pick a time') + '</button>' +
      '</div>';
  }

  function stepSlotHTML() {
    var days = [0, 1, 2].map(function (i) {
      var p = dayParts(i);
      return '<button type="button" class="od-day' + (i === S.day ? ' is-on' : '') + '" data-od-day="' + i + '">' +
        '<b>' + esc(p.head) + '</b><small>' + esc(p.sub) + '</small></button>';
    }).join('');
    var slots = slotsFor(S.day);
    var open = slots.filter(function (s) { return !s.past; });
    var grid = open.length ? open.map(function (s) {
      var on = !S.slot.immediate && S.slot.value === s.value ? ' is-on' : '';
      return '<button type="button" class="od-slot' + on + '" data-od-slot="' + S.day + '|' + s.value + '">' + esc(s.label) + '</button>';
    }).join('') : '<p class="od-empty">' + L('这一天已经约满或过了门诊时间，换一天看看。', 'No slots left this day — try another day.') + '</p>';

    return stepsHTML() +
      '<div class="od-doctor-strip" style="--doc:' + S.doctor.color + '"><span class="od-avatar sm">' + esc(S.doctor.name.slice(0, 1)) + '</span>' +
        '<span><strong>' + esc(S.doctor.name) + ' · ' + esc(S.doctor.title) + '</strong><small>' + esc(S.doctor.tier) + ' · ¥' + S.doctor.price + '</small></span></div>' +
      '<div class="od-days">' + days + '</div>' +
      '<button type="button" class="od-immediate' + (S.slot.immediate ? ' is-on' : '') + '" data-od-immediate="1">' +
        '<span><strong>' + L('尽快安排', 'As soon as possible') + '</strong><small>' + L('医生端会立刻收到，按候诊顺序接诊', 'The clinic sees it right away and takes patients in order') + '</small></span>' +
        '<span class="od-immediate-tag">' + L('推荐', 'Suggested') + '</span>' +
      '</button>' +
      '<p class="od-label">' + L('或者预约一个具体时段（20 分钟一档）', 'Or book a specific 20-minute slot') + '</p>' +
      '<div class="od-slots">' + grid + '</div>' +
      '<div class="od-actions">' +
        '<button type="button" class="btn btn-ghost" data-od-back="1">' + L('上一步', 'Back') + '</button>' +
        '<button type="button" class="btn btn-primary" data-od-next="1">' + L('下一步 · 确认支付', 'Next · pay') + '</button>' +
      '</div>';
  }

  function stepPayHTML() {
    var slotText = S.slot.immediate ? L('尽快安排（医生在线后立即接诊）', 'As soon as possible') : S.slot.label + (S.slot.date ? ' · ' + S.slot.date : '');
    return stepsHTML() +
      '<div class="od-sum">' +
        '<div><span>' + L('医生', 'Doctor') + '</span><strong>' + esc(S.doctor.name) + ' · ' + esc(S.doctor.title) + '</strong></div>' +
        '<div><span>' + L('预约时间', 'Time') + '</span><strong>' + esc(slotText) + '</strong></div>' +
        '<div><span>' + L('面诊时长', 'Duration') + '</span><strong>' + S.doctor.minutes + L(' 分钟视频', ' min') + '</strong></div>' +
        '<div><span>' + L('档位', 'Tier') + '</span><strong>' + esc(S.doctor.tier) + '</strong></div>' +
        '<div class="od-sum-total"><span>' + L('应付', 'Total') + '</span><strong>¥' + S.doctor.price + '</strong></div>' +
      '</div>' +
      '<div class="od-pay-methods">' +
        '<span class="od-pay-method is-on">' + L('微信支付', 'WeChat Pay') + '</span>' +
        '<span class="od-pay-method">' + L('支付宝', 'Alipay') + '</span>' +
      '</div>' +
      '<p class="od-guarantee">' + L('支付后立刻生成诊室号并进入候诊队列。医生未接诊前，可在候诊页随时取消并全额退款。', 'A room code is issued right after payment and your order enters the queue. You can cancel and get a full refund any time before a doctor takes it.') + '</p>' +
      '<div class="od-actions">' +
        '<button type="button" class="btn btn-ghost" data-od-back="1">' + L('上一步', 'Back') + '</button>' +
        '<button type="button" class="btn btn-primary" data-od-pay="1"' + (S.net !== 'online' || S.paying ? ' disabled' : '') + '>' +
          (S.paying ? L('正在确认支付…', 'Confirming payment…') : L('确认支付 ¥', 'Pay ¥') + S.doctor.price) + '</button>' +
      '</div>' +
      (S.net !== 'online' ? '<p class="od-netwarn">' + (window.WA_PEER_MODE
        ? L('信令还没连上。请检查网络后刷新页面；纯静态版不需要启动问诊服务。', 'Signalling is not connected. Check your network and reload; the static version needs no clinic server.')
        : L('问诊服务还没连上。请启动本地服务后刷新页面。', 'The clinic service is not connected. Start the local service, then reload.')) + '</p>' : '');
  }

  function creatingHTML() {
    return '<div class="od-creating"><span class="odc-spin"></span><strong>' + L('正在创建诊室…', 'Creating your room…') + '</strong>' +
      '<p>' + L('支付已确认，正在把你的预约送到医生端。', 'Payment confirmed. Sending your booking to the clinic.') + '</p>' +
      (S.bookError ? '<p class="od-bookerr">' + esc(S.bookError) + '</p><button type="button" class="btn btn-primary" data-od-retry="1">' + L('重试', 'Retry') + '</button>' : '') +
      '</div>';
  }

  function clockText(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function orderSummaryHTML() {
    var o = S.order;
    if (!o) return '';
    var slot = o.slot || {};
    return '<div class="od-sum compact">' +
      '<div><span>' + L('医生', 'Doctor') + '</span><strong>' + esc((o.doctor && o.doctor.name) || '') + ' · ' + esc((o.doctor && o.doctor.title) || '') + '</strong></div>' +
      '<div><span>' + L('预约时间', 'Time') + '</span><strong>' + esc(slot.label || '尽快安排') + '</strong></div>' +
      '<div><span>' + L('费用', 'Fee') + '</span><strong>¥' + (o.price || 0) + ' · ' + L('已支付', 'Paid') + '</strong></div>' +
      '<div><span>' + L('下单', 'Booked') + '</span><strong>' + clockText(o.createdAt) + '</strong></div>' +
    '</div>';
  }

  /* 预约时间窗：预约了具体时段的，到点前 10 分钟才开放进入。
     进入后不再按时间自动关闭——只要医生还没确认结束，患者随时可以重新进诊室。 */
  function slotWindow(o) {
    var st = (o && o.slot) || {};
    if (st.immediate || !st.start || !st.date) return { known: false, open: true, text: '' };
    var start = new Date(st.date + 'T' + st.start + ':00');
    if (isNaN(start.getTime())) return { known: false, open: true, text: '' };
    var end = new Date(start.getTime() + 20 * 60000);
    var now = new Date();
    var openFrom = start.getTime() - 10 * 60000;
    var hm = function (d) { return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
    var label = hm(start) + '–' + hm(end);
    if (now.getTime() < openFrom) {
      var mins = Math.max(1, Math.ceil((openFrom - now.getTime()) / 60000));
      return { known: true, open: false, untilOpen: mins,
        text: L('预约时间 ' + label + '，还有 ' + mins + ' 分钟开放进入', 'Slot ' + label + ' — opens in ' + mins + ' min') };
    }
    return { known: true, open: true, text: '' };
  }

  /* 到点了才进诊室；提前进来医生也找不到人 */
  function maybeEnterRoom() {
    if (!S.link || !S.order || !isActive(S.order.status) || !S.room) return false;
    if (!slotWindow(S.order).open) return false;
    S.link.enter(S.room, { rejoin: !S.entered });
    S.entered = true;
    return true;
  }

  function waitHTML() {
    var o = S.order || {};
    var status = o.status || 'waiting';
    var tone = status === 'accepted' || status === 'live' ? 'ok' : (status === 'waiting' ? 'wait' : 'muted');
    var room = String(o.room || S.room || '');
    var pretty = room.length === 6 ? room.slice(0, 3) + ' ' + room.slice(3) : room;
    var gate = slotWindow(o);
    return '<div class="od-roomcard">' +
        '<span class="od-roomcard-kicker">' + L('诊室号', 'ROOM CODE') + '</span>' +
        '<div class="od-roomcode">' + esc(pretty) + '</div>' +
        '<p>' + L('把号码告诉医生；医生在医生端点「接入诊室」输入同一号码即可进来。同一局域网的医生端也会自动看到这条预约。', 'Give this code to the doctor. They can also type it under “Join a room”. A clinic desk on the same network sees the booking automatically.') + '</p>' +
        '<button type="button" class="od-copy" data-od-copy="1">' + L('复制诊室号', 'Copy room code') + '</button>' +
      '</div>' +
      '<div class="od-status ' + tone + '"><span class="od-dot"></span>' + esc(STATUS_TEXT[status] || status) +
        '<small>' + (gate.known && !gate.open ? esc(gate.text) : (S.net !== 'online'
          ? L('网络重连中，诊室会保留', 'Reconnecting — your room is kept')
          : (status === 'waiting'
            ? (S.doctorsOnline > 0
              ? L('值班医生在线，正在按提交顺序接诊', 'A doctor is on duty — patients are seen in order')
              : L('医生暂时离线，订单已保存，上线后会立刻收到', 'No doctor online right now. Your paid order is saved and appears the moment one is.'))
            : ''))) + '</small>' +
      '</div>' +
      orderSummaryHTML() +
      '<p class="od-guarantee">' + L('订单已保存到问诊服务：刷新页面、断开重连后回到这个诊室仍可继续；医生接诊前可随时取消并全额退款。', 'Your paid order is stored on the clinic service. After a reload or reconnect you can return to this room; cancel for a full refund before a doctor takes it.') + '</p>' +
      '<div class="od-actions">' +
        '<button type="button" class="btn btn-ghost" data-od-cancel="1">' + L('取消并退款', 'Cancel & refund') + '</button>' +
        '<button type="button" class="btn btn-primary" data-od-close="1">' + L('先返回，诊室保留', 'Back — keep room') + '</button>' +
      '</div>';
  }

  function doneHTML() {
    var o = S.order || {};
    var ended = o.status === 'cancelled';
    return '<div class="od-done">' +
      '<div class="od-done-ico">' + (ended ? '↺' : '✓') + '</div>' +
      '<h3>' + (ended ? L('已取消，全额退款', 'Cancelled — refunded') : L('这次面诊已结束', 'Consult finished')) + '</h3>' +
      '<p>' + (ended ? L('这笔费用会原路退回，通常 1–3 分钟到账（演示环境为即时）。', 'The fee is refunded to the original payment method.') :
        L('医生已结束本次面诊。如果还有问题，可以重新预约一次。', 'The doctor has ended this consult. You can book again if you still have questions.')) + '</p>' +
      orderSummaryHTML() +
      '<div class="od-actions"><button type="button" class="btn btn-primary" data-od-again="1">' + L('再约一次', 'Book again') + '</button></div>' +
    '</div>';
  }

  function panelHTML() {
    var bar = netbarHTML();
    var body;
    if (S.step === 'creating') body = creatingHTML();
    else if (S.step === 'wait') body = waitHTML();
    else if (S.step === 'done') body = doneHTML();
    else if (S.step === 'slot') body = stepSlotHTML();
    else if (S.step === 'pay') body = stepPayHTML();
    else body = stepDoctorHTML();
    return '<div class="od-body">' + bar + body + '</div>';
  }

  /* ---------------- 弹窗 ---------------- */
  function openPanel() {
    WA.openModal({
      title: L('在线医生', 'Online doctor'),
      kicker: L('视频面诊', 'VIDEO CONSULT'),
      body: panelHTML(),
      wide: true,
      dismissible: true
    });
  }

  function modalOpen() {
    var root = document.getElementById('overlay-root');
    return !!(root && root.querySelector('.modal-card'));
  }

  /* 只刷新「问诊面板」自己；用户开着别的弹窗（文章、语音等）时不要覆盖它 */
  function consultModalOpen() {
    return !!document.querySelector('.modal-body > .od-body');
  }

  function repaint() {
    if (!consultModalOpen()) return;
    var body = document.querySelector('.modal-body');
    if (body) body.innerHTML = panelHTML();
  }

  function openConsult() {
    if (S.order && isActive(S.order.status)) {
      /* 已有预约：直接回到诊室通话，不再弹候诊弹窗。
         时段未到 / 医生已结束时，enterRoomNow 会给出提示，这里只把页面切到在线医生。 */
      if (enterRoomNow()) return;
      if (WA.state.screen !== 'consult') WA.go('consult');
      return;
    }
    if (S.step === 'wait' || S.step === 'done' || S.step === 'creating') S.step = 'doctor';
    openPanel();
  }

  /* ---------------- 预约 / 支付 ---------------- */
  function chooseDoctor(id) {
    var d = DOCTORS.filter(function (x) { return x.id === id; })[0];
    if (d) S.doctor = d;
  }

  function chooseSlot(day, value) {
    var list = slotsFor(day).filter(function (s) { return s.value === value; });
    if (!list.length) return;
    var s = list[0];
    S.slot = { label: s.label, start: s.value, date: s.date, immediate: false, value: s.value };
  }

  function pay() {
    if (S.paying) return;
    if (S.net !== 'online') { WA.toast(L('问诊服务未连接，无法支付。', 'Clinic service is offline.'), 'error'); return; }
    S.paying = true;
    repaint();
    setTimeout(function () {
      S.paying = false;
      createOrder();
    }, 900);
  }

  function createOrder() {
    if (!LIVE) { S.bookError = L('缺少问诊组件 wa-live.js', 'wa-live.js missing'); repaint(); return; }
    ensureLink();
    S.step = 'creating';
    S.bookError = '';
    repaint();
    var p = WA.state.profile || {};
    var payload = {
      price: S.doctor.price,
      tier: { name: S.doctor.tier, title: S.doctor.title, minutes: S.doctor.minutes },
      doctor: { id: S.doctor.id, name: S.doctor.name, title: S.doctor.title, dept: L('消化内科', 'Gastroenterology') },
      slot: { label: S.slot.immediate ? L('尽快安排', 'As soon as possible') : S.slot.label, start: S.slot.start || '', date: S.slot.date || '', immediate: !!S.slot.immediate },
      patient: { name: p.name || L('患者', 'Patient'), sex: p.sex || '', age: p.age || '', phone: p.phone || '' },
      case: buildCase()
    };
    S.link.send({ t: 'book', order: payload });
    if (S.bookTimer) clearTimeout(S.bookTimer);
    S.bookTimer = setTimeout(function () {
      if (S.step === 'creating') {
        S.bookError = window.WA_PEER_MODE
          ? L('还没连上医生端 / 信令服务。请确认医生端页面已打开并检查网络，然后重试。', 'No connection to the doctor desk / signalling. Make sure the doctor page is open and check your network, then retry.')
          : L('服务没有响应。请确认本地问诊服务还在运行，然后重试。', 'No response from the clinic service. Make sure the local service is running, then retry.');
        repaint();
      }
    }, 9000);
  }

  function applyOrder(order) {
    if (!order) return;
    S.order = order;
    S.room = order.room || S.room;
    if (order.token) S.token = order.token;
    if (S.link) S.link.remember(S.room, S.token);
    saveLocal();
    if (S.step === 'creating' || S.step === 'done' || S.step === 'doctor' || S.step === 'slot' || S.step === 'pay') {
      S.step = (order.status === 'done' || order.status === 'cancelled' || order.status === 'expired') ? 'done' : 'wait';
    }
    if (order.status === 'done' || order.status === 'cancelled') S.step = 'done';
    if (S.step === 'wait' && isActive(order.status) && S.net === 'online') {
      /* 到预约时间才进诊室 */
      maybeEnterRoom();
    }
    repaint();
    syncDock();
    refreshConsultScreen();
  }

  function cancelOrder() {
    if (!S.order) return;
    var ok = window.confirm(L('取消后全额退款，需要重新预约。确定取消吗？', 'Cancel and refund? You will need to book again.'));
    if (!ok) return;
    S.link.send({ t: 'cancel', room: S.room, token: S.token });
    S.order.status = 'cancelled';
    S.step = 'done';
    repaint();
    syncDock();
    refreshConsultScreen();
    WA.toast(L('已取消，费用原路退回。', 'Cancelled and refunded.'), 'success');
  }

  /* ---------------- 连接 ---------------- */
  function ensureLink() {
    if (S.link || !LIVE) return S.link;
    S.link = new LIVE.Link({ role: 'patient', onMessage: onLinkMessage, onState: onLinkState });
    S.link.remember(S.room, S.token);
    return S.link;
  }

  function onLinkState(st) {
    S.net = st === 'open' ? 'online' : (st === 'connecting' ? 'connecting' : 'offline');
    if (st === 'open' && S.order && isActive(S.order.status) && S.room) {
      maybeEnterRoom();
    }
    if (S.step === 'wait' || S.step === 'pay' || S.step === 'creating') repaint();
    syncDock();
    refreshConsultScreen();
  }

  function onLinkMessage(m) {
    if (!m) return;
    switch (m.t) {
      case 'presence': {
        S.doctorsOnline = typeof m.doctors === 'number' ? m.doctors : 0;
        if (S.step === 'wait') repaint();
        return;
      }
      case 'resumed': {
        var o = m.order;
        if (o) {
          S.order = o;
          S.room = o.room;
          S.entered = false;
          if (o.token) S.token = o.token;
          /* 凭诊室号重进时会拿到新凭证，必须同步给长连接，
             否则紧接着的 enter / 信令会带着旧凭证被服务端踢掉。 */
          if (S.link && S.room) S.link.remember(S.room, S.token);
          saveLocal();
          if (o.status === 'waiting' || o.status === 'accepted' || o.status === 'live') {
            if (S.step !== 'wait') { S.step = 'wait'; }
            if (S.step === 'wait' && document.querySelector('.modal-body')) repaint();
            /* 刷新 / 换页面回来：到时间就重新进诊室 */
            maybeEnterRoom();
          } else if (o.status === 'done' || o.status === 'cancelled') {
            S.step = 'done';
            if (S.call) endCall(false);
          }
          syncDock();
          refreshConsultScreen();
          if (S.pendingJoin) {
            S.pendingJoin = null;
            if (isActive(o.status)) {
              /* 输入诊室号成功后直接进通话层，不经过候诊弹窗 */
              enterRoomNow();
            } else {
              WA.toast(o.status === 'cancelled'
                ? L('这个诊室已取消并退款。', 'This room was cancelled and refunded.')
                : L('这个诊室的面诊已结束。', 'This consult has already ended.'), 'info', 3200);
              if (WA.state.screen !== 'consult') WA.go('consult');
            }
          }
        }
        return;
      }
      case 'booked': {
        if (S.bookTimer) { clearTimeout(S.bookTimer); S.bookTimer = null; }
        S.step = 'wait';
        applyOrder(m.order);
        WA.toast(L('支付成功，诊室已建好。', 'Paid — your room is ready.'), 'success');
        return;
      }
      case 'order': {
        if (!S.order || S.order.room !== m.order.room) { S.order = m.order; }
        else { S.order = m.order; }
        S.room = m.order.room;
        if (m.order.status === 'accepted') {
          if (S.step !== 'wait') S.step = 'wait';
          repaint();
        } else if (m.order.status === 'live') {
          repaint();
        } else if (m.order.status === 'done' || m.order.status === 'cancelled') {
          /* 医生在另一端挂断：把全屏通话层收掉，回到结束页 */
          if (S.call) { endCall(false); } else { S.step = 'done'; repaint(); }
          syncDock();
        } else {
          repaint();
        }
        return;
      }
      case 'room': {
        if (m.peers && m.peers.indexOf('doctor') >= 0) startCallUI();
        return;
      }
      case 'peer': {
        if (m.event === 'join' && m.role === 'doctor') startCallUI();
        else if (m.event === 'left' && m.role === 'doctor') {
          if (S.callPhase === 'connected') {
            endCall(false, true);
          } else if (S.call) {
            /* 还没接通医生就退出去了：诊室保留，等医生回来 */
            setCallText(L('医生暂时离开', 'The doctor stepped away'),
              L('诊室号 ' + esc(S.room) + ' 仍然有效，医生回来会自动重连。', 'Room ' + esc(S.room) + ' is still open; the call reconnects when the doctor returns.'));
            S.callPhase = 'ringing';
          }
          if (S.step === 'wait') repaint();
        }
        return;
      }
      case 'signal': {
        if (S.order && isActive(S.order.status)) {
          startCallUI();
          if (S.call) S.call.signal(m.data);
          if (S.call) S.call.begin();
        }
        return;
      }
      case 'resume-fail': {
        S.pendingJoin = null;
        WA.toast(L('这个诊室号不是你的预约，或预约已结束。', 'That room does not belong to your booking.'), 'error', 3200);
        return;
      }
      case 'error': {
        if (m.code === 'token') { clearLocal(); }
        return;
      }
      default: return;
    }
  }

  /* ---------------- 通话 ---------------- */
  var ICON = {
    mic: '<svg viewBox="0 0 24 24" class="icon"><rect x="9" y="3" width="6" height="11" rx="3" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M5.8 11.5a6.2 6.2 0 0 0 12.4 0M12 17.7V21M9 21h6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
    micOff: '<svg viewBox="0 0 24 24" class="icon"><path d="M4 4l16 16" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><rect x="9" y="3" width="6" height="11" rx="3" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M5.8 11.5a6.2 6.2 0 0 0 9.1 5.4M12 17.7V21M9 21h6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
    cam: '<svg viewBox="0 0 24 24" class="icon"><rect x="3" y="6" width="13" height="12" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="m16 11 5-3v8l-5-3z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>',
    camOff: '<svg viewBox="0 0 24 24" class="icon"><path d="M4 4l16 16" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><rect x="3" y="6" width="13" height="12" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="m16 11 5-3v8l-5-3z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>',
    swap: '<svg viewBox="0 0 24 24" class="icon"><path d="M4 8.5h15M15.5 5 19 8.5 15.5 12M20 15.5H5M8.5 12 5 15.5 8.5 19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    phone: '<svg viewBox="0 0 24 24" class="icon"><path d="M8.1 3.4 10 7.2c.3.6.1 1.3-.4 1.7l-1.3 1c1 2.1 2.7 3.8 4.8 4.8l1-1.3c.4-.5 1.1-.7 1.7-.4l3.8 1.9c.6.3 1 1 .8 1.7l-.5 1.7c-.2.8-1 1.3-1.8 1.2C10.7 19.5 4.5 13.3 3.5 5c-.1-.8.5-1.5 1.2-1.7l1.7-.5c.7-.2 1.4.1 1.7.6Z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>',
    retry: '<svg viewBox="0 0 24 24" class="icon"><path d="M20 11a8 8 0 1 0-2.3 6.4M20 4.5V11h-6.4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  };

  function callHTML() {
    var doc = (S.order && S.order.doctor) || S.doctor;
    return '<div class="odc-top"><strong>' + esc(doc.name || '') + ' · ' + esc(doc.title || '') + '</strong>' +
        '<span class="odc-net" id="odc-net"></span><span class="spacer"></span><span id="odc-timer">00:00</span></div>' +
      '<div class="odc-stage">' +
        '<div class="odc-remote" id="odc-remote">' +
          '<div class="odc-wait" id="odc-wait">' +
            '<span class="odc-spin"></span>' +
            '<strong id="odc-title">' + L('正在接通医生', 'Connecting to the doctor') + '</strong>' +
            '<p id="odc-sub">' + L('诊室号', 'Room') + '</p>' +
            '<div class="odc-room" id="odc-room">' + esc(S.room) + '</div>' +
            '<p class="odc-tip" id="odc-tip">' + L('保持屏幕常亮，接通后会自动显示医生画面。', 'Keep this screen on — the doctor’s video appears automatically.') + '</p>' +
            '<button type="button" class="btn btn-ghost btn-sm odc-retry" id="odc-retry" data-odc-retry="1">' + ICON.retry + L('重新连接', 'Reconnect') + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="odc-local"><video id="odc-local" autoplay playsinline muted></video></div>' +
      '</div>' +
      '<div class="odc-bar">' +
        '<button class="odc-btn" id="odc-mic" type="button">' + ICON.mic + '<small>' + L('静音', 'Mute') + '</small></button>' +
        '<button class="odc-btn" id="odc-cam" type="button">' + ICON.cam + '<small>' + L('摄像头', 'Camera') + '</small></button>' +
        '<button class="odc-btn" id="odc-swap" type="button">' + ICON.swap + '<small>' + L('切换', 'Switch') + '</small></button>' +
        '<button class="odc-btn hangup" id="odc-hang" type="button">' + ICON.phone + '<small>' + L('挂断', 'Hang up') + '</small></button>' +
      '</div>';
  }

  function ensureCallUI() {
    var host = document.getElementById('odc');
    if (host) return host;
    host = document.createElement('div');
    host.className = 'odc';
    host.id = 'odc';
    host.innerHTML = callHTML();
    document.body.appendChild(host);
    document.body.classList.add('modal-open');
    wireCallUI();
    return host;
  }

  function startCallUI() {
    if (S.callPhase === 'ended') return;
    /* 如果还开着问诊弹窗（例如刚支付完 / 用户从别处点进来），直接收起，只留通话层 */
    if (consultModalOpen()) WA.closeModal();
    ensureCallUI();
    if (S.callPhase === 'idle') {
      S.callPhase = 'ringing';
      setCallText(L('医生正在进入诊室', 'The doctor is joining'), L('正在建立点对点视频，请稍候…', 'Setting up the peer-to-peer video…'));
    }
    if (!S.call) {
      S.call = new LIVE.Call({
        role: 'patient',
        room: S.room,
        send: function (d) { if (S.link) S.link.signal(S.room, d); },
        onLocal: function (stream) {
          var v = document.getElementById('odc-local');
          if (v) { v.srcObject = stream; v.play().catch(function () { }); }
        },
        onRemote: function (stream) {
          var box = document.getElementById('odc-remote');
          if (!box) return;
          var wait = document.getElementById('odc-wait');
          if (wait) wait.remove();
          var v = document.getElementById('odc-remote-video');
          if (!v) {
            v = document.createElement('video');
            v.id = 'odc-remote-video';
            v.autoplay = true;
            v.playsInline = true;
            v.setAttribute('playsinline', '');
            v.setAttribute('webkit-playsinline', '');
            box.appendChild(v);
          }
          v.srcObject = stream;
          var showTap = function (label, fn) {
            var old = box.querySelector('.odc-tap');
            if (old) old.remove();
            var b = document.createElement('button');
            b.type = 'button';
            b.className = 'odc-tap';
            b.textContent = label;
            b.addEventListener('click', function () { b.remove(); fn(); });
            box.appendChild(b);
          };
          var play = function () {
            var p = v.play();
            if (p && p.catch) {
              p.catch(function () {
                /* iOS 不允许带声音自动播放：先静音播起来，再提示点一下开声音 */
                v.muted = true;
                v.play().catch(function () { });
                showTap(L('点击开启声音', 'Tap to turn sound on'), function () { v.muted = false; v.play().catch(function () { }); });
              });
            }
          };
          play();
          if (!stream.getVideoTracks().length) {
            var tip = document.createElement('p');
            tip.className = 'odc-notip';
            tip.textContent = L('对方没有开启摄像头（只收到声音）', 'The other side has no camera on (audio only)');
            box.appendChild(tip);
          }
        },
        onState: onCallState,
        onError: function (e) { console.warn('[wa-conn]', e); }
      });
    }
    S.call.begin();
  }

  function setCallText(title, sub) {
    var t = document.getElementById('odc-title');
    var s = document.getElementById('odc-sub');
    if (t && title) t.textContent = title;
    if (s && sub) s.textContent = sub;
  }

  /* 通话走的是直连还是 TURN 中继，右上角标一下 */
  function paintNetBadge() {
    var elx = document.getElementById('odc-net');
    if (!elx || !S.call) return;
    S.call.stats().then(function (s) {
      if (!s || !s.pair) return;
      var relay = s.pair.local.type === 'relay' || s.pair.remote.type === 'relay';
      elx.textContent = relay ? L('中继', 'Relay') : L('直连', 'Direct');
      elx.classList.toggle('is-relay', relay);
      elx.title = relay ? L('视频经过中继服务器', 'Media is relayed') : L('两端点对点直连', 'Peer-to-peer');
    }).catch(function () { });
  }

  function onCallState(st) {
    if (st === 'connected') {
      S.callPhase = 'connected';
      var wait = document.getElementById('odc-wait');
      if (wait) wait.remove();
      var retry = document.getElementById('odc-retry');
      if (retry) retry.style.display = 'none';
      if (!S.timer) {
        S.seconds = 0;
        S.timer = setInterval(function () {
          S.seconds++;
          var t = document.getElementById('odc-timer');
          if (t) t.textContent = pad(Math.floor(S.seconds / 60)) + ':' + pad(S.seconds % 60);
        }, 1000);
      }
      if (S.order) S.order.status = 'live';
      if (S.link) S.link.send({ t: 'live', room: S.room });
      WA.toast(L('视频已接通', 'Connected'), 'success', 1600);
      setTimeout(function () {
        if (document.getElementById('odc-remote-video')) return;
        var box = document.getElementById('odc-remote');
        if (!box || box.querySelector('.odc-notip')) return;
        var tip = document.createElement('p');
        tip.className = 'odc-notip';
        tip.textContent = L('已接通，但没收到对方画面：检查对方的摄像头权限', 'Connected, but no video from the other side — check their camera permission');
        box.appendChild(tip);
      }, 2500);
      setTimeout(paintNetBadge, 1500);
      setTimeout(paintNetBadge, 6000);
      return;
    }
    if (st === 'failed') {
      S.callPhase = 'failed';
      setCallText(L('暂时没接通', 'Not connected yet'), L('网络受限时可以先改用语音。点「重新连接」再试一次。', 'Retry, or continue with audio only.'));
      var r = document.getElementById('odc-retry');
      if (r) r.style.display = '';
      return;
    }
    if (st === 'no-media') {
      setCallText(L('没有摄像头或麦克风权限', 'Camera / microphone blocked'), L('请在浏览器地址栏允许摄像头和麦克风，否则医生看不到也听不到你。', 'Allow camera and microphone in the address bar.'));
      var tip = document.getElementById('odc-tip');
      var url = httpsUrl();
      if (tip && url) {
        tip.innerHTML = L('手机浏览器不允许在 http 页面开摄像头。请改用安全地址重新打开：', 'Phones block the camera on http pages. Reopen with: ') +
          '<b>' + esc(url) + '</b>';
      }
      return;
    }
    if (st === 'offering' || st === 'reconnecting') {
      setCallText(L('正在接通医生', 'Connecting'), L('正在建立点对点视频，请稍候…', 'Setting up the peer-to-peer video…'));
    }
  }

  function wireCallUI() {
    var mic = document.getElementById('odc-mic');
    var cam = document.getElementById('odc-cam');
    var swap = document.getElementById('odc-swap');
    var hang = document.getElementById('odc-hang');
    var retry = document.getElementById('odc-retry');
    if (mic) mic.onclick = function () {
      if (!S.call) return;
      var on = !S.call.micOn;
      S.call.setMic(on);
      this.classList.toggle('is-off', !on);
      this.innerHTML = (on ? ICON.mic : ICON.micOff) + '<small>' + (on ? L('静音', 'Mute') : L('已静音', 'Muted')) + '</small>';
    };
    if (cam) cam.onclick = function () {
      if (!S.call) return;
      var on = !S.call.camOn;
      S.call.setCam(on);
      this.classList.toggle('is-off', !on);
      this.innerHTML = (on ? ICON.cam : ICON.camOff) + '<small>' + (on ? L('摄像头', 'Camera') : L('已关闭', 'Off')) + '</small>';
    };
    if (swap) swap.onclick = function () { if (S.call) S.call.switchCamera(); };
    if (hang) hang.onclick = function () { endCall(true); };
    if (retry) retry.onclick = function () {
      if (!S.call) return;
      S.call.retries = 0;
      S.call.retryOffer();
      setCallText(L('正在重新接通', 'Reconnecting'), L('再等几秒；仍然不行就挂断，用诊室号重新进来。', 'Give it a few seconds. If it still fails, hang up and rejoin with the room code.'));
    };
  }

  function endCall(notify, remote) {
    if (S.timer) { clearInterval(S.timer); S.timer = null; }
    if (S.call) { S.call.close(); S.call = null; }
    S.callPhase = 'ended';
    if (notify && S.link) S.link.send({ t: 'leave', room: S.room });
    var host = document.getElementById('odc');
    if (host) host.remove();
    document.body.classList.remove('modal-open');
    /* 只有医生确认结束才算结束；患者挂断只是离开通话，诊室保留 */
    if (S.order && isActive(S.order.status)) { S.step = 'wait'; } else { S.step = 'done'; }
    reportCallEnd();
    repaint();
    syncDock();
  }

  /* 便于答辩/排查时看到真实链路数据 */
  function reportCallEnd() {
    if (!window.console) return;
    console.log('[consult] 诊室 ' + S.room + ' 通话结束，用时 ' + S.seconds + ' 秒');
  }

  async function reportStats() {
    if (!S.call) return null;
    return S.call.stats();
  }

  /* ---------------- 底部「在线医生」标签页 ---------------- */
  function consultScreenHTML() {
    var o = S.order;
    var active = o && isActive(o.status);
    var gate = o ? slotWindow(o) : { open: true, known: false, text: '' };
    var room = active ? String(o.room || S.room) : '';
    var pretty = room.length === 6 ? room.slice(0, 3) + ' ' + room.slice(3) : room;

    var head = '<header class="page-head"><p class="kicker">' + L('视频面诊', 'VIDEO CONSULT') + '</p>' +
      '<h1>' + L('在线医生', 'Online doctor') + '</h1>' +
      '<p class="lede">' + L('把分诊结果和问卷交给消化内科医生，15–20 分钟视频。支付后拿到诊室号，医生接诊即可通话。', 'Hand your report and questionnaire to a gastroenterologist over a 15–20 minute video call.') + '</p></header>';

    var body;
    if (active) {
      var statusText = STATUS_TEXT[o.status] || o.status;
      body = '<section class="card">' +
        '<h2>' + L('当前预约', 'Current booking') + '</h2>' +
        '<div class="od-roomcode" style="color:var(--green-deep);font-size:30px;letter-spacing:.14em;margin:2px 0 10px">' + esc(pretty) + '</div>' +
        '<div class="qa">' +
          '<div><span>' + L('医生', 'Doctor') + '</span><strong>' + esc((o.doctor && o.doctor.name) || '') + ' · ' + esc((o.doctor && o.doctor.title) || '') + '</strong></div>' +
          '<div><span>' + L('预约时间', 'Time') + '</span><strong>' + esc((o.slot && o.slot.label) || '尽快安排') + '</strong></div>' +
          '<div><span>' + L('状态', 'Status') + '</span><strong>' + esc(statusText) + '</strong></div>' +
          '<div><span>' + L('费用', 'Fee') + '</span><strong>¥' + (o.price || 0) + ' · ' + L('已支付', 'Paid') + '</strong></div>' +
        '</div>' +
        (gate.known && !gate.open ? '<p class="note" style="margin-top:10px;color:var(--amber-deep)">' + esc(gate.text) + '</p>' : '') +
        '<div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap">' +
          '<button type="button" class="btn btn-primary" data-action="consult-enter"' + (gate.known && !gate.open ? ' disabled' : '') + '>' + L('进入诊室', 'Enter room') + '</button>' +
          (o.status === 'waiting' ? '<button type="button" class="btn btn-ghost" data-od-cancel="1">' + L('取消并退款', 'Cancel & refund') + '</button>' : '') +
        '</div>' +
        '<p class="note" style="margin-top:8px">' + L('只有医生在医生端确认结束，这次面诊才算结束；中途退出可以从这里重新进入。', 'The consult ends only when the doctor ends it. You can re-enter here.') + '</p>' +
      '</section>';
    } else {
      body = '<section class="card">' +
        '<h2>' + L('开始一次面诊', 'Start a consult') + '</h2>' +
        '<p class="note">' + L('选择医生和预约时间，支付后会生成 6 位诊室号。', 'Pick a doctor and a time slot; a 6-digit room code is issued after payment.') + '</p>' +
        '<button type="button" class="btn btn-primary btn-block" style="margin-top:12px" data-action="open-consult">' + L('选择医生 · 视频面诊', 'Choose a doctor · video consult') + '</button>' +
      '</section>';
    }

    var join = '<section class="card">' +
      '<h2>' + L('输入诊室号重新进入', 'Re-enter with a room code') + '</h2>' +
      '<p class="note">' + L('不小心退出、关掉页面，输入之前那个 6 位诊室号就能直接回到诊室通话。只要医生还没确认结束，诊室就一直保留。', 'If you left by mistake, type your 6-digit room code to go straight back to the call. The room stays open until the doctor ends it.') + '</p>' +
      '<div class="od-roomjoin" style="margin-top:10px">' +
        '<input id="od-room-input" inputmode="numeric" maxlength="6" placeholder="' + L('6 位诊室号', '6-digit code') + '">' +
        '<button type="button" data-od-join-room="1">' + L('进入', 'Enter') + '</button>' +
      '</div>' +
    '</section>';

    return '<div class="page consult-page">' + head + body + join + '</div>';
  }

  /* 「进入诊室」/ 输入诊室号：不再弹候诊弹窗，直接进全屏通话层 */
  function enterRoomNow() {
    if (!S.order || !isActive(S.order.status)) { openConsult(); return false; }
    var gate = slotWindow(S.order);
    if (!gate.open) { WA.toast(gate.text, 'warn', 3600); return false; }
    /* 不再保留候诊弹窗：直接进全屏通话层 */
    if (modalOpen()) WA.closeModal();
    if (S.callPhase === 'ended' && !S.call) S.callPhase = 'idle';
    ensureCallUI();
    startCallUI();
    maybeEnterRoom();
    S.step = 'wait';
    return true;
  }

  function refreshConsultScreen() {
    if (WA.state && WA.state.screen === 'consult' && WA.screens && WA.screens.consult) {
      WA.go('consult', { replace: true });
    }
  }

  WA.screens.consult = consultScreenHTML;

  /* ---------------- 底部「在线医生」入口 ----------------
     常驻在底部导航上方：
       · 还没预约 → 点开选医生
       · 有预约   → 显示诊室号，点一下回到诊室（医生会收到「患者重新进入」）
       · 已结束   → 再约一次
     这样在别的页面点错了、或者误关了弹窗，都能从这里回来。 */
  function syncDock() {
    /* 悬浮入口已去掉（会挡住小安问答）；在线医生入口放在结果页里 */
    var d = document.getElementById('od-dock');
    if (d) d.remove();
    var c = document.getElementById('od-chip');
    if (c) c.remove();
    document.body.classList.remove('has-od-dock');
  }

  /* ---------------- 本地存储 ---------------- */
  function saveLocal() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        room: S.room, token: S.token, doctorId: S.doctor.id, slot: S.slot, at: Date.now()
      }));
    } catch (e) { /* ignore */ }
  }

  function clearLocal() {
    S.order = null; S.room = ''; S.token = ''; S.step = 'doctor';
    try { localStorage.removeItem(STORE_KEY); } catch (e) { /* ignore */ }
    syncDock();
  }

  function loadLocal() {
    try {
      var raw = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
      if (!raw || !raw.room) return;
      if (Date.now() - (raw.at || 0) > 12 * 3600 * 1000) { localStorage.removeItem(STORE_KEY); return; }
      S.room = raw.room;
      S.token = raw.token || '';
      var d = DOCTORS.filter(function (x) { return x.id === raw.doctorId; })[0];
      if (d) S.doctor = d;
      if (raw.slot) S.slot = raw.slot;
    } catch (e) { /* ignore */ }
  }

  /* ---------------- 事件 ---------------- */
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;

    var doc = t.closest('[data-od-doc]');
    if (doc) { chooseDoctor(doc.getAttribute('data-od-doc')); repaint(); return; }

    var day = t.closest('[data-od-day]');
    if (day) { S.day = Number(day.getAttribute('data-od-day')) || 0; loadSlots(S.day); repaint(); return; }

    var imm = t.closest('[data-od-immediate]');
    if (imm) { S.slot = { label: L('尽快安排', 'As soon as possible'), start: '', date: '', immediate: true }; repaint(); return; }

    var slot = t.closest('[data-od-slot]');
    if (slot) {
      var parts = String(slot.getAttribute('data-od-slot')).split('|');
      chooseSlot(Number(parts[0]) || 0, parts[1]);
      repaint();
      return;
    }

    if (t.closest('[data-od-next]')) {
      if (S.step === 'doctor') { S.step = 'slot'; ensureDay(); loadSlots(S.day); }
      else if (S.step === 'slot') S.step = 'pay';
      repaint();
      return;
    }
    if (t.closest('[data-od-back]')) {
      if (S.step === 'pay') S.step = 'slot';
      else if (S.step === 'slot') S.step = 'doctor';
      repaint();
      return;
    }
    if (t.closest('[data-od-pay]')) { pay(); return; }
    if (t.closest('[data-od-retry]')) { createOrder(); return; }
    if (t.closest('[data-od-join-room]')) {
      var inp = document.getElementById('od-room-input');
      var code = ((inp && inp.value) || '').replace(/\D/g, '');
      if (code.length !== 6) { WA.toast(L('请输入 6 位诊室号', 'Enter a 6-digit room code'), 'warn'); return; }
      if (!S.link) { WA.toast(L('问诊服务未连接', 'Service offline'), 'error'); return; }
      if (code === S.room && S.order) { enterRoomNow(); return; }
      S.pendingJoin = code;
      /* byCode：只要诊室号正确且面诊还没结束，就能重新进入自己的诊室 */
      S.link.send({ t: 'resume', room: code, token: S.token || '', byCode: true });
      WA.toast(L('正在查找诊室 ' + code + '…', 'Looking up room ' + code + '…'), 'info', 2200);
      return;
    }
    if (t.closest('[data-od-copy]')) {
      var text = String(S.room || '');
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          WA.toast(L('诊室号已复制：', 'Room code copied: ') + text, 'success');
        }).catch(function () { WA.toast(L('复制失败，请手动记下：', 'Copy failed: ') + text, 'error'); });
      } else {
        WA.toast(L('诊室号：', 'Room code: ') + text);
      }
      return;
    }
    if (t.closest('[data-od-cancel]')) { cancelOrder(); return; }
    if (t.closest('[data-od-again]')) {
      clearLocal();
      S.step = 'doctor';
      openPanel();
      return;
    }
    if (t.closest('[data-od-close]')) { WA.closeModal(); return; }
  }, true);

  /* ---------------- 启动 ---------------- */
  function boot() {
    loadLocal();
    loadDoctors();
    [0, 1, 2].forEach(loadSlots);
    if (!window.WA_PEER_MODE) {
      fetch(apiUrl('/api/health')).then(function (r) { return r.json(); }).then(function (info) {
        if (info && info.httpsPort) S.httpsPort = info.httpsPort;
        syncDock();
      }).catch(function () { });
    }
    /* 底部入口跟着页面状态走：语言选择页隐藏、进通话层隐藏、回来再出现 */
    /* 每 20 秒看一眼：到预约时间就自动进诊室，候诊页倒计时也跟着刷新 */
    setInterval(function () {
      if (!S.order || !isActive(S.order.status)) return;
      maybeEnterRoom();
      if (S.step === 'wait' && document.querySelector('.od-roomcard')) repaint();
    }, 20000);
    syncDock();
    if (!LIVE) return;
    ensureLink();
    /* 页面隐藏 / 刷新都不断开订单：订单在服务端，回来时重连即可 */
    window.addEventListener('online', function () { if (S.link) S.link.connect(); });
    window.addEventListener('offline', function () { S.net = 'offline'; syncDock(); });
  }

  boot();

  WA.openConsult = openConsult;
  WA.enterRoomNow = enterRoomNow;
  WA.casePayload = buildCase;
  window.__odc = { S: S, stats: reportStats, doctors: DOCTORS };
})();
