/* =========================================================
   胃安 · 问诊连线配置
   ---------------------------------------------------------
   默认（GitHub Pages 直接部署）：
     mode: 'peer'  —— 两个静态网站直接连线。
     医生端页面充当候诊台，两端通过 MQTT-over-WebSocket 公共服务器
     （默认 broker.emqx.io）交换订单、接诊、房间和 WebRTC 信令；
     视频画面是 WebRTC 点对点，不经过服务器。
     不需要第三个「问诊服务」包。

   如果以后改用自建的 Python / Node 问诊服务（WebSocket）：
     mode: 'server'
     base: 'https://你的问诊服务地址'
   填了 base 或网址后加 ?api=... 会自动切回 WebSocket 模式。

   注意：医生端与患者端的 deskId 必须一致。
   ========================================================= */
window.WA_CLINIC = window.WA_CLINIC || {
  mode: 'peer',                              // peer = 纯静态；server = 自建问诊服务
  deskId: 'wsv-desk-weian-2026',             // 医生端候诊台的固定 id（两端必须一致）
  broker: 'wss://broker.emqx.io:8084/mqtt',  // 静态模式的 MQTT 信令地址
  base: '',                                  // 问诊服务地址；peer 模式下留空
  patientUrl: ''                             // 医生端显示的患者端地址；留空自动判断
};
