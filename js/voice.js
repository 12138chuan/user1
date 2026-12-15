/* 胃安 / Weisafety — v5.7 语音层（纯外放 + 温柔女声）
   ------------------------------------------------------------------
   1) 所有「朗读」都是单纯外放：不针对电话、不需要念给调度员听，
      只要求声音大、听得清。音量固定 1.0，语速略慢、音高略柔。
   2) 音色：默认自动挑「温柔女声」，按中文女声优先级排序
      （晓晓 > 晓伊 > 晓妮 > 慧慧 > 瑶瑶 …），显式排除云希/云健等男声；
      用户也可以在面板里手动指定，选择会记住。

   为什么不用神经网络模型（试过，记录在这，别再走一遍）：
     - Kokoro（GitHub hexgrad/kokoro + kokoro-js）：模型仓库里有 zf_xiaoxiao
       中文女声，但 kokoro-js 1.2.1 的语音表只注册了英文
       （af_/am_/bf_/bm_），generate 直接报 “Voice zf_xiaoxiao not found”。
       只能英文，中文 App 用不了。
     - 模型本体 88 MB（q8 是最小档），首次下载久、国内还要过镜像。
     - 而系统里的「晓晓 Online (Natural)」本身就是神经音色，
       零下载、离线可用、质量不低于 82M 的小模型。
   结论：中文场景下，系统神经女声是当前最优解。若以后一定要跑本地模型，
   应当换 sherpa-onnx + 中文 VITS（这条路没验证过，别当成已实现）。
   ------------------------------------------------------------------ */
