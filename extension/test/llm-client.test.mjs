import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './setup.mjs';
import { LLMClient } from '../src/llm/index.js';

function sseResponse(chunks) {
  const encoder = new TextEncoder();
  let i = 0;
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader() {
        return {
          async read() {
            if (i >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: encoder.encode(chunks[i++]) };
          },
        };
      },
    },
  };
}

test('LLMClient.loadConfig: 一次性迁移历史大纲与任务列表提示词，不改用户自定义词', async () => {
  makeEnv({
    storage: {
      llm: {
        apiBase: 'https://api.openai.com/v1',
        apiKey: 'sk-1',
        model: 'gpt-4o-mini',
        fields: {
          outline: { label: '大纲', prompt: LLMClient.LEGACY_OUTLINE_PROMPT_V6, outputType: 'outline', enabled: true },
          tasks: { label: '任务', prompt: LLMClient.LEGACY_TASK_LIST_PROMPT, outputType: 'task_list', enabled: true },
          custom: { label: '自定义', prompt: 'My custom prompt {{content}}', outputType: 'rich_text', enabled: true },
        },
      },
    },
  });

  const cfg = await LLMClient.loadConfig();
  assert.equal(cfg.fields.outline.prompt, LLMClient.DEFAULT_FIELDS.outline.prompt);
  assert.equal(cfg.fields.tasks.prompt, LLMClient.TASK_LIST_PROMPT);
  assert.equal(cfg.fields.custom.prompt, 'My custom prompt {{content}}');
});

test('LLMClient.isConfigReady & webSearchPayloadFor: Ollama 免 Key，DeepSeek/OpenAI/Qwen 联网参数正确', () => {
  assert.equal(LLMClient.isConfigReady({ apiBase: 'http://localhost:11434/v1', apiKey: '', model: 'llama3.2' }), true);
  assert.equal(LLMClient.isConfigReady({ apiBase: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-4o-mini' }), false);
  assert.equal(LLMClient.isConfigReady({ apiBase: 'https://api.openai.com/v1', apiKey: 'sk-1', model: 'gpt-4o-mini' }), true);

  assert.equal(LLMClient.webSearchPayloadFor({ providerId: 'deepseek' }).supported, true);
  assert.deepEqual(LLMClient.webSearchPayloadFor({ providerId: 'qwen' }).body, { enable_search: true });
  const extras = LLMClient.buildRequestExtras(
    { providerId: 'qwen', extraBody: '{"temperature":0.2,"model":"hijack"}' },
    { useWebSearch: true }
  );
  assert.equal(extras.webSearchApplied, true);
  assert.deepEqual(extras.extraBodyObj, { enable_search: true, temperature: 0.2 });
});

test('LLMClient.summarize: json_schema 被 400 拒绝后自动降级 json_object 并记忆端点能力', async () => {
  LLMClient.resetCapabilitiesCache();
  let callCount = 0;
  const env = makeEnv({
    fetchMocks: [
      {
        match: (u) => u === 'https://api.deepseek.com/chat/completions',
        response: (_u, init) => {
          callCount++;
          const body = JSON.parse(init.body);
          if (body.response_format?.type === 'json_schema') {
            return { ok: false, status: 400, json: { error: 'response_format json_schema is not supported' } };
          }
          return {
            ok: true,
            status: 200,
            json: {
              choices: [{
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    summary: '精炼摘要',
                    key_points: ['要点1', '要点2'],
                    outline: '## [章节](ws-anc-0)\n- [小结](#ws-par-0)',
                  }),
                },
              }],
            },
          };
        },
      },
    ],
  });

  const cfg = {
    apiBase: 'https://api.deepseek.com',
    apiKey: 'sk-ds',
    model: 'deepseek-chat',
    fields: LLMClient.DEFAULT_FIELDS,
  };
  const stages = [];
  const res1 = await LLMClient.summarize(cfg, '正文内容', {
    headings: [{ id: 'ws-anc-0', level: 2, text: 'Chapter' }],
    paragraphs: [{ id: 'ws-par-0', text: 'First para' }],
    onStage: (s) => stages.push(s),
  });

  assert.equal(callCount, 2);
  assert.ok(stages.includes('retry'));
  assert.equal(res1.fields.summary, '精炼摘要');
  assert.deepEqual(res1.fields.key_points, ['要点1', '要点2']);
  assert.ok(res1.fields.outline.includes('(#ws-anc-0)'), '漏写 # 的大纲锚点应自动补齐');

  // 第二次调用应记住端点能力，直接走 json_object（仅 1 次 HTTP 调用）
  const before = env.fetchCalls.length;
  await LLMClient.summarize(cfg, '正文内容 2');
  assert.equal(env.fetchCalls.length - before, 1);
  assert.equal(JSON.parse(env.fetchCalls.at(-1).init.body).response_format.type, 'json_object');
});

test('LLMClient.chat: SSE 流式增量回调与联网参数 400 自动降级重试', async () => {
  let attempts = 0;
  makeEnv({
    fetchMocks: [
      {
        match: (u) => u === 'https://api.openai.com/v1/chat/completions',
        raw: (_u, init) => {
          attempts++;
          const body = JSON.parse(init.body);
          if (body.tools) {
            return Promise.resolve({
              ok: false,
              status: 400,
              headers: new Headers(),
              text: async () => 'tools web_search unsupported',
            });
          }
          return Promise.resolve(sseResponse([
            'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"世界"},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ]));
        },
      },
    ],
  });

  const deltas = [];
  let fellBack = false;
  const answer = await LLMClient.chat(
    { apiBase: 'https://api.openai.com/v1', apiKey: 'sk-1', model: 'gpt-4o-mini', providerId: 'openai' },
    [{ role: 'user', content: 'hi' }],
    {
      webSearch: true,
      onWebSearchFallback: () => { fellBack = true; },
      onDelta: (frag) => deltas.push(frag),
    }
  );

  assert.equal(attempts, 3, '带 tools 流式 400 → 非流式 400 → 自动去联网流式成功');
  assert.equal(fellBack, true);
  assert.deepEqual(deltas, ['你好', '世界']);
  assert.equal(answer, '你好世界');
});

test('LLMClient.parseCombinedResponse: 宽容修复尾逗号与截断 JSON 逐字段抢救', () => {
  const enabled = [
    { key: 'summary', label: '摘要', outputType: 'rich_text' },
    { key: 'key_points', label: '要点', outputType: 'bullet_list' },
  ];
  const broken = '{"summary": "已完成的摘要", "key_points": ["点一", "点二",], "extra": "未闭合';
  const res = LLMClient.parseCombinedResponse(enabled, broken);
  assert.equal(res.fields.summary, '已完成的摘要');
  assert.deepEqual(res.fields.key_points, ['点一', '点二']);
});
