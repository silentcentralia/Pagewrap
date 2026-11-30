// module-boundary.test.mjs — 扩展模块拆分的「边界守卫」：这次拆分把三个大文件按域切成多个文件，
// 多文件共用一个全局词法环境，靠人去记「哪个符号能跨文件、顺序对不对、清单同不同步」必然漂移。
// 本文件把三条纪律钉成测试：
//   R1 跨文件共享符号只能用 var / function（或显式命名空间对象）——
//      实测：真实浏览器里多个 <script> 共享全局词法环境（const 跨文件可见），但 jsdom harness 用
//      window.eval（间接 eval），其 let/const/箭头函数只活在当次 eval 里 → 同一份代码「测试红、浏览器绿」。
//      所以统一按更严的一侧写代码，并由本守卫静态拦截。
//   R2 顶层 const/let 不得跨文件重名 —— 浏览器里第二个文件会 SyntaxError 整体不执行（无可见报错）。
//   R3 单一清单：modules.json 是唯一真相，各 HTML 的 <script src> 与 manifest.content_scripts 必须与它逐字一致。
// （曾有 R4「文件尺寸棘轮 ≤400 行」，2026-09-25 已取消：行数是结果不是目标，拆不拆按职责判断。）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { JSDOM, VirtualConsole } from 'jsdom';
import vm from 'node:vm';
import { MODULES, resolveGroup, groupScripts, readExtFile } from './setup.mjs';

const EXT = path.resolve(new URL('.', import.meta.url).pathname, '..');
const require = createRequire(import.meta.url);
const { EXT_FILES } = require(path.join(EXT, 'build.js'));

const own = (f) => !f.startsWith('vendor/');

