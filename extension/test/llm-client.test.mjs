import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './setup.mjs';
import { LLMClient } from '../src/llm/index.js';
import { renderField, renderFields, hasSummaryContent } from '../src/shared/render.js';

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
          tasks_v2: { label: '任务2', prompt: LLMClient.LEGACY_TASK_LIST_PROMPT_V2, outputType: 'task_list', enabled: true },
          tasks_v3: { label: '任务3', prompt: LLMClient.LEGACY_TASK_LIST_PROMPT_V3, outputType: 'task_list', enabled: true },
          custom: { label: '自定义', prompt: 'My custom prompt {{content}}', outputType: 'rich_text', enabled: true },
        },
      },
    },
  });

  const cfg = await LLMClient.loadConfig();
  assert.equal(cfg.fields.outline.prompt, LLMClient.DEFAULT_FIELDS.outline.prompt);
  assert.equal(cfg.fields.tasks.prompt, LLMClient.TASK_LIST_PROMPT);
  assert.equal(cfg.fields.tasks_v2.prompt, LLMClient.TASK_LIST_PROMPT);
  assert.equal(cfg.fields.tasks_v3.prompt, LLMClient.TASK_LIST_PROMPT);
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

test('LLMClient.parseCombinedResponse: task_list 兼容字符串数组、Markdown 清单、异名字段、字符串布尔、空值与别名键', () => {
  const enabled = [{ key: 'action_items', label: '任务列表', outputType: 'task_list' }];

  // 1. 字符串数组（含纯文本与复选框前缀）
  const r1 = LLMClient.parseCombinedResponse(enabled, JSON.stringify({
    action_items: ['安装依赖', '- [x] 运行单测', '[ ] 检查构建', '[重要] 备份配置'],
  }));
  assert.deepEqual(r1.fields.action_items, [
    { text: '安装依赖', done: false },
    { text: '运行单测', done: true },
    { text: '检查构建', done: false },
    { text: '[重要] 备份配置', done: false },
  ]);

  // 2. Markdown 未勾选/已勾选清单字符串（不得被 extractBalanced 误匹配 [ ] 为 []）
  const r2 = LLMClient.parseCombinedResponse(enabled, JSON.stringify({
    action_items: '- [ ] 步骤一\n- [x] 步骤二\n- 步骤三',
  }));
  assert.deepEqual(r2.fields.action_items, [
    { text: '步骤一', done: false },
    { text: '步骤二', done: true },
    { text: '步骤三', done: false },
  ]);

  // 3. 无 "- " 前缀的复选框行（含无空格中文）与编号列表
  const r3 = LLMClient.parseCombinedResponse(enabled, JSON.stringify({
    action_items: '[ ]步骤一\n[x] 步骤二',
  }));
  assert.deepEqual(r3.fields.action_items, [
    { text: '步骤一', done: false },
    { text: '步骤二', done: true },
  ]);
  const r3b = LLMClient.parseCombinedResponse(enabled, JSON.stringify({
    action_items: '1、准备环境\n2、执行脚本',
  }));
  assert.deepEqual(r3b.fields.action_items, [
    { text: '准备环境', done: false },
    { text: '执行脚本', done: false },
  ]);

  // 4. 异名键（task/title/description + completed/status）与字符串布尔 "false"
  const r4 = LLMClient.parseCombinedResponse(enabled, JSON.stringify({
    action_items: [
      { task: '配置环境变量', completed: true },
      { step: 1, description: '启动服务', done: 'false' },
      { title: '验证接口', status: 'pending' },
      { title: '提交代码', status: 'done' },
      { text: '', done: false },
    ],
  }));
  assert.deepEqual(r4.fields.action_items, [
    { text: '配置环境变量', done: true },
    { text: '启动服务', done: false },
    { text: '验证接口', done: false },
    { text: '提交代码', done: true },
  ]);

  // 5. 单个任务对象、单字段裸数组、嵌套包装对象与别名键
  const r5a = LLMClient.parseCombinedResponse(enabled, JSON.stringify({
    action_items: { text: '唯一任务', done: false },
  }));
  assert.deepEqual(r5a.fields.action_items, [{ text: '唯一任务', done: false }]);

  const r5b = LLMClient.parseCombinedResponse(enabled, JSON.stringify(['裸数组步骤一', '裸数组步骤二']));
  assert.deepEqual(r5b.fields.action_items, [
    { text: '裸数组步骤一', done: false },
    { text: '裸数组步骤二', done: false },
  ]);

  const r5c = LLMClient.parseCombinedResponse(
    [
      { key: 'summary', label: '摘要', outputType: 'rich_text' },
      { key: 'action_items', label: '任务列表', outputType: 'task_list' },
    ],
    JSON.stringify({ summary: '概述', task_list: ['通过别名键恢复'] })
  );
  assert.deepEqual(r5c.fields.action_items, [{ text: '通过别名键恢复', done: false }]);

  const r5d = LLMClient.parseCombinedResponse(enabled, JSON.stringify({
    result: { action_items: [{ text: '解包根容器', done: false }] },
  }));
  assert.deepEqual(r5d.fields.action_items, [{ text: '解包根容器', done: false }]);

  // 6. 无任务表达（[] / null / "" / "无"）统一归为空数组而非报错
  for (const emptyRaw of [
    JSON.stringify({ action_items: [] }),
    JSON.stringify({ action_items: null }),
    JSON.stringify({ action_items: '' }),
    JSON.stringify({ action_items: '无' }),
    JSON.stringify({ action_items: '暂无明确行动项。' }),
  ]) {
    const r = LLMClient.parseCombinedResponse(enabled, emptyRaw);
    assert.deepEqual(r.fields.action_items, [], `空任务表达应解析为 []: ${emptyRaw}`);
  }

  // 7. 多条任务被挤在单个对象/单个字符串中时自动拆分为多个独立勾选框（同时不误拆版本号与短横线）
  const r7a = LLMClient.parseCombinedResponse(enabled, JSON.stringify({
    action_items: [{ text: '1. 安装 Node.js 18.2\n2. 运行 npm install\n3. 启动开发服务', done: false }],
  }));
  assert.deepEqual(r7a.fields.action_items, [
    { text: '安装 Node.js 18.2', done: false },
    { text: '运行 npm install', done: false },
    { text: '启动开发服务', done: false },
  ]);

  const r7b = LLMClient.parseCombinedResponse(enabled, JSON.stringify({
    action_items: [{ text: '- [ ] 准备环境\n- [x] 执行迁移', done: false }],
  }));
  assert.deepEqual(r7b.fields.action_items, [
    { text: '准备环境', done: false },
    { text: '执行迁移', done: true },
  ]);

  const r7c = LLMClient.parseCombinedResponse(enabled, JSON.stringify({
    action_items: '1. 安装 Node 18.2 2. 配置 2.5GB 缓存 3. 启动服务',
  }));
  assert.deepEqual(r7c.fields.action_items, [
    { text: '安装 Node 18.2', done: false },
    { text: '配置 2.5GB 缓存', done: false },
    { text: '启动服务', done: false },
  ]);

  const r7d = LLMClient.parseCombinedResponse(enabled, JSON.stringify({
    action_items: '- [ ] 第一步\\n- [x] 第二步',
  }));
  assert.deepEqual(r7d.fields.action_items, [
    { text: '第一步', done: false },
    { text: '第二步', done: true },
  ]);

  const r7e = LLMClient.parseCombinedResponse(enabled, JSON.stringify({
    action_items: [{ text: '在 Node 18.2 - 20.0 之间选择 LTS 版本', done: false }],
  }));
  assert.deepEqual(r7e.fields.action_items, [
    { text: '在 Node 18.2 - 20.0 之间选择 LTS 版本', done: false },
  ]);
});

test('renderField / renderFields / hasSummaryContent: 空 task_list 在侧栏给出空态提示，在分享与内容判定中视为无内容', () => {
  const emptyTaskSummary = {
    fields: { action_items: [] },
    formats: { action_items: 'task_list' },
    labels: { action_items: '任务列表' },
  };
  assert.equal(renderField([], 'task_list', { sortable: false }), '', '无 emptyHint 时空 task_list 应返回空字符串');
  assert.equal(hasSummaryContent(emptyTaskSummary), false, '仅有空 task_list 时不应判定为有摘要内容');
  const panelHtml = renderFields(emptyTaskSummary);
  assert.ok(panelHtml.includes('任务列表'));
  assert.ok(panelHtml.includes('本页无明确行动项'), '侧栏应明确提示无行动项而非空白');
  assert.ok(!panelHtml.includes('<ul'), '空 task_list 不应输出空 <ul>');

  const mixed = {
    fields: { summary: '正文摘要', action_items: [] },
    formats: { summary: 'rich_text', action_items: 'task_list' },
    labels: { summary: '摘要', action_items: '任务列表' },
  };
  assert.equal(hasSummaryContent(mixed), true);
});
