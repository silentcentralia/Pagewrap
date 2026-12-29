let configCache = null;

const statusBar = document.getElementById('statusBar');
const serverUrlInput = document.getElementById('serverUrl');

const extractionMethodSelect = document.getElementById('extractionMethod');
const includeImagesCheckbox = document.getElementById('includeImages'); // 「包含图片」（2026-09-24 从面板抓取卡移入设置页）
const loginForm = document.getElementById('loginForm');
const loggedInView = document.getElementById('loggedInView');
const loginPassword = document.getElementById('loginPassword');

function validateServerUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { ok: true, value: '' };
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: '服务器地址格式无效' };
  }
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  const isLocalDev = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocalDev)) {
    return { ok: false, error: '服务器地址必须使用 HTTPS（仅本机开发允许 HTTP）' };
  }
  return { ok: true, value: u.origin + u.pathname.replace(/\/+$/, '') };
}

async function revokeServerSession(serverUrl, token) {
  if (!serverUrl || !token) return;
  const check = validateServerUrl(serverUrl);
  if (!check.ok || !check.value) return;
  try {
    await fetch(new URL('/api/logout', check.value).href, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token }
    });
  } catch (_) {
    // 登出网络失败不阻断本地清理
  }
}

function showStatus(message, type = '') {
  statusBar.textContent = message;
  statusBar.className = 'status';
  if (type) statusBar.classList.add(type);
}

async function loadConfig() {
  if (configCache) return configCache;
  configCache = await chrome.storage.local.get(['serverUrl', 'extractionMethod', 'includeImages', 'authToken']);
  return configCache;
}

function renderAuthUI() {
  const loggedIn = !!(configCache && configCache.authToken);
  loginForm.classList.toggle('hide', loggedIn);
  loggedInView.classList.toggle('hide', !loggedIn);
}

document.addEventListener('DOMContentLoaded', async () => {
  initSettingsTabs();
  initAboutSection();
  configCache = await loadConfig();
  if (configCache.serverUrl) serverUrlInput.value = configCache.serverUrl;
  if (configCache.extractionMethod) extractionMethodSelect.value = configCache.extractionMethod;
  includeImagesCheckbox.checked = configCache.includeImages === true; // 缺键回落 false（与 background onInstalled 默认一致）
  renderAuthUI();
  initPrivacySection();
});

// ---- 左侧分页导航（服务器与账户 / AI 提供商 / 抓取与摘要 / 隐私与关于）----
const navButtons = [...document.querySelectorAll('.options-nav [data-tab]')];
const tabPanels = [...document.querySelectorAll('.tab-panel[data-panel]')];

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
  // 切到「抓取与摘要」时重算提示词框自适应高度（隐藏状态下 scrollHeight 为 0）
  if (target === 'capture') {
    document.querySelectorAll('.field-prompt').forEach(autoGrowPrompt);
  }
}

