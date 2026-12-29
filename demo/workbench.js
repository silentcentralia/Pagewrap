/**
 * Pagewrap 单 HTML 交互式工作台主控脚本
 * - 左侧：元演示双语假网页（锁定展示，支持真实 resolveLiveAnchor 平滑滚动与高亮脉冲）
 * - 右侧：100% 真实 sidepanel.html 侧栏（iframe srcdoc 同源运行）
 * - 浮层：全屏模态框承载真实 options.html、真实 Worker /app /login /privacy、真实 DSD 分享成品页与导出预览
 * - 全场景统一极简浏览器窗框（适配 GitHub Pages 独立访问与博客 iframe 嵌入，支持 ?theme=light|dark 与窄屏切换）
 */

import { resolveLiveAnchor } from '../extension/src/content/anchor.js';
import { createDemoBridge } from './demo-shim.js';
import { DEMO_QUICK_QUESTIONS } from './mock-data.js';

const PAYLOAD = window.__PW_DEMO_PAYLOAD__;

const els = {
  root: document.documentElement,
  articleFrame: document.getElementById('articleFrame'),
  sidepanelFrame: document.getElementById('sidepanelFrame'),
  splitter: document.getElementById('splitter'),
  sidepanelPane: document.getElementById('sidepanelPane'),
  articlePane: document.getElementById('articlePane'),
  themeBtn: document.getElementById('themeBtn'),
  resetBtn: document.getElementById('resetBtn'),
  fullscreenBtn: document.getElementById('fullscreenBtn'),
  quickAskBtn: document.getElementById('quickAskBtn'),
  quickAskMenu: document.getElementById('quickAskMenu'),
  mobileTabArticle: document.getElementById('mobileTabArticle'),
  mobileTabPanel: document.getElementById('mobileTabPanel'),
  modalBackdrop: document.getElementById('demoModal'),
  modalTitle: document.getElementById('modalTitle'),
  modalSub: document.getElementById('modalSub'),
  modalToolbar: document.getElementById('modalToolbar'),
  modalBody: document.getElementById('modalBody'),
  modalCloseBtn: document.getElementById('modalCloseBtn'),
  toast: document.getElementById('demoToast'),
};

let currentTheme = detectInitialTheme();
let activeModalType = null;
let toastTimer = null;

function detectInitialTheme() {
  try {
    const params = new URLSearchParams(window.location.search);
    const t = (params.get('theme') || '').toLowerCase();
    if (t === 'dark' || t === 'light') return t;
  } catch { /* ignore */ }
  try {
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
  } catch { /* ignore */ }
  return 'light';
}

function showToast(msg) {
  if (!els.toast) return;
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2200);
}

function applyThemeToDoc(doc, theme) {
  if (!doc || !doc.documentElement) return;
  doc.documentElement.setAttribute('data-theme', theme);
  doc.documentElement.style.colorScheme = theme;
}

function applyTheme(theme) {
  currentTheme = theme === 'dark' ? 'dark' : 'light';
  applyThemeToDoc(document, currentTheme);
  if (els.themeBtn) {
    els.themeBtn.textContent = currentTheme === 'dark' ? '☀' : '☾';
    els.themeBtn.title = currentTheme === 'dark' ? '切换浅色模式' : '切换深色模式';
    els.themeBtn.setAttribute('aria-label', els.themeBtn.title);
  }
  try {
    if (els.articleFrame && els.articleFrame.contentDocument) {
      applyThemeToDoc(els.articleFrame.contentDocument, currentTheme);
    }
  } catch { /* ignore */ }
  const sp = bridge && bridge.getSidepanel();
  if (sp && sp.setTheme) sp.setTheme(currentTheme);
  const opt = bridge && bridge.getOptions();
  if (opt && opt.setTheme) opt.setTheme(currentTheme);
}

function setMobileView(view) {
  const showPanel = view === 'panel';
  document.body.dataset.mobileView = showPanel ? 'panel' : 'article';
  if (els.mobileTabArticle) els.mobileTabArticle.classList.toggle('active', !showPanel);
  if (els.mobileTabPanel) els.mobileTabPanel.classList.toggle('active', showPanel);
}

