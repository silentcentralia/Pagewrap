/**
 * llm/config.js — LLM 配置与字段契约（存储读写 + 字段清洗 + 端点能力记忆 + 默认字段/历史种子）
 */

import { getPreset, detectPresetByBase } from './providers.js';

export const STORAGE_KEY = 'llm';
export const STORAGE_CAP_KEY = 'llmCapabilities';

let capCache = null;

export function resetCapabilitiesCache() {
  capCache = null;
}

export const endpointKey = (base, model) => `${String(base)}|${String(model)}`;

export async function loadCapabilities() {
  if (capCache) return capCache;
  const stored = (await chrome.storage.local.get(STORAGE_CAP_KEY))[STORAGE_CAP_KEY];
  capCache = (stored && typeof stored === 'object') ? stored : {};
  return capCache;
}

export function rememberJsonSchemaRejected(base, model, caps) {
  const k = endpointKey(base, model);
  if (caps[k]) return;
  caps[k] = true;
  chrome.storage.local.set({ [STORAGE_CAP_KEY]: caps }).catch(() => {});
}

export const DEFAULT_FIELDS = {
  summary: {
    label: '摘要',
    prompt: 'Summarize the core content of the page. Strict rules:\n1. 1-3 sentences stating the core message the author wants to convey.\n2. Strip away background, detail, and rhetoric; keep only the conclusion.\n3. Output directly without introductory phrases.\nReply in Chinese.\n\n{{content}}',
    outputType: 'rich_text',
    enabled: true,
  },
  key_points: {
    label: '要点',
    prompt: 'Extract the core conclusion or main point the author wants to convey. Strict rules:\n1. Be extremely concise (1-2 sentences or max 3 short bullets).\n2. Strip away all background, evidence, and rhetoric; keep only the final conclusion.\n3. Adapt to genre: for research, state core findings; for essays, state central philosophy; for news, state the essence of the event.\n4. Output directly without introductory phrases.\nReply in Chinese.\n\n{{content}}',
    outputType: 'bullet_list',
    enabled: true,
  },
  outline: {
    label: '大纲',
    prompt: 'Outline the main content of the page in Markdown. Strict rules:\n1. One heading per line, using ## / ### / #### for nesting depth (max 3 levels, start at ##, never use #).\n2. Under each heading, write an unordered list (each line starting with "- ") summarizing that section. Keep the outline high-level: at most 2-5 bullets per section; one bullet may summarize several consecutive paragraphs — merge related paragraphs and skip transitional or repetitive ones. This is a table of contents with brief notes, not a paragraph-by-paragraph retelling.\n3. Do not use code blocks, tables, or extra explanatory text.\n4. Two anchor lists are provided below (heading anchors, paragraph anchors). Use ONLY anchor ids copied exactly from them — never invent or modify an id. If a list is empty, skip the rule that needs it.\n5. EVERY heading line must be a Markdown link [heading](#id): use the heading anchor whose text corresponds to that section (match by meaning, not by wording); if none fits, use the paragraph anchor whose content starts that section. Write each heading in your own words — a Chinese translation or summary, never a copy of the original heading text. Only the id comes from a list.\n6. Link each bullet to the paragraph anchor where that point begins: - [bullet text](#ws-par-12). Keep the bullet text your own Chinese summary, never source wording. Multiple bullets may share one anchor, and you may ignore anchors you don\'t need — never create extra bullets just to use up anchors. Leave a bullet unlinked only when no paragraph anchor fits at all.\nExample heading line: ## [闸门理论如何改变疼痛医学](#ws-anc-3)\nExample bullet line: - [痛觉纤维绕过闸门直接进入大脑](#ws-par-7)\nIf the page is short enough to fit in one paragraph, keep the headings only.\nHeading anchors (format: id | level | heading text):\n{{headings}}\nParagraph anchors (format: id | first characters of the paragraph):\n{{paragraphs}}\nReply in Chinese.\n\n{{content}}',
    outputType: 'outline',
    enabled: true,
  },
};

