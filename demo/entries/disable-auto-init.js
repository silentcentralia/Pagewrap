/**
 * 必须作为 sidepanel-entry / options-entry 的首个静态 import，
 * 确保在真实扩展入口模块顶层代码执行前即关闭自动初始化并挂载共享 chrome/fetch Shim。
 */
globalThis.__PW_DISABLE_AUTO_INIT = true;

const bridge = window.parent && window.parent.__PW_DEMO_BRIDGE__;
if (bridge) {
  window.chrome = bridge.chrome;
  window.fetch = bridge.fetch;
}
