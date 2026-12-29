/**
 * 面向大众的演示假数据与问答响应生成器
 * - 摘要、大纲、预置问答与快捷提问均聚焦日常使用场景与功能体验，避免晦涩底层实现术语
 * - 大纲锚点 ID 按构建期真实抽取的 headings / paragraphs 动态绑定，确保 100% 精准跳转左侧原文
 * - 支持用户在设置页新增的任意 8 种输出字段类型
 */

import { DEFAULT_FIELDS } from '../extension/src/llm/config.js';

export const DEMO_SERVER_URL = 'https://account.pagewrap.demo';
export const DEMO_CONTENT_ORIGIN = 'https://share.pagewrap.demo';
export const DEMO_AUTH_TOKEN = 'pw-demo-session-token';

export function createDefaultLlmConfig() {
  return {
    apiBase: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    apiKey: 'sk-demo-local-only-key',
    providerId: 'openai',
    webSearch: false,
    extraBody: '',
    activeProfileId: 'demo-openai',
    profiles: [
      {
        id: 'demo-openai',
        presetId: 'openai',
        name: 'OpenAI (演示)',
        apiBase: 'https://api.openai.com/v1',
        apiKey: 'sk-demo-local-only-key',
        model: 'gpt-4o-mini',
        models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'o4-mini'],
        webSearch: false,
        extraBody: '',
      },
      {
        id: 'demo-deepseek',
        presetId: 'deepseek',
        name: 'DeepSeek (演示)',
        apiBase: 'https://api.deepseek.com',
        apiKey: 'sk-demo-deepseek-key',
        model: 'deepseek-chat',
        models: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-flash'],
        webSearch: false,
        extraBody: '',
      },
    ],
    fields: JSON.parse(JSON.stringify(DEFAULT_FIELDS)),
  };
}

export function createInitialStorage() {
  return {
    privacyNoticeAck: true,
    serverUrl: DEMO_SERVER_URL,
    authToken: DEMO_AUTH_TOKEN,
    embedSummary: true,
    extractionMethod: 'readability',
    llm: createDefaultLlmConfig(),
  };
}

function findHeadingId(headings, pattern, fallbackIdx = 0) {
  const list = Array.isArray(headings) ? headings : [];
  const sectionHeadings = list.filter((h) => Number(h.level || 2) >= 2);
  const hit = sectionHeadings.find((h) => pattern.test(h.text || '')) || list.find((h) => pattern.test(h.text || ''));
  if (hit && hit.id) return hit.id;
  return (list[fallbackIdx] && list[fallbackIdx].id) || '';
}

function findParagraphId(paragraphs, pattern, fallbackIdx = 0) {
  const list = Array.isArray(paragraphs) ? paragraphs : [];
  const hit = list.find((p) => pattern.test(p.text || ''));
  if (hit && hit.id) return hit.id;
  return (list[fallbackIdx] && list[fallbackIdx].id) || '';
}

function linkOf(label, id) {
  return id ? `[${label}](#${id})` : label;
}

/**
 * 构建面向日常阅读的带真实锚点大纲（点击直接滚动定位左侧对应段落）
 */