// 历史大纲提示词冻结字面量（一次性迁移用）
export const LEGACY_OUTLINE_PROMPT = '忽略页面无关元素，用 Markdown 输出页面主要内容的大纲，标题沿用页面原有的措辞。格式要求：\n1. 每个标题单独占一行，用 ## / ### / #### 表示层级（最多 3 层，从 ## 起，不要用 #）。\n2. 每个标题下面用无序列表（每行以 "- " 开头）写出这一节的小结。\n3. 不要使用代码块、表格或额外的说明文字。\n页面内容少到一段话能说完时可只保留标题。\n\n{{content}}';
export const LEGACY_OUTLINE_PROMPT_V2 = 'Outline the main content of the page in Markdown. Strict rules:\n1. One heading per line, using ## / ### / #### for nesting depth (max 3 levels, start at ##, never use #).\n2. Under each heading, write an unordered list (each line starting with "- ") summarizing that section.\n3. Do not use code blocks, tables, or extra explanatory text.\nIf the page is short enough to fit in one paragraph, keep the headings only.\nReply in Chinese.\n\n{{content}}';
export const LEGACY_OUTLINE_PROMPT_V3 = 'Outline the main content of the page in Markdown. Strict rules:\n1. One heading per line, using ## / ### / #### for nesting depth (max 3 levels, start at ##, never use #).\n2. Under each heading, write an unordered list (each line starting with "- ") summarizing that section.\n3. Do not use code blocks, tables, or extra explanatory text.\n4. When an anchor list is provided, write each outline heading as a Markdown link to its anchor: [heading](#anchor-id). Use ONLY anchor ids that appear in the anchor list exactly as written — never invent or modify an id. If the anchor list is empty or missing, output plain headings without links.\n5. Keep the link text identical to the heading text.\nIf the page is short enough to fit in one paragraph, keep the headings only.\nAnchor list (format: id | level | heading text):\n{{headings}}\nReply in Chinese.\n\n{{content}}';
export const LEGACY_OUTLINE_PROMPT_V4 = 'Outline the main content of the page in Markdown. Strict rules:\n1. One heading per line, using ## / ### / #### for nesting depth (max 3 levels, start at ##, never use #).\n2. Under each heading, write an unordered list (each line starting with "- ") summarizing that section.\n3. Do not use code blocks, tables, or extra explanatory text.\n4. When an anchor list is provided, EVERY heading line must be a Markdown link to its anchor: [heading](#anchor-id). Use ONLY anchor ids copied exactly from the anchor list — never invent or modify an id. If the anchor list is empty or missing, output plain headings without links.\n5. The link text is the heading text as you write it in this outline (your own wording or translation); only the anchor id inside the parentheses comes from the list.\nExample heading line: ## [Gate control theory](#ws-anc-3)\nIf the page is short enough to fit in one paragraph, keep the headings only.\nAnchor list (format: id | level | heading text):\n{{headings}}\nReply in Chinese.\n\n{{content}}';
export const LEGACY_OUTLINE_PROMPT_V5 = 'Outline the main content of the page in Markdown. Strict rules:\n1. One heading per line, using ## / ### / #### for nesting depth (max 3 levels, start at ##, never use #).\n2. Under each heading, write an unordered list (each line starting with "- ") summarizing that section.\n3. Do not use code blocks, tables, or extra explanatory text.\n4. Two anchor lists are provided below (heading anchors, paragraph anchors). Use ONLY anchor ids copied exactly from them — never invent or modify an id. If a list is empty, skip the rule that needs it.\n5. EVERY heading line must be a Markdown link [heading](#id): use the heading anchor whose text matches that section; if none matches, use the paragraph anchor whose content starts that section. The link text is the heading text as you write it in this outline; only the id comes from a list.\n6. Link each bullet to the paragraph anchor it summarizes: - [bullet text](#ws-par-12). If no paragraph clearly corresponds, leave that bullet unlinked.\nExample heading line: ## [Gate control theory](#ws-anc-3)\nExample bullet line: - [Pain fibers ignore the gate](#ws-par-7)\nIf the page is short enough to fit in one paragraph, keep the headings only.\nHeading anchors (format: id | level | heading text):\n{{headings}}\nParagraph anchors (format: id | first characters of the paragraph):\n{{paragraphs}}\nReply in Chinese.\n\n{{content}}';
export const LEGACY_OUTLINE_PROMPT_V6 = 'Outline the main content of the page in Markdown. Strict rules:\n1. One heading per line, using ## / ### / #### for nesting depth (max 3 levels, start at ##, never use #).\n2. Under each heading, write an unordered list (each line starting with "- ") summarizing that section.\n3. Do not use code blocks, tables, or extra explanatory text.\n4. Two anchor lists are provided below (heading anchors, paragraph anchors). Use ONLY anchor ids copied exactly from them — never invent or modify an id. If a list is empty, skip the rule that needs it.\n5. EVERY heading line must be a Markdown link [heading](#id): use the heading anchor whose text corresponds to that section (match by meaning, not by wording); if none fits, use the paragraph anchor whose content starts that section. Write each heading in your own words — a Chinese translation or summary, never a copy of the original heading text. Only the id comes from a list.\n6. Link EVERY bullet to the paragraph anchor it summarizes: - [bullet text](#ws-par-12). Keep the bullet text your own Chinese summary, never source wording. Leave a bullet unlinked only if no anchor corresponds at all.\nExample heading line: ## [闸门理论如何改变疼痛医学](#ws-anc-3)\nExample bullet line: - [痛觉纤维绕过闸门直接进入大脑](#ws-par-7)\nIf the page is short enough to fit in one paragraph, keep the headings only.\nHeading anchors (format: id | level | heading text):\n{{headings}}\nParagraph anchors (format: id | first characters of the paragraph):\n{{paragraphs}}\nReply in Chinese.\n\n{{content}}';

