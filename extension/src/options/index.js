/**
 * options/index.js — 扩展设置页入口（ESM）
 */

import { LLMClient } from '../llm/index.js';
import { validateServerUrl, revokeServerSession } from '../shared/upload.js';

export const FIELD_TYPE_LABELS = {
  rich_text: '富文本',
  outline: '大纲',
  bullet_list: '要点列表',
  task_list: '任务列表',
  table: '表格',
  quote_list: '引用列表',
  markdown: 'Markdown',
  text: '纯文本',
};

export const FIELD_PRESETS = (() => {
  const def = LLMClient.DEFAULT_FIELDS || {};
  const presetOf = (key) => (def[key] && def[key].prompt) || '';
  return {
    rich_text: { label: '内容总结', prompt: presetOf('summary') },
    bullet_list: { label: '要点列表', prompt: presetOf('key_points') },
    outline: { label: '大纲', prompt: presetOf('outline') },
    task_list: { label: '任务列表', prompt: LLMClient.TASK_LIST_PROMPT || '' },
    table: { label: '数据表格', prompt: 'Extract the key metrics, numbers, and quantified facts from the page. Strict rules:\n1. Keep only statistics that matter to understanding the content.\n2. One fact per row, organized as a table.\n3. Note the context so figures are not taken out of context.\n4. Output directly without introductory phrases.\nReply in Chinese.\n\n{{content}}' },
    quote_list: { label: '引用列表', prompt: 'Pick 2-3 quotes that best capture the author\'s core points. Strict rules:\n1. Quote the original text verbatim, do not paraphrase.\n2. Briefly explain why each quote matters.\n3. Output directly without introductory phrases.\nReply in Chinese.\n\n{{content}}' },
    markdown: { label: 'Markdown 摘要', prompt: 'Summarize the core content of the page as Markdown. Strict rules:\n1. State the core message the author wants to convey in 1-3 sentences.\n2. Strip away background, detail, and rhetoric; keep only the conclusion.\n3. Use Markdown structure (bold, short lists) only where it aids reading; no headings, no code fences.\n4. Output directly without introductory phrases.\nReply in Chinese.\n\n{{content}}' },
    text: { label: '关键文本', prompt: 'Extract the few passages that carry the page\'s core message. Strict rules:\n1. Keep the original wording of each passage; do not paraphrase or add commentary.\n2. One passage per line, no bullet markers.\n3. Keep only what is essential to understanding the content.\nReply in Chinese.\n\n{{content}}' },
  };
})();

const FIELD_KEY_BASE = {
  rich_text: 'summary',
  outline: 'outline',
  bullet_list: 'key_points',
  task_list: 'action_items',
  table: 'data',
  quote_list: 'quotes',
  markdown: 'markdown',
  text: 'text',
};

const GITHUB_REPO_URL = 'https://github.com/silentcentralia/Pagewrap';
const PROMPT_MIN_HEIGHT = 38;
const PROMPT_MAX_HEIGHT = 240;
const LLM_TEST_TIMEOUT_MS = 30000;