export function buildDemoOutline(captureData) {
  const headings = (captureData && captureData.headings) || [];
  const paragraphs = (captureData && captureData.paragraphs) || [];

  const hCapture = findHeadingId(headings, /Two Capture Modes|两种抓取模式/i, 1);
  const hSummary = findHeadingId(headings, /Read Long Articles Faster|几分钟读懂长文/i, 2);
  const hQaShare = findHeadingId(headings, /Ask Follow-Up Questions|边读边问/i, 3);
  const hPrivacy = findHeadingId(headings, /Private by Default|默认本地运行/i, 4);

  const pIntro = findParagraphId(paragraphs, /We all save great articles/i, 0);
  const pFull = findParagraphId(paragraphs, /Sometimes you want to archive/i, 1);
  const pMain = findParagraphId(paragraphs, /Other times you just want clean/i, 2);
  const pSummary = findParagraphId(paragraphs, /With a single click on/i, 3);
  const pJump = findParagraphId(paragraphs, /Best of all, you never have to blindly/i, 4);
  const pQa = findParagraphId(paragraphs, /Stuck on an unfamiliar concept/i, 6);
  const pShare = findParagraphId(paragraphs, /When you are ready to keep or share/i, 7);
  const pLocal = findParagraphId(paragraphs, /You do not need to register/i, 8);
  const pPrivacy = findParagraphId(paragraphs, /Your reading stays yours/i, 9);

  return [
    `## ${linkOf('两种网页保存模式', hCapture)}`,
    `- ${linkOf('解决收藏夹链接失效、排版错乱与遗忘重点的痛点', pIntro)}`,
    `- ${linkOf('完整页面：保留原排版、原画质图片与双语对照，存成单个离线 .html', pFull)}`,
    `- ${linkOf('主要内容：自动去掉菜单和边栏干扰，导出干净 .md 放进笔记软件', pMain)}`,
    `## ${linkOf('AI 摘要与原文精准跳转', hSummary)}`,
    `- ${linkOf('一键生成摘要、要点与大纲，并可在设置中按需增删自定义栏目', pSummary)}`,
    `- ${linkOf('点击大纲任意条目即可跳回原文对应段落核对，不怕 AI 漏看细节', pJump)}`,
    `## ${linkOf('边读边问、离线导出与分享', hQaShare)}`,
    `- ${linkOf('支持在侧栏多轮追问、开新对话，以及按需开启联网补充背景', pQa)}`,
    `- ${linkOf('导出文件无需登录；完整网页里的 AI 摘要收在右侧悬浮抽屉，不遮挡正文', pShare)}`,
    `## ${linkOf('本地运行与隐私归属', hPrivacy)}`,
    `- ${linkOf('核心功能全部本地可用，不强制注册云账号，在线短链完全可选', pLocal)}`,
    `- ${linkOf('AI 密钥只存本机，侧栏提问记录绝不随分享上传或导出', pPrivacy)}`,
  ].join('\n');
}

/**
 * 为请求的摘要字段生成通俗清晰的结构化假数据（支持默认 3 字段 + 设置页新增的任意 8 种类型）
 */