export const TASK_LIST_PROMPT = 'Extract the actionable steps, practical instructions, or concrete recommendations that the main content teaches or advises the reader to do. Rules:\n1. Include concrete steps, commands, configuration actions, checklists, or practical takeaways from the main content (for tutorials, guides, docs, or how-to posts, break the workflow into clear sequential steps).\n2. Each step MUST be its own separate object in the JSON array: [{"text": "步骤一", "done": false}, {"text": "步骤二", "done": false}]. Never combine multiple steps into a single item.\n3. Keep each item to one concise sentence in your own words; drop background, theory, and general commentary.\n4. Ignore website UI chrome and promotional calls-to-action unrelated to the article\'s topic (such as site-level subscribe/follow/like/share/comment/cookie/newsletter buttons, ads, author bios, or navigation links). Do NOT exclude actions like installing software, registering an account, or running commands when they are actual steps taught by the article itself.\n5. Return an empty array [] only if the article genuinely has no actionable steps or practical takeaways (e.g., pure news reporting or abstract commentary).\nReply in Chinese.\n\n{{content}}';
export const LEGACY_TASK_LIST_PROMPT = 'List the concrete, actionable steps this page suggests. Strict rules:\n1. Keep only explicit actions; drop vague opinions and general commentary.\n2. One sentence per item, forming a clean task list.\n3. Output directly without introductory phrases.\nReply in Chinese.\n\n{{content}}';
export const LEGACY_TASK_LIST_PROMPT_V2 = 'List the reader-facing action steps that this page\'s main content is about. Strict rules:\n1. Include an item only if it comes from the article\'s own subject — a step in the method, guide, or checklist the article teaches.\n2. Exclude items that exist only to run or promote the site or the author: subscribe / follow / like / share / comment / download an app / sign up / log in / upgrade to paid / buy / contact the author / manage cookies / read related articles.\n3. Exclude bylines, dates, author bios, ads, and navigation text.\n4. One sentence per item, in your own words, forming a clean task list; drop background, opinions, and general commentary. Output directly without introductory phrases.\n5. If the page contains no such steps (an essay, a news report, or a newsletter about a topic rather than instructions), return an empty array []. Never fill the list with site or author promotion just to avoid an empty result.\nReply in Chinese.\n\n{{content}}';
export const LEGACY_TASK_LIST_PROMPT_V3 = 'List the reader-facing action steps that this page\'s main content is about. Strict rules:\n1. Include an item only if it comes from the article\'s own subject — a step in the method, guide, or checklist the article teaches.\n2. Exclude items that exist only to run or promote the site or the author: subscribe / follow / like / share / comment / download an app / sign up / log in / upgrade to paid / buy / contact the author / manage cookies / read related articles.\n3. Exclude bylines, dates, author bios, ads, and navigation text.\n4. One sentence per item, in your own words, formatted as JSON objects {"text": "<action step>", "done": false}; drop background, opinions, and general commentary. Output directly without introductory phrases.\n5. If the page contains no such steps (an essay, a news report, or a newsletter about a topic rather than instructions), return an empty array []. Never fill the list with site or author promotion just to avoid an empty result.\nReply in Chinese.\n\n{{content}}';