export function initOptionsPage(doc = document, win = window) {
  let configCache = null;
  let fieldsCache = {};
  let llmProfiles = [];
  let llmActiveProfileId = '';
  let llmModelsDevList = [];
  let saveTimer = null;
  let lastPromptWidth = -1;

  const statusBar = doc.getElementById('statusBar');
  const serverUrlInput = doc.getElementById('serverUrl');
  const extractionMethodSelect = doc.getElementById('extractionMethod');
  const embedSummaryCheckbox = doc.getElementById('embedSummary');
  const loginForm = doc.getElementById('loginForm');
  const loggedInView = doc.getElementById('loggedInView');
  const loginPassword = doc.getElementById('loginPassword');

  const navButtons = [...doc.querySelectorAll('.options-nav [data-tab]')];
  const tabPanels = [...doc.querySelectorAll('.tab-panel[data-panel]')];
  const aboutVersionEl = doc.getElementById('aboutVersion');
  const aboutGithubLinkEl = doc.getElementById('aboutGithubLink');

  const llmProfilesBar = doc.getElementById('llmProfilesBar');
  const llmPresetSelect = doc.getElementById('llmPresetSelect');
  const llmAddProfileBtn = doc.getElementById('llmAddProfileBtn');
  const llmProfileNameInput = doc.getElementById('llmProfileName');
  const llmProviderPresetSelect = doc.getElementById('llmProviderPreset');
  const llmDeleteProfileBtn = doc.getElementById('llmDeleteProfileBtn');
  const llmApiBaseInput = doc.getElementById('llmApiBase');
  const llmModelInput = doc.getElementById('llmModel');
  const llmModelListEl = doc.getElementById('llmModelList');
  const llmModelSelect = doc.getElementById('llmModelSelect');
  const llmFetchModelsBtn = doc.getElementById('llmFetchModelsBtn');
  const llmSyncModelsDevBtn = doc.getElementById('llmSyncModelsDevBtn');
  const llmModelsStatus = doc.getElementById('llmModelsStatus');
  const llmApiKeyInput = doc.getElementById('llmApiKey');
  const llmWebSearchInput = doc.getElementById('llmWebSearch');
  const llmWebSearchHint = doc.getElementById('llmWebSearchHint');
  const llmExtraBodyInput = doc.getElementById('llmExtraBody');
  const llmExtraBodyHint = doc.getElementById('llmExtraBodyHint');
  const llmSaveStatus = doc.getElementById('llmSaveStatus');
  const privacyPolicyLinkEl = doc.getElementById('privacyPolicyLink');
  const clearLocalDataBtn = doc.getElementById('clearLocalData');
  const privacyStatusEl = doc.getElementById('privacyStatus');

  function showStatus(message, type = '') {
    if (!statusBar) return;
    statusBar.textContent = message;
    statusBar.className = 'status';
    if (type) statusBar.classList.add(type);
  }

  async function loadConfig() {
    if (configCache) return configCache;
    configCache = await chrome.storage.local.get(['serverUrl', 'extractionMethod', 'embedSummary', 'authToken']);
    return configCache;
  }

  function renderAuthUI() {
    const loggedIn = !!(configCache && configCache.authToken);
    if (loginForm) loginForm.classList.toggle('hide', loggedIn);
    if (loggedInView) loggedInView.classList.toggle('hide', !loggedIn);
  }

  function autoGrowPrompt(ta) {
    ta.style.height = 'auto';
    const natural = ta.scrollHeight || 0;
    const target = Math.min(natural ? natural + 2 : 0, PROMPT_MAX_HEIGHT);
    ta.style.height = Math.max(target, PROMPT_MIN_HEIGHT) + 'px';
  }

  function switchSettingsTab(tabId) {
    const valid = tabPanels.some((p) => p.dataset.panel === tabId);
    const target = valid ? tabId : 'server';
    for (const btn of navButtons) {
      const on = btn.dataset.tab === target;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    for (const panel of tabPanels) {
      const on = panel.dataset.panel === target;
      panel.classList.toggle('active', on);
      panel.hidden = !on;
    }
    if (target === 'capture') {
      doc.querySelectorAll('.field-prompt').forEach(autoGrowPrompt);
    }
  }

  function initSettingsTabs() {
    for (const btn of navButtons) {
      btn.addEventListener('click', () => switchSettingsTab(btn.dataset.tab));
    }
    const hashTab = ((win && win.location && win.location.hash) || '').replace(/^#/, '');
    if (hashTab) switchSettingsTab(hashTab);
  }

  function initAboutSection() {
    let ver = '2.0.0-alpha.1';
    try {
      const m = chrome && chrome.runtime && typeof chrome.runtime.getManifest === 'function' ? chrome.runtime.getManifest() : null;
      if (m && m.version) ver = m.version;
    } catch { /* fallback */ }
    if (aboutVersionEl) aboutVersionEl.textContent = 'v' + ver;
    if (aboutGithubLinkEl) {
      aboutGithubLinkEl.href = GITHUB_REPO_URL;
      aboutGithubLinkEl.textContent = GITHUB_REPO_URL;
    }
  }

  function el(tag, attrs = {}) {
    const n = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'value') n.value = v;
      else if (k === 'className') n.className = v;
      else if (k === 'textContent') n.textContent = v;
      else n.setAttribute(k, v);
    }
    return n;
  }

  function collectFields() {
    const next = {};
    doc.querySelectorAll('[data-field-row]').forEach((row) => {
      const key = row.dataset.key;
      const prompt = row.querySelector('.field-prompt').value.trim();
      if (!key || !prompt) return;
      next[key] = {
        label: row.querySelector('.field-label').value.trim() || key,
        prompt,
        outputType: row.querySelector('.field-type').value,
        enabled: row.querySelector('.field-enabled').checked,
      };
    });
    fieldsCache = next;
    return next;
  }

  function moveField(key, dir) {
    const keys = Object.keys(fieldsCache);
    const i = keys.indexOf(key);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= keys.length) return;
    const reordered = {};
    for (let idx = 0; idx < keys.length; idx++) {
      if (idx === i) reordered[keys[j]] = fieldsCache[keys[j]];
      else if (idx === j) reordered[keys[i]] = fieldsCache[keys[i]];
      else reordered[keys[idx]] = fieldsCache[keys[idx]];
    }
    fieldsCache = reordered;
    renderFieldEditor();
    scheduleSave();
  }

  function renderFieldEditor() {
    const box = doc.getElementById('fieldsEditor');
    if (!box) return;
    box.innerHTML = '';
    const keys = Object.keys(fieldsCache);
    for (const [i, key] of keys.entries()) {
      const f = fieldsCache[key];
      const row = doc.createElement('div');
      row.className = 'field-row';
      row.dataset.fieldRow = '1';
      row.dataset.key = key;

      const head = doc.createElement('div');
      head.className = 'field-head';
      const enChk = el('input', { type: 'checkbox', className: 'field-enabled', title: '启用该字段（取消勾选后不参与摘要生成）' });
      enChk.checked = f.enabled !== false;
      const labelIn = el('input', { type: 'text', className: 'field-label', value: f.label || '', placeholder: '显示名', title: '字段显示名（分享页上的标题）' });
      const typeSel = el('select', { className: 'field-type', title: '输出类型（决定渲染方式）' });
      for (const [t, l] of Object.entries(FIELD_TYPE_LABELS)) {
        const o = doc.createElement('option');
        o.value = t;
        o.textContent = l;
        if (t === f.outputType) o.selected = true;
        typeSel.appendChild(o);
      }
      const up = el('button', { type: 'button', textContent: '↑', className: 'field-btn field-up', title: '上移' });
      const down = el('button', { type: 'button', textContent: '↓', className: 'field-btn field-down', title: '下移' });
      const del = el('button', { type: 'button', textContent: '✕', className: 'field-btn field-del', title: '删除该字段' });
      up.disabled = i === 0;
      down.disabled = i === keys.length - 1;
      head.append(enChk, labelIn, typeSel, up, down, del);
      const promptTa = el('textarea', { className: 'field-prompt', rows: 2, value: f.prompt || '', placeholder: '提示词（{{content}} 会被替换成页面正文）', title: '提示词；{{content}} 会被替换成页面正文' });
      row.append(head, promptTa);
      box.appendChild(row);
      autoGrowPrompt(promptTa);
      const syncEnabled = () => row.classList.toggle('is-off', !enChk.checked);
      syncEnabled();

      let prevType = f.outputType;
      labelIn.addEventListener('input', () => { collectFields(); scheduleSave(); });
      promptTa.addEventListener('input', () => { autoGrowPrompt(promptTa); collectFields(); scheduleSave(); });
      typeSel.addEventListener('change', () => {
        const nt = typeSel.value;
        const op = FIELD_PRESETS[prevType];
        const untouched = !op || (labelIn.value === op.label && promptTa.value === op.prompt);
        if (untouched && FIELD_PRESETS[nt]) {
          labelIn.value = FIELD_PRESETS[nt].label;
          promptTa.value = FIELD_PRESETS[nt].prompt;
          autoGrowPrompt(promptTa);
        }
        prevType = nt;
        collectFields();
        scheduleSave();
      });
      enChk.addEventListener('change', () => { syncEnabled(); collectFields(); scheduleSave(); });
      up.addEventListener('click', () => moveField(key, -1));
      down.addEventListener('click', () => moveField(key, 1));
      del.addEventListener('click', () => { delete fieldsCache[key]; renderFieldEditor(); scheduleSave(); });
    }
  }

  function populatePresetSelects() {
    const presets = LLMClient.PROVIDERS || [];
    for (const sel of [llmPresetSelect, llmProviderPresetSelect]) {
      if (!sel) continue;
      sel.innerHTML = '';
      for (const p of presets) {
        const o = doc.createElement('option');
        o.value = p.id;
        o.textContent = p.name;
        sel.appendChild(o);
      }
    }
  }

  function getActiveProfile() {
    if (!llmProfiles.length) {
      const def = LLMClient.createProfile('custom', { id: 'default', name: '默认配置' });
      llmProfiles = [def];
      llmActiveProfileId = def.id;
    }
    return llmProfiles.find((p) => p.id === llmActiveProfileId) || llmProfiles[0];
  }

  function updateWebSearchHintFor(profile) {
    if (!llmWebSearchHint) return;
    const info = LLMClient.webSearchPayloadFor({ providerId: profile.presetId, apiBase: profile.apiBase });
    llmWebSearchHint.textContent = info.hint || '';
  }

  function validateExtraBodyHint(raw) {
    if (!llmExtraBodyHint) return true;
    const s = String(raw || '').trim();
    if (!s) {
      llmExtraBodyHint.textContent = '可选：合并到请求体顶层（不会覆盖 model / messages / stream / response_format），适合配置各平台新增的特色参数。';
      llmExtraBodyHint.style.color = '';
      return true;
    }
    try {
      LLMClient.parseExtraBody(s);
      llmExtraBodyHint.textContent = 'JSON 格式有效，将在发送请求时合并。';
      llmExtraBodyHint.style.color = 'var(--ok-fg)';
      return true;
    } catch (e) {
      llmExtraBodyHint.textContent = e.message;
      llmExtraBodyHint.style.color = 'var(--err-fg)';
      return false;
    }
  }

  function renderModelOptions(profile) {
    const preset = LLMClient.getPreset(profile.presetId);
    const merged = [];
    const seen = new Set();
    const push = (id) => {
      const s = String(id || '').trim();
      if (!s || seen.has(s)) return;
      seen.add(s);
      merged.push(s);
    };
    if (profile.model) push(profile.model);
    for (const m of (profile.models || [])) push(m);
    for (const m of llmModelsDevList) push(typeof m === 'string' ? m : m.id);
    for (const m of (preset.suggestedModels || [])) push(m);

    if (llmModelListEl) {
      llmModelListEl.innerHTML = '';
      for (const m of merged) {
        const o = doc.createElement('option');
        o.value = m;
        llmModelListEl.appendChild(o);
      }
    }
    if (llmModelSelect) {
      llmModelSelect.innerHTML = '';
      const ph = doc.createElement('option');
      ph.value = '';
      ph.textContent = merged.length ? `从列表快速选择模型（${merged.length} 个）…` : '暂无候选模型，可手动输入或点击下方拉取';
      llmModelSelect.appendChild(ph);
      for (const m of merged) {
        const o = doc.createElement('option');
        o.value = m;
        o.textContent = m;
        if (m === profile.model) o.selected = true;
        llmModelSelect.appendChild(o);
      }
    }
  }

  function renderProfilesBar() {
    if (!llmProfilesBar) return;
    llmProfilesBar.innerHTML = '';
    for (const p of llmProfiles) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'llm-profile-chip' + (p.id === llmActiveProfileId ? ' active' : '');
      btn.dataset.profileId = p.id;
      btn.textContent = p.model ? `${p.name} · ${p.model}` : p.name;
      btn.title = `切换到「${p.name}」（${p.apiBase || '未填地址'}）`;
      btn.addEventListener('click', () => {
        if (p.id === llmActiveProfileId) return;
        syncActiveProfileFromInputs();
        llmActiveProfileId = p.id;
        llmModelsDevList = [];
        renderActiveProfileEditor();
        renderProfilesBar();
        scheduleSave();
      });
      llmProfilesBar.appendChild(btn);
    }
  }

  function renderActiveProfileEditor() {
    const p = getActiveProfile();
    if (llmProfileNameInput) llmProfileNameInput.value = p.name || '';
    if (llmProviderPresetSelect) llmProviderPresetSelect.value = p.presetId || 'custom';
    if (llmDeleteProfileBtn) llmDeleteProfileBtn.disabled = llmProfiles.length <= 1;
    if (llmApiBaseInput) llmApiBaseInput.value = p.apiBase || '';
    if (llmModelInput) llmModelInput.value = p.model || '';
    if (llmApiKeyInput) llmApiKeyInput.value = p.apiKey || '';
    if (llmWebSearchInput) llmWebSearchInput.checked = !!p.webSearch;
    if (llmExtraBodyInput) llmExtraBodyInput.value = p.extraBody || '';
    if (llmModelsStatus) llmModelsStatus.textContent = p.models && p.models.length ? `已缓存 ${p.models.length} 个平台模型` : '';
    const testStatusEl = doc.getElementById('llmTestStatus');
    if (testStatusEl) testStatusEl.textContent = '';
    updateWebSearchHintFor(p);
    validateExtraBodyHint(p.extraBody || '');
    renderModelOptions(p);
  }

  function syncActiveProfileFromInputs() {
    const p = getActiveProfile();
    if (llmProfileNameInput) p.name = llmProfileNameInput.value.trim() || LLMClient.getPreset(p.presetId).name;
    if (llmProviderPresetSelect) p.presetId = llmProviderPresetSelect.value || 'custom';
    if (llmApiBaseInput) p.apiBase = llmApiBaseInput.value.trim();
    if (llmModelInput) p.model = llmModelInput.value.trim();
    if (llmApiKeyInput) p.apiKey = llmApiKeyInput.value;
    if (llmWebSearchInput) p.webSearch = !!llmWebSearchInput.checked;
    if (llmExtraBodyInput) p.extraBody = llmExtraBodyInput.value;
    updateWebSearchHintFor(p);
    validateExtraBodyHint(p.extraBody);
    renderProfilesBar();
  }

  async function loadLlm() {
    populatePresetSelects();
    try {
      const llm = await LLMClient.loadConfig();
      fieldsCache = { ...llm.fields };
      llmProfiles = (llm.profiles || []).map((p) => ({ ...p, models: [...(p.models || [])] }));
      llmActiveProfileId = llm.activeProfileId || (llmProfiles[0] && llmProfiles[0].id) || '';
      llmModelsDevList = [];
      renderProfilesBar();
      renderActiveProfileEditor();
    } catch (e) {
      fieldsCache = {};
      if (llmSaveStatus) llmSaveStatus.textContent = '读取设置失败：' + (e && e.message ? e.message : e);
    }
    renderFieldEditor();
  }

  async function saveLlm() {
    syncActiveProfileFromInputs();
    const active = getActiveProfile();
    const cfg = {
      apiBase: active.apiBase,
      model: active.model,
      apiKey: active.apiKey,
      providerId: active.presetId,
      webSearch: !!active.webSearch,
      extraBody: active.extraBody || '',
      activeProfileId: llmActiveProfileId,
      profiles: llmProfiles,
      fields: collectFields(),
    };
    try {
      await LLMClient.saveConfig(cfg);
      if (llmSaveStatus) llmSaveStatus.textContent = '已保存 ' + new Date().toLocaleTimeString();
    } catch (e) {
      if (llmSaveStatus) llmSaveStatus.textContent = '保存失败：' + e.message;
    }
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveLlm, 800);
    if (llmSaveStatus) llmSaveStatus.textContent = '保存中…';
  }

  function privacyPolicyUrl() {
    const base = String((configCache && configCache.serverUrl) || '').trim().replace(/\/+$/, '');
    return base ? base + '/privacy' : '';
  }

  function updatePrivacyPolicyLink() {
    if (!privacyPolicyLinkEl) return;
    const href = privacyPolicyUrl();
    if (href) {
      privacyPolicyLinkEl.href = href;
      privacyPolicyLinkEl.hidden = false;
    } else {
      privacyPolicyLinkEl.href = '#';
      privacyPolicyLinkEl.hidden = true;
    }
  }

  function initPrivacySection() {
    updatePrivacyPolicyLink();
    if (clearLocalDataBtn) {
      clearLocalDataBtn.addEventListener('click', async () => {
        try {
          const cfg = configCache || await loadConfig();
          await revokeServerSession(cfg.serverUrl, cfg.authToken);
          await chrome.storage.local.remove(['authToken', 'authUsername', 'llm', 'llmCapabilities', 'llmModelsDevCache']);
          configCache = { ...(configCache || {}), authToken: undefined };
          renderAuthUI();
          await loadLlm();
          if (privacyStatusEl) {
            privacyStatusEl.textContent = '已清除本机登录与 AI 配置';
            privacyStatusEl.className = 'status success';
          }
        } catch (e) {
          if (privacyStatusEl) {
            privacyStatusEl.textContent = '清除失败：' + (e && e.message ? e.message : e);
            privacyStatusEl.className = 'status error';
          }
        }
      });
    }
  }

  function nextFieldKey(type) {
    const base = FIELD_KEY_BASE[type] || 'custom';
    let n = '';
    let i = 2;
    while (Object.keys(fieldsCache).includes(base + n)) n = '_' + (i++);
    return base + n;
  }

  // 事件绑定
  if (win && win.addEventListener) {
    win.addEventListener('resize', () => {
      const box = doc.getElementById('fieldsEditor');
      if (!box) return;
      const w = box.clientWidth;
      if (w === lastPromptWidth) return;
      lastPromptWidth = w;
      doc.querySelectorAll('.field-prompt').forEach(autoGrowPrompt);
    });
  }

  if (extractionMethodSelect) {
    extractionMethodSelect.addEventListener('change', async () => {
      const method = extractionMethodSelect.value;
      await chrome.storage.local.set({ extractionMethod: method });
      showStatus('抓取算法已切换为 ' + (method === 'readability' ? 'Readability' : '插件默认算法'), 'success');
    });
  }

  if (embedSummaryCheckbox) {
    embedSummaryCheckbox.addEventListener('change', async () => {
      await chrome.storage.local.set({ embedSummary: embedSummaryCheckbox.checked });
      showStatus(embedSummaryCheckbox.checked ? '已开启分享与导出时嵌入 AI 总结' : '已关闭分享与导出时嵌入 AI 总结', 'success');
    });
  }

  const saveConfigBtn = doc.getElementById('saveConfig');
  if (saveConfigBtn) {
    saveConfigBtn.addEventListener('click', async () => {
      const check = validateServerUrl(serverUrlInput.value);
      if (!check.ok) { showStatus(check.error, 'error'); return; }
      const serverUrl = check.value;
      await chrome.storage.local.set({ serverUrl });
      configCache = null;
      configCache = await loadConfig();
      updatePrivacyPolicyLink();
      showStatus(serverUrl ? '设置已保存' : '已清除服务器地址（登录与生成链接前请填写自己部署的服务域名）', 'success');
    });
  }

  const loginBtn = doc.getElementById('loginBtn');
  if (loginBtn) {
    loginBtn.addEventListener('click', async () => {
      const rawUrl = serverUrlInput.value.trim() || (configCache && configCache.serverUrl) || '';
      if (!rawUrl) { showStatus('请先填写分享服务地址', 'error'); return; }
      const check = validateServerUrl(rawUrl);
      if (!check.ok) { showStatus(check.error, 'error'); return; }
      const serverUrl = check.value;
      const password = loginPassword.value;
      if (!password) { showStatus('请输入管理员密码', 'error'); return; }
      try {
        const res = await fetch(new URL('/api/login', serverUrl).href, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password, mode: 'token' }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { showStatus(data.error || '登录失败', 'error'); return; }
        if (!data.token) { showStatus('登录失败：未返回有效令牌', 'error'); return; }
        await chrome.storage.local.set({ serverUrl, authToken: data.token });
        await chrome.storage.local.remove(['authUsername']);
        loginPassword.value = '';
        serverUrlInput.value = serverUrl;
        configCache = null;
        configCache = await loadConfig();
        renderAuthUI();
        updatePrivacyPolicyLink();
        showStatus('登录成功', 'success');
      } catch (e) {
        showStatus('登录失败: ' + e.message, 'error');
      }
    });
  }

  const logoutBtn = doc.getElementById('logoutBtn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', async () => {
      const cfg = configCache || await loadConfig();
      await revokeServerSession(cfg.serverUrl, cfg.authToken);
      await chrome.storage.local.remove(['authToken', 'authUsername']);
      configCache = null;
      configCache = await loadConfig();
      renderAuthUI();
      showStatus('已退出登录', 'success');
    });
  }

  const llmKeyToggle = doc.getElementById('llmKeyToggle');
  if (llmKeyToggle && llmApiKeyInput) {
    llmKeyToggle.addEventListener('click', () => {
      const isPwd = llmApiKeyInput.type === 'password';
      llmApiKeyInput.type = isPwd ? 'text' : 'password';
      llmKeyToggle.textContent = isPwd ? '隐藏' : '显示';
    });
  }

  if (llmAddProfileBtn) {
    llmAddProfileBtn.addEventListener('click', () => {
      syncActiveProfileFromInputs();
      const presetId = (llmPresetSelect && llmPresetSelect.value) || 'custom';
      const preset = LLMClient.getPreset(presetId);
      const sameCount = llmProfiles.filter((p) => p.presetId === presetId).length;
      const name = sameCount > 0 ? `${preset.name} ${sameCount + 1}` : preset.name;
      const created = LLMClient.createProfile(presetId, { name });
      llmProfiles.push(created);
      llmActiveProfileId = created.id;
      llmModelsDevList = [];
      renderProfilesBar();
      renderActiveProfileEditor();
      scheduleSave();
    });
  }

  if (llmDeleteProfileBtn) {
    llmDeleteProfileBtn.addEventListener('click', () => {
      if (llmProfiles.length <= 1) return;
      const idx = llmProfiles.findIndex((p) => p.id === llmActiveProfileId);
      if (idx < 0) return;
      llmProfiles.splice(idx, 1);
      llmActiveProfileId = llmProfiles[Math.min(idx, llmProfiles.length - 1)].id;
      llmModelsDevList = [];
      renderProfilesBar();
      renderActiveProfileEditor();
      scheduleSave();
    });
  }

  if (llmProviderPresetSelect) {
    llmProviderPresetSelect.addEventListener('change', () => {
      const p = getActiveProfile();
      const prevPreset = LLMClient.getPreset(p.presetId);
      const nextPreset = LLMClient.getPreset(llmProviderPresetSelect.value);
      const prevNameUntouched = !p.name || p.name === '默认配置' || p.name === prevPreset.name;
      const prevBaseUntouched = !llmApiBaseInput.value.trim() || llmApiBaseInput.value.trim() === prevPreset.apiBase;
      const prevModelUntouched = !llmModelInput.value.trim() || llmModelInput.value.trim() === prevPreset.defaultModel;
      p.presetId = nextPreset.id;
      if (prevNameUntouched && llmProfileNameInput) {
        p.name = nextPreset.name;
        llmProfileNameInput.value = nextPreset.name;
      }
      if (prevBaseUntouched && nextPreset.apiBase) {
        p.apiBase = nextPreset.apiBase;
        llmApiBaseInput.value = nextPreset.apiBase;
      }
      if (prevModelUntouched && nextPreset.defaultModel) {
        p.model = nextPreset.defaultModel;
        llmModelInput.value = nextPreset.defaultModel;
      }
      llmModelsDevList = [];
      updateWebSearchHintFor(p);
      renderModelOptions(p);
      renderProfilesBar();
      scheduleSave();
    });
  }

  if (llmModelSelect) {
    llmModelSelect.addEventListener('change', () => {
      if (!llmModelSelect.value) return;
      llmModelInput.value = llmModelSelect.value;
      syncActiveProfileFromInputs();
      scheduleSave();
    });
  }

  if (llmFetchModelsBtn) {
    llmFetchModelsBtn.addEventListener('click', async () => {
      syncActiveProfileFromInputs();
      const p = getActiveProfile();
      llmFetchModelsBtn.disabled = true;
      if (llmModelsStatus) { llmModelsStatus.textContent = '正在从平台 /models 拉取模型列表…'; llmModelsStatus.style.color = ''; }
      try {
        const models = await LLMClient.fetchProviderModels(p.apiBase, p.apiKey);
        p.models = models;
        if (!p.model && models.length) {
          p.model = models[0];
          llmModelInput.value = models[0];
        }
        renderModelOptions(p);
        renderProfilesBar();
        if (llmModelsStatus) { llmModelsStatus.textContent = `已从平台拉取 ${models.length} 个模型`; llmModelsStatus.style.color = 'var(--ok-fg)'; }
        scheduleSave();
      } catch (e) {
        if (llmModelsStatus) { llmModelsStatus.textContent = e.message || '拉取模型失败'; llmModelsStatus.style.color = 'var(--err-fg)'; }
      } finally {
        llmFetchModelsBtn.disabled = false;
      }
    });
  }

  if (llmSyncModelsDevBtn) {
    llmSyncModelsDevBtn.addEventListener('click', async () => {
      syncActiveProfileFromInputs();
      const p = getActiveProfile();
      llmSyncModelsDevBtn.disabled = true;
      if (llmModelsStatus) { llmModelsStatus.textContent = '正在从 models.dev 同步参考模型目录…'; llmModelsStatus.style.color = ''; }
      try {
        const res = await LLMClient.fetchModelsDevCatalog(p.presetId, { force: true });
        llmModelsDevList = res.models || [];
        if (!p.apiBase && res.apiBase) {
          p.apiBase = res.apiBase;
          llmApiBaseInput.value = res.apiBase;
        }
        renderModelOptions(p);
        if (llmModelsStatus) {
          llmModelsStatus.textContent = `已从 models.dev 载入 ${llmModelsDevList.length} 个参考模型（可下拉选择或手动填写）`;
          llmModelsStatus.style.color = 'var(--ok-fg)';
        }
      } catch (e) {
        if (llmModelsStatus) { llmModelsStatus.textContent = e.message || '同步 models.dev 失败'; llmModelsStatus.style.color = 'var(--err-fg)'; }
      } finally {
        llmSyncModelsDevBtn.disabled = false;
      }
    });
  }

  ['llmProfileName', 'llmApiBase', 'llmModel', 'llmApiKey', 'llmExtraBody'].forEach((id) => {
    const node = doc.getElementById(id);
    if (node) {
      node.addEventListener('input', () => {
        syncActiveProfileFromInputs();
        if (id === 'llmModel') renderModelOptions(getActiveProfile());
        scheduleSave();
      });
    }
  });

  if (llmWebSearchInput) {
    llmWebSearchInput.addEventListener('change', () => {
      syncActiveProfileFromInputs();
      scheduleSave();
    });
  }

  const addFieldTypeSel = doc.getElementById('addFieldType');
  if (addFieldTypeSel) {
    addFieldTypeSel.innerHTML = '';
    for (const [t, l] of Object.entries(FIELD_TYPE_LABELS)) {
      const o = doc.createElement('option');
      o.value = t;
      o.textContent = l;
      addFieldTypeSel.appendChild(o);
    }
  }

  const addFieldBtn = doc.getElementById('addField');
  if (addFieldBtn && addFieldTypeSel) {
    addFieldBtn.addEventListener('click', () => {
      const type = addFieldTypeSel.value;
      const preset = FIELD_PRESETS[type] || FIELD_PRESETS.rich_text;
      const key = nextFieldKey(type);
      fieldsCache[key] = { label: preset.label, prompt: preset.prompt, outputType: type, enabled: true };
      renderFieldEditor();
      scheduleSave();
    });
  }

  const llmTestBtn = doc.getElementById('llmTestBtn');
  if (llmTestBtn) {
    llmTestBtn.addEventListener('click', async () => {
      const statusEl = doc.getElementById('llmTestStatus');
      if (statusEl) { statusEl.textContent = '测试中…'; statusEl.style.color = 'var(--text-3)'; }
      llmTestBtn.disabled = true;
      try {
        await LLMClient.testConnection({
          apiBase: llmApiBaseInput.value.trim(),
          model: llmModelInput.value.trim(),
          apiKey: llmApiKeyInput.value.trim(),
          providerId: llmProviderPresetSelect ? llmProviderPresetSelect.value : 'custom',
          extraBody: llmExtraBodyInput ? llmExtraBodyInput.value : '',
        }, { timeoutMs: LLM_TEST_TIMEOUT_MS });
        if (statusEl) { statusEl.textContent = '连接成功'; statusEl.style.color = 'var(--ok-fg)'; }
      } catch (e) {
        if (statusEl) {
          if (e?.name === 'AbortError' || /请求超时/.test(e.message)) statusEl.textContent = '测试超时（30s）';
          else statusEl.textContent = e.message || '测试失败';
          statusEl.style.color = 'var(--err-fg)';
        }
      } finally {
        llmTestBtn.disabled = false;
      }
    });
  }

  async function boot() {
    initSettingsTabs();
    initAboutSection();
    configCache = await loadConfig();
    if (serverUrlInput && configCache.serverUrl) serverUrlInput.value = configCache.serverUrl;
    if (extractionMethodSelect && configCache.extractionMethod) extractionMethodSelect.value = configCache.extractionMethod;
    if (embedSummaryCheckbox) embedSummaryCheckbox.checked = configCache.embedSummary !== false;
    renderAuthUI();
    initPrivacySection();
    await loadLlm();
  }

  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  return {
    boot,
    loadConfig,
    loadLlm,
    saveLlm,
    switchSettingsTab,
    getConfigCache: () => configCache,
    getFieldsCache: () => fieldsCache,
  };
}

if (typeof document !== 'undefined' && !globalThis.__PW_DISABLE_AUTO_INIT) {
  initOptionsPage(document, window);
}