function jumpToAnchorInArticle(msg) {
  const doc = els.articleFrame && els.articleFrame.contentDocument;
  if (!doc || !doc.body) return false;
  const chain = Array.isArray(msg.candidates) && msg.candidates.length
    ? msg.candidates
    : [{ id: msg.id, text: msg.text }];
  const cache = new Map();
  let el = null;
  for (const c of chain) {
    if (!c) continue;
    el = resolveLiveAnchor(c.id, c.text, cache, doc);
    if (el) break;
  }
  if (!el) return false;

  // 窄屏时点大纲自动切回原网页查看定位效果
  if (window.innerWidth < 860) {
    setMobileView('article');
  }
  try {
    el.style.scrollMarginTop = '76px';
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch {
    el.scrollIntoView();
  }
  el.classList.remove('pw-demo-anchor-flash');
  void el.offsetWidth;
  el.classList.add('pw-demo-anchor-flash');
  return true;
}

function triggerRealDownload(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType || 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }, 1500);
  }
}

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback */ }
  const ta = document.createElement('textarea');
  ta.value = String(text || '');
  ta.style.cssText = 'position:fixed;top:-9999px;opacity:0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

/**
 * 为真实 Worker 页面（/app、/login、/privacy）注入极简桥接脚本，使其 fetch 与站内跳转走工作台模拟层
 */
