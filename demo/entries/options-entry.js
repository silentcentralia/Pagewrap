/**
 * 设置页 iframe 入口（包裹 100% 真实的 extension/src/options/index.js）
 * - 接入父窗口共享 __PW_DEMO_BRIDGE__（chrome.* 与离线 fetch）
 * - 拦截演示域隐私政策链接改由父窗口模态框打开真实 Worker /privacy 页
 * - 提供 flushSave 钩子，关闭设置浮层时立即落盘并触发侧栏实时同步
 */

import './disable-auto-init.js';
import { initOptionsPage } from '../../extension/src/options/index.js';

const bridge = window.parent && window.parent.__PW_DEMO_BRIDGE__;
if (bridge) {
  window.chrome = bridge.chrome;
  window.fetch = bridge.fetch;
}

const api = initOptionsPage(document, window);

// 拦截指向演示服务域的 /privacy 链接，直接在演示浮层中展示真实隐私政策页
document.addEventListener('click', (ev) => {
  const a = ev.target && typeof ev.target.closest === 'function' ? ev.target.closest('a[href]') : null;
  if (!a) return;
  const href = a.getAttribute('href') || '';
  if (href.includes('pagewrap.demo') && bridge && bridge.openUrlModal) {
    ev.preventDefault();
    bridge.openUrlModal(href);
  }
});

if (bridge && bridge.registerOptions) {
  bridge.registerOptions({
    setTheme(theme) {
      document.documentElement.style.colorScheme = theme === 'dark' ? 'dark' : theme === 'light' ? 'light' : 'light dark';
    },
    async flushSave() {
      if (api && typeof api.saveLlm === 'function') {
        await api.saveLlm();
      }
    },
  });
}