function initSettingsTabs() {
  for (const btn of navButtons) {
    btn.addEventListener('click', () => switchSettingsTab(btn.dataset.tab));
  }
  const hashTab = (window.location && window.location.hash || '').replace(/^#/, '');
  if (hashTab) switchSettingsTab(hashTab);
}

// ---- 关于本插件（GitHub 地址与 manifest 版本号；链接在 JS 侧赋值以符合无远程引用静态守卫）----
const GITHUB_REPO_URL = 'https://github.com/silentcentralia/Pagewrap';
const aboutVersionEl = document.getElementById('aboutVersion');
const aboutGithubLinkEl = document.getElementById('aboutGithubLink');

function initAboutSection() {
  let ver = '1.2.0';
  try {
    const m = chrome && chrome.runtime && typeof chrome.runtime.getManifest === 'function' ? chrome.runtime.getManifest() : null;
    if (m && m.version) ver = m.version;
  } catch (_) {}
  if (aboutVersionEl) aboutVersionEl.textContent = 'v' + ver;
  if (aboutGithubLinkEl) {
    aboutGithubLinkEl.href = GITHUB_REPO_URL;
    aboutGithubLinkEl.textContent = GITHUB_REPO_URL;
  }
}

// 提取算法即时保存（不改服务器设置）
extractionMethodSelect.addEventListener('change', async () => {
  const method = extractionMethodSelect.value;
  await chrome.storage.local.set({ extractionMethod: method });
  showStatus('抓取算法已切换为 ' + (method === 'readability' ? 'Readability' : '插件默认算法'), 'success');
});

// 「包含图片」即时保存（main/selection 生效；full 恒内嵌）
includeImagesCheckbox.addEventListener('change', async () => {
  await chrome.storage.local.set({ includeImages: includeImagesCheckbox.checked });
  showStatus('包含图片设置已保存', 'success');
});

document.getElementById('saveConfig').addEventListener('click', async () => {
  const check = validateServerUrl(serverUrlInput.value);
  if (!check.ok) { showStatus(check.error, 'error'); return; }
  const serverUrl = check.value;
  await chrome.storage.local.set({ serverUrl });
  configCache = null; configCache = await loadConfig();
  updatePrivacyPolicyLink();
  showStatus(serverUrl ? '设置已保存' : '已清除服务器地址（登录与分享上传前请填写自己部署的服务域名）', 'success');
});

document.getElementById('loginBtn').addEventListener('click', async () => {
  const rawUrl = serverUrlInput.value.trim() || (configCache && configCache.serverUrl) || '';
  if (!rawUrl) { showStatus('请先填写分享服务地址', 'error'); return; }
  const check = validateServerUrl(rawUrl);
  if (!check.ok) { showStatus(check.error, 'error'); return; }
  const serverUrl = check.value;
  const password = loginPassword.value;
  if (!password) { showStatus('请输入管理员密码', 'error'); return; }
  try {
    const res = await fetch(new URL('/api/login', serverUrl).href, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, mode: 'token' }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { showStatus(data.error || '登录失败', 'error'); return; }
    if (!data.token) { showStatus('登录失败：未返回有效令牌', 'error'); return; }
    await chrome.storage.local.set({ serverUrl, authToken: data.token });
    await chrome.storage.local.remove(['authUsername']);
    loginPassword.value = '';
    serverUrlInput.value = serverUrl;
    configCache = null; configCache = await loadConfig();
    renderAuthUI();
    updatePrivacyPolicyLink();
    showStatus('登录成功', 'success');
  } catch (e) { showStatus('登录失败: ' + e.message, 'error'); }
});

document.getElementById('logoutBtn').addEventListener('click', async () => {
  const cfg = configCache || await loadConfig();
  await revokeServerSession(cfg.serverUrl, cfg.authToken);
  await chrome.storage.local.remove(['authToken', 'authUsername']);
  configCache = null; configCache = await loadConfig();
  renderAuthUI();
  showStatus('已退出登录', 'success');
});

// ---- F29：AI 字段编辑器 + LLM 连接——本地存储（不同步 worker）----
// 摘要改由扩展直连 LLM（llm-*.js 五件套，对外门面 window.LLMClient），LLM 配置与字段仅存 chrome.storage.local。

const FIELD_TYPE_LABELS = {
  rich_text: "富文本", outline: "大纲", bullet_list: "要点列表", task_list: "任务列表",
  table: "表格", quote_list: "引用列表", markdown: "Markdown", text: "纯文本",
};

// 添加字段时的类型预设：按类型预填显示名与提示词（key 自动生成，见 FIELD_KEY_BASE）；prompt 必须含
// {{content}} 占位符（LLMClient 据此注入页面正文）。2026-09-10 起与默认字段同类型的预设直接复用
// LLMClient.DEFAULT_FIELDS 的提示词（drift 由 options 单测守卫），其余类型按同一体例维护。
// 2026-10-11：任务列表预设改从 LLMClient.TASK_LIST_PROMPT 派生——老用户存储里的同一串由
// llm-config.js 的 migrateTaskListPrompt 一次性替换，两处必须是同一串，不能各写一份。
const FIELD_PRESETS = (() => {
  const def = (window.LLMClient && window.LLMClient.DEFAULT_FIELDS) || {};
  const presetOf = (key) => (def[key] && def[key].prompt) || '';
  return {
    rich_text:   { label: "内容总结", prompt: presetOf("summary") },
    bullet_list: { label: "要点列表", prompt: presetOf("key_points") },
    outline:     { label: "大纲",     prompt: presetOf("outline") },
    task_list:   { label: "任务列表", prompt: (window.LLMClient && window.LLMClient.TASK_LIST_PROMPT) || '' },
    table:       { label: "数据表格", prompt: "Extract the key metrics, numbers, and quantified facts from the page. Strict rules:\n1. Keep only statistics that matter to understanding the content.\n2. One fact per row, organized as a table.\n3. Note the context so figures are not taken out of context.\n4. Output directly without introductory phrases.\nReply in Chinese.\n\n{{content}}" },
    quote_list:  { label: "引用列表", prompt: "Pick 2-3 quotes that best capture the author's core points. Strict rules:\n1. Quote the original text verbatim, do not paraphrase.\n2. Briefly explain why each quote matters.\n3. Output directly without introductory phrases.\nReply in Chinese.\n\n{{content}}" },
    markdown:    { label: "Markdown 摘要", prompt: "Summarize the core content of the page as Markdown. Strict rules:\n1. State the core message the author wants to convey in 1-3 sentences.\n2. Strip away background, detail, and rhetoric; keep only the conclusion.\n3. Use Markdown structure (bold, short lists) only where it aids reading; no headings, no code fences.\n4. Output directly without introductory phrases.\nReply in Chinese.\n\n{{content}}" },
    text:        { label: "关键文本", prompt: "Extract the few passages that carry the page's core message. Strict rules:\n1. Keep the original wording of each passage; do not paraphrase or add commentary.\n2. One passage per line, no bullet markers.\n3. Keep only what is essential to understanding the content.\nReply in Chinese.\n\n{{content}}" },
  };
})();

// 各类型的字段 key 基名（添加时自动生成唯一 key，已占用则追加 _2/_3…）
const FIELD_KEY_BASE = {
  rich_text: "summary", outline: "outline", bullet_list: "key_points",
  task_list: "action_items", table: "data", quote_list: "quotes",
  markdown: "markdown", text: "text",
};
let fieldsCache = {}; // {key: {label,prompt,outputType,enabled}}
let llmProfiles = []; // 多平台配置数组
let llmActiveProfileId = '';
let llmModelsDevList = []; // 最近一次同步的 models.dev 参考模型列表

const llmProfilesBar = document.getElementById('llmProfilesBar');
const llmPresetSelect = document.getElementById('llmPresetSelect');
const llmAddProfileBtn = document.getElementById('llmAddProfileBtn');
const llmProfileNameInput = document.getElementById('llmProfileName');
const llmProviderPresetSelect = document.getElementById('llmProviderPreset');
const llmDeleteProfileBtn = document.getElementById('llmDeleteProfileBtn');
const llmApiBaseInput = document.getElementById('llmApiBase');
const llmModelInput = document.getElementById('llmModel');
const llmModelListEl = document.getElementById('llmModelList');
const llmModelSelect = document.getElementById('llmModelSelect');
const llmFetchModelsBtn = document.getElementById('llmFetchModelsBtn');
const llmSyncModelsDevBtn = document.getElementById('llmSyncModelsDevBtn');
const llmModelsStatus = document.getElementById('llmModelsStatus');
const llmApiKeyInput = document.getElementById('llmApiKey');
const llmWebSearchInput = document.getElementById('llmWebSearch');
const llmWebSearchHint = document.getElementById('llmWebSearchHint');
const llmExtraBodyInput = document.getElementById('llmExtraBody');
const llmExtraBodyHint = document.getElementById('llmExtraBodyHint');
const llmSaveStatus = document.getElementById('llmSaveStatus');
let saveTimer = null;

function el(tag, attrs = {}) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "value") n.value = v;
    else if (k === "className") n.className = v; // className 是属性而非属性节点，setAttribute('className') 不会反映到 class
    else if (k === "textContent") n.textContent = v;
    else n.setAttribute(k, v);
  }
  return n;
}