function buildBridgedWorkerPageHtml(path) {
  const raw = (PAYLOAD.workerPages && PAYLOAD.workerPages[path]) || '<!DOCTYPE html><html><body>Not Found</body></html>';
  const bridgeScript = `<script>
(function () {
  var b = window.parent && window.parent.__PW_DEMO_BRIDGE__;
  if (!b) return;
  window.fetch = b.fetch;
  // 拦截 location.href = '/login' 或 '/app' 站内导航
  var nav = function (p) {
    if (b.openUrlModal) b.openUrlModal('https://account.pagewrap.demo' + p);
  };
  document.addEventListener('click', function (ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!a) return;
    var href = a.getAttribute('href') || '';
    if (href.startsWith('/') || href.includes('pagewrap.demo')) {
      ev.preventDefault();
      if (b.openUrlModal) b.openUrlModal(href.startsWith('/') ? 'https://account.pagewrap.demo' + href : href);
    }
  });
  window.__pwDemoNav = nav;
})();
<\/script>`;

  // 替换真实 Worker 脚本里的 location.href = '/login' / '/app' 为父窗口模态框切换
  const patched = raw
    .replace(/location\.href\s*=\s*(['"])(\/[^'"]+)\1/g, 'window.__pwDemoNav($1$2$1)')
    .replace(/<script\b[^>]*>/i, (m) => bridgeScript + m);

  if (patched === raw) {
    return raw.replace(/<\/head>/i, bridgeScript + '</head>');
  }
  return patched;
}

function openModal({ type, title, sub = '', toolbarNodes = [], contentNode }) {
  activeModalType = type;
  els.modalTitle.textContent = title;
  els.modalSub.textContent = sub;
  els.modalSub.hidden = !sub;
  els.modalToolbar.replaceChildren(...toolbarNodes);
  els.modalBody.replaceChildren(contentNode);
  els.modalBackdrop.hidden = false;
  document.body.classList.add('modal-open');
}

async function closeModal() {
  if (els.modalBackdrop.hidden) return;
  if (activeModalType === 'options') {
    await bridge.flushOptionsIfOpen();
    bridge.registerOptions(null);
  }
  activeModalType = null;
  els.modalBackdrop.hidden = true;
  els.modalBody.replaceChildren();
  els.modalToolbar.replaceChildren();
  document.body.classList.remove('modal-open');
}

function makeModalBtn(label, cls, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'modal-btn ' + (cls || '');
  btn.textContent = label;
  btn.addEventListener('click', onClick);
  return btn;
}

function openOptionsModal() {
  const frame = document.createElement('iframe');
  frame.className = 'modal-iframe';
  frame.title = 'Pagewrap 设置';
  frame.addEventListener('load', () => {
    try { applyThemeToDoc(frame.contentDocument, currentTheme); } catch { /* ignore */ }
  });
  frame.srcdoc = PAYLOAD.optionsHtml;
  openModal({
    type: 'options',
    title: '扩展设置',
    sub: '修改会实时同步至右侧侧栏',
    contentNode: frame,
  });
}

function openWorkerPageModal(path) {
  const normalized = path === '/login' || path === '/privacy' ? path : '/app';
  const titles = {
    '/app': '我的剪辑',
    '/login': '管理员登录（演示环境输入任意密码即可登录）',
    '/privacy': '隐私政策',
  };
  const frame = document.createElement('iframe');
  frame.className = 'modal-iframe';
  frame.title = titles[normalized];
  frame.srcdoc = buildBridgedWorkerPageHtml(normalized);
  openModal({
    type: 'worker-page',
    title: titles[normalized],
    sub: 'https://account.pagewrap.demo' + normalized,
    contentNode: frame,
  });
}

function openHtmlArtifactModal({ title, sub, html, filename, isFullPage }) {
  const wrap = document.createElement('div');
  wrap.className = 'artifact-wrap';

  const iframe = document.createElement('iframe');
  iframe.className = 'modal-iframe';
  // 故意不授 allow-scripts，真实复现内容域 script-src 'none' 下纯 CSS DSD 悬浮抽屉原生运行！
  iframe.setAttribute('sandbox', 'allow-same-origin');
  iframe.title = title;
  iframe.srcdoc = html;

  const codeWrap = document.createElement('pre');
  codeWrap.className = 'artifact-code';
  codeWrap.textContent = html;
  codeWrap.hidden = true;

  wrap.append(iframe, codeWrap);

  const previewTab = makeModalBtn('成品预览', 'seg active', () => {
    iframe.hidden = false;
    codeWrap.hidden = true;
    previewTab.classList.add('active');
    sourceTab.classList.remove('active');
  });
  const sourceTab = makeModalBtn('HTML 源码', 'seg', () => {
    iframe.hidden = true;
    codeWrap.hidden = false;
    sourceTab.classList.add('active');
    previewTab.classList.remove('active');
  });

  const toolbar = [previewTab, sourceTab];
  if (filename) {
    toolbar.push(makeModalBtn('下载到本地', 'primary', () => {
      triggerRealDownload(html, filename, 'text/html;charset=utf-8');
      showToast('已开始下载 ' + filename);
    }));
  }

  openModal({
    type: 'share-preview',
    title,
    sub: isFullPage ? `${sub} · 点击页面右侧「AI 总结」小标签可展开总结抽屉` : sub,
    toolbarNodes: toolbar,
    contentNode: wrap,
  });
}

function openMarkdownExportModal({ filename, content }) {
  const codeWrap = document.createElement('pre');
  codeWrap.className = 'artifact-code';
  codeWrap.textContent = content;

  const copyBtn = makeModalBtn('复制 Markdown', '', async () => {
    const ok = await copyText(content);
    showToast(ok ? '已复制 Markdown 到剪贴板' : '复制失败，请手动选中复制');
  });
  const dlBtn = makeModalBtn('下载 .md 到本地', 'primary', () => {
    triggerRealDownload(content, filename, 'text/markdown;charset=utf-8');
    showToast('已开始下载 ' + filename);
  });

  openModal({
    type: 'export-md',
    title: '离线导出预览 · Markdown',
    sub: `${filename} · ${(new Blob([content]).size / 1024).toFixed(1)} KB`,
    toolbarNodes: [copyBtn, dlBtn],
    contentNode: codeWrap,
  });
}

function openUrlModal(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url) return;

  // 匹配分享短链
  const share = bridge.getShareByUrl(url);
  if (share) {
    const hasDsd = share.html.includes('shadowrootmode="open"');
    openHtmlArtifactModal({
      title: `公开分享成品页 · ${share.shortId}`,
      sub: share.shareUrl,
      html: share.html,
      filename: null,
      isFullPage: hasDsd,
    });
    return;
  }

  // 匹配账户域页面（/app /login /privacy）
  try {
    const u = new URL(url, 'https://account.pagewrap.demo');
    if (u.hostname.endsWith('pagewrap.demo')) {
      if (u.pathname === '/app' || u.pathname === '/login' || u.pathname === '/privacy') {
        openWorkerPageModal(u.pathname);
        return;
      }
    }
  } catch { /* ignore */ }

  // 外部真实链接（如 GitHub 仓库）正常新标签打开
  if (/^https?:\/\//i.test(url) && !url.includes('pagewrap.demo')) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return;
  }
  showToast('演示链接：' + url);
}

async function openExportModal({ blob, filename, mimeType }) {
  const text = await blob.text();
  const isHtml = filename.toLowerCase().endsWith('.html') || String(mimeType).includes('html');
  if (isHtml) {
    const hasDsd = text.includes('shadowrootmode="open"');
    openHtmlArtifactModal({
      title: '离线导出预览 · 单文件 HTML',
      sub: `${filename} · ${(blob.size / 1024).toFixed(1)} KB`,
      html: text,
      filename,
      isFullPage: hasDsd,
    });
  } else {
    openMarkdownExportModal({ filename, content: text });
  }
}

// 初始化共享 Bridge 并挂载到 window.__PW_DEMO_BRIDGE__
const bridge = createDemoBridge(PAYLOAD, {
  jumpToAnchor: jumpToAnchorInArticle,
  openOptionsModal,
  openUrlModal,
  openExportModal,
});
window.__PW_DEMO_BRIDGE__ = bridge;

// 渲染左侧元演示双语假网页与右侧真实侧栏
els.articleFrame.addEventListener('load', () => {
  try {
    const doc = els.articleFrame.contentDocument;
    applyThemeToDoc(doc, currentTheme);
    if (doc) {
      // 防御性拦截：禁止假网页内任何链接或表单触发 iframe 导航导致工作台嵌套
      doc.addEventListener('click', (ev) => {
        const target = ev.target && typeof ev.target.closest === 'function'
          ? ev.target.closest('a[href], area[href], button, input, select, textarea')
          : null;
        if (target) ev.preventDefault();
      }, true);
      doc.addEventListener('submit', (ev) => ev.preventDefault(), true);
    }
  } catch { /* ignore */ }
});
els.articleFrame.srcdoc = PAYLOAD.articleLiveHtml;

els.sidepanelFrame.addEventListener('load', () => {
  try { applyThemeToDoc(els.sidepanelFrame.contentDocument, currentTheme); } catch { /* ignore */ }
});
els.sidepanelFrame.srcdoc = PAYLOAD.sidepanelHtml;

// 快捷示例提问下拉
if (els.quickAskBtn && els.quickAskMenu) {
  for (const item of DEMO_QUICK_QUESTIONS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'quick-menu-item';
    btn.innerHTML = `<span class="qm-label"></span>${item.webSearch ? '<span class="qm-tag">联网</span>' : ''}`;
    btn.querySelector('.qm-label').textContent = item.label;
    btn.addEventListener('click', async () => {
      els.quickAskMenu.hidden = true;
      els.quickAskBtn.setAttribute('aria-expanded', 'false');
      if (window.innerWidth < 860) setMobileView('panel');
      const sp = bridge.getSidepanel();
      if (sp && sp.runQuickQuestion) {
        await sp.runQuickQuestion(item.prompt, { webSearch: item.webSearch });
      }
    });
    els.quickAskMenu.appendChild(btn);
  }
  els.quickAskBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const next = els.quickAskMenu.hidden;
    els.quickAskMenu.hidden = !next;
    els.quickAskBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
  });
  document.addEventListener('click', (ev) => {
    if (!els.quickAskMenu.hidden && !els.quickAskMenu.contains(ev.target) && ev.target !== els.quickAskBtn) {
      els.quickAskMenu.hidden = true;
      els.quickAskBtn.setAttribute('aria-expanded', 'false');
    }
  });
}

