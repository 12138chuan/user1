/* =========================================================
   问诊服务地址（两个网页分开部署时用）
   ---------------------------------------------------------
   留空 = 和页面同源：网页由问诊服务自己托管（推荐，最简单）。

   如果用户端、医生端分别放在别的静态空间（比如 GitHub Pages、
   校园服务器、Vercel），就填问诊服务的地址：

     window.WA_CLINIC = {
       base: 'https://clinic.example.com',   // 问诊服务（server.js）的地址
       patientUrl: 'https://app.example.com' // 医生端用：用户端网址，可留空
     };

   也可以不改文件，直接在网址后加参数临时指定：
     https://你的用户端/?api=https://clinic.example.com
   ========================================================= */
window.WA_CLINIC = window.WA_CLINIC || { base: '', patientUrl: '' };
