/**
 * llm-config.js — LLM 配置与字段契约（存储读写 + 字段清洗 + 端点能力记忆 + 默认字段/历史种子）
 *
 * 由 llm-client.js（969 行单 IIFE）按域拆出（F51 模块拆分，2026-09-22）。对外契约未变：
 * popup / sidepanel / options 仍只用 window.LLMClient（见 llm-api.js 的兼容门面）。
 * 模块之间只通过命名空间对象互访（window.LLMConfig），不共享裸全局符号——
 * 跨文件共享符号必须用 var / function / 命名空间对象（见 test/module-boundary.test.mjs 的 R1/R2 守卫）。
 */
(function () {
  'use strict';
  const STORAGE_KEY = 'llm';

  // 端点能力记忆（端点能力探测）：某 base|model 的 json_schema 被 400 拒绝过一次后，
  // 记录到 chrome.storage.local['llmCapabilities']，后续对该端点跳过 json_schema、直接走
  // json_object（DeepSeek 类端点只支持 json_object）。400 是格式校验拒绝、毫秒级不做推理——
  // 记忆它不为省实际等待，而是避免「尝试 1/3 被瞬拒 → 2/3」的困惑显示每次重演。
  const STORAGE_CAP_KEY = 'llmCapabilities';
  let capCache = null; // { 'base|model': true }，按页面会话缓存（避免每次 summarize 读 storage）
  const endpointKey = (base, model) => `${String(base)}|${String(model)}`;

  async function loadCapabilities() {
    if (capCache) return capCache;
    const stored = (await chrome.storage.local.get(STORAGE_CAP_KEY))[STORAGE_CAP_KEY];
    capCache = (stored && typeof stored === 'object') ? stored : {};
    return capCache;
  }

  function rememberJsonSchemaRejected(base, model, caps) {
    const k = endpointKey(base, model);
    if (caps[k]) return;
    caps[k] = true; // 同步更新内存缓存（本页会话后续调用立即生效）
    chrome.storage.local.set({ [STORAGE_CAP_KEY]: caps }).catch(() => {}); // 异步持久化，失败不阻塞
  }

  // 与 worker settings.js DEFAULT_FIELDS 同源种子（本地字段缺省时用）。
  // 2026-09-10：默认收敛为三字段（摘要 → 要点 → 大纲）。schema 越简单、字段越少，
  // 模型把 JSON 信封写坏的机会越小，输出也更稳定。
  const DEFAULT_FIELDS = {
    summary:      { label: '摘要',       prompt: 'Summarize the core content of the page. Strict rules:\n1. 1-3 sentences stating the core message the author wants to convey.\n2. Strip away background, detail, and rhetoric; keep only the conclusion.\n3. Output directly without introductory phrases.\nReply in Chinese.\n\n{{content}}', outputType: 'rich_text', enabled: true },
    key_points:   { label: '要点',       prompt: 'Extract the core conclusion or main point the author wants to convey. Strict rules:\n1. Be extremely concise (1-2 sentences or max 3 short bullets).\n2. Strip away all background, evidence, and rhetoric; keep only the final conclusion.\n3. Adapt to genre: for research, state core findings; for essays, state central philosophy; for news, state the essence of the event.\n4. Output directly without introductory phrases.\nReply in Chinese.\n\n{{content}}', outputType: 'bullet_list', enabled: true },
    // 大纲 prompt 改为英文 + 结尾 Reply in Chinese.，与 summary / key_points 两个兄弟字段体例一致。
    // 不要重新加回「标题沿用页面原有的措辞」——它与 Reply in Chinese. 互斥（英文页面不可能既沿用
    // 原文措辞又用中文作答），且与 system prompt 的 write in your own words 直接冲突。
    // 2026-09-11（F36）：新增 {{headings}} 占位符——抓取时给标题注入的锚点清单（id | 层级 | 文本）
    // 由 summarize 注入此处，模型据规则输出 [标题](#锚点) 供分享页跳转原文；锚点 id 只准取自清单。
    // 2026-09-15（v5，F36 迭代三）：加 {{paragraphs}} 段落锚点清单——很多正文没有小节标题
    // （实测 BBC 中文文章正文只有 h1），只有标题锚点时大纲小结要么没处链、要么被链到页面
    // 顶部；段落锚点让小结链到「真正相关的段落」（规则 6），无小节标题的章节也可链到开篇段落（规则 5）。
    // 2026-09-17（v7，F36 迭代四）：v6 的「Link EVERY bullet」+ 120 条段落清单把模型推向逐段复述——
    // 要保证条条小结有锚点可链，最省事的做法就是一段一条（startuphacks 护城河文实测 9 段 9 条）。
    // v7 把粒度与链接解耦：规则 2 加粒度上限（每节 ≤2-5 条、相邻段落合并成一条、跳过过渡/重复段）；
    // 规则 6 改「小结链到该论点起始段落；多条小结可共用锚点；锚点清单是索引不是作业范围——禁止
    // 为用完锚点而多写小结」。
    outline:      { label: '大纲',       prompt: 'Outline the main content of the page in Markdown. Strict rules:\n1. One heading per line, using ## / ### / #### for nesting depth (max 3 levels, start at ##, never use #).\n2. Under each heading, write an unordered list (each line starting with "- ") summarizing that section. Keep the outline high-level: at most 2-5 bullets per section; one bullet may summarize several consecutive paragraphs — merge related paragraphs and skip transitional or repetitive ones. This is a table of contents with brief notes, not a paragraph-by-paragraph retelling.\n3. Do not use code blocks, tables, or extra explanatory text.\n4. Two anchor lists are provided below (heading anchors, paragraph anchors). Use ONLY anchor ids copied exactly from them — never invent or modify an id. If a list is empty, skip the rule that needs it.\n5. EVERY heading line must be a Markdown link [heading](#id): use the heading anchor whose text corresponds to that section (match by meaning, not by wording); if none fits, use the paragraph anchor whose content starts that section. Write each heading in your own words — a Chinese translation or summary, never a copy of the original heading text. Only the id comes from a list.\n6. Link each bullet to the paragraph anchor where that point begins: - [bullet text](#ws-par-12). Keep the bullet text your own Chinese summary, never source wording. Multiple bullets may share one anchor, and you may ignore anchors you don\'t need — never create extra bullets just to use up anchors. Leave a bullet unlinked only when no paragraph anchor fits at all.\nExample heading line: ## [闸门理论如何改变疼痛医学](#ws-anc-3)\nExample bullet line: - [痛觉纤维绕过闸门直接进入大脑](#ws-par-7)\nIf the page is short enough to fit in one paragraph, keep the headings only.\nHeading anchors (format: id | level | heading text):\n{{headings}}\nParagraph anchors (format: id | first characters of the paragraph):\n{{paragraphs}}\nReply in Chinese.\n\n{{content}}', outputType: 'outline', enabled: true },
  };

  // 上一版（中文）的大纲种子。仅用于一次性迁移：存下来的 outline.prompt 与它逐字相同时才替换成
  // 新种子，用户自己改过的一律不动。没有这步迁移，已装扩展的用户永远看不到新默认值——
  // sanitizeFields 只在该键缺失/为空时才回落种子，存过的字段原样透传。
  const LEGACY_OUTLINE_PROMPT = '忽略页面无关元素，用 Markdown 输出页面主要内容的大纲，标题沿用页面原有的措辞。格式要求：\n1. 每个标题单独占一行，用 ## / ### / #### 表示层级（最多 3 层，从 ## 起，不要用 #）。\n2. 每个标题下面用无序列表（每行以 "- " 开头）写出这一节的小结。\n3. 不要使用代码块、表格或额外的说明文字。\n页面内容少到一段话能说完时可只保留标题。\n\n{{content}}';

  // 上一版（英文无锚点）的大纲种子。迁移匹配 v1（中文）或 v2（本条）任一逐字相同即换新种子；
  // 用户改过的一个字不碰。此串是**冻结字面量**——改 DEFAULT_FIELDS.outline 不影响它，
  // 改坏它会让 v2 老用户的迁移静默失效（有守卫测试盯着）。
  const LEGACY_OUTLINE_PROMPT_V2 = 'Outline the main content of the page in Markdown. Strict rules:\n1. One heading per line, using ## / ### / #### for nesting depth (max 3 levels, start at ##, never use #).\n2. Under each heading, write an unordered list (each line starting with "- ") summarizing that section.\n3. Do not use code blocks, tables, or extra explanatory text.\nIf the page is short enough to fit in one paragraph, keep the headings only.\nReply in Chinese.\n\n{{content}}';

  // v3（F36 锚点首版，仅在试验分支存在过）：规则 5「link text identical to the heading text」
  // 与锚点清单里的原文标题冲突——清单是英文原文、大纲标题是模型译文，模型无法两全，
  // 实测只在文本恰好匹配的首条输出链接。v4 改为「链接文本=大纲里自己写的标题文本」。
  // 冻结字面量，改坏会让 v3 用户（含本机测试者）的迁移静默失效（有守卫测试盯着）。
  const LEGACY_OUTLINE_PROMPT_V3 = 'Outline the main content of the page in Markdown. Strict rules:\n1. One heading per line, using ## / ### / #### for nesting depth (max 3 levels, start at ##, never use #).\n2. Under each heading, write an unordered list (each line starting with "- ") summarizing that section.\n3. Do not use code blocks, tables, or extra explanatory text.\n4. When an anchor list is provided, write each outline heading as a Markdown link to its anchor: [heading](#anchor-id). Use ONLY anchor ids that appear in the anchor list exactly as written — never invent or modify an id. If the anchor list is empty or missing, output plain headings without links.\n5. Keep the link text identical to the heading text.\nIf the page is short enough to fit in one paragraph, keep the headings only.\nAnchor list (format: id | level | heading text):\n{{headings}}\nReply in Chinese.\n\n{{content}}';

  // v4（标题锚点迭代，2026-09-15）：只有标题锚点清单。实测 BBC 中文文章正文只有 h1、
  // 没有小节标题——小结没处链；且完整页快照的锚点清单混入侧栏标题，点大纲全跳到页首。
  // v5 加 {{paragraphs}} 段落锚点清单 + 小结链段落规则。冻结字面量，改坏会让 v4 用户的
  // 迁移静默失效（有守卫测试盯着）。
  const LEGACY_OUTLINE_PROMPT_V4 = 'Outline the main content of the page in Markdown. Strict rules:\n1. One heading per line, using ## / ### / #### for nesting depth (max 3 levels, start at ##, never use #).\n2. Under each heading, write an unordered list (each line starting with "- ") summarizing that section.\n3. Do not use code blocks, tables, or extra explanatory text.\n4. When an anchor list is provided, EVERY heading line must be a Markdown link to its anchor: [heading](#anchor-id). Use ONLY anchor ids copied exactly from the anchor list — never invent or modify an id. If the anchor list is empty or missing, output plain headings without links.\n5. The link text is the heading text as you write it in this outline (your own wording or translation); only the anchor id inside the parentheses comes from the list.\nExample heading line: ## [Gate control theory](#ws-anc-3)\nIf the page is short enough to fit in one paragraph, keep the headings only.\nAnchor list (format: id | level | heading text):\n{{headings}}\nReply in Chinese.\n\n{{content}}';

  // v5（段落锚点版，2026-09-15 迭代三，仅在试验分支存在过）：两处措辞被实测推翻——
  // 「whose text matches that section」+ 弄丢了 v4 的「(your own wording or translation)」+
  // 英文原文示例行，三者叠加把模型推向照抄原文标题（用户实测：大纲标题变成原文复制而非译文）；
  // 规则 6 的「If no paragraph clearly corresponds, leave that bullet unlinked」被模型滥用，
  // 大量小结不链。v6 改「match by meaning」「never a copy」+ 中文示例行 + EVERY bullet 链接为默认。
  // 冻结字面量，改坏会让 v5 用户的迁移静默失效（有守卫测试盯着）。
  const LEGACY_OUTLINE_PROMPT_V5 = 'Outline the main content of the page in Markdown. Strict rules:\n1. One heading per line, using ## / ### / #### for nesting depth (max 3 levels, start at ##, never use #).\n2. Under each heading, write an unordered list (each line starting with "- ") summarizing that section.\n3. Do not use code blocks, tables, or extra explanatory text.\n4. Two anchor lists are provided below (heading anchors, paragraph anchors). Use ONLY anchor ids copied exactly from them — never invent or modify an id. If a list is empty, skip the rule that needs it.\n5. EVERY heading line must be a Markdown link [heading](#id): use the heading anchor whose text matches that section; if none matches, use the paragraph anchor whose content starts that section. The link text is the heading text as you write it in this outline; only the id comes from a list.\n6. Link each bullet to the paragraph anchor it summarizes: - [bullet text](#ws-par-12). If no paragraph clearly corresponds, leave that bullet unlinked.\nExample heading line: ## [Gate control theory](#ws-anc-3)\nExample bullet line: - [Pain fibers ignore the gate](#ws-par-7)\nIf the page is short enough to fit in one paragraph, keep the headings only.\nHeading anchors (format: id | level | heading text):\n{{headings}}\nParagraph anchors (format: id | first characters of the paragraph):\n{{paragraphs}}\nReply in Chinese.\n\n{{content}}';

  // v6（全链版，2026-09-15 迭代四补丁，已随 main 发布）：规则 6「Link EVERY bullet（仅完全无对应才
  // 不链）」把模型推向逐段复述——要保证条条小结有锚点可链，最省事就是一段一条。v7 把粒度与链接解耦。
  // 冻结字面量，改坏会让 v6 用户的迁移静默失效（有守卫测试盯着）。
  const LEGACY_OUTLINE_PROMPT_V6 = 'Outline the main content of the page in Markdown. Strict rules:\n1. One heading per line, using ## / ### / #### for nesting depth (max 3 levels, start at ##, never use #).\n2. Under each heading, write an unordered list (each line starting with "- ") summarizing that section.\n3. Do not use code blocks, tables, or extra explanatory text.\n4. Two anchor lists are provided below (heading anchors, paragraph anchors). Use ONLY anchor ids copied exactly from them — never invent or modify an id. If a list is empty, skip the rule that needs it.\n5. EVERY heading line must be a Markdown link [heading](#id): use the heading anchor whose text corresponds to that section (match by meaning, not by wording); if none fits, use the paragraph anchor whose content starts that section. Write each heading in your own words — a Chinese translation or summary, never a copy of the original heading text. Only the id comes from a list.\n6. Link EVERY bullet to the paragraph anchor it summarizes: - [bullet text](#ws-par-12). Keep the bullet text your own Chinese summary, never source wording. Leave a bullet unlinked only if no anchor corresponds at all.\nExample heading line: ## [闸门理论如何改变疼痛医学](#ws-anc-3)\nExample bullet line: - [痛觉纤维绕过闸门直接进入大脑](#ws-par-7)\nIf the page is short enough to fit in one paragraph, keep the headings only.\nHeading anchors (format: id | level | heading text):\n{{headings}}\nParagraph anchors (format: id | first characters of the paragraph):\n{{paragraphs}}\nReply in Chinese.\n\n{{content}}';
  // ---- 任务列表字段预设（非默认字段，「添加字段」预设与老用户迁移共用同一串）----
  // 2026-10-11：重写。上一版（英文 Strict rules 三条）只写了「提取明确动作」，既没写什么才算任务，
  // 也没写要排除什么。真实故障（用户报告）：投资类邮件订阅文里唯一符合「明确动作」的句子就是
  // 订阅/关注/付费按钮的文案，模型照规则把它们选成了任务。新规则补三样：任务的来源（必须来自
  // 文章主题本身——文章教的方法/步骤/清单）、排除清单（只为站点或作者服务的内容）、无任务时的
  // 空数组出口。按用户裁定不放正例/反例（没有 Example 行）。
  // options.js 的 FIELD_PRESETS.task_list 派生自本串（drift 由 options 单测守卫）。
  const TASK_LIST_PROMPT = 'List the reader-facing action steps that this page\'s main content is about. Strict rules:\n1. Include an item only if it comes from the article\'s own subject — a step in the method, guide, or checklist the article teaches.\n2. Exclude items that exist only to run or promote the site or the author: subscribe / follow / like / share / comment / download an app / sign up / log in / upgrade to paid / buy / contact the author / manage cookies / read related articles.\n3. Exclude bylines, dates, author bios, ads, and navigation text.\n4. One sentence per item, in your own words, forming a clean task list; drop background, opinions, and general commentary. Output directly without introductory phrases.\n5. If the page contains no such steps (an essay, a news report, or a newsletter about a topic rather than instructions), return an empty array []. Never fill the list with site or author promotion just to avoid an empty result.\nReply in Chinese.\n\n{{content}}';

  // 上一版任务列表预设（2026-09-10 起发给用户的那串）。**冻结字面量**——只用于一次性迁移的逐字
  // 匹配，改坏它会让已装扩展、已添加过任务列表字段的用户静默停在旧提示词上（有守卫测试盯着）。
  const LEGACY_TASK_LIST_PROMPT = 'List the concrete, actionable steps this page suggests. Strict rules:\n1. Keep only explicit actions; drop vague opinions and general commentary.\n2. One sentence per item, forming a clean task list.\n3. Output directly without introductory phrases.\nReply in Chinese.\n\n{{content}}';

  const FIELD_TYPES = ['rich_text', 'outline', 'bullet_list', 'task_list', 'table', 'quote_list', 'markdown', 'text'];
  const KEY_RE = /^[A-Za-z0-9_-]{1,32}$/;
  const MAX_FIELDS = 12, MAX_PROMPT = 2000, MAX_LABEL = 30;
  // 存量旧键无 outputType 时迁移到的新类型（与 worker settings.js 一致）。
  const LEGACY_TYPE = { summary: 'rich_text', keypoints: 'rich_text', tags: 'text', outline: 'markdown' };

  // 单次 LLM 调用超时默认 120s（与 worker 时期一致）；popup 可传更大 timeoutMs 覆盖。
  const DEFAULT_LLM_TIMEOUT_MS = 120000;

  // ---- 字段配置清洗（与 worker settings.js sanitizeFields/safeParseFields 同语义）----
  function sanitizeFields(input) {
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

  function safeParseFields(input) {
    if (typeof input === 'string') {
      try { return sanitizeFields(JSON.parse(input)); } catch { return JSON.parse(JSON.stringify(DEFAULT_FIELDS)); }
    }
    return sanitizeFields(input);
  }

  // ---- 多提供商配置（profiles）与旧单配置兼容 ----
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

  function createProfile(presetId, overrides = {}) {
    const preset = LLMProviders.getPreset(presetId);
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
    const preset = r.presetId ? LLMProviders.getPreset(r.presetId) : LLMProviders.detectPresetByBase(apiBase);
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

  function normalizeProfiles(stored) {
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
      const detected = s.providerId ? LLMProviders.getPreset(s.providerId) : LLMProviders.detectPresetByBase(base);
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

  // ---- chrome.storage.local 读写 LLM 配置 ----
  async function loadConfig() {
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

  // 一次性迁移：只把「与历史种子（v1 中文 / v2 英文无锚点 / v3 锚点首版 / v4 标题锚点 / v5 段落锚点 /
  // v6 全链版）逐字相同」的大纲提示词换成新种子；用户改过的一个字都不碰。v1 老用户直达最新，
  // 不必两跳。迁移写回后条件不再成立，只写一次。写失败不阻塞、不抛（下次 loadConfig 会重试）。
  function migrateDefaultOutlinePrompt(stored, fields) {
    const oc = fields && fields.outline;
    if (!oc) return;
    if (oc.prompt !== LEGACY_OUTLINE_PROMPT && oc.prompt !== LEGACY_OUTLINE_PROMPT_V2 &&
        oc.prompt !== LEGACY_OUTLINE_PROMPT_V3 && oc.prompt !== LEGACY_OUTLINE_PROMPT_V4 &&
        oc.prompt !== LEGACY_OUTLINE_PROMPT_V5 && oc.prompt !== LEGACY_OUTLINE_PROMPT_V6) return;
    fields.outline = { ...oc, prompt: DEFAULT_FIELDS.outline.prompt };
    chrome.storage.local.set({ [STORAGE_KEY]: { ...stored, fields } }).catch(() => {});
  }

  // 一次性迁移（任务列表）：存下来的 task_list 字段 prompt 与旧预设逐字相同时换成新预设；
  // 用户自己改过的一个字都不碰。按 outputType 匹配而非按 key——用户可以给字段起任意 key
  //（预设 key 是 action_items，但字段改名后仍是同一类字段）。写失败不阻塞、不抛（下次 loadConfig 重试）。
  function migrateTaskListPrompt(stored, fields) {
    let changed = false;
    for (const [key, f] of Object.entries(fields)) {
      if (f.outputType === 'task_list' && f.prompt === LEGACY_TASK_LIST_PROMPT) {
        fields[key] = { ...f, prompt: TASK_LIST_PROMPT };
        changed = true;
      }
    }
    if (!changed) return;
    chrome.storage.local.set({ [STORAGE_KEY]: { ...stored, fields } }).catch(() => {});
  }

  async function saveConfig(cfg) {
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

  async function setActiveProfile(profileId) {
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

  // ---- 模块导出：本文件全部顶层声明挂到命名空间；跨文件引用一律走 LLMConfig.xxx ----
  window.LLMConfig = {
    STORAGE_KEY,
    STORAGE_CAP_KEY,
    endpointKey,
    loadCapabilities,
    rememberJsonSchemaRejected,
    DEFAULT_FIELDS,
    LEGACY_OUTLINE_PROMPT,
    LEGACY_OUTLINE_PROMPT_V2,
    LEGACY_OUTLINE_PROMPT_V3,
    LEGACY_OUTLINE_PROMPT_V4,
    LEGACY_OUTLINE_PROMPT_V5,
    LEGACY_OUTLINE_PROMPT_V6,
    TASK_LIST_PROMPT,
    LEGACY_TASK_LIST_PROMPT,
    FIELD_TYPES,
    KEY_RE,
    MAX_FIELDS,
    LEGACY_TYPE,
    DEFAULT_LLM_TIMEOUT_MS,
    sanitizeFields,
    safeParseFields,
    createProfile,
    normalizeProfiles,
    loadConfig,
    migrateDefaultOutlinePrompt,
    migrateTaskListPrompt,
    saveConfig,
    setActiveProfile,
    MAX_PROMPT,
    MAX_LABEL,
  };
})();