// 提示词框的高度上下限（与 CSS 的 .field-prompt min-height/max-height 同值，改一处要改两处）
const PROMPT_MIN_HEIGHT = 38;
const PROMPT_MAX_HEIGHT = 240;

function renderFieldEditor() {
  const box = document.getElementById("fieldsEditor");
  box.innerHTML = "";
  const keys = Object.keys(fieldsCache);
  for (const [i, key] of keys.entries()) {
    const f = fieldsCache[key];
    const row = document.createElement("div");
    row.className = "field-row";
    row.dataset.fieldRow = "1";
    row.dataset.key = key; // key 自动生成、不在界面展示

    const head = document.createElement("div");
    head.className = "field-head";
    // 顺序：启用勾选 → 显示名 → 输出类型 → 排序/删除。勾选放最左（这一行的开关），
    // 未勾选时整行淡出（见 .field-row.is-off），否则「禁用」在界面上看不出任何区别。
    const enChk = el("input", { type: "checkbox", className: "field-enabled", title: "启用该字段（取消勾选后不参与摘要生成）" });
    enChk.checked = f.enabled !== false;
    // 显式 type="text"：`<input>` 不带 type 属性时匹配不到 CSS 的 input[type=text] 规则（2026-09-11 修）
    const labelIn = el("input", { type: "text", className: "field-label", value: f.label || "", placeholder: "显示名", title: "字段显示名（分享页上的标题）" });
    const typeSel = el("select", { className: "field-type", title: "输出类型（决定分享页怎么渲染这个字段）" });
    for (const [t, l] of Object.entries(FIELD_TYPE_LABELS)) {
      const o = document.createElement("option"); o.value = t; o.textContent = l;
      if (t === f.outputType) o.selected = true; typeSel.appendChild(o);
    }
    const up = el("button", { type: "button", textContent: "↑", className: "field-btn field-up", title: "上移" });
    const down = el("button", { type: "button", textContent: "↓", className: "field-btn field-down", title: "下移" });
    const del = el("button", { type: "button", textContent: "✕", className: "field-btn field-del", title: "删除该字段" });
    up.disabled = i === 0;                 // 首行无处可上移、末行无处可下移：置灰而非静默无效
    down.disabled = i === keys.length - 1;
    head.append(enChk, labelIn, typeSel, up, down, del);
    const promptTa = el("textarea", { className: "field-prompt", rows: 2, value: f.prompt || "", placeholder: "提示词（{{content}} 会被替换成页面正文）", title: "提示词；{{content}} 会被替换成页面正文" });
    row.append(head, promptTa);
    box.appendChild(row);
    // 高度按内容自适应（宽度由 resize:none 锁死——否则可被拖出卡片外，2026-09-11 修）。
    // 必须在入 DOM 之后量，元素游离时 scrollHeight 恒 0。
    autoGrowPrompt(promptTa);
    const syncEnabled = () => row.classList.toggle("is-off", !enChk.checked);
    syncEnabled();
    // 事件：变更 → collect → scheduleSave（本地 debounce 保存）。类型切换时若 label/prompt 仍是上一类型预设
    // 则自动换上新类型预设（fieldsCache 在 collect 后为最新类型）。prevType 在切换后同步更新——
    // 否则同一轮渲染内再切一次类型会拿旧预设做「未被改过」判定，把用户刚改的 label/prompt 覆盖掉。
    let prevType = f.outputType;
    labelIn.addEventListener("input", () => { collectFields(); scheduleSave(); });
    promptTa.addEventListener("input", () => { autoGrowPrompt(promptTa); collectFields(); scheduleSave(); });
    typeSel.addEventListener("change", () => {
      const nt = typeSel.value, op = FIELD_PRESETS[prevType];
      const untouched = !op || (labelIn.value === op.label && promptTa.value === op.prompt);
      if (untouched && FIELD_PRESETS[nt]) {
        labelIn.value = FIELD_PRESETS[nt].label;
        promptTa.value = FIELD_PRESETS[nt].prompt;
        autoGrowPrompt(promptTa);
      }
      prevType = nt;
      collectFields(); scheduleSave();
    });
    enChk.addEventListener("change", () => { syncEnabled(); collectFields(); scheduleSave(); });
    up.addEventListener("click", () => moveField(key, -1));
    down.addEventListener("click", () => moveField(key, 1));
    del.addEventListener("click", () => { delete fieldsCache[key]; renderFieldEditor(); scheduleSave(); });
  }
}

