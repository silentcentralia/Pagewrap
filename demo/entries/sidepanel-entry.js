/**
 * 侧栏 iframe 入口（包裹 100% 真实的 extension/src/panel/sidepanel.js）
 * - 接入父窗口共享的 __PW_DEMO_BRIDGE__（chrome.* 与离线 fetch）
 * - 拦截导出文件下载，转发给工作台导出预览弹窗（支持预览 DSD 抽屉 / Markdown 源码与一键下载）
 * - 启动后将真实侧栏恢复到「开箱即见成品态」（已抓取完整页 + 默认 3 字段 AI 摘要展开 + 1 轮预置问答）
 */

import './disable-auto-init.js';
import { initSidepanel } from '../../extension/src/panel/sidepanel.js';
import {
  state,
  dom,
  hooks,
  showCaptureStatus,
  showSummaryStatus,
  applyCaptureSelection,
  panelUiOf,
  syncQaWebSearchBtn,
  loadConfig,
} from '../../extension/src/panel/state.js';
import { askQa } from '../../extension/src/panel/qa.js';
import { renderAccountState } from '../../extension/src/panel/share.js';
import { INITIAL_QA_TURN } from '../mock-data.js';

const bridge = window.parent && window.parent.__PW_DEMO_BRIDGE__;
if (bridge) {
  window.chrome = bridge.chrome;
  window.fetch = bridge.fetch;

  // 拦截 Blob 导出点击，转交工作台弹窗预览 + 可选真实下载
  const blobByUrl = new Map();
  const origCreateObjectURL = URL.createObjectURL.bind(URL);
  const origRevokeObjectURL = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = function (blob) {
    const u = origCreateObjectURL(blob);
    if (blob instanceof Blob) blobByUrl.set(u, blob);
    return u;
  };
  URL.revokeObjectURL = function (u) {
    setTimeout(() => blobByUrl.delete(u), 2500);
    return origRevokeObjectURL(u);
  };
  const origAnchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (this.hasAttribute('download') && this.href && blobByUrl.has(this.href) && bridge.onExportDownload) {
      const blob = blobByUrl.get(this.href);
      const filename = this.getAttribute('download') || 'pagewrap-export';
      bridge.onExportDownload({ blob, filename, mimeType: blob.type || '' });
      return;
    }
    return origAnchorClick.call(this);
  };

  // 剪贴板降级兜底（适配跨域博客 iframe）
  const origWriteText = navigator.clipboard && navigator.clipboard.writeText
    ? navigator.clipboard.writeText.bind(navigator.clipboard)
    : null;
  if (navigator.clipboard) {
    try {
      Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true,
        value: async (text) => {
          if (origWriteText) {
            try { await origWriteText(text); return; } catch { /* fallback */ }
          }
          const ta = document.createElement('textarea');
          ta.value = String(text || '');
          ta.style.cssText = 'position:fixed;top:-9999px;opacity:0';
          document.body.appendChild(ta);
          ta.select();
          try { document.execCommand('copy'); } finally { ta.remove(); }
        },
      });
    } catch { /* ignore */ }
  }
}

function hydrateInitialFinishedState() {
  if (!bridge || !bridge.payload) return;
  const full = JSON.parse(JSON.stringify(bridge.payload.fullCapture));
  full.mode = 'full';
  full.ownerTabId = state.panelTabId;

  const summary = bridge.getSeededSummary();

  state.currentCapture = full;
  state.currentSummary = summary;
  state.currentFieldSel = null;
  state.currentQa = {
    conversations: [{ sessionId: 'demo-seed-conv', turns: [{ ...INITIAL_QA_TURN }] }],
    activeIndex: 0,
  };
  Object.defineProperty(state.currentQa, 'sceneCapture', {
    value: full,
    writable: true,
    configurable: true,
    enumerable: false,
  });

  applyCaptureSelection('full');
  hooks.showCapturedContent?.({ autoExpand: false, deferPreview: true });
  hooks.renderSummaryFrame?.();
  hooks.renderQaTurns?.();
  hooks.expandFrame?.(dom.summaryHeader, { animate: false });
  showCaptureStatus('抓取完成 · 完整页面（预载）', 'success');
  showSummaryStatus('摘要已生成 · 用时 1.2s', 'success');
}

async function boot() {
  const { bootShell } = await initSidepanel(document, window);
  await bootShell();
  hydrateInitialFinishedState();

  // 当在真实设置页中增删改字段时，同步刷新侧栏快捷字段 chip
  if (window.chrome && window.chrome.storage && window.chrome.storage.onChanged) {
    window.chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.llm && state.currentCapture) {
        const nextFields = (changes.llm.newValue && changes.llm.newValue.fields) || {};
        const merged = {};
        for (const [k, def] of Object.entries(nextFields)) {
          merged[k] = def.enabled !== false;
        }
        state.currentFieldSel = merged;
        hooks.renderFieldChips?.();
      }
    });
  }

  if (bridge && bridge.registerSidepanel) {
    bridge.registerSidepanel({
      setTheme(theme) {
        document.documentElement.style.colorScheme = theme === 'dark' ? 'dark' : theme === 'light' ? 'light' : 'light dark';
      },
      async runQuickQuestion(prompt, opts = {}) {
        if (!dom.qaInput) return;
        if (typeof opts.webSearch === 'boolean') {
          panelUiOf(state.panelTabId).qaWebSearch = opts.webSearch;
          syncQaWebSearchBtn(state.panelTabId);
        }
        dom.qaInput.value = prompt;
        await askQa();
      },
      async resetToInitial() {
        state.configCache = null;
        state.configCache = await loadConfig();
        renderAccountState();
        hydrateInitialFinishedState();
      },
    });
  }
}

boot();
