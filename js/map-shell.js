/* 胃安 / Weisafety — v5.6 地图外壳（两个版本共用）
   职责：全屏地图弹层、附近医院列表、实时距离与跟随、错误与降级提示。
   本文件不含任何地图 SDK：真正的地图画布由 WA.MAPENGINE 提供，
   高德版见 js/amap.js，开源版见 js/leaflet-map.js。
   两版共用这一层，所以界面、无障碍、降级逻辑完全一致，切换只换引擎。 */
(function () {
  'use strict';
  const WA = window.WA;
  const icon = WA.icon;
  const esc = WA.esc;
  function L(zh, en) { return WA.L(zh, en); }

  const CFG = WA.CONFIG || {};
  const MAPCFG = CFG.map || {};
  const RADIUS = MAPCFG.radius || 5000;

  const S = {
    open: false,
    engine: null,
    pois: [],
    kw: 'hospital',
    busy: false,
    follow: true,
    error: '',
    hint: '',
    activeId: '',
    user: null,
    route: null,
    seq: 0
  };

  const KEYWORDS = [
    { id: 'hospital', zh: '医院', en: 'Hospital' },
    { id: 'er', zh: '急诊', en: 'Emergency' },
    { id: 'tcm', zh: '中医院', en: 'TCM' }
  ];

  /* ---------- 小工具 ---------- */
  function num(v) { return (typeof v === 'number' && isFinite(v)) ? v : null; }

  function coords() {
    const l = WA.state.location || {};
    return { lat: num(l.lat), lng: num(l.lng) };
  }
  function hasCoords() { const c = coords(); return c.lat != null && c.lng != null; }

  function haversine(a, b) {
    if (!a || !b || num(a.lat) == null || num(b.lat) == null) return null;
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad;
    const dLng = (b.lng - a.lng) * rad;
    const s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(s))));
  }

  function fmtDist(m) {
    if (m == null) return '';
    if (m < 1000) return m + ' m';
    return (m / 1000).toFixed(m < 10000 ? 1 : 0) + ' km';
  }

  function labelOf(kw) {
    const k = KEYWORDS.filter(function (x) { return x.id === kw; })[0] || KEYWORDS[0];
    return WA.lang() === 'en' ? k.en : k.zh;
  }

  function providerTitle() {
    return (WA.MAPENGINE && WA.MAPENGINE.title) || L('地图', 'Map');
  }

  function engineReady() {
    return !!(WA.MAPENGINE && typeof WA.MAPENGINE.create === 'function');
  }

  function addressText() {
    const loc = WA.state.location || {};
    return WA.fullAddress(loc) || loc.address || (WA.state.profile && WA.state.profile.address) || '';
  }

  /* ---------- 外壳 DOM ---------- */
  function chipsHTML() {
    return KEYWORDS.map(function (k) {
      return '<button type="button" class="ms-chip' + (S.kw === k.id ? ' is-on' : '') + '" data-action="map-chip" data-kw="' +
        k.id + '" aria-pressed="' + (S.kw === k.id) + '">' + (WA.lang() === 'en' ? k.en : k.zh) + '</button>';
    }).join('');
  }

  function headHTML() {
    const c = coords();
    const loc = WA.state.location || {};
    const region = WA.regionText ? (WA.regionText(loc) || '') : '';
    const acc = loc.accuracy ? ('±' + Math.round(loc.accuracy) + ' m') : '';
    return '<div class="ms-head">' +
      '<div class="ms-head-copy">' +
        '<p class="kicker">' + L('地图 · 附近医院', 'MAP · NEARBY HOSPITALS') + '</p>' +
        '<h2>' + L('按定位找附近医院', 'Find nearby hospitals') + '</h2>' +
        '<p class="ms-sub">' + esc(region || addressText() || L('未定位', 'No location')) +
          (acc ? ' · ' + esc(acc) : '') + ' · ' + L('半径 ', 'radius ') + (RADIUS / 1000) + ' km · ' + esc(providerTitle()) +
        '</p>' +
      '</div>' +
      '<button type="button" class="ms-close" data-action="map-close" aria-label="' + L('关闭地图', 'Close map') + '">' + icon('close') + '</button>' +
    '</div>';
  }

  function stateHTML() {
    if (S.error) {
      return '<div class="ms-state ms-state-error" role="alert">' +
        '<span class="ms-state-icon">' + icon('alert') + '</span>' +
        '<strong>' + L('地图没能加载', 'The map could not load') + '</strong>' +
        '<p>' + esc(S.error) + '</p>' +
        '<div class="ms-state-actions">' +
          '<button type="button" class="btn btn-ghost btn-small" data-action="map-retry">' + icon('refresh') + L('重试', 'Retry') + '</button>' +
          '<a class="btn btn-ghost btn-small" href="' + fallbackHref() + '" target="_blank" rel="noopener">' + L('改用网页搜索', 'Search on the web') + '</a>' +
        '</div>' +
        (S.hint ? '<p class="ms-hint">' + S.hint + '</p>' : '') +
      '</div>';
    }
    if (S.busy) {
      return '<div class="ms-state ms-state-busy" role="status">' +
        '<span class="ms-spinner"></span>' +
        '<strong>' + L('正在搜索附近' + labelOf(S.kw), 'Looking for nearby ' + labelOf(S.kw).toLowerCase()) + '</strong>' +
        '<p>' + L('按当前坐标检索，结果按距离排序。', 'Searching around your coordinates, sorted by distance.') + '</p>' +
      '</div>';
    }
    return '';
  }

  function fallbackHref() {
    const c = coords();
    const q = encodeURIComponent(L('医院', 'hospital') + ' ' + (WA.regionText(WA.state.location) || ''));
    return c.lat != null
      ? 'https://uri.amap.com/search?keyword=' + q + '&center=' + c.lng + ',' + c.lat + '&callnative=0&src=weian&coordinate=wgs84'
      : 'https://uri.amap.com/search?keyword=' + q + '&src=weian';
  }

  function routeHTML() {
    if (!S.route) return '';
    const r = S.route;
    const mode = r.mode === 'walking' ? L('步行', 'Walking') : L('驾车', 'Driving');
    return '<div class="ms-route" role="status">' +
      icon('route') +
      '<div><strong>' + mode + ' ' + fmtDist(r.distance) + '</strong><span>' +
        (r.duration ? L('约 ', 'about ') + Math.max(1, Math.round(r.duration / 60)) + L(' 分钟', ' min') : '') +
        ' · ' + L('到医院门口', 'to the hospital entrance') + '</span></div>' +
      '<button type="button" class="ms-route-x" data-action="map-route-clear" aria-label="' + L('清除路线', 'Clear route') + '">' + icon('close') + '</button>' +
    '</div>';
  }

  function poiHTML(p, i) {
    const d = p.distance != null ? fmtDist(p.distance) : '';
    const tel = String(p.tel || '').replace(/[^\d+\-]/g, '');
    const acts = [];
    // 注意：电话和导航是原生 <a>，不要挂 data-action，
    // 否则会被捕获阶段的处理器 preventDefault 掉，反而拨不出去。
    if (tel) acts.push('<a class="ms-act" href="tel:' + esc(tel) + '">' + icon('phone') + L('电话', 'Call') + '</a>');
    acts.push('<button type="button" class="ms-act" data-action="map-route" data-id="' + esc(p.id) + '">' + icon('route') + L('路线', 'Route') + '</button>');
    if (p.navUrl) acts.push('<a class="ms-act" href="' + esc(p.navUrl) + '" target="_blank" rel="noopener">' + icon('pin') + L('导航', 'Navigate') + '</a>');
    return '<li class="ms-poi' + (S.activeId === p.id ? ' is-active' : '') + '" data-poi="' + esc(p.id) + '">' +
      '<button type="button" class="ms-poi-main" data-action="map-poi" data-id="' + esc(p.id) + '">' +
        '<span class="ms-rank">' + (i + 1) + '</span>' +
        '<span class="ms-poi-copy">' +
          '<strong>' + esc(p.name) + '</strong>' +
          (p.addr ? '<small>' + esc(p.addr) + '</small>' : '') +
          '<span class="ms-poi-meta">' + (d ? '<b data-dist="' + esc(p.id) + '">' + d + '</b>' : '') +
            (p.tag ? '<i>' + esc(p.tag) + '</i>' : '') +
            (p.open24 ? '<i class="is-24">' + L('24 小时', '24h') + '</i>' : '') +
          '</span>' +
        '</span>' +
      '</button>' +
      '<div class="ms-poi-acts">' + acts.join('') + '</div>' +
    '</li>';
  }

  function listHTML() {
    if (S.error || !S.pois.length) return '';
    return '<ol class="ms-list">' + S.pois.map(poiHTML).join('') + '</ol>';
  }

  function footHTML() {
    const extra = (WA.MAPENGINE && WA.MAPENGINE.footNote) ? WA.MAPENGINE.footNote() : '';
    return '<div class="ms-foot">' +
      '<p class="ms-note">' + L('列表只按距离排序，“最近”不等于“最合适”。胸痛、呕血、晕厥请直接去有 24 小时急诊的医院或拨打 120。', 'The list is sorted by distance only. “Closest” is not always “best”. For chest pain, vomiting blood or fainting, go straight to a hospital with 24-hour emergency care, or call 120.') + '</p>' +
      (extra ? '<p class="ms-note ms-note-soft">' + extra + '</p>' : '') +
      '<p class="ms-note ms-note-soft">' + L('坐标只用于本次搜索，不写入历史记录，也不发给除地图服务以外的任何地方。', 'Coordinates are used for this search only. They are not written to history and are not sent anywhere except the map service.') + '</p>' +
    '</div>';
  }

  function sheetHTML() {
    return '<div class="ms-backdrop" data-action="map-close"></div>' +
      '<div class="ms-sheet" role="dialog" aria-modal="true" aria-labelledby="ms-title">' +
        '<div class="ms-top">' + headHTML() +
          '<div class="ms-tools">' +
            '<div class="ms-chips" role="group" aria-label="' + L('搜索类别', 'Search category') + '">' + chipsHTML() + '</div>' +
            '<div class="ms-tools-right">' +
              '<button type="button" class="ms-tool' + (S.follow ? ' is-on' : '') + '" data-action="map-follow" aria-pressed="' + !!S.follow + '">' + icon('locate') + L('实时跟随', 'Live follow') + '</button>' +
              '<button type="button" class="ms-tool" data-action="map-locate">' + icon('refresh') + L('重新定位', 'Re-locate') + '</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="ms-body">' +
          '<div class="ms-canvas-wrap">' +
            '<div class="ms-canvas" id="ms-canvas"></div>' +
            '<div class="ms-overlay" id="ms-overlay">' + stateHTML() + '</div>' +
          '</div>' +
          '<div class="ms-side" id="ms-side">' + sideHTML() + '</div>' +
        '</div>' +
        '<div class="ms-bar">' +
          '<button type="button" class="btn btn-ghost btn-small" data-action="map-close">' + L('关闭', 'Close') + '</button>' +
          '<a class="btn btn-ghost btn-small" href="' + fallbackHref() + '" target="_blank" rel="noopener">' + icon('search') + L('在' + providerTitle() + '里搜', 'Search in ' + providerTitle()) + '</a>' +
        '</div>' +
      '</div>';
  }

  function sideHTML() {
    // 出错时不要再显示「没有搜到结果」——错误层已经说清楚了，重复两句反而让人以为搜过了
    if (S.error) return footHTML();
    const empty = '<div class="ms-empty">' + (S.busy
      ? L('正在检索…', 'Searching…')
      : L('没有搜到结果。可以换一个类别，或检查定位是否准确。', 'No results. Try another category, or check that your location is accurate.')) + '</div>';
    return routeHTML() + (listHTML() || empty) + footHTML();
  }

  /* ---------- 渲染 ----------
     关键：引擎挂载后不能再整体重绘，否则会把地图容器从 DOM 里换掉。
     所以 paint 只重绘「状态层 + 右侧列表」，画布节点保持不动。 */
  function root() { return document.getElementById('overlay-root'); }

  function paint() {
    const el = root();
    if (!el || !S.open) return;
    if (!el.querySelector('.ms-sheet')) { el.innerHTML = sheetHTML(); return; }
    const ov = el.querySelector('#ms-overlay');
    if (ov) ov.innerHTML = stateHTML();
    // 出错时把画布藏起来：否则 SDK 的 canvas 会从半透明错误层下面透出来，看着像半个地图坏了
    const wrap = el.querySelector('.ms-canvas-wrap');
    if (wrap) wrap.classList.toggle('is-error', !!S.error);
    const side = el.querySelector('#ms-side');
    if (side) {
      const keep = side.scrollTop;
      side.innerHTML = sideHTML();
      side.scrollTop = keep;
    }
    el.querySelectorAll('.ms-chip').forEach(function (c) {
      const on = c.getAttribute('data-kw') === S.kw;
      c.classList.toggle('is-on', on);
      c.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const fb = el.querySelector('[data-action="map-follow"]');
    if (fb) {
      fb.classList.toggle('is-on', S.follow);
      fb.setAttribute('aria-pressed', S.follow ? 'true' : 'false');
    }
  }

  function patchDistances() {
    const el = root();
    if (!el) return;
    S.pois.forEach(function (p) {
      const node = el.querySelector('[data-dist="' + p.id + '"]');
      if (node) node.textContent = fmtDist(p.distance);
    });
  }

  function setUser(p) {
    if (!p) return;
    S.user = p;
    let changed = false;
    S.pois.forEach(function (poi) {
      const d = haversine(p, poi);
      if (d != null && d !== poi.distance) { poi.distance = d; changed = true; }
    });
    if (changed) patchDistances();
  }

  /* 引擎创建时机：
     桌面端弹层有 260ms 的入场动画，在动画期间创建高德地图，
     SDK 内部视口会比容器窄 ~100px（表现为右侧一条无瓦片的空白）。
     桌面端等动画结束（320ms），手机端弹层是整屏无动画，可以立刻建。 */
  function mountDelay() {
    try {
      if (window.matchMedia && window.matchMedia('(max-width: 900px)').matches) return 60;
    } catch (err) { /* ignore */ }
    return 320;
  }

  /* ---------- 引擎 ---------- */
  function destroyEngine() {
    if (S.engine && typeof S.engine.destroy === 'function') {
      try { S.engine.destroy(); } catch (err) { /* ignore */ }
    }
    S.engine = null;
  }

  function mountEngine() {
    const canvas = document.getElementById('ms-canvas');
    if (!canvas) return;
    if (!engineReady()) {
      S.error = L('这个版本的 js 里没有找到地图引擎文件（js/amap.js 或 js/leaflet-map.js）。', 'No map engine file found in this build (js/amap.js or js/leaflet-map.js).');
      S.hint = '';
      paint();
      return;
    }
    const c = coords();
    if (c.lat == null) { return; }
    try {
      destroyEngine();
      const engineRef = WA.MAPENGINE.create(canvas, {
        lat: c.lat,
        lng: c.lng,
        accuracy: num((WA.state.location || {}).accuracy) || 0,
        dark: !!(WA.state.settings && WA.state.settings.dark),
        radius: RADIUS,
        onUser: function (p) { setUser(p); },
        onPoi: function (id) { selectPoi(id, false); },
        onError: function (msg) { fail(msg); },
        onRoute: function (r) { S.route = r || null; paint(); }
      });
      S.engine = engineRef;
      engineRef.setUser(c.lat, c.lng, num((WA.state.location || {}).accuracy) || 0);
      // 入场动画 260ms 内初始化地图会拿到错误尺寸，动画结束后重算一次
      setTimeout(function () {
        if (S.engine === engineRef && engineRef.resize) engineRef.resize();
      }, 340);
    } catch (err) {
      fail((err && err.message) || String(err));
    }
  }

  function fail(msg) {
    S.error = msg || L('地图加载失败。', 'The map failed to load.');
    S.busy = false;
    paint();
  }

  /* ---------- 搜索 ---------- */
  function search(kw) {
    S.kw = kw || S.kw;
    S.busy = true;
    S.error = '';
    S.route = null;
    S.pois = [];
    const seq = ++S.seq;
    paint();
    const c = coords();
    if (!S.engine || typeof S.engine.search !== 'function') { S.busy = false; paint(); return; }
    S.engine.search(S.kw, { lat: c.lat, lng: c.lng, radius: RADIUS }).then(function (list) {
      if (seq !== S.seq) return;
      S.busy = false;
      S.pois = (list || []).slice(0, 20);
      // 距离必须在地图引擎的坐标系里算：高德是 GCJ-02，Leaflet 是 WGS-84。
      // 引擎已经换算过的 user 优先，避免 WGS 坐标和 GCJ 结果的 500 m 级误差。
      const base = (S.engine && S.engine.user) ? S.engine.user : (S.user || c);
      S.pois.forEach(function (p) { p.distance = haversine(base, p); });
      S.pois.sort(function (a, b) {
        const da = a.distance == null ? 1e9 : a.distance;
        const db = b.distance == null ? 1e9 : b.distance;
        return da - db;
      });
      paint();
      if (S.engine && S.engine.setPois) S.engine.setPois(S.pois);
      if (S.pois.length && S.engine && S.engine.fitPois) S.engine.fitPois(S.pois);
      if (S.follow) startFollow();
    }).catch(function (err) {
      if (seq !== S.seq) return;
      S.busy = false;
      fail((err && err.message) || L('搜索失败。', 'Search failed.'));
    });
  }

  /* 引擎可能还没挂载（无定位 → 错误态 → 用户点「重新定位」/换类别）。
     这个函数保证「先有引擎，再搜索」；引擎内部会自己等 SDK 加载完。 */
  function ensureAndSearch(kw) {
    if (kw) S.kw = kw;
    if (S.engine) { search(S.kw); return; }
    S.error = '';
    S.busy = true;
    paint();
    setTimeout(function () {
      if (!S.open) return;
      if (!hasCoords()) {
        S.busy = false;
        S.error = L('还没有定位。地图需要坐标才能搜附近医院。', 'No location yet. The map needs coordinates to search nearby hospitals.');
        S.hint = L('点下面的「重新定位」，允许浏览器获取位置即可。', 'Tap “Re-locate” and allow the browser to use your location.');
        paint();
        return;
      }
      mountEngine();
      search(S.kw);
    }, mountDelay());
  }

  function selectPoi(id, fromList) {
    const p = S.pois.filter(function (x) { return x.id === id; })[0];
    if (!p) return;
    S.activeId = id;
    if (fromList === false) {
      const el = root();
      const node = el && el.querySelector('[data-poi="' + id + '"]');
      if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    const el = root();
    if (el) {
      el.querySelectorAll('.ms-poi').forEach(function (n) { n.classList.toggle('is-active', n.getAttribute('data-poi') === id); });
    }
    if (S.engine && S.engine.focusPoi) S.engine.focusPoi(p);
  }

  /* ---------- 跟随 / 定位 ---------- */
  function startFollow() {
    if (!S.engine || typeof S.engine.startFollow !== 'function') return;
    S.engine.startFollow();
    S.follow = true;
  }

  function stopFollow() {
    if (S.engine && typeof S.engine.stopFollow === 'function') S.engine.stopFollow();
    S.follow = false;
  }

  function relocalize() {
    WA.requestLocation({
      onSuccess: function (loc) {
        const c = coords();
        S.error = '';
        if (S.engine) {
          if (S.engine.setUser) S.engine.setUser(c.lat, c.lng, num(loc.accuracy) || 0);
          if (S.engine.panTo) S.engine.panTo(c.lat, c.lng);
          search(S.kw);
        } else {
          ensureAndSearch(S.kw);
        }
        WA.toast(L('已更新到当前位置。', 'Updated to your current location.'), 'success', 2200);
      },
      onError: function () {
        WA.toast(L('定位失败。可以在浏览器设置里允许定位，或手动填写地址。', 'Location failed. Allow location in the browser, or enter an address manually.'), 'warn', 4200);
      }
    });
  }

  /* ---------- 打开 / 关闭 ---------- */
  function openSheet(opts) {
    opts = opts || {};
    if (S.open) { if (opts.kw) ensureAndSearch(opts.kw); return; }
    S.open = true;
    S.error = '';
    S.hint = '';
    S.route = null;
    S.activeId = '';
    S.kw = opts.kw || 'hospital';
    S.follow = true;
    S.busy = true;   // 首帧就显示「正在搜索」，避免闪一下「没有结果」
    const el = root();
    if (!el) return;
    paint();
    document.body.classList.add('modal-open');
    WA.modalState = { mapSheet: true, onClose: teardown };

    if (!hasCoords()) {
      const addr = addressText();
      if (addr && WA.MAPENGINE && typeof WA.MAPENGINE.geocodeAddress === 'function') {
        S.busy = true;
        paint();
        WA.MAPENGINE.geocodeAddress(addr).then(function (pt) {
          if (!S.open) return;
          if (!pt) { S.busy = false; S.error = L('没有坐标，也解析不了你填写的地址。请点「重新定位」，或在设置里填写更完整的地址。', 'No coordinates, and your address could not be resolved. Tap “Re-locate”, or enter a fuller address in settings.'); paint(); return; }
          WA.state.location.lat = pt.lat;
          WA.state.location.lng = pt.lng;
          S.user = { lat: pt.lat, lng: pt.lng };
          mountEngine();
          search(S.kw);
        }).catch(function () {
          S.busy = false;
          S.error = L('没有坐标，也解析不了你填写的地址。请点「重新定位」。', 'No coordinates, and your address could not be resolved. Tap “Re-locate”.');
          paint();
        });
        return;
      }
      S.busy = false;
      S.error = L('还没有定位。地图需要坐标才能搜附近医院。', 'No location yet. The map needs coordinates to search nearby hospitals.');
      S.hint = L('点下面的「重新定位」，允许浏览器获取位置即可。', 'Tap “Re-locate” and allow the browser to use your location.');
      paint();
      return;
    }

    setTimeout(function () {
      if (!S.open) return;
      mountEngine();
      search(S.kw);
    }, mountDelay());
  }

  function teardown() {
    stopFollow();
    destroyEngine();
    S.open = false;
    S.pois = [];
    S.error = '';
    S.route = null;
    S.activeId = '';
    S.user = null;
    S.busy = false;
    S.seq++;
  }

  function closeSheet() {
    if (!S.open) return;
    teardown();
    const el = root();
    if (el) el.innerHTML = '';
    document.body.classList.remove('modal-open');
    if (WA.modalState && WA.modalState.mapSheet) WA.modalState = null;
  }

  /* ---------- 事件（捕获阶段，先于全站 data-action 分发） ---------- */
  function onClickCapture(event) {
    const t = event.target;
    if (!t || !t.closest) return;
    const hit = t.closest('[data-action]');
    if (!hit) return;
    const action = hit.getAttribute('data-action');
    if (action.indexOf('map-') !== 0) return;
    if (action === 'map-open') {
      event.preventDefault();
      event.stopPropagation();
      openSheet({ kw: hit.getAttribute('data-kw') || 'hospital' });
      return;
    }
    // 其余 map-* 只在自己的弹层里接管，避免误伤页面其它按钮
    if (!hit.closest('.ms-sheet') && !hit.classList.contains('ms-backdrop')) return;
    event.preventDefault();
    event.stopPropagation();
    switch (action) {
      case 'map-close': closeSheet(); return;
      case 'map-chip': if (hit.dataset.kw) ensureAndSearch(hit.dataset.kw); return;
      case 'map-follow':
        if (S.follow) { stopFollow(); } else { startFollow(); }
        paint();
        return;
      case 'map-locate': relocalize(); return;
      case 'map-retry': ensureAndSearch(S.kw); return;
      case 'map-poi': if (hit.dataset.id) selectPoi(hit.dataset.id, false); return;
      case 'map-route':
        if (hit.dataset.id && S.engine && S.engine.routeTo) {
          const poi = S.pois.filter(function (x) { return x.id === hit.dataset.id; })[0];
          if (poi) {
            hit.classList.add('is-busy');
            S.engine.routeTo(poi).then(function () {
              hit.classList.remove('is-busy');
            }).catch(function () {
              hit.classList.remove('is-busy');
              WA.toast(L('画不出路线，可以点「导航」在外部地图里打开。', 'Could not draw the route — tap “Navigate” to open it in an external map.'), 'warn', 3600);
            });
          }
        }
        return;
      case 'map-route-clear':
        S.route = null;
        if (S.engine && S.engine.clearRoute) S.engine.clearRoute();
        paint();
        return;
      default: return;
    }
  }

  document.addEventListener('click', onClickCapture, true);

  document.addEventListener('keydown', function (event) {
    if (!S.open) return;
    if (event.key === 'Escape') { event.preventDefault(); closeSheet(); }
  });

  /* ---------- 对外 ---------- */
  WA.openHospitalMap = function (opts) { openSheet(opts); };
  WA.closeHospitalMap = closeSheet;
  WA.mapSheetOpen = function () { return S.open; };

  // 诊断用：不改状态，只报告环境
  WA.MAPDIAG = WA.MAPDIAG || {};
  WA.MAPDIAG.haversine = haversine;
  WA.MAPDIAG.engine = function () { return S.engine; };
  WA.MAPDIAG.shell = function () {
    return {
      open: S.open,
      keyword: S.kw,
      pois: S.pois.length,
      engine: (WA.MAPENGINE && WA.MAPENGINE.id) || 'none',
      title: providerTitle(),
      follow: S.follow,
      error: S.error,
      hasCoords: hasCoords()
    };
  };
})();
