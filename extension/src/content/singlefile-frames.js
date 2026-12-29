/**
 * content/singlefile-frames.js — 按需注入所有子 iframe 的 SingleFile 帧通信脚本
 *
 * 仅在用户点击「完整页面」时由 background.js 经 chrome.scripting.executeScript({ allFrames: true }) 注入。
 * - 顶层窗口跳过（顶层由 singlefile-capture.js 持有 frameTree）；
 * - 幂等守卫：同一子帧重复注入时直接退出，不叠加 message 监听器与 MutationObserver。
 */

if (typeof window !== 'undefined' && window !== window.top && !globalThis.__pwSingleFileFramesLoaded) {
  globalThis.__pwSingleFileFramesLoaded = true;
  // 使用条件 require 让 esbuild 延迟初始化 single-file-frames，避免顶层窗口或重复注入触发副作用
  require('single-file-core/single-file-frames.js');
}
