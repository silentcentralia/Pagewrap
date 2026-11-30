// OverlayScrollbars：隐藏原生滚动条，换成自绘悬浮滚动条——不占布局宽度，滚动条出现/消失不再挤压内容、顶栏不横移。
// 独立脚本（不依赖面板脚本组的 chrome.* 逻辑）：在 OS bundle 之后、popup-core.js 之前执行，作用于 document.body。
(() => {
  const G = (typeof OverlayScrollbarsGlobal !== 'undefined') ? OverlayScrollbarsGlobal : null;
  if (!G || typeof G.OverlayScrollbars !== 'function') return;
  try {
    G.OverlayScrollbars(document.body, {
      scrollbars: { autoHide: 'scroll' }, // 空闲自动隐藏，接近原生悬浮滚动条观感
    });
  } catch (e) {
    /* 库初始化失败不阻断抓取/保存等主体流程 */
  }
})();