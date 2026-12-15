/* 胃安 / Weisafety — v5.6 高德地图引擎（A 版）
   依赖：高德地图 JS API 2.0 + key + 安全密钥（见 js/config.js）
   负责：地图画布、附近医院检索（周边搜索）、点标记、路线绘制、地址解析。
   坐标系：
     - WA.state.location 里存的是 WGS-84（浏览器 GPS 原生值）；
     - 高德图面是 GCJ-02，本文件在内部换算，外部一律保持 WGS-84，
       这样结果页的 uri.amap.com 链接、历史记录、导出文本都不会偏移。
   注意：JS API 的 「周边搜索」在个人认证账号下是 5000 次/月（见 README_地图接入.md）。 */
(function () {
  'use strict';
  const WA = window.WA;
  const CFG = (WA.CONFIG && WA.CONFIG.amap) || {};
  const KEY = CFG.key || '';
  const JSCODE = CFG.securityJsCode || '';

  function L(zh, en) { return WA.L(zh, en); }

  /* ---------- 坐标系换算（WGS-84 <-> GCJ-02） ---------- */
  const A = 6378245.0;
  const EE = 0.00669342162296594323;
  const PI = Math.PI;

  function outOfChina(lat, lng) {
    return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
  }
  function tLat(x, y) {
    let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
    r += (20 * Math.sin(y * PI) + 40 * Math.sin(y / 3 * PI)) * 2 / 3;
    r += (160 * Math.sin(y / 12 * PI) + 320 * Math.sin(y * PI / 30)) * 2 / 3;
    return r;
  }
  function tLng(x, y) {
    let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
    r += (20 * Math.sin(x * PI) + 40 * Math.sin(x / 3 * PI)) * 2 / 3;
    r += (150 * Math.sin(x / 12 * PI) + 300 * Math.sin(x / 30 * PI)) * 2 / 3;
    return r;
  }
  function wgsToGcj(lat, lng) {
    if (outOfChina(lat, lng)) return { lat: lat, lng: lng };
    let dLat = tLat(lng - 105, lat - 35);
    let dLng = tLng(lng - 105, lat - 35);
    const radLat = lat / 180 * PI;
    let magic = Math.sin(radLat);
    magic = 1 - EE * magic * magic;
    const sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180) / ((A * (1 - EE)) / (magic * sqrtMagic) * PI);
    dLng = (dLng * 180) / (A / sqrtMagic * Math.cos(radLat) * PI);
    return { lat: lat + dLat, lng: lng + dLng };
  }
  function gcjToWgs(lat, lng) {
    // 反向迭代 3 次收敛到 < 0.05 m（单次迭代会差 2 m 左右）
    if (outOfChina(lat, lng)) return { lat: lat, lng: lng };
    let wLat = lat, wLng = lng;
    for (let i = 0; i < 3; i++) {
      const g = wgsToGcj(wLat, wLng);
      wLat += lat - g.lat;
      wLng += lng - g.lng;
    }
    return { lat: wLat, lng: wLng };
  }

  /* ---------- 加载 SDK ---------- */
  let loadPromise = null;

  function load() {
    if (loadPromise) return loadPromise;
    loadPromise = new Promise(function (resolve, reject) {
      if (!KEY) {
        reject(new Error(L('还没有配置高德 key。打开 js/config.js，把 key 和 securityJsCode 填进去。',
          'No AMap key configured. Open js/config.js and fill in key and securityJsCode.')));
        return;
      }
      if (window.AMap && window.AMap.Map) { resolve(window.AMap); return; }

      // 安全密钥必须在 SDK 之前挂到 window 上（2021-12-02 之后申请的 key 强制要求）
      window._AMapSecurityConfig = window._AMapSecurityConfig || { securityJsCode: JSCODE };

      const plugins = ['AMap.PlaceSearch', 'AMap.Geocoder', 'AMap.Walking', 'AMap.Driving', 'AMap.ToolBar', 'AMap.Scale'];
      const src = 'https://webapi.amap.com/maps?v=' + (CFG.version || '2.0') +
        '&key=' + encodeURIComponent(KEY) +
        '&plugin=' + plugins.join(',');

      let done = false;
      const timer = setTimeout(function () {
        if (done) return;
        done = true;
        reject(new Error(L('高德地图脚本 12 秒内没有加载完成。检查网络，或看 诊断.html 的说明。',
          'The AMap script did not load within 12 seconds. Check your network, or open 诊断.html.')));
      }, 12000);

      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (!window.AMap || !window.AMap.Map) {
          reject(new Error(L('高德脚本加载了，但没有挂出 AMap 对象。多半是 key 被平台限制或域名白名单拦截。',
            'The AMap script loaded but did not expose AMap. The key may be platform-restricted or blocked by a domain whitelist.')));
          return;
        }
        resolve(window.AMap);
      };
      s.onerror = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(new Error(L('高德地图脚本被拦截或网络不通（webapi.amap.com）。国内网络一般正常；如果你在用代理，请放行这个域名。',
          'The AMap script was blocked or unreachable (webapi.amap.com).')));
      };
      document.head.appendChild(s);
    });
    return loadPromise;
  }

  /* ---------- 关键词 ---------- */
  function keywordOf(kw) {
    if (kw === 'er') return '急诊';
    if (kw === 'tcm') return '中医院';
    return '医院';
  }

  function tagOf(poi) {
    const type = String(poi.type || '');
    const parts = type.split(';');
    const last = parts.length > 1 ? parts[parts.length - 1] : parts[0];
    return last || L('医疗机构', 'Medical');
  }

  function is24h(poi) {
    const txt = String((poi.name || '') + ' ' + (poi.type || '') + ' ' + (poi.tag || ''));
    return /急诊|急救|24/.test(txt);
  }

  function navUrl(poi) {
    const pos = poi.location || {};
    return 'https://uri.amap.com/navigation?to=' + pos.lng + ',' + pos.lat + ',' +
      encodeURIComponent(poi.name || L('医院', 'Hospital')) +
      '&mode=walk&callnative=1&src=weian&coordinate=gaode';
  }

  function detectKeyError(container) {
    const txt = (container && container.textContent) || '';
    if (/INVALID_USER_KEY/.test(txt)) return L('key 无效（INVALID_USER_KEY）。去控制台核对 key，或重新申请一个「Web端(JS API)」的 key。', 'Invalid key (INVALID_USER_KEY). Check it in the console, or create a new “Web (JS API)” key.');
    if (/INVALID_USER_SCODE|INVALID_SCODE|SCODE/.test(txt)) return L('安全密钥不对（INVALID_USER_SCODE）。key 与安全密钥必须是同一应用下的一对。', 'Wrong security code (INVALID_USER_SCODE). The key and security code must belong to the same app.');
    if (/USER_DOMAIN_ERROR|INVALID_USER_DOMAIN/.test(txt)) return L('域名不在白名单里（USER_DOMAIN_ERROR）。在控制台把 localhost 和你的部署域名加进去，或把白名单清空。', 'This domain is not whitelisted (USER_DOMAIN_ERROR). Add localhost and your deployed domain, or clear the whitelist.');
    if (/USERKEY_PLAT_NOMATCH/.test(txt)) return L('这个 key 不是 JS API 平台的（USERKEY_PLAT_NOMATCH）。', 'This key is not a JS API key (USERKEY_PLAT_NOMATCH).');
    return '';
  }

  /* ---------- 引擎 ---------- */
  function create(container, ctx) {
    const api = {
      id: 'amap',
      title: '高德地图',
      ready: false,
      user: null,
      map: null,
      userMarker: null,
      accuracyCircle: null,
      markers: [],
      info: null,
      route: null,
      watchId: null,
      following: false,
      onUser: ctx.onUser,
      onPoi: ctx.onPoi,
      onError: ctx.onError,
      onRoute: ctx.onRoute
    };

    const start = wgsToGcj(ctx.lat, ctx.lng);
    api.user = { lat: start.lat, lng: start.lng };

    load().then(function (AMap) {
      const map = new AMap.Map(container, {
        zoom: CFG.zoom || 15,
        center: [start.lng, start.lat],
        viewMode: '2D',
        resizeEnable: true,
        showLabel: true,
        doubleClickZoom: true,
        mapStyle: ctx.dark ? 'amap://styles/dark' : 'amap://styles/normal'
      });
      api.map = map;

      try {
        map.addControl(new AMap.Scale({ position: 'LB' }));
        map.addControl(new AMap.ToolBar({ position: 'RB', liteStyle: true }));
      } catch (err) { /* 控件失败不影响地图 */ }

      map.on('complete', function () {
        api.ready = true;
        // 首次 complete 之后再量一次尺寸：动画/字体加载都可能让容器变宽变窄
        setTimeout(function () { try { map.resize(); } catch (err) { /* ignore */ } }, 60);
        setTimeout(function () { try { map.resize(); } catch (err) { /* ignore */ } }, 700);
      });

      setTimeout(function () {
        const msg = detectKeyError(container);
        if (msg) { api.onError && api.onError(msg); }
      }, 2600);

      api.userMarker = new AMap.Marker({
        position: [start.lng, start.lat],
        content: '<div class="ms-dot"><i></i></div>',
        offset: new AMap.Pixel(-13, -13),
        zIndex: 200,
        bubble: true
      });
      map.add(api.userMarker);

      api.accuracyCircle = new AMap.Circle({
        center: [start.lng, start.lat],
        radius: Math.max(20, ctx.accuracy || 40),
        strokeColor: '#2f5a4a',
        strokeWeight: 1,
        strokeOpacity: 0.5,
        fillColor: '#2f5a4a',
        fillOpacity: 0.1,
        zIndex: 90
      });
      map.add(api.accuracyCircle);
      api.info = new AMap.InfoWindow({ isCustom: false, offset: new AMap.Pixel(0, -26), closeWhenClickMap: true });
    }).catch(function (err) {
      api.onError && api.onError((err && err.message) || L('高德地图加载失败。', 'AMap failed to load.'));
    });

    api.setUser = function (lat, lng, accuracy) {
      const p = wgsToGcj(lat, lng);
      api.user = { lat: p.lat, lng: p.lng };
      if (api.userMarker) api.userMarker.setPosition([p.lng, p.lat]);
      if (api.accuracyCircle) {
        api.accuracyCircle.setCenter([p.lng, p.lat]);
        api.accuracyCircle.setRadius(Math.max(20, accuracy || 40));
      }
      api.onUser && api.onUser({ lat: p.lat, lng: p.lng, wgs: { lat: lat, lng: lng } });
    };

    api.panTo = function (lat, lng, zoom) {
      if (!api.map) return;
      const p = wgsToGcj(lat, lng);
      api.map.setZoomAndCenter(zoom || api.map.getZoom() || 16, [p.lng, p.lat]);
    };

    // 弹层有 260ms 的入场动画，地图如果在动画期间初始化会拿到错误的尺寸
    // （表现：瓦片只铺满容器的一部分，右下角露出底色）。动画结束后重算一次。
    api.resize = function () {
      try { if (api.map) api.map.resize(); } catch (err) { /* ignore */ }
    };

    api.startFollow = function () {
      api.following = true;
      if (api.watchId != null || !navigator.geolocation) return;
      try {
        api.watchId = navigator.geolocation.watchPosition(function (pos) {
          api.setUser(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy);
          if (api.following && api.map) api.map.setCenter([api.user.lng, api.user.lat]);
        }, function () { /* 保留上一个点 */ }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 });
      } catch (err) { /* ignore */ }
    };

    api.stopFollow = function () {
      api.following = false;
      if (api.watchId != null && navigator.geolocation) {
        try { navigator.geolocation.clearWatch(api.watchId); } catch (err) { /* ignore */ }
        api.watchId = null;
      }
    };

    /* ---------- 只收真正的医院 ----------
       高德把社区卫生服务中心、卫生院、诊所都归在「医疗保健服务」下，
       按距离一搜，最近的往往就是这些——但它们没有 120 急诊能力。
       同时，搜「急诊」会把「XX医院急诊楼/急诊科」「急救中心XX分站」也带出来，
       那些不是能走进去挂号的医院。所以这里做三层处理：
         1) 按 POI 类型名过滤：只留「医院」，排除卫生院 / 社区 / 诊所 / 药店 /
            护理院 / 康复 / 养老 / 口腔 / 眼科 / 急救中心分站 / 急诊子科室；
         2) 同一家医院的多个 POI（急诊楼、门诊部、分站）合并成一条；
         3) 半径内不够 6 家时，把半径放大一倍再搜一轮，而不是塞急诊子条目。 */
    const HOSPITAL_EXCLUDE = /卫生院|社区卫生|社区医院|社区|卫生服务|卫生室|卫生站|诊所|门诊部|医务室|药房|药店|医药|保健品|疾病预防|护理院|护理|康复|养老|疗养|特诊|名医|体检|美容|整形|口腔|眼科|动物|宠物|急救中心|急救站|分站|急诊楼|急诊部|急诊科|发热门诊|门急诊/;
    const HOSPITAL_INCLUDE = /医院/;

    function isRealHospital(p) {
      const txt = String(p.type || '') + '|' + String(p.name || '');
      if (HOSPITAL_EXCLUDE.test(txt)) return false;
      return HOSPITAL_INCLUDE.test(txt);
    }

    /* 同一家医院常有多个 POI：门诊楼、急诊楼、住院部、
       “上海市黄浦区香山中医医院” 和 “香山中医医院” 也是同一家。
       做法：去掉括号与楼层/科室后缀，取到「医院」为止，再取末尾 6 个字做键。 */
    function normName(name) {
      return String(name || '')
        .replace(/[（(][^）)]*[）)]/g, '')
        .replace(/(综合楼|门诊楼|急诊楼|住院楼|住院部|大楼|楼|急诊|门诊|病区|院区|分部|分院).*$/, '')
        .replace(/[\s\-—]+$/, '')
        .trim();
    }

    function dedupeKey(name) {
      const n = normName(name).replace(/\s/g, '');
      if (!n) return '';
      const i = n.indexOf('医院');
      const core = i >= 0 ? n.slice(0, i + 2) : n;
      return core.length > 6 ? core.slice(-6) : core;
    }

    function dedupeHospitals(list) {
      const seen = {};
      const out = [];
      list.forEach(function (p) {
        const key = dedupeKey(p.name) || p.id;
        if (seen[key]) return;
        seen[key] = 1;
        out.push(p);
      });
      return out;
    }

    /* 一次周边搜索，返回已归一化的列表 */
    function searchRaw(keyword, opt) {
      const AMap = window.AMap;
      if (!AMap || !AMap.PlaceSearch) {
        return Promise.reject(new Error(L('高德搜索插件没加载出来，稍后重试。', 'The AMap search plugin did not load. Try again shortly.')));
      }
      const comp = (WA.state.location && WA.state.location.components) || {};
      const city = comp.adcode || comp.city || comp.province || '';
      return new Promise(function (resolve, reject) {
        let ps;
        try {
          ps = new AMap.PlaceSearch({
            city: city || undefined,
            citylimit: false,
            pageSize: 50,
            pageIndex: (opt && opt.pageIndex) || 1,
            extensions: 'all',
            type: '',
            autoFitView: false
          });
        } catch (err) {
          reject(new Error(L('搜索对象创建失败：', 'Could not create the search object: ') + err.message));
          return;
        }
        const center = new AMap.LngLat(api.user.lng, api.user.lat);
        const radius = (opt && opt.radius) || 5000;
        let settled = false;
        const timer = setTimeout(function () {
          if (settled) return;
          settled = true;
          reject(new Error(L('高德搜索超时（8 秒）。检查网络或稍后再试。', 'AMap search timed out (8s). Check the network and try again.')));
        }, 8000);

        ps.searchNearBy(keyword, center, radius, function (status, result) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (status === 'complete' && result && result.poiList && result.poiList.pois) {
            resolve(result.poiList.pois.map(function (p) {
              return {
                id: 'am-' + (p.id || Math.random().toString(36).slice(2)),
                // 显示用归一化后的名字：“香山中医医院(中西医协同LAM诊疗部)” → “香山中医医院”
                name: normName(p.name) || p.name || L('未命名医院', 'Unnamed hospital'),
                addr: p.address || (p.pname || '') + (p.cityname || '') + (p.adname || ''),
                tel: p.tel || '',
                lat: p.location ? p.location.lat : null,
                lng: p.location ? p.location.lng : null,
                tag: tagOf(p),
                open24: is24h(p),
                navUrl: navUrl(p),
                raw: p
              };
            }).filter(function (p) { return p.lat != null; }));
            return;
          }
          if (status === 'no_data') { resolve([]); return; }
          const info = (result && (result.info || result.infocode)) || status;
          reject(new Error(L('高德搜索返回：', 'AMap search returned: ') + info));
        });
      });
    }

    function doSearch(kw, opt) {
      const keyword = keywordOf(kw);
      const baseOpt = opt || {};
      const radius = baseOpt.radius || 5000;

      function take(list) { return dedupeHospitals(list.filter(isRealHospital)); }

      return searchRaw(keyword, baseOpt).then(function (p1) {
        const first = take(p1);
        if (first.length >= 8) return first;

        // 一页 50 条里医院不够 → 翻第二页
        return searchRaw(keyword, Object.assign({}, baseOpt, { pageIndex: 2 }))
          .catch(function () { return []; })
          .then(function (p2) {
            const two = take(p1.concat(p2));
            if (two.length >= 8) return two;

            // 还不多 → 把半径放大一倍再来一轮
            return searchRaw(keyword, Object.assign({}, baseOpt, { radius: radius * 2 }))
              .catch(function () { return []; })
              .then(function (p3) {
                const three = take(p1.concat(p2, p3));
                if (three.length) return three;
                return two.length ? two : (first.length ? first : dedupeHospitals(p1));
              });
          });
      });
    }

    // 搜索前先确保 SDK 加载完成：弹层刚打开时 SDK 可能还在路上，
    // 直接报「插件没加载」会让用户以为坏了。
    api.search = function (kw, opt) {
      return load().then(function () { return doSearch(kw, opt); });
    };

    api.setPois = function (pois) {
      if (!api.map || !window.AMap) return;
      const AMap = window.AMap;
      api.markers.forEach(function (m) { api.map.remove(m); });
      api.markers = [];
      pois.forEach(function (p, i) {
        const marker = new AMap.Marker({
          position: [p.lng, p.lat],
          content: '<div class="ms-pin"><span>' + (i + 1) + '</span></div>',
          offset: new AMap.Pixel(-14, -34),
          zIndex: 120 + i,
          extData: { id: p.id }
        });
        marker.on('click', function () { api.onPoi && api.onPoi(p.id); });
        api.map.add(marker);
        api.markers.push(marker);
      });
    };

    api.focusPoi = function (p) {
      if (!api.map) return;
      api.map.setZoomAndCenter(16, [p.lng, p.lat]);
      if (api.info) {
        api.info.setContent(
          '<div class="ms-info"><strong>' + WA.esc(p.name) + '</strong>' +
          (p.addr ? '<span>' + WA.esc(p.addr) + '</span>' : '') +
          (p.distance != null ? '<em>' + Math.round(p.distance) + ' m</em>' : '') +
          '</div>'
        );
        api.info.open(api.map, [p.lng, p.lat]);
      }
    };

    api.fitPois = function (pois) {
      if (!api.map || !api.markers.length) return;
      try {
        // 只框住最近的 6 家：20 个点全 fit 会把地图拉到全市级，街区反而看不清
        const near = api.markers.slice(0, Math.min(6, api.markers.length));
        api.map.setFitView(near, false, [50, 50, 50, 50], 16);
      } catch (err) { /* ignore */ }
    };

    function doRoute(p) {
      const AMap = window.AMap;
      if (!AMap) return Promise.reject(new Error('no-amap'));
      api.clearRoute();
      const origin = new AMap.LngLat(api.user.lng, api.user.lat);
      const dest = new AMap.LngLat(p.lng, p.lat);
      const walk = (p.distance != null ? p.distance : 1500) <= 2000;
      return new Promise(function (resolve, reject) {
        let done = false;
        const timer = setTimeout(function () {
          if (done) return;
          done = true;
          reject(new Error(L('路线规划超时。', 'Route planning timed out.')));
        }, 8000);
        const opts = { map: api.map, hideMarkers: true, autoFitView: true, isOutline: true, outlineColor: '#ffffff' };
        const svc = walk ? new AMap.Walking(opts) : new AMap.Driving(Object.assign({ policy: AMap.DrivingPolicy ? AMap.DrivingPolicy.LEAST_TIME : 0 }, opts));
        api.route = svc;
        svc.search(origin, dest, function (status, result) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (status === 'complete' && result && result.routes && result.routes[0]) {
            const r = result.routes[0];
            const out = {
              mode: walk ? 'walking' : 'driving',
              distance: r.distance,
              duration: r.time,
              poiId: p.id
            };
            api.onRoute && api.onRoute(out);
            if (api.map) api.map.setFitView(null, false, [70, 70, 70, 70]);
            resolve(out);
            return;
          }
          reject(new Error(L('没有规划出路线（', 'No route found (') + status + '）'));
        });
      });
    }

    // 路线同样要等 SDK：用户可能在 SDK 还没到时就连点了「路线」
    api.routeTo = function (p) {
      return load().then(function () { return doRoute(p); });
    };

    api.clearRoute = function () {
      if (api.route) {
        try { api.route.clear(); } catch (err) { /* ignore */ }
        api.route = null;
      }
    };

    api.destroy = function () {
      api.stopFollow();
      api.clearRoute();
      try { if (api.map) api.map.destroy(); } catch (err) { /* ignore */ }
      api.map = null;
      api.markers = [];
    };

    return api;
  }

  /* ---------- 地址 -> 坐标（手动地址时用） ---------- */
  function geocodeAddress(addr) {
    return load().then(function (AMap) {
      return new Promise(function (resolve, reject) {
        const geocoder = new AMap.Geocoder({ city: '全国' });
        geocoder.getLocation(addr, function (status, result) {
          if (status === 'complete' && result && result.geocodes && result.geocodes.length) {
            const pos = result.geocodes[0].location;
            const w = gcjToWgs(pos.lat, pos.lng);
            resolve({ lat: w.lat, lng: w.lng });
            return;
          }
          reject(new Error(L('地址解析失败：', 'Address lookup failed: ') + status));
        });
      });
    });
  }

  /* ---------- 逆地理编码：A 版全部走高德 ----------
     坐标是 WGS-84，高德要 GCJ-02，所以先换算再查，返回时仍按 WGS-84 记录，
     这样外链、历史记录、导出文本都不会偏。 */
  function amapReverse(lat, lng) {
    return load().then(function (AMap) {
      return new Promise(function (resolve, reject) {
        const p = wgsToGcj(lat, lng);
        const geocoder = new AMap.Geocoder({ city: '全国', radius: 900 });
        geocoder.getAddress([p.lng, p.lat], function (status, result) {
          if (status !== 'complete' || !result || !result.regeocode) {
            reject(new Error('amap-regeo-' + status));
            return;
          }
          const rc = result.regeocode;
          const ac = rc.addressComponent || {};
          const city = typeof ac.city === 'string' && ac.city ? ac.city : (ac.province || '');
          const comp = {
            province: ac.province || '',
            city: city,
            district: ac.district || '',
            subdistrict: ac.township || '',
            road: ac.street || (ac.streetNumber && ac.streetNumber.street) || '',
            houseNumber: (ac.streetNumber && ac.streetNumber.number) || '',
            postcode: '',
            country: '中国',
            displayName: rc.formattedAddress || ''
          };
          if (!comp.province && !comp.city && !comp.district) {
            reject(new Error('amap-regeo-empty'));
            return;
          }
          resolve({ provider: 'amap', components: comp, displayName: rc.formattedAddress || '' });
        });
      });
    });
  }

  // 覆盖 core.js 里的默认通道：A 版只用高德，不再请求 BigDataCloud / Photon / OSM
  WA.geocodeOverride = [{ id: 'amap', label: '高德地图', fn: amapReverse }];

  WA.MAPENGINE = {
    id: 'amap',
    title: '高德地图',
    create: create,
    geocodeAddress: geocodeAddress,
    toGcj: wgsToGcj,
    toWgs: gcjToWgs,
    // 引擎自检：给 诊断.html 用
    selfTest: function () {
      return load().then(function (AMap) {
        return new Promise(function (resolve) {
          try {
            const geocoder = new AMap.Geocoder({ city: '全国' });
            geocoder.getAddress([121.4737, 31.2304], function (status, result) {
              resolve({
                ok: status === 'complete',
                status: status,
                address: (result && result.regeocode && result.regeocode.formattedAddress) || '',
                info: (result && (result.info || result.infocode)) || ''
              });
            });
          } catch (err) {
            resolve({ ok: false, status: 'exception', info: err.message });
          }
        });
      }).catch(function (err) {
        return { ok: false, status: 'load-failed', info: (err && err.message) || '' };
      });
    },
    footNote: function () {
      return L('列表只收综合医院、专科医院和急救中心；社区卫生服务中心、卫生院、诊所、药店已排除。医院信息由高德提供，急诊能力以现场公示为准。',
        'Only general hospitals, specialty hospitals and emergency centres are listed; community health centres, clinics and pharmacies are excluded. Hospital data comes from AMap — emergency capacity is as posted on site.');
    }
  };
})();