/** 去注释与字符串字面量（静态扫描用；字符串里的 `saveBtn` 之类不应算作标识符引用） */
function stripCommentsAndStrings(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^[ \t]*\/\/.*$/gm, ' ')
    .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/`(?:[^`\\]|\\.)*`/g, '``');
}

/** 顶层语句行的源码（第 0 列起）：只看模块顶层，函数体内部的引用（含函数内局部 const 同名遮蔽）不算跨模块耦合 */
function topLevelLines(src) {
  return stripCommentsAndStrings(src)
    .split('\n')
    .filter((l) => /^[^\s})]/.test(l))
    .join('\n');
}

/** 顶层声明（第 0 列起）：返回 {name, kind} 列表 */
function topDecls(src) {
  const code = stripCommentsAndStrings(src);
  const out = [];
  const re = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|^(const|let|var)\s+([A-Za-z_$][\w$]*)\b/gm;
  let m;
  while ((m = re.exec(code))) out.push({ name: m[1] || m[3], kind: m[1] ? 'function' : m[2] });
  return out;
}

// ---- R3：单一清单 vs HTML / manifest ----

test('R3 modules.json：每个 HTML 的 <script src> 与清单逐字同序', () => {
  for (const [page, group] of Object.entries(MODULES.pages)) {
    const html = readExtFile(page);
    const tags = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(tags, resolveGroup(group), `${page} 的 <script src> 必须等于 modules.json 的 ${group} 组（含顺序）`);
  }
});

test('R3 modules.json：manifest.content_scripts 与 content 组逐字同序', () => {
  const manifest = JSON.parse(readExtFile('manifest.json'));
  const declared = manifest.content_scripts.flatMap((cs) => cs.js);
  assert.deepEqual(declared, resolveGroup('content'), 'content_scripts 的 js 数组必须等于 modules.json 的 content 组（含顺序）');
});

test('R3 modules.json：清单条目都存在，且 EXT_FILES 完整覆盖', () => {
  const listed = [...new Set(Object.keys(MODULES.groups).flatMap(resolveGroup))];
  for (const f of listed) {
    assert.ok(fs.existsSync(path.join(EXT, f)), `modules.json 列出的文件存在：${f}`);
  }
  for (const f of listed) {
    assert.ok(EXT_FILES.includes(f), `build.js 的 EXT_FILES 覆盖 ${f}（清单与打包清单同源）`);
  }
  for (const f of EXT_FILES) {
    assert.ok(listed.includes(f) || Object.keys(MODULES.pages).includes(f) || (MODULES.styles || []).includes(f),
      `EXT_FILES 里的 ${f} 必须来自 modules.json（不接受手写游离条目）`);
  }
});

test('R3 modules.json：harness 只排除清单里的文件，且不排除自有逻辑脚本', () => {
  const excludes = MODULES.harness?.exclude || [];
  for (const e of excludes) {
    const hit = Object.keys(MODULES.groups).flatMap(resolveGroup).some((f) => (e.endsWith('/') ? f.startsWith(e) : f === e));
    assert.ok(hit, `harness.exclude 的 ${e} 命中清单里的文件（拼错即失效）`);
  }
  // 所有自有（非 vendor）脚本要么进 harness，要么在 harness.exclude 里显式排除 ——
  // 攒下静默不加载（测试失去覆盖却无人发现）
  const excluded = (f) => excludes.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p));
  const loaded = new Set(Object.keys(MODULES.groups).flatMap((g) => groupScripts(g)));
  for (const f of Object.keys(MODULES.groups).flatMap(resolveGroup).filter(own)) {
    assert.ok(excluded(f) || loaded.has(f),
      `自有脚本 ${f} 必须被 harness 加载（或显式写进 harness.exclude）`);
  }
});

// ---- R3 补强：真实 <script src> 加载（不是拼接 eval）----
// 拼接 eval 能跑通不代表真实页面能跑通：真实浏览器逐个文件解析，加载顺序错了、两个文件重名声明了
// （后一个文件整块 SyntaxError 不执行）都只会在页面上静默失效。这里用 jsdom 真的去读 popup.html /
// sidepanel.html / options.html 的 <script src>，确认命名空间与页面函数都就绪、且没有脚本加载/语法错误。
for (const page of ['popup.html', 'sidepanel.html', 'options.html']) {
  test(`R3 真实 <script src> 加载 ${page}：命名空间与页面脚本均就绪、无加载/语法错误`, async () => {
    const errors = [];
    const vc = new VirtualConsole();
    vc.on('jsdomError', (e) => errors.push(e.message));
    // 最小 chrome 桩：本测试只关心「脚本能不能按顺序跑起来」，不跑业务（DOMContentLoaded 会读 storage）
    const stub = {
      storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} }, onChanged: { addListener() {} } },
      runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({}), openOptionsPage() {}, id: 'test' },
      tabs: { query: async () => [], create() {}, sendMessage: async () => ({}), onActivated: { addListener() {} }, onUpdated: { addListener() {} } },
      contextMenus: { create() {}, removeAll(cb) { cb && cb(); }, onClicked: { addListener() {} } },
      notifications: { create() {} },
    };
    const dom = await JSDOM.fromFile(path.join(EXT, page), {
      runScripts: 'dangerously',
      resources: 'usable',
      pretendToBeVisual: true,
      virtualConsole: vc,
      beforeParse(window) { window.chrome = stub; },
    });
    const w = dom.window;
    const ownFn = page === 'popup.html' ? 'renderAccountState' : page === 'sidepanel.html' ? 'resetPanelForNewTab' : 'loadLlm';
    try {
      // 等 <script src> 读完（fromFile + resources:usable 是异步的）：等到页面自己的脚本也已求值
      for (let i = 0; i < 60 && typeof w[ownFn] !== 'function'; i++) await new Promise((r) => setTimeout(r, 25));
      for (const ns of ['LLMConfig', 'LLMPrompt', 'LLMHttp', 'LLMParse']) {
        assert.ok(w[ns] && typeof w[ns] === 'object', `${page} 里 window.${ns} 就绪（模块加载顺序正确）`);
      }
      assert.ok(w.LLMClient && typeof w.LLMClient === 'object', `${page} 里 window.LLMClient 就绪`);
      assert.equal(Object.keys(w.LLMClient).length, 30, 'facade 键数与拆分前一致 + F59 新增 TASK_LIST_PROMPT / LEGACY_TASK_LIST_PROMPT 两键');
      // 页面自己的逻辑也要在（说明 popup 六件套 / options.js 也按顺序跑完了）
      assert.equal(typeof w[ownFn], 'function', `${page} 的 ${ownFn} 已定义`);
      const bad = errors.filter((e) => /SyntaxError|Could not load script|already been declared/.test(e));
      assert.deepEqual(bad, [], `${page} 无脚本加载/语法错误：\n  ${bad.join('\n  ')}`);
      assert.ok(!errors.some((e) => /is not defined/.test(e) && !/chrome/.test(e)), `除 chrome 桩外无未定义引用：${errors.join(' | ')}`);
    } finally {
      w.close();
    }
  });
}

// ---- R3 补强（content 组）：按 manifest 顺序逐个文件注入同一 realm ----
// 内容脚本不能用 <script src> 试（浏览器里由 manifest 注入），但可以用 vm 逐文件 exec 模拟：
// 「每个文件单独解析 + 共享同一全局环境」— 正是 MV3 content_scripts 的真实模型。
// 这一步能抳到拼接 eval 抳不到的问题：单个文件内部语法错、两文件顶层 const 重名（后一个整块不执行）。
test('R3 内容脚本按 manifest 顺序逐个注入同一 realm：各文件可独立解析、跨文件符号可解析', () => {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body><p>正文</p></body></html>', {
    url: 'https://example.com/post/1',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  w.chrome = {
    runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({ success: false }) },
  };
  w.TextEncoder = TextEncoder;
  try {
    const files = groupScripts('content');
    assert.ok(files.length >= 8, `content 组自有脚本数 ≥ 8（当前 ${files.length}）`);
    for (const f of files) {
      const src = readExtFile(f);
      assert.doesNotThrow(() => vm.runInContext(src, dom.getInternalVMContext()), `${f} 可独立解析执行`);
    }
    // 跨文件符号：运行时（content-runtime.js）与各域模块的函数都各就各位
    for (const fn of ['handleCapture', 'runPool', 'isCaptureAborted', 'throwIfCaptureAborted', 'captureFullPage', 'captureMainContent',
      'sanitizeCapturedHtml', 'extractArticleContent', 'buildArticleHtml', 'embedImages', 'extractMetadata', 'getSelectedContent']) {
      assert.equal(typeof w[fn], 'function', `跨文件符号 ${fn} 可解析`);
    }
    // 真调一下跨文件路径：元数据提取（content-meta）内部调 content-meta/utils 同域函数
    const meta = w.extractMetadata();
    assert.equal(meta.url, 'https://example.com/post/1', 'extractMetadata 跨文件可用');
  } finally {
    w.close();
  }
});

// ---- R1 / R2：跨文件符号规则 ----

test('R2 顶层 const/let 不跨文件重名（浏览器遇重名会 SyntaxError 丢弃整个文件）', () => {
  for (const group of Object.keys(MODULES.groups)) {
    const seen = new Map();
    for (const f of resolveGroup(group).filter(own)) {
      for (const d of topDecls(readExtFile(f))) {
        if (d.kind === 'var' || d.kind === 'function') continue;
        if (seen.has(d.name)) {
          assert.fail(`组 ${group} 里 ${d.name} 同为顶层 ${d.kind}：${seen.get(d.name)} 与 ${f}（重名会让后加载的文件整体不执行）`);
        }
        seen.set(d.name, f);
      }
    }
  }
});

test('R1 跨文件共享符号只能是 var/function（const/let 在 jsdom harness 里不跨文件）', () => {
  const violations = [];
  for (const group of Object.keys(MODULES.groups)) {
    const files = resolveGroup(group).filter(own);
    // 该组内每个文件声明的顶层 const/let → 归属文件
    const owner = new Map();
    for (const f of files) {
      for (const d of topDecls(readExtFile(f))) {
        if (d.kind === 'const' || d.kind === 'let') owner.set(d.name, f);
      }
    }
    for (const f of files) {
      const code = topLevelLines(readExtFile(f));
      for (const [name, declFile] of owner) {
        if (declFile === f) continue;
        if (new RegExp(`(^|[^\\w$.])${name.replace(/\$/g, '\\$')}([^\\w$]|$)`, 'm').test(code)) {
          violations.push(`${name}（声明于 ${declFile}）被 ${f} 在模块顶层引用`);
        }
      }
    }
  }
  assert.deepEqual(violations, [], `跨文件共享必须改用 var / function / 命名空间对象：\n  ${violations.join('\n  ')}`);
});