(function () {
  'use strict';
  const WA = window.WA;
  function L(zh, en) { return WA.L(zh, en); }

  const STORE_KEY = 'wa.voice.v1';
  const CFG = (WA.CONFIG && WA.CONFIG.voice) || {};

  /* 中文女声优先级：越靠前越温柔、越像"陪着你说话" */
  const ZH_FEMALE_ORDER = [
    'xiaoxiao', '晓晓', 'xiaoyi', '晓伊', 'xiaobei', '晓北', 'xiaoni', '晓妮',
    'xiaomeng', '晓梦', 'xiaohan', '晓涵', 'xiaoxuan', '晓萱', 'xiaomo', '晓墨',
    'huihui', '慧慧', 'yaoyao', '瑶瑶', 'ting-ting', 'tingting', '婷婷',
    'meijia', '美佳', 'sinji', '善怡', 'hiujin', '曉臻', 'xiaozhen'
  ];
  const ZH_MALE_ORDER = [
    'yunjian', '云健', 'yunxi', '云希', 'yunyang', '云扬', 'yunxia', '云夏',
    'yunye', '云野', 'yunfeng', '云枫', 'kangkang', '康康', 'yunzhe', '云哲',
    'male', '男声'
  ];
  const EN_FEMALE_ORDER = [
    'jenny', 'aria', 'samantha', 'ava', 'emma', 'michelle', 'sonia', 'libby',
    'maisie', 'natasha', 'clara', 'zira', 'susan', 'hazel', 'female'
  ];
  const EN_MALE_ORDER = ['david', 'mark', 'guy', 'ryan', 'brian', 'andrew', 'christopher', 'eric', 'roger', 'male'];

  const V = {
    voices: [],
    manualURI: '',      // 空 = 自动挑选
    speaking: false,
    lastText: '',
    lastOpts: null
  };

  /* ---------- 持久化 ---------- */
  function loadPref() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return;
      const p = JSON.parse(raw);
      if (typeof p.systemVoiceURI === 'string') V.manualURI = p.systemVoiceURI;
    } catch (err) { /* ignore */ }
  }
  function savePref() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify({ systemVoiceURI: V.manualURI })); } catch (err) { /* ignore */ }
  }

  /* ---------- 音色抓取与排序 ---------- */
  function refreshVoices() {
    try { V.voices = window.speechSynthesis ? (window.speechSynthesis.getVoices() || []) : []; } catch (err) { V.voices = []; }
    return V.voices;
  }

  function waitVoices(ms) {
    return new Promise(function (resolve) {
      const got = refreshVoices();
      if (got.length) { resolve(got); return; }
      let done = false;
      const timer = setInterval(function () {
        if (refreshVoices().length || done) { finish(); }
      }, 120);
      const onchange = function () { if (refreshVoices().length) finish(); };
      function finish() {
        if (done) return;
        done = true;
        clearInterval(timer);
        try { window.speechSynthesis.removeEventListener('voiceschanged', onchange); } catch (e) { /* ignore */ }
        resolve(V.voices);
      }
      try { window.speechSynthesis.addEventListener('voiceschanged', onchange); } catch (e) { /* ignore */ }
      setTimeout(finish, ms || 2000);
    });
  }

  function isZh(v) {
    const lang = String(v.lang || '').toLowerCase();
    return lang.indexOf('zh') === 0 || lang.indexOf('cmn') === 0 || lang === 'zh';
  }
  function isEn(v) { return String(v.lang || '').toLowerCase().indexOf('en') === 0; }

  function indexOfHint(name, list) {
    const n = String(name || '').toLowerCase();
    for (let i = 0; i < list.length; i++) {
      if (n.indexOf(list[i].toLowerCase()) !== -1) return i;
    }
    return -1;
  }

  function shortName(v) {
    return String(v.name || '')
      .replace(/^Microsoft\s+/i, '')
      .replace(/\s*Online\s*\(Natural\)/i, '')
      .replace(/\s*\(Natural\)/i, '')
      .replace(/\s*-\s*Chinese.*$/i, '')
      .replace(/\s*\(.*?\)\s*$/i, '')
      .trim();
  }

  function scoreVoice(v, wantEn) {
    const name = v.name || '';
    const female = indexOfHint(name, wantEn ? EN_FEMALE_ORDER : ZH_FEMALE_ORDER);
    const male = indexOfHint(name, wantEn ? EN_MALE_ORDER : ZH_MALE_ORDER);
    let s = 0;
    if (female >= 0) s += 100 - female;
    if (male >= 0) s -= 150;
    if (/natural|neural|online/i.test(name)) s += 30;   // 神经音色明显更柔和
    if (/microsoft/i.test(name)) s += 6;
    if (wantEn) { if (String(v.lang).toLowerCase() === 'en-us') s += 5; }
    else { if (String(v.lang).toLowerCase() === 'zh-cn') s += 6; }
    if (v.localService) s += 3;
    if (v.default) s += 1;
    return s;
  }

  function candidates() {
    const wantEn = WA.lang() === 'en';
    const pool = V.voices.filter(wantEn ? isEn : isZh);
    const list = (pool.length ? pool : V.voices).slice();
    list.sort(function (a, b) { return scoreVoice(b, wantEn) - scoreVoice(a, wantEn); });
    return list;
  }

  function pickVoice() {
    if (V.manualURI) {
      const picked = V.voices.filter(function (v) { return v.voiceURI === V.manualURI; })[0];
      if (picked) return picked;
    }
    const list = candidates();
    return list.length ? list[0] : null;
  }

  function voiceLabel() {
    const v = pickVoice();
    if (!v) return L('浏览器没有可用音色', 'No voice available');
    return shortName(v);
  }

  /* ---------- 播报 ---------- */
  function setSpeaking(on) {
    V.speaking = !!on;
    WA.state.ui.speaking = !!on;
  }

  WA.speak = function (text, opts) {
    opts = opts || {};
    text = String(text == null ? '' : text);
    if (!text) return false;
    V.lastText = text;
    V.lastOpts = opts;
    if (!window.speechSynthesis) {
      WA.toast(L('这个浏览器不支持语音外放。', 'This browser cannot play speech.'), 'warn');
      return false;
    }
    try {
      if (!opts.append) window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      const wantEn = WA.lang() === 'en';
      u.lang = wantEn ? 'en-US' : 'zh-CN';
      u.rate = opts.rate || (wantEn ? 0.94 : 0.9);    // 慢一点，像在慢慢说
      u.pitch = opts.pitch || (wantEn ? 1.0 : 1.04);  // 略高一点，更柔和
      u.volume = 1;                                    // 外放：永远拉满
      const v = pickVoice();
      if (v) { u.voice = v; u.lang = v.lang || u.lang; }
      u.onstart = function () { setSpeaking(true); };
      u.onend = function () {
        setSpeaking(false);
        if (typeof opts.onEnd === 'function') { try { opts.onEnd(); } catch (err) { /* ignore */ } }
      };
      u.onerror = function () { setSpeaking(false); };
      window.speechSynthesis.speak(u);
      return true;
    } catch (err) {
      setSpeaking(false);
      WA.toast(L('语音外放失败。', 'Could not play speech.'), 'warn');
      return false;
    }
  };

  WA.stopSpeak = function () {
    try { if (window.speechSynthesis) window.speechSynthesis.cancel(); } catch (err) { /* ignore */ }
    setSpeaking(false);
  };

  WA.speechSupported = 'speechSynthesis' in window;

  /* ---------- 音色面板 ---------- */
  function chipsHTML() {
    const list = candidates().slice(0, 8);
    if (!list.length) return '<p class="voice-err">' + L('这个浏览器没有报出中文音色。可以换 Chrome / Edge，或在系统设置里装一个中文语音包。', 'This browser reports no Chinese voices. Try Chrome / Edge, or install a Chinese voice pack.') + '</p>';
    return list.map(function (v) {
      const on = V.manualURI && v.voiceURI === V.manualURI;
      const natural = /natural|neural|online/i.test(v.name);
      return '<button type="button" class="voice-chip' + (on ? ' is-on' : '') + '" data-voice-uri="' + WA.esc(v.voiceURI) + '">' +
        WA.esc(shortName(v)) + (natural ? '<i>' + L('神经', 'neural') + '</i>' : '') +
      '</button>';
    }).join('');
  }

  function panelHTML() {
    return '<div class="voice-panel">' +
      '<p class="voice-intro">' + L('这里只改“外放”的音色。所有语音都只在本机扬声器播放，不会传给电话那头，也不需要念给调度员听。想更响，用手机侧键把媒体音量调大。', 'This only changes the loudspeaker voice. All speech plays on this device only — nothing goes down a phone line, and you do not need to read anything to a dispatcher. Turn the media volume up for louder output.') + '</p>' +

      '<div class="voice-current">' +
        '<span class="vc-icon">' + WA.icon('volume') + '</span>' +
        '<div><small>' + L('当前音色', 'Current voice') + '</small><strong>' + WA.esc(voiceLabel()) + '</strong></div>' +
        '<button type="button" class="btn btn-ghost btn-small" data-voice-auto="1">' + L('自动选择', 'Auto') + '</button>' +
      '</div>' +

      '<p class="voice-sub">' + L('也可以手动指定（点一下即生效，会记住）：', 'Or pick one manually (applies instantly, remembered):') + '</p>' +
      '<div class="voice-chips">' + chipsHTML() + '</div>' +

      '<div class="voice-actions">' +
        '<button type="button" class="btn btn-ghost btn-small" data-voice-test="1">' + WA.icon('volume') + L('试听一句', 'Test a line') + '</button>' +
        '<button type="button" class="btn btn-primary btn-small" data-voice-close="1">' + L('知道了', 'Done') + '</button>' +
      '</div>' +
      '<p class="voice-note">' + L('音色来自系统 / 浏览器自带的中文语音，不下载、不联网、语音不出本机。标「神经」的是系统里的 Natural 音色，最接近真人。', 'Voices come from the system / browser — no download, no network, audio never leaves the device. “neural” marks the system’s Natural voices, which sound closest to a real person.') + '</p>' +
    '</div>';
  }

  function repaint() {
    const root = document.getElementById('overlay-root');
    if (!root) return;
    const body = root.querySelector('.modal-body');
    if (body && root.querySelector('.voice-panel')) body.innerHTML = panelHTML();
    const cur = root.querySelector('.voice-current strong');
    if (cur) cur.textContent = voiceLabel();
  }

  WA.openVoicePanel = function () {
    refreshVoices();
    waitVoices(900).then(function () { repaint(); });
    WA.openModal({
      title: L('外放音色', 'Loudspeaker voice'),
      kicker: L('VOICE', 'VOICE'),
      body: panelHTML(),
      wide: true,
      actions: [{ label: L('关闭', 'Close'), style: 'btn-ghost' }]
    });
  };

  /* 面板事件（捕获阶段，先于全站 data-action 分发） */
  document.addEventListener('click', function (event) {
    const t = event.target;
    if (!t || !t.closest) return;
    const chip = t.closest('[data-voice-uri]');
    const auto = t.closest('[data-voice-auto]');
    const test = t.closest('[data-voice-test]');
    const close = t.closest('[data-voice-close]');
    if (!chip && !auto && !test && !close) return;
    event.preventDefault();

    if (chip) {
      V.manualURI = chip.getAttribute('data-voice-uri') || '';
      savePref();
      repaint();
      WA.speak(L('就用这个声音陪你。哪里不舒服，我们慢慢说。', 'This is the voice I will use. Take your time.'), {});
      return;
    }
    if (auto) {
      V.manualURI = '';
      savePref();
      repaint();
      WA.speak(L('已改回自动选择。', 'Back to automatic.'), {});
      return;
    }
    if (test) {
      WA.speak(L('这是外放试听。需要时把手机音量调大，声音会更清楚。', 'This is a speaker test. Turn the phone volume up if you need it louder.'), {});
      return;
    }
    if (close) { WA.closeModal(); }
  }, true);

  /* ---------- 自检 ---------- */
  WA.VOICE = {
    state: function () {
      return {
        auto: !V.manualURI,
        voice: voiceLabel(),
        voiceURI: (pickVoice() || {}).voiceURI || '',
        zhVoices: V.voices.filter(isZh).length,
        allVoices: V.voices.length,
        speaking: V.speaking,
        supported: WA.speechSupported
      };
    },
    list: function () {
      return candidates().map(function (v, i) {
        return { rank: i + 1, name: v.name, short: shortName(v), lang: v.lang, local: !!v.localService, score: scoreVoice(v, WA.lang() === 'en') };
      });
    },
    pick: function (uri) { V.manualURI = uri || ''; savePref(); return voiceLabel(); },
    test: function (text) { return WA.speak(text || L('外放测试。', 'Speaker test.'), {}); }
  };

  /* ---------- 启动 ---------- */
  loadPref();
  refreshVoices();
  if (document.readyState === 'complete') waitVoices(1200);
  else document.addEventListener('DOMContentLoaded', function () { waitVoices(1200); });
  try {
    if (window.speechSynthesis) window.speechSynthesis.onvoiceschanged = function () { refreshVoices(); };
  } catch (err) { /* ignore */ }
})();