// 顶栏极简角落控件事件
if (els.themeBtn) {
  els.themeBtn.addEventListener('click', () => {
    applyTheme(currentTheme === 'dark' ? 'light' : 'dark');
  });
}
if (els.resetBtn) {
  els.resetBtn.addEventListener('click', () => {
    closeModal();
    bridge.resetAll();
    try {
      if (els.articleFrame && els.articleFrame.contentWindow) {
        els.articleFrame.contentWindow.scrollTo({ top: 0, behavior: 'smooth' });
      }
    } catch { /* ignore */ }
    showToast('已重置为初始演示状态');
  });
}
if (els.fullscreenBtn) {
  const isInIframe = (() => {
    try { return window.self !== window.top; } catch { return true; }
  })();
  els.fullscreenBtn.title = isInIframe ? '在新窗口全屏体验' : '切换浏览器全屏';
  els.fullscreenBtn.addEventListener('click', () => {
    if (isInIframe) {
      window.open(window.location.href, '_blank', 'noopener');
      return;
    }
    if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
  });
}

// 窄屏视图切换（适配博客窄栏 iframe）
if (els.mobileTabArticle) els.mobileTabArticle.addEventListener('click', () => setMobileView('article'));
if (els.mobileTabPanel) els.mobileTabPanel.addEventListener('click', () => setMobileView('panel'));
setMobileView('panel');

// 可拖拽分隔条（调整侧栏宽度）
if (els.splitter && els.sidepanelPane) {
  let dragging = false;
  els.splitter.addEventListener('pointerdown', (ev) => {
    dragging = true;
    els.splitter.setPointerCapture(ev.pointerId);
    document.body.classList.add('resizing');
  });
  els.splitter.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    const w = Math.round(window.innerWidth - ev.clientX);
    const clamped = Math.max(300, Math.min(540, w));
    els.sidepanelPane.style.width = clamped + 'px';
  });
  const stopDrag = () => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('resizing');
  };
  els.splitter.addEventListener('pointerup', stopDrag);
  els.splitter.addEventListener('pointercancel', stopDrag);
}

// 模态框关闭交互
if (els.modalCloseBtn) els.modalCloseBtn.addEventListener('click', closeModal);
if (els.modalBackdrop) {
  els.modalBackdrop.addEventListener('click', (ev) => {
    if (ev.target === els.modalBackdrop) closeModal();
  });
}
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    if (!els.modalBackdrop.hidden) closeModal();
    if (els.quickAskMenu && !els.quickAskMenu.hidden) {
      els.quickAskMenu.hidden = true;
      els.quickAskBtn.setAttribute('aria-expanded', 'false');
    }
  }
});

// 初始化主题
applyTheme(currentTheme);
