/**
 * llm-prompt.js — 提示词与结构化输出契约（schema 组装 + 分字段提示词 + 锚点清单占位符）
 *
 * 由 llm-client.js（969 行单 IIFE）按域拆出（F51 模块拆分，2026-09-22）。对外契约未变：
 * popup / sidepanel / options 仍只用 window.LLMClient（见 llm-api.js 的兼容门面）。
 * 模块之间只通过命名空间对象互访（window.LLMPrompt），不共享裸全局符号——
 * 跨文件共享符号必须用 var / function / 命名空间对象（见 test/module-boundary.test.mjs 的 R1/R2 守卫）。
 */
(function () {
  'use strict';
  // ---- 锚点清单（F36）----
  // 抓取端（content.js injectHeadingAnchors）返回 [{id, level, text}]，这里排成提示词清单。
  // 上限做成具名常量供测试断言：条数 / 单条文本 / 整块字符数三重截断（超长页防提示词爆量）。
  const MAX_ANCHOR_ITEMS = 200, MAX_ANCHOR_TEXT = 80, MAX_ANCHORS_BLOCK = 6000;
  const EMPTY_ANCHORS_NOTE = '(none — output plain headings without links)';

  function buildHeadingsBlock(headings) {
    const list = Array.isArray(headings) ? headings : [];
    const items = [];
    for (const h of list) {
      if (!h || !h.id) continue;
      const text = String(h.text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_ANCHOR_TEXT);
      if (!text) continue;
      items.push(`- ${h.id} | h${Number(h.level) || 2} | ${text}`);
      if (items.length >= MAX_ANCHOR_ITEMS) break;
    }
    let block = items.join('\n');
    if (block.length > MAX_ANCHORS_BLOCK) block = block.slice(0, MAX_ANCHORS_BLOCK) + '\n…(truncated)';
    return block || EMPTY_ANCHORS_NOTE;
  }

  // {{headings}} 占位符替换：对任何含它的字段 prompt 生效（机制通用，默认只有 outline 用）。
  // 空清单也有替换值（EMPTY_ANCHORS_NOTE），保证占位符字面量不残留进提示词。
  function applyHeadingsPlaceholder(prompt, headings) {
    const p = String(prompt || '');
    if (!p.includes('{{headings}}')) return p;
    return p.replaceAll('{{headings}}', buildHeadingsBlock(headings));
  }

  // 段落锚点清单（F36 迭代三）：content.js injectParagraphAnchors 返回 [{id, text}]。
  // 段落多、每条只露开头几字（模型靠开头认领「这条小结说的是哪段」），三重截断同 headings。
  const MAX_PARA_ITEMS = 120, MAX_PARA_TEXT = 60, MAX_PARAS_BLOCK = 8000;
  const EMPTY_PARAS_NOTE = '(none — skip bullet linking)';

  function buildParagraphBlock(paragraphs) {
    const list = Array.isArray(paragraphs) ? paragraphs : [];
    const items = [];
    for (const pa of list) {
      if (!pa || !pa.id) continue;
      const text = String(pa.text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_PARA_TEXT);
      if (!text) continue;
      items.push(`- ${pa.id} | ${text}`);
      if (items.length >= MAX_PARA_ITEMS) break;
    }
    let block = items.join('\n');
    if (block.length > MAX_PARAS_BLOCK) block = block.slice(0, MAX_PARAS_BLOCK) + '\n…(truncated)';
    return block || EMPTY_PARAS_NOTE;
  }

  // {{paragraphs}} 占位符替换：机制与 {{headings}} 相同（对任何含它的字段 prompt 生效）。
  function applyParagraphsPlaceholder(prompt, paragraphs) {
    const p = String(prompt || '');
    if (!p.includes('{{paragraphs}}')) return p;
    return p.replaceAll('{{paragraphs}}', buildParagraphBlock(paragraphs));
  }
  // ---- 合并 schema ----
  function innerSchemaFor(outputType) {
    switch (outputType) {
      case 'rich_text': case 'markdown': case 'text':
        return { type: 'string' };
      case 'bullet_list':
        return { type: 'array', items: { type: 'string' } };
      case 'outline':
        // 2026-09-10：大纲改用 Markdown 字符串契约，不再走递归 {title,children} 树。
        // 递归 $ref 是提示词回显与格式跑偏的主要来源，且树一旦写坏会让整份响应解析失败。
        return { type: 'string' };
      case 'task_list':
        return {
          type: 'array', items: {
            type: 'object',
            properties: { text: { type: 'string' }, done: { type: 'boolean' } },
            required: ['text', 'done'], additionalProperties: false,
          },
        };
      case 'table':
        return {
          type: 'object',
          properties: {
            columns: { type: 'array', items: { type: 'string' } },
            rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
          },
          required: ['columns', 'rows'], additionalProperties: false,
        };
      case 'quote_list':
        return {
          type: 'array', items: {
            type: 'object',
            properties: { quote: { type: 'string' }, reason: { type: 'string' } },
            required: ['quote', 'reason'], additionalProperties: false,
          },
        };
      default:
        return { type: 'string' };
    }
  }

  /**
   * 合并 schema：根对象 = 每个启用字段一个属性。
   * strict json_schema 要求 root 必须是 object、所有属性必填、禁止额外键。
   * 2026-09-10：大纲降为字符串后不再需要注入递归 $defs（已无 $ref 引用它）。
   * @param {Array<{key:string, outputType:string}>} enabled
   */
  function buildCombinedSchema(enabled) {
    const properties = {};
    const required = [];
    for (const f of enabled) {
      properties[f.key] = innerSchemaFor(f.outputType);
      required.push(f.key);
    }
    return { type: 'object', properties, required, additionalProperties: false };
  }

  // 字段指令去占位符：{{content}} 由页面文本统一注入一次，指令内不再重复放全文。
  function stripContentPlaceholder(prompt) {
    return String(prompt || '').replace(/\s*\{\{content\}\}\s*/g, '').trim();
  }

  const OUTPUT_TYPE_HINT = {
    rich_text: '文本', outline: 'Markdown 大纲（## 分级标题 + "- " 小结）', bullet_list: '要点列表（字符串数组）',
    task_list: '任务列表（{text,done} 数组）', table: '表格（{columns,rows}）',
    quote_list: '引用列表（{quote,reason} 数组）', markdown: 'Markdown 文本', text: '纯文本',
  };

  const HEADINGS_DEFERRED_REF = '(see "Heading anchors" below)';
  const PARAGRAPHS_DEFERRED_REF = '(see "Paragraph anchors" below)';

  /**
   * 拆分合并 prompt 的静态前缀与动态尾部（KV 前缀缓存友好）：
   * - staticPart：输出规则 + 全部字段静态指令（去掉 {{content}}；含 {{headings}}/{{paragraphs}}
   *   的字段保留对下方锚点清单的静态引用，使不同页面共享完全一致的长静态前缀）。
   * - dynamicPart：动态标题/段落锚点清单（仅在字段使用了对应占位符时注入）+ 页面正文。
   */
  function buildCombinedPromptParts(enabled, content, headings, paragraphs) {
    const lines = [];
    let hasHeadings = false;
    let hasParagraphs = false;
    for (const f of enabled) {
      const hint = OUTPUT_TYPE_HINT[f.outputType] || f.outputType;
      let p = String(f.prompt || '');
      if (p.includes('{{headings}}')) {
        hasHeadings = true;
        p = p.replaceAll('{{headings}}', HEADINGS_DEFERRED_REF);
      }
      if (p.includes('{{paragraphs}}')) {
        hasParagraphs = true;
        p = p.replaceAll('{{paragraphs}}', PARAGRAPHS_DEFERRED_REF);
      }
      const instruction = stripContentPlaceholder(p) || `生成「${f.label}」字段内容`;
      lines.push(`- ${f.key}（${f.label}，${hint}）：${instruction}`);
    }
    const staticPart = [
      '根据下面的页面内容，生成一个 JSON 对象作为最终输出。对象的每个键对应一个字段，键名与值必须严格匹配字段要求。',
      '',
      '字段要求（下面列出的每一个字段都必须作为键出现并填写真实、非空的内容——即使某些字段是结构化数据如大纲，也绝不能因为它们的结构大而省略或清空文本类字段）：',
      lines.join('\n'),
    ].join('\n');

    const dynamicBlocks = [];
    if (hasHeadings) {
      dynamicBlocks.push(`Heading anchors (format: id | level | heading text; link as [heading](#id)):\n${buildHeadingsBlock(headings)}`);
    }
    if (hasParagraphs) {
      dynamicBlocks.push(`Paragraph anchors (format: id | first characters of the paragraph; link as [bullet](#id)):\n${buildParagraphBlock(paragraphs)}`);
    }
    dynamicBlocks.push(`页面内容：\n${content}`);
    return { staticPart, dynamicPart: dynamicBlocks.join('\n\n') };
  }

  /**
   * 合并 prompt：静态指令在前、动态锚点清单与页面全文在后（利于服务端 KV 前缀缓存命中）。
   * 返回一个 user 消息；最终输出必须是 JSON 对象（键 = 字段 key）。
   */
  function buildCombinedPrompt(enabled, content, headings, paragraphs) {
    const { staticPart, dynamicPart } = buildCombinedPromptParts(enabled, content, headings, paragraphs);
    return `${staticPart}\n\n${dynamicPart}`;
  }

  // 合并调用用一条 system prompt（混合文本改写 + 结构化抽取），并在 user 静态前缀末尾带完整 JSON shape。
  // 字符串字段的"不复述原文/不回声字段名"约束也写进 system（worker 时期 Bug 2 教训）。
  const SYSTEM_COMBINED =
    'You are an assistant that extracts or rewrites content from the given text into a JSON object. ' +
    'Respond with ONLY a JSON object matching the provided schema. Every top-level key is one field. ' +
    'For each field, follow its instruction: for text-style fields write the result in your own words ' +
    '(do NOT copy or reproduce the source text verbatim, do NOT repeat the field name or schema type); ' +
    'for structured fields extract the data per the schema. ' +
    'Populate EVERY top-level key listed in the user fields — do NOT omit any key or return an empty string for a text field, even when another field (e.g. an outline) is large and structural. ' +
    'No markdown fences, no explanation, no surrounding text.';

  function combinedMessages(enabled, content, schema, hard, headings, paragraphs) {
    const { staticPart, dynamicPart } = buildCombinedPromptParts(enabled, content, headings, paragraphs);
    const staticBlocks = [staticPart, `Output JSON shape: ${JSON.stringify(schema)}`];
    if (hard) staticBlocks.push('只输出一个符合上述 JSON shape 的 JSON 值本身，不要 markdown、不要解释、不要任何多余文字。');
    const user = `${staticBlocks.join('\n\n')}\n\n${dynamicPart}`;
    return [
      { role: 'system', content: SYSTEM_COMBINED },
      { role: 'user', content: user },
    ];
  }


  // ---- 模块导出：本文件全部顶层声明挂到命名空间；跨文件引用一律走 LLMPrompt.xxx ----
  window.LLMPrompt = {
    MAX_ANCHOR_ITEMS,
    EMPTY_ANCHORS_NOTE,
    buildHeadingsBlock,
    applyHeadingsPlaceholder,
    MAX_PARA_ITEMS,
    EMPTY_PARAS_NOTE,
    buildParagraphBlock,
    applyParagraphsPlaceholder,
    innerSchemaFor,
    buildCombinedSchema,
    stripContentPlaceholder,
    OUTPUT_TYPE_HINT,
    buildCombinedPrompt,
    SYSTEM_COMBINED,
    combinedMessages,
    MAX_ANCHOR_TEXT,
    MAX_ANCHORS_BLOCK,
    MAX_PARA_TEXT,
    MAX_PARAS_BLOCK,
  };
})();