export function buildMockSummaryData(requestedKeys, fieldsConfig, captureData) {
  const out = {};
  for (const key of requestedKeys) {
    const def = (fieldsConfig && fieldsConfig[key]) || {};
    const type = def.outputType || 'markdown';

    if (key === 'summary' && (type === 'rich_text' || type === 'markdown')) {
      out[key] = 'Pagewrap 是一款面向日常阅读的浏览器侧边栏助手：你可以一键把好文章存为**原样离线网页（.html）**或**纯净笔记（.md）**，用 AI 提炼重点并点击大纲直达原文核对，还能在侧栏边读边问，无需注册账号即可离线使用。';
      continue;
    }
    if (key === 'key_points' && type === 'bullet_list') {
      out[key] = [
        '两种保存模式各取所需：「完整页面」保留排版图片与双语对照，「主要内容」自动去噪导出干净 Markdown 笔记',
        'AI 摘要大纲支持一键跳回原文段落核对，导出网页时总结默认收纳在右侧可展开抽屉中，不打扰正文阅读',
        '核心功能全部本地离线可用，个人提问记录绝不随分享外传，在线短链接分享完全按需可选',
      ];
      continue;
    }
    if (key === 'outline' && type === 'outline') {
      out[key] = buildDemoOutline(captureData);
      continue;
    }

    // 设置页新增自定义字段时，按对应格式返回通俗易懂的演示数据
    switch (type) {
      case 'rich_text':
      case 'markdown':
        out[key] = 'Pagewrap 把**网页永久收藏、AI 提炼阅读、边读边问与一键分享**放进同一个清爽侧边栏：平时不打扰浏览，需要时既能离线存成通用 `.html`/`.md` 文件，也能随手生成短链接发给朋友。';
        break;
      case 'bullet_list':
        out[key] = [
          '不怕原网页失效：单文件离线存档随时双击可看',
          '双语阅读友好：原文和译文清晰保留，导出笔记自动分行',
          '零账号锁定：所有保存的文件都是开放标准格式，自由迁入 Obsidian / Notion',
        ];
        break;
      case 'outline':
        out[key] = buildDemoOutline(captureData);
        break;
      case 'task_list':
        out[key] = [
          { text: '点击上方大纲中的任意链接，体验左侧原文平滑滚动定位', done: true },
          { text: '点击「主要内容」再点「分享 ▾ → 导出文件」，查看自动去噪后的 Markdown 笔记', done: false },
          { text: '在下方「网页问答」随便提个问题，体验边读边问的流式回复', done: false },
          { text: '点击「分享 ▾ → 导出文件」预览完整网页右侧默认收起的「AI 总结」抽屉', done: false },
        ];
        break;
      case 'table':
        out[key] = {
          columns: ['常见需求', '推荐做法', '导出/分享结果', '需要登录吗'],
          rows: [
            ['完整收藏图文或双语页', '完整页面 → 导出文件', '单个离线 .html（右侧可展开 AI 总结）', '不需要'],
            ['整理进 Obsidian / Notion', '主要内容 → 导出文件', '干净 .md 笔记（顶部带 AI 总结）', '不需要'],
            ['发给朋友或同事一起看', '分享 ▾ → 生成链接', '可打开的网页短链接', '需配置自建服务'],
            ['读不懂某段想随时追问', '底部「网页问答」', '仅保存在本地侧栏，绝不外传', '不需要'],
          ],
        };
        break;
      case 'quote_list':
        out[key] = [
          {
            quote: 'Best of all, you never have to blindly trust an AI recap. Every heading and bullet in the outline links straight back to the exact spot in the original page.',
            reason: '说明 AI 摘要不是替代原文，而是帮你更快定位并核对原文重点。',
          },
          {
            quote: 'Your reading stays yours: AI keys remain strictly inside your own browser, and side-panel Q&A chats are never uploaded or included in shared files.',
            reason: '清楚交代了隐私边界：个人提问与密钥始终留在本地。',
          },
        ];
        break;
      case 'text':
        out[key] = 'Pagewrap 让你在浏览器侧栏一站完成网页永久保存、AI 摘要核对、边读边问与离线/短链分享，日常无需登录即可使用。';
        break;
      default:
        out[key] = '（演示模式示例内容）';
    }
  }
  return out;
}

/**
 * 初始预置的 1 轮面向普通用户的常见问题（初始折叠，标题栏显示「· 1 轮」）
 */
export const INITIAL_QA_TURN = {
  q: '不搭服务器也不登录账号，平时能用哪些功能？',
  a: [
    '日常阅读最常用的功能**全部都能直接用，不需要服务器，也不用注册登录**：',
    '',
    '- **保存网页**：一键抓取「完整页面」或「主要内容」，离线导出成 `.html` 或 `.md` 文件保存在本地电脑。',
    '- **AI 摘要与大纲跳转**：填入你自己的 AI 接口后，就能一键生成摘要、要点和大纲，点击大纲直接跳回原文对应段落。',
    '- **边读边问**：直接在侧栏针对当前文章连续提问、开新对话，聊天记录只留在本地。',
    '',
    '只有当你想用「**分享 ▾ → 生成链接**」把页面变成公开短链接发给别人时，才需要配置自己的分享服务。',
  ].join('\n'),
};

/**
 * 外层浏览器顶栏里的快捷示例提问（面向大众高频关心的问题）
 */
