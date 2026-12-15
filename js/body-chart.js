/* 胃安 — 2D 分区人体图
 *
 * 使用 assets/body-chart.jpg 这张静态图片，按下表位置铺编号按钮。
 * 没有 3D 模型、没有 WebGL、没有外部查看器。
 * 这里只做两件事：标记当前选中的部位、在整页重渲染后重新同步选中态。
 */
(function () {
  'use strict';
  var WA = window.WA;

  function currentLocation() {
    try {
      return WA.state.mild.answers.location;
    } catch (e) { return null; }
  }

  function markActive(root) {
    var sel = currentLocation();
    var spots = root.querySelectorAll('.body-spot');
    Array.prototype.forEach.call(spots, function (b) {
      var on = b.getAttribute('data-id') === sel;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function sync() {
    var root = document.querySelector('.body-chart');
    if (root) markActive(root);
  }

  /* 包一层渲染：innerHTML 重建后再把选中态同步回来 */
  var origAll = WA.renderAll;
  WA.renderAll = function () {
    var r = origAll.apply(this, arguments);
    try { sync(); } catch (e) { /* ignore */ }
    return r;
  };

  var origScreen = WA.renderScreen;
  WA.renderScreen = function () {
    var r = origScreen.apply(this, arguments);
    try { sync(); } catch (e) { /* ignore */ }
    return r;
  };
})();