// 提示词框高度随内容增长（上限由 CSS max-height:240px 截断，超出改为内部滚动）。
// 默认提示词 7~9 行，固定 rows=2 时只能看见开头两句，用户得在小框里滚着读。
function autoGrowPrompt(ta) {
  ta.style.height = "auto";
  const natural = ta.scrollHeight || 0;   // jsdom 恒 0 → 回落 min-height
  const target = Math.min(natural ? natural + 2 : 0, PROMPT_MAX_HEIGHT);
  ta.style.height = Math.max(target, PROMPT_MIN_HEIGHT) + "px";
}

// 窗口变窄 → 同样的提示词换行更多 → 渲染时算好的高度会截断内容，需要按新宽度重算。
// 宽度守卫：只看编辑器宽度是否真的变了，避免其它 resize（如高度变化）反复强制布局。
let lastPromptWidth = -1;
window.addEventListener("resize", () => {
  const w = document.getElementById("fieldsEditor").clientWidth;
  if (w === lastPromptWidth) return;
  lastPromptWidth = w;
  document.querySelectorAll(".field-prompt").forEach(autoGrowPrompt);
});

function collectFields() {
  const next = {};
  document.querySelectorAll("[data-field-row]").forEach((row) => {
    const key = row.dataset.key;
    const prompt = row.querySelector(".field-prompt").value.trim();
    if (!key || !prompt) return;
    next[key] = {
      label: row.querySelector(".field-label").value.trim() || key,
      prompt,
      outputType: row.querySelector(".field-type").value,
      enabled: row.querySelector(".field-enabled").checked,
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
  // 相邻交换：移动的是 i，落到 j=i+dir 的位置，其余顺延
  const reordered = {};
  for (let idx = 0; idx < keys.length; idx++) {
    if (idx === i) reordered[keys[j]] = fieldsCache[keys[j]];
    else if (idx === j) reordered[keys[i]] = fieldsCache[keys[i]];
    else reordered[keys[idx]] = fieldsCache[keys[idx]];
  }
  fieldsCache = reordered; renderFieldEditor(); scheduleSave();
}

// ---- 多提供商配置渲染与交互 ----
function populatePresetSelects() {
  const presets = (window.LLMClient && window.LLMClient.PROVIDERS) || [];
  for (const sel of [llmPresetSelect, llmProviderPresetSelect]) {
    if (!sel) continue;
    sel.innerHTML = '';
    for (const p of presets) {
      const o = document.createElement('option');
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
  const info = LLMClient.webSearchPayloadFor({
    providerId: profile.presetId,
    apiBase: profile.apiBase,
  });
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
      const o = document.createElement('option');
      o.value = m;
      llmModelListEl.appendChild(o);
    }
  }
  if (llmModelSelect) {
    llmModelSelect.innerHTML = '';
    const ph = document.createElement('option');
    ph.value = '';
    ph.textContent = merged.length ? `从列表快速选择模型（${merged.length} 个）…` : '暂无候选模型，可手动输入或点击下方拉取';
    llmModelSelect.appendChild(ph);
    for (const m of merged) {
      const o = document.createElement('option');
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
    const btn = document.createElement('button');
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
  llmApiBaseInput.value = p.apiBase || '';
  llmModelInput.value = p.model || '';
  llmApiKeyInput.value = p.apiKey || '';
  if (llmWebSearchInput) llmWebSearchInput.checked = !!p.webSearch;
  if (llmExtraBodyInput) llmExtraBodyInput.value = p.extraBody || '';
  if (llmModelsStatus) llmModelsStatus.textContent = p.models && p.models.length ? `已缓存 ${p.models.length} 个平台模型` : '';
  const testStatusEl = document.getElementById('llmTestStatus');
  if (testStatusEl) testStatusEl.textContent = '';
  updateWebSearchHintFor(p);
  validateExtraBodyHint(p.extraBody || '');
  renderModelOptions(p);
}

function syncActiveProfileFromInputs() {
  const p = getActiveProfile();
  if (llmProfileNameInput) p.name = llmProfileNameInput.value.trim() || LLMClient.getPreset(p.presetId).name;
  if (llmProviderPresetSelect) p.presetId = llmProviderPresetSelect.value || 'custom';
  p.apiBase = llmApiBaseInput.value.trim();
  p.model = llmModelInput.value.trim();
  p.apiKey = llmApiKeyInput.value;
  if (llmWebSearchInput) p.webSearch = !!llmWebSearchInput.checked;
  if (llmExtraBodyInput) p.extraBody = llmExtraBodyInput.value;
  updateWebSearchHintFor(p);
  validateExtraBodyHint(p.extraBody);
  renderProfilesBar();
}

// 从 chrome.storage.local 读 LLM 配置（apiKey 明文存本地——扩展 token 同级别本地存储，已知限制）。
// 读失败不抛：设置页其余部分（服务器/登录）仍可用，只把错误写到保存状态行（此前无 try/catch，
// 一次读失败会让字段编辑器整体白屏）。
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
    llmSaveStatus.textContent = '读取设置失败：' + (e && e.message ? e.message : e);
  }
  renderFieldEditor();
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveLlm, 800);
  llmSaveStatus.textContent = "保存中…";
}

// 本地 debounce 保存：字段 + 多平台 LLM 配置写入 chrome.storage.local，不同步 worker。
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
    llmSaveStatus.textContent = "已保存 " + new Date().toLocaleTimeString();
  } catch (e) {
    llmSaveStatus.textContent = "保存失败：" + e.message;
  }
}