export const DEMO_QUICK_QUESTIONS = [
  {
    label: '完整页面和主要内容怎么选？',
    prompt: '保存文章时，「完整页面」和「主要内容」两种模式我应该怎么选？',
    webSearch: false,
  },
  {
    label: '分享网页会带上我的提问吗？',
    prompt: '我把网页导出或分享给朋友时，我在侧栏问过的问题会被一起发出去吗？',
    webSearch: false,
  },
  {
    label: '联网问：离线保存的网页以后打得开吗？',
    prompt: '导出来的离线 HTML 和 Markdown 文件，几年后没网或换电脑还能正常打开吗？',
    webSearch: true,
  },
];

/**
 * 面向普通用户的自然语言问答匹配与模拟回复
 */
export function matchMockQaAnswer(question, { webSearch = false } = {}) {
  const q = String(question || '').trim();
  const lower = q.toLowerCase();

  let baseAnswer = '';

  if (/完整|主要内容|怎么选|区别|对比|笔记|markdown|obsidian|notion/.test(lower)) {
    baseAnswer = [
      '按你保存后的用途来选就很简单：',
      '',
      '| 你想做什么 | 选哪种模式 | 得到什么文件 |',
      '| --- | --- | --- |',
      '| **原样收藏**：怕原链接失效，想保留排版、配图和双语对照 | **完整页面** | 单个 `.html` 文件，双击浏览器直接打开，AI 总结收在右侧抽屉里 |',
      '| **整理笔记**：只想留干净文字、表格和代码，放进 Obsidian / Notion | **主要内容** | 干净的 `.md` 文件，自动去掉导航栏、边栏推荐等杂项 |',
      '',
      '> 你现在就可以点右侧的**「主要内容」**，再点顶栏**「分享 ▾ → 导出文件」**，直观对比一下它自动去掉右侧边栏后的效果。',
    ].join('\n');
  } else if (/提问|聊天|隐私|发出去|上传|安全|密钥|key|泄露|分享/.test(lower)) {
    baseAnswer = [
      '放心，**你在「网页问答」里的提问和对话记录绝不会被导出，也不会被上传**。',
      '',
      '- **分享与导出只含正文和可选 AI 摘要**：点击「导出文件」或「生成链接」时，最多只会附上生成的「AI 摘要」；如果你不想附带摘要，也可以随时在设置里关闭「分享与导出时嵌入 AI 总结」。',
      '- **提问只在本地侧栏**：你可以放心地针对文章随便追问，这些对话永远只留在当前浏览器里。',
      '- **AI 密钥不出本机**：你在设置里填写的 API Key 只保存在自己的浏览器中，不会传给任何第三方中转。',
    ].join('\n');
  } else if (/离线|打得开|几年|换电脑|永久|失效|格式|html|md/.test(lower)) {
    baseAnswer = [
      '根据文章介绍，Pagewrap 导出的两种文件都采用通用的开放标准格式，**断网或换电脑也完全能正常打开**：',
      '',
      '- **完整页面（`.html`）**：把文字、样式和图片打包进单个网页文件，不依赖原网站服务器，双击用任何现代浏览器就能离线阅读，右侧「AI 总结」抽屉也能正常展开。',
      '- **主要内容（`.md`）**：纯文本 Markdown 笔记，用记事本、Obsidian、Typora、Notion 或任意编辑器都能打开，不用担心软件停服或格式锁死。',
    ].join('\n');
  } else if (/服务器|登录|账号|付费|免费|本地|安装/.test(lower)) {
    baseAnswer = [
      'Pagewrap **不需要注册云账号，也没有订阅收费**：',
      '',
      '1. **零后端可用**：安装扩展后，网页抓取、离线保存 `.html`/`.md`、AI 摘要、原文跳转和网页问答都能直接在本地运行。',
      '2. **自选 AI 服务**：在设置页填入你常用的 AI 服务商（如 OpenAI、DeepSeek、通义千问、本地 Ollama 等）即可使用摘要和问答。',
      '3. **短链按需开启**：只有想生成网页短链接分享给别人时，才需要部署自己的免费 Cloudflare Worker 服务。',
    ].join('\n');
  } else if (/摘要|大纲|跳转|自定义|字段|表格|清单|抽屉/.test(lower)) {
    baseAnswer = [
      'AI 摘要不只是生成一段话，还设计了三个很顺手的阅读细节：',
      '',
      '1. **点大纲直接跳回原文**：右侧大纲里的每一项都连着左侧对应段落，随手一点就能滚动高亮原文，核对细节不用来回翻找。',
      '2. **自由增删总结栏目**：除了默认的「摘要 / 要点 / 大纲」，你可以点右上角齿轮进入「设置 → 抓取与摘要」，自由添加「任务列表」「数据表格」「引用列表」等自定义字段。',
      '3. **抽屉式无打扰嵌入**：导出完整网页时，AI 摘要默认收起成右侧边缘的小标签，不遮挡原网页排版，想看时再点开。',
    ].join('\n');
  } else if (/双语|翻译|英文|外文/.test(lower)) {
    baseAnswer = [
      'Pagewrap 对**双语对照网页**非常友好：',
      '',
      '- **保存完整页面**：原文、译文和页面原有排版会一并完整保留在离线 `.html` 里。',
      '- **导出 Markdown 笔记**：会自动保留双语内容，并把英文原文和中文译文清晰分行，导入笔记软件后读起来很清爽。',
    ].join('\n');
  } else {
    baseAnswer = [
      `关于你提到的「**${q.slice(0, 60)}${q.length > 60 ? '…' : ''}**」：`,
      '',
      '结合当前页面内容，Pagewrap 主打**把网页存得住、读得快、分享省心**：',
      '- **存得住**：支持「完整页面 (.html)」原样离线存档，以及「主要内容 (.md)」自动去噪生成纯净笔记；',
      '- **读得快**：一键提炼摘要、要点与可跳转原文的大纲，还能在侧栏随时连续提问；',
      '- **更安心**：核心功能无需登录即可本地使用，侧栏提问绝不随分享外传。',
      '',
      '> 当前为离线演示环境的模拟回答；在真实扩展中，你可以接入任意喜欢的 AI 模型对任意网页进行实时问答。',
    ].join('\n');
  }

  if (webSearch) {
    baseAnswer += [
      '',
      '',
      '**补充（联网搜索 · 演示模拟）**：',
      '- HTML 与 Markdown 是互联网和个人知识管理领域最通用的长期归档格式，不绑定特定厂商或客户端，跨 Windows / macOS / 手机端都可以长期离线打开。',
      '- 在实际使用时点亮输入框下方的「联网」按钮，AI 就会在回答网页内容的基础上，把联网查到的补充资料单独标出方便区分。',
    ].join('\n');
  }

  return baseAnswer;
}

export const MOCK_MODELS_BY_PROVIDER = {
  openai: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1', 'o4-mini'],
  deepseek: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-flash'],
  qwen: ['qwen-plus', 'qwen-max', 'qwen-turbo', 'qwq-plus'],
  openrouter: ['openai/gpt-4o-mini', 'anthropic/claude-sonnet-4', 'google/gemini-2.5-flash', 'deepseek/deepseek-chat'],
  gemini: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash'],
  zhipu: ['glm-4-flash', 'glm-4-plus', 'glm-4-air'],
  moonshot: ['moonshot-v1-8k', 'moonshot-v1-32k', 'kimi-k2-0711-preview'],
  siliconflow: ['deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1', 'Qwen/Qwen2.5-72B-Instruct'],
  xai: ['grok-3-mini', 'grok-3'],
  opencode: ['kimi-k2.5', 'glm-5', 'minimax-m2.5'],
  ollama: ['llama3.2', 'qwen2.5:14b', 'deepseek-r1:8b'],
  custom: ['gpt-4o-mini', 'claude-sonnet-4', 'deepseek-chat'],
};