export const FIELD_TYPES = ['rich_text', 'outline', 'bullet_list', 'task_list', 'table', 'quote_list', 'markdown', 'text'];
export const KEY_RE = /^[A-Za-z0-9_-]{1,32}$/;
export const MAX_FIELDS = 12;
export const MAX_PROMPT = 2000;
export const MAX_LABEL = 30;
export const LEGACY_TYPE = { summary: 'rich_text', keypoints: 'rich_text', tags: 'text', outline: 'markdown' };
export const DEFAULT_LLM_TIMEOUT_MS = 120000;

export function sanitizeFields(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const [key, def] of Object.entries(src)) {
    if (Object.keys(out).length >= MAX_FIELDS) break;
    if (!KEY_RE.test(key)) continue;
    const d = def && typeof def === 'object' ? def : {};
    const prompt = typeof d.prompt === 'string' ? d.prompt.trim() : '';
    if (!prompt) continue;
    out[key] = {
      label: (typeof d.label === 'string' && d.label.trim() ? d.label.trim() : key).slice(0, MAX_LABEL),
      prompt: prompt.slice(0, MAX_PROMPT),
      outputType: FIELD_TYPES.includes(d.outputType) ? d.outputType : (LEGACY_TYPE[key] || 'markdown'),
      enabled: typeof d.enabled === 'boolean' ? d.enabled : true,
    };
  }
  return Object.keys(out).length ? out : JSON.parse(JSON.stringify(DEFAULT_FIELDS));
}

export function safeParseFields(input) {
  if (typeof input === 'string') {
    try { return sanitizeFields(JSON.parse(input)); } catch { return JSON.parse(JSON.stringify(DEFAULT_FIELDS)); }
  }
  return sanitizeFields(input);
}

function newProfileId() {
  return 'p_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
}

function sanitizeModelList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const m of list) {
    const s = String(m || '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 300) break;
  }
  return out;
}

export function createProfile(presetId, overrides = {}) {
  const preset = getPreset(presetId);
  const id = String(overrides.id || '').trim() || newProfileId();
  return {
    id,
    presetId: preset.id,
    name: String(overrides.name != null ? overrides.name : preset.name).trim() || preset.name,
    apiBase: String(overrides.apiBase != null ? overrides.apiBase : preset.apiBase).trim(),
    apiKey: overrides.apiKey != null ? String(overrides.apiKey) : '',
    model: String(overrides.model != null ? overrides.model : preset.defaultModel).trim(),
    models: sanitizeModelList(overrides.models),
    webSearch: !!overrides.webSearch,
    extraBody: typeof overrides.extraBody === 'string' ? overrides.extraBody : '',
  };
}

function sanitizeProfile(raw, idx) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const apiBase = String(r.apiBase || '').trim();
  const preset = r.presetId ? getPreset(r.presetId) : detectPresetByBase(apiBase);
  return {
    id: String(r.id || '').trim() || ('p_' + idx),
    presetId: preset.id,
    name: String(r.name || '').trim() || (apiBase ? preset.name : '默认配置'),
    apiBase,
    apiKey: r.apiKey != null ? String(r.apiKey) : '',
    model: String(r.model || '').trim(),
    models: sanitizeModelList(r.models),
    webSearch: !!r.webSearch,
    extraBody: typeof r.extraBody === 'string' ? r.extraBody : '',
  };
}