// API Key 密码框显示切换
document.getElementById("llmKeyToggle").addEventListener("click", () => {
  const isPwd = llmApiKeyInput.type === "password";
  llmApiKeyInput.type = isPwd ? "text" : "password";
  document.getElementById("llmKeyToggle").textContent = isPwd ? "隐藏" : "显示";
});

// 添加新平台配置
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

// 删除当前平台配置（至少保留 1 个）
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

// 切换当前配置的平台类型：若地址/模型为空或仍是上一预设的默认值，自动替换为新预设默认值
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

// 从候选模型下拉快速填入模型名
if (llmModelSelect) {
  llmModelSelect.addEventListener('change', () => {
    if (!llmModelSelect.value) return;
    llmModelInput.value = llmModelSelect.value;
    syncActiveProfileFromInputs();
    scheduleSave();
  });
}

// 拉取平台自带 GET /models 列表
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

// 按需从 models.dev 同步参考目录（不自动后台请求）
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

// LLM 连接输入变更 → 同步当前配置并 debounce 保存
["llmProfileName", "llmApiBase", "llmModel", "llmApiKey", "llmExtraBody"].forEach((id) => {
  const node = document.getElementById(id);
  if (node) node.addEventListener("input", () => {
    syncActiveProfileFromInputs();
    if (id === 'llmModel') renderModelOptions(getActiveProfile());
    scheduleSave();
  });
});
if (llmWebSearchInput) {
  llmWebSearchInput.addEventListener("change", () => {
    syncActiveProfileFromInputs();
    scheduleSave();
  });
}

