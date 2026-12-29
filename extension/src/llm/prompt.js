/**
 * llm/prompt.js — 提示词与结构化输出契约（schema 组装 + 分字段提示词 + 锚点清单占位符）
 */

export const MAX_ANCHOR_ITEMS = 200;
export const MAX_ANCHOR_TEXT = 80;
export const MAX_ANCHORS_BLOCK = 6000;
export const EMPTY_ANCHORS_NOTE = '(none — output plain headings without links)';

export function buildHeadingsBlock(headings) {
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

export function applyHeadingsPlaceholder(prompt, headings) {
  const p = String(prompt || '');
  if (!p.includes('{{headings}}')) return p;
  return p.replaceAll('{{headings}}', buildHeadingsBlock(headings));
}

export const MAX_PARA_ITEMS = 120;
export const MAX_PARA_TEXT = 60;
export const MAX_PARAS_BLOCK = 8000;
export const EMPTY_PARAS_NOTE = '(none — skip bullet linking)';

export function buildParagraphBlock(paragraphs) {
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

export function applyParagraphsPlaceholder(prompt, paragraphs) {
  const p = String(prompt || '');
  if (!p.includes('{{paragraphs}}')) return p;
  return p.replaceAll('{{paragraphs}}', buildParagraphBlock(paragraphs));
}

export function innerSchemaFor(outputType) {
  switch (outputType) {
    case 'rich_text':
    case 'markdown':
    case 'text':
      return { type: 'string' };
    case 'bullet_list':
      return { type: 'array', items: { type: 'string' } };
    case 'outline':
      return { type: 'string' };
    case 'task_list':
      return {
        type: 'array',
        items: {
          type: 'object',
          properties: { text: { type: 'string' }, done: { type: 'boolean' } },
          required: ['text', 'done'],
          additionalProperties: false,
        },
      };
    case 'table':
      return {
        type: 'object',
        properties: {
          columns: { type: 'array', items: { type: 'string' } },
          rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
        },
        required: ['columns', 'rows'],
        additionalProperties: false,
      };
    case 'quote_list':
      return {
        type: 'array',
        items: {
          type: 'object',
          properties: { quote: { type: 'string' }, reason: { type: 'string' } },
          required: ['quote', 'reason'],
          additionalProperties: false,
        },
      };
    default:
      return { type: 'string' };
  }
}

export function buildCombinedSchema(enabled) {
  const properties = {};
  const required = [];
  for (const f of enabled) {
    properties[f.key] = innerSchemaFor(f.outputType);
    required.push(f.key);
  }
  return { type: 'object', properties, required, additionalProperties: false };
}

export function stripContentPlaceholder(prompt) {
  return String(prompt || '').replace(/\s*\{\{content\}\}\s*/g, '').trim();
}

export const OUTPUT_TYPE_HINT = {
  rich_text: '文本',
  outline: 'Markdown 大纲（## 分级标题 + "- " 小结）',
  bullet_list: '要点列表（字符串数组）',
  task_list: '任务列表（JSON 对象数组，每个步骤独立为一项，如 [{"text":"步骤1","done":false},{"text":"步骤2","done":false}]，切勿把多条步骤合并进同一项；确实无任务时返回 []）',
  table: '表格（{columns,rows}）',
  quote_list: '引用列表（{quote,reason} 数组）',
  markdown: 'Markdown 文本',
  text: '纯文本',
};

const HEADINGS_DEFERRED_REF = '(see "Heading anchors" below)';
const PARAGRAPHS_DEFERRED_REF = '(see "Paragraph anchors" below)';

export function buildCombinedPromptParts(enabled, content, headings, paragraphs) {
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
    '字段要求（下面列出的每一个字段都必须作为键出现并填写真实、非空的内容——即使某些字段是结构化数据如大纲，也绝不能因为它们的结构大而省略或清空文本类字段；仅当某字段自身规则明确允许无匹配项时才可返回空数组 []）：',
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

export function buildCombinedPrompt(enabled, content, headings, paragraphs) {
  const { staticPart, dynamicPart } = buildCombinedPromptParts(enabled, content, headings, paragraphs);
  return `${staticPart}\n\n${dynamicPart}`;
}

export const SYSTEM_COMBINED =
  'You are an assistant that extracts or rewrites content from the given text into a JSON object. ' +
  'Respond with ONLY a JSON object matching the provided schema. Every top-level key is one field. ' +
  'For each field, follow its instruction: for text-style fields write the result in your own words ' +
  '(do NOT copy or reproduce the source text verbatim, do NOT repeat the field name or schema type); ' +
  'for structured fields extract the data per the schema. ' +
  'Populate EVERY top-level key listed in the user fields — do NOT omit any key or return an empty string for a text field, even when another field (e.g. an outline) is large and structural (only return [] when a field instruction explicitly allows an empty array). ' +
  'No markdown fences, no explanation, no surrounding text.';

export function combinedMessages(enabled, content, schema, hard, headings, paragraphs) {
  const { staticPart, dynamicPart } = buildCombinedPromptParts(enabled, content, headings, paragraphs);
  const staticBlocks = [staticPart, `Output JSON shape: ${JSON.stringify(schema)}`];
  if (hard) staticBlocks.push('只输出一个符合上述 JSON shape 的 JSON 值本身，不要 markdown、不要解释、不要任何多余文字。');
  const user = `${staticBlocks.join('\n\n')}\n\n${dynamicPart}`;
  return [
    { role: 'system', content: SYSTEM_COMBINED },
    { role: 'user', content: user },
  ];
}