export function normalizeProfiles(stored) {
  const s = stored && typeof stored === 'object' ? stored : {};
  let profiles;
  if (Array.isArray(s.profiles) && s.profiles.length) {
    const seen = new Set();
    profiles = [];
    for (let i = 0; i < s.profiles.length && profiles.length < 30; i++) {
      const p = sanitizeProfile(s.profiles[i], i + 1);
      if (seen.has(p.id)) p.id = p.id + '_' + (i + 1);
      seen.add(p.id);
      profiles.push(p);
    }
  } else {
    const base = String(s.apiBase || '').trim();
    const detected = s.providerId ? getPreset(s.providerId) : detectPresetByBase(base);
    profiles = [sanitizeProfile({
      id: 'default',
      presetId: detected.id,
      name: base ? detected.name : '默认配置',
      apiBase: base,
      apiKey: s.apiKey != null ? String(s.apiKey) : '',
      model: String(s.model || '').trim(),
      models: [],
      webSearch: !!s.webSearch,
      extraBody: typeof s.extraBody === 'string' ? s.extraBody : '',
    }, 1)];
  }
  const active = profiles.find((p) => p.id === s.activeProfileId) || profiles[0];
  return { profiles, activeProfileId: active.id, active };
}

export function migrateDefaultOutlinePrompt(stored, fields) {
  const oc = fields && fields.outline;
  if (!oc) return;
  if (
    oc.prompt !== LEGACY_OUTLINE_PROMPT &&
    oc.prompt !== LEGACY_OUTLINE_PROMPT_V2 &&
    oc.prompt !== LEGACY_OUTLINE_PROMPT_V3 &&
    oc.prompt !== LEGACY_OUTLINE_PROMPT_V4 &&
    oc.prompt !== LEGACY_OUTLINE_PROMPT_V5 &&
    oc.prompt !== LEGACY_OUTLINE_PROMPT_V6
  ) return;
  fields.outline = { ...oc, prompt: DEFAULT_FIELDS.outline.prompt };
  chrome.storage.local.set({ [STORAGE_KEY]: { ...stored, fields } }).catch(() => {});
}

export function migrateTaskListPrompt(stored, fields) {
  let changed = false;
  for (const [key, f] of Object.entries(fields)) {
    if (
      f.outputType === 'task_list' &&
      (f.prompt === LEGACY_TASK_LIST_PROMPT || f.prompt === LEGACY_TASK_LIST_PROMPT_V2 || f.prompt === LEGACY_TASK_LIST_PROMPT_V3)
    ) {
      fields[key] = { ...f, prompt: TASK_LIST_PROMPT };
      changed = true;
    }
  }
  if (!changed) return;
  chrome.storage.local.set({ [STORAGE_KEY]: { ...stored, fields } }).catch(() => {});
}

export async function loadConfig() {
  const stored = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY] || {};
  const fields = safeParseFields(stored.fields);
  migrateDefaultOutlinePrompt(stored, fields);
  migrateTaskListPrompt(stored, fields);
  const { profiles, activeProfileId, active } = normalizeProfiles(stored);
  return {
    apiBase: active.apiBase,
    apiKey: active.apiKey,
    model: active.model,
    providerId: active.presetId,
    webSearch: !!active.webSearch,
    extraBody: active.extraBody || '',
    activeProfileId,
    profiles,
    fields,
  };
}

export async function saveConfig(cfg) {
  const src = cfg && typeof cfg === 'object' ? cfg : {};
  const { profiles, activeProfileId, active } = normalizeProfiles(src);
  await chrome.storage.local.set({
    [STORAGE_KEY]: {
      apiBase: active.apiBase,
      apiKey: active.apiKey,
      model: active.model,
      providerId: active.presetId,
      webSearch: !!active.webSearch,
      extraBody: active.extraBody || '',
      activeProfileId,
      profiles,
      fields: sanitizeFields(src.fields),
    },
  });
}

export async function setActiveProfile(profileId) {
  const current = await loadConfig();
  const target = current.profiles.find((p) => p.id === profileId);
  if (!target) return current;
  await saveConfig({
    profiles: current.profiles,
    activeProfileId: target.id,
    fields: current.fields,
  });
  return loadConfig();
}