// 添加字段的类型选择（与行内类型下拉共用 FIELD_TYPE_LABELS）
(function populateAddType() {
  const sel = document.getElementById("addFieldType");
  if (!sel) return;
  for (const [t, l] of Object.entries(FIELD_TYPE_LABELS)) {
    const o = document.createElement("option"); o.value = t; o.textContent = l; sel.appendChild(o);
  }
})();

// 自动生成唯一 key：类型基名 + 冲突时追加 _2/_3…
function nextFieldKey(type) {
  const base = FIELD_KEY_BASE[type] || "custom";
  let n = "", i = 2;
  while (Object.keys(fieldsCache).includes(base + n)) n = "_" + (i++);
  return base + n;
}

document.getElementById("addField").addEventListener("click", () => {
  const type = document.getElementById("addFieldType").value;
  const preset = FIELD_PRESETS[type] || FIELD_PRESETS.rich_text;
  const key = nextFieldKey(type);
  fieldsCache[key] = { label: preset.label, prompt: preset.prompt, outputType: type, enabled: true };
  renderFieldEditor(); scheduleSave();
});

// 测试连接：扩展直接 fetch 用户配置的 OpenAI 兼容端点发最小 chat 请求（"ping"），
// 不再经 worker /api/me/llm-test（worker 转发方式已搁置）。
const LLM_TEST_TIMEOUT_MS = 30000;
async function testLlm() {
  const statusEl = document.getElementById("llmTestStatus");
  const btn = document.getElementById("llmTestBtn");
  statusEl.textContent = "测试中…"; statusEl.style.color = "var(--text-3)";
  btn.disabled = true; // 防重复点击并发请求
  try {
    await LLMClient.testConnection({
      apiBase: llmApiBaseInput.value.trim(),
      model: llmModelInput.value.trim(),
      apiKey: llmApiKeyInput.value.trim(),
      providerId: llmProviderPresetSelect ? llmProviderPresetSelect.value : 'custom',
      extraBody: llmExtraBodyInput ? llmExtraBodyInput.value : '',
    }, { timeoutMs: LLM_TEST_TIMEOUT_MS });
    statusEl.textContent = "连接成功"; statusEl.style.color = "var(--ok-fg)";
  } catch (e) {
    if (e?.name === "AbortError" || /请求超时/.test(e.message)) { statusEl.textContent = "测试超时（30s）"; }
    else { statusEl.textContent = e.message || "测试失败"; }
    statusEl.style.color = "var(--err-fg)";
  } finally {
    btn.disabled = false;
  }
}
document.getElementById("llmTestBtn").addEventListener("click", testLlm);

// ---- 数据与隐私（F46）----
// 隐私政策链接跟随已保存的自建服务器地址；未配置服务器地址时隐藏链接。
function privacyPolicyUrl() {
  const base = String((configCache && configCache.serverUrl) || '').trim().replace(/\/+$/, '');
  return base ? base + '/privacy' : '';
}
// DOM 引用在脚本加载时就取好（与文件其余部分一致）：DOMContentLoaded 处理器是 async，
// 若在 await 之后再调 document.getElementById，页面/测试 DOM 已销毁时会抛
// 「Cannot read properties of undefined (reading 'getElementById')」。
const privacyPolicyLinkEl = document.getElementById('privacyPolicyLink');
const clearLocalDataBtn = document.getElementById('clearLocalData');
const privacyStatusEl = document.getElementById('privacyStatus');
function updatePrivacyPolicyLink() {
  const link = privacyPolicyLinkEl;
  if (!link) return;
  const href = privacyPolicyUrl();
  if (href) {
    link.href = href;
    link.hidden = false;
  } else {
    link.href = '#';
    link.hidden = true;
  }
}
function initPrivacySection() {
  updatePrivacyPolicyLink();
  const clearBtn = clearLocalDataBtn;
  const statusEl = privacyStatusEl;
  if (clearBtn) {
    clearBtn.addEventListener('click', async () => {
      // 只清凭据与 AI 配置（服务器地址/抓取偏好属设置，保留）；先尝试通知服务端撤销会话
      try {
        const cfg = configCache || await loadConfig();
        await revokeServerSession(cfg.serverUrl, cfg.authToken);
        await chrome.storage.local.remove(['authToken', 'authUsername', 'llm', 'llmCapabilities', 'llmModelsDevCache']);
        configCache = { ...(configCache || {}), authToken: undefined };
        if (typeof renderAuthUI === 'function') renderAuthUI();
        await loadLlm();
        if (statusEl) statusEl.textContent = '已清除本机登录状态与 AI 配置';
      } catch (e) {
        if (statusEl) statusEl.textContent = '清除失败：' + (e && e.message ? e.message : e);
      }
    });
  }
}

loadLlm();
