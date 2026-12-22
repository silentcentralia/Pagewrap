// build.js 双端 manifest 差异测试（防「Chrome 专属字段/权限泄漏进 Firefox 包」这类回归）。
//
// 背景（2026-09-21 实测）：重写 build.js 收敛文件清单时，把 Firefox 分支里
// `permissions.filter(p => p !== 'offscreen' && p !== 'sidePanel')` 整行一起删了 ——
// 结果是 Firefox 加载扩展时报
//   Reading manifest: Warning processing permissions: Error processing permissions.5:
//   Value "sidePanel" must either: must either [...]
// 未知权限会让 Firefox 打警告（并可能忽略该权限）。
// 本文件直接断言两个 manifest 生成函数的结果差异，不再依赖「跑完构建再人工看 dist」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const EXT = path.resolve(new URL('.', import.meta.url).pathname, '..');
const { chromeManifest, firefoxManifest, EXT_FILES, CONTENT_MINIFY_FILES, minifyJs, assertVersionSync, writeZip, collectFiles, crc32 } = require(path.join(EXT, 'build.js'));
const baseManifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(EXT, 'package.json'), 'utf8'));
const buildSrc = fs.readFileSync(path.join(EXT, 'build.js'), 'utf8');

// Firefox 的合法权限白名单（本扩展实际用到的那些；与 MDN manifest permissions 列表一致）
const FIREFOX_VALID = new Set(['activeTab', 'storage', 'clipboardWrite', 'contextMenus', 'notifications']);

test('build: Firefox manifest 不含任何 Chrome 专属权限（sidePanel / offscreen）', () => {
  const ff = firefoxManifest();
  for (const p of ff.permissions || []) {
    assert.ok(!['sidePanel', 'offscreen'].includes(p), `Firefox 权限不得含 Chrome 专属项：${p}`);
    assert.ok(FIREFOX_VALID.has(p), `Firefox 权限应为已知合法项：${p}`);
  }
  // 回归锚点：基础 manifest 里确实有 sidePanel（否则本测试会变成空断言）
  assert.ok((baseManifest.permissions || []).includes('sidePanel'), '基础 manifest 含 Chrome 专属 sidePanel（Firefox 分支必须过滤它）');
});

test('build: Firefox manifest 去 Chrome 专属字段、留 Firefox 专属字段（反之亦然）', () => {
  const ff = firefoxManifest();
  const cr = chromeManifest();
  // side_panel 是 Chrome 的；sidebar_action / browser_specific_settings 是 Firefox 的
  assert.equal(ff.side_panel, undefined, 'Firefox 无 side_panel');
  assert.ok(ff.sidebar_action, 'Firefox 有 sidebar_action');
  assert.ok(ff.browser_specific_settings, 'Firefox 有 browser_specific_settings');
  assert.ok(cr.side_panel, 'Chrome 有 side_panel');
  assert.equal(cr.sidebar_action, undefined, 'Chrome 无 sidebar_action');
  assert.equal(cr.browser_specific_settings, undefined, 'Chrome 无 browser_specific_settings');
});

test('build: Firefox 后台走 scripts 数组 + 侧栏快捷键；Chrome 保持 service_worker；双端均为纯侧栏模式（无 default_popup）', () => {
  const ff = firefoxManifest();
  const cr = chromeManifest();
  assert.deepEqual(ff.background, { scripts: ['background.js'], type: 'module' }, 'Firefox 用 background.scripts（109-132 无 service_worker）');
  assert.equal(ff.action.default_popup, undefined, 'Firefox 无 default_popup（点图标触发 action.onClicked → 开侧栏）');
  assert.ok(ff.commands && ff.commands._execute_sidebar_action, 'Firefox 有 _execute_sidebar_action 快捷键');
  assert.equal(cr.background.service_worker, 'background.js', 'Chrome 保持 service_worker');
  assert.equal(cr.action.default_popup, undefined, 'Chrome 无 default_popup（纯侧栏模式，由 openPanelOnActionClick 打开侧栏）');
  assert.equal(cr.action.default_title, '网页分享助手', '保留工具栏标题');
});

test('build: 两个 manifest 的 content_scripts 与文件清单一致（同一套源文件分发到双端）', () => {
  const ff = firefoxManifest();
  const cr = chromeManifest();
  assert.deepEqual(ff.content_scripts, cr.content_scripts, 'content_scripts 双端一致');
  // 文件清单里的每个条目都真实存在（防清单写了不存在的文件 → 构建期 copyFileSync 抛错或漏发）
  for (const f of EXT_FILES) {
    assert.ok(fs.existsSync(path.join(EXT, f)), `EXT_FILES 条目存在：${f}`);
  }
  assert.ok(!EXT_FILES.includes('browser-api.js'), '已删除的 browser-api.js 不得留在清单里');
  assert.ok(!EXT_FILES.includes('popup.html'), '已删除的 popup.html 不得留在清单里');
  assert.ok(!EXT_FILES.includes('overlayscrollbars-init.js'), '已删除的 overlayscrollbars-init.js 不得留在清单里');
  assert.ok(!EXT_FILES.some((f) => f.includes('overlayscrollbars')), '已删除的 overlayscrollbars 资源不得留在清单里');
});

// ---- F47 Firefox 上架合规：数据收集声明 + 正式扩展 ID + 最低版本 140 ----

test('build: Firefox manifest 声明 data_collection_permissions（AMO 2025-11-03 起新扩展强制）', () => {
  const ff = firefoxManifest();
  const dcp = ff.browser_specific_settings?.gecko?.data_collection_permissions;
  assert.ok(dcp, 'Firefox 必须有 data_collection_permissions（缺失会被 AMO 直接拒收）');
  // 本扩展确实外传这三类：抓取的页面内容（→ 自配分享服务器/AI 端点）、页面 URL、账号凭据与 token
  assert.deepEqual(dcp.required, ['websiteContent', 'browsingActivity', 'authenticationInfo'], '声明三类必需数据');
  assert.equal(dcp.optional, undefined, '未实现 optional 的运行时请求流程，不得声明 optional');
  // technicalAndInteraction 只能 optional，本扩展无遥测 → 不得出现
  assert.ok(!JSON.stringify(dcp).includes('technicalAndInteraction'), '无遥测则不得声明 technicalAndInteraction');
});

test('build: Firefox gecko.id 为合法格式 + strict_min_version 142（内置同意 UI）', () => {
  const gecko = firefoxManifest().browser_specific_settings.gecko;
  assert.match(gecko.id, /^[^\s@]+@[^\s@]+\.[^\s@]+$/, '使用合法的 email 格式扩展 ID');
  // data_collection_permissions 的同意界面：桌面 140+、Android 142+。取 142 作统一下限——
  // 140 会让 web-ext lint 报 KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION（Android 140/141 上该键无效），
  // 而 <140 需自建同意流程（本轮不做）。142 于 2025-08 发布，2026 年已无兼容性代价。
  assert.equal(gecko.strict_min_version, '142.0', '最低版本 142（桌面/Android 一致的数据收集同意下限）');
});

test('build: Chrome/Edge manifest 不得带 Firefox 专属合规键', () => {
  const cr = chromeManifest();
  assert.equal(cr.browser_specific_settings, undefined, 'Chrome/Edge 无 browser_specific_settings');
  assert.ok(!JSON.stringify(cr).includes('data_collection_permissions'), 'Chrome/Edge 无数据收集声明键');
  assert.ok(!JSON.stringify(cr).includes('web-share-helper@'), 'Chrome/Edge 包内不得出现 Firefox 扩展 ID');
});

// ---- F48 manifest 上架元数据：显式 extension_pages CSP + minimum_chrome_version ----

test('build: 双端 manifest 显式声明 extension_pages CSP（script-src self + object-src none）', () => {
  const expected = "script-src 'self'; object-src 'none'";
  for (const [name, m] of [['Chrome', chromeManifest()], ['Firefox', firefoxManifest()]]) {
    assert.equal(m.content_security_policy?.extension_pages, expected, `${name} 显式 CSP（评审无需推断安全基线）`);
  }
  // 比 MV3 默认（object-src 'self'）更严：不引入任何内联脚本/远程脚本，故可锁死 object
  assert.ok(!expected.includes('unsafe-inline'), 'CSP 不得放行内联脚本');
  assert.ok(!expected.includes('unsafe-eval'), 'CSP 不得放行 eval');
});

test('build: minimum_chrome_version 只在 Chrome/Edge 包内（Firefox 不识别该键）', () => {
  assert.equal(chromeManifest().minimum_chrome_version, '114', 'Chrome/Edge 声明 sidePanel API 下限');
  assert.equal(firefoxManifest().minimum_chrome_version, undefined, 'Firefox 包内不得出现 Chrome 专属键');
});

test('build: 扩展页无内联脚本（否则显式 CSP 会直接打死页面）', () => {
  for (const f of ['sidepanel.html', 'options.html']) {
    const html = fs.readFileSync(path.join(EXT, f), 'utf8');
    // <script src="..."> 允许；<script>...</script>（内联体）不允许
    const inline = html.match(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/gi) || [];
    assert.equal(inline.length, 0, `${f} 不得有内联 <script>（CSP script-src 'self' 会拦掉）`);
    // 内联事件处理器同样会被拦（F33 起已全部改为 addEventListener）
    const handlers = html.match(/\son(click|load|error|change|input|submit)\s*=/gi) || [];
    assert.equal(handlers.length, 0, `${f} 不得有内联事件处理器`);
  }
});

test('build: 自有脚本无 eval/new Function/importScripts（MV3 CSP 与商店「无远程代码」硬要求）', () => {
  // 文件列表来自 modules.json（EXT_FILES 派生）：拆模块后新增文件自动纳入，不再手工维护
  const files = EXT_FILES.filter((f) => f.endsWith('.js') && !f.startsWith('vendor/'));
  assert.ok(files.length >= 6, `自有脚本清单不为空（当前 ${files.length} 个）`);
  for (const f of files) {
    const src = fs.readFileSync(path.join(EXT, f), 'utf8');
    // 去掉注释再查，避免注释里提到 eval 触发误报
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.ok(!/\beval\s*\(/.test(code), `${f} 不得使用 eval`);
    assert.ok(!/new\s+Function\s*\(/.test(code), `${f} 不得使用 new Function`);
    assert.ok(!/\bimportScripts\s*\(/.test(code), `${f} 不得使用 importScripts`);
  }
});

test('build: 扩展页只加载本地脚本/样式（无远程资源 → 商店「无远程代码」声明成立）', () => {
  for (const f of ['sidepanel.html', 'options.html']) {
    const html = fs.readFileSync(path.join(EXT, f), 'utf8');
    const refs = [...html.matchAll(/(?:src|href)\s*=\s*"([^"]+)"/gi)].map(m => m[1]);
    for (const r of refs) {
      assert.ok(!/^(https?:)?\/\//.test(r), `${f} 不得引用远程资源：${r}`);
    }
  }
});

// ---- F49 打包与版本号单一来源 ----

test('build: manifest.version 与 package.json version 同步（构建期 assertVersionSync 硬失败）', () => {
  assert.equal(baseManifest.version, pkg.version, '两处版本号必须一致（上架时同步 bump）');
  assert.doesNotThrow(() => assertVersionSync());
  assert.match(buildSrc, /assertVersionSync\(\);/, '直接执行路径（node build.js）必须调用版本校验');
});

test('build: CLI 支持 edge 与 pack 目标（Edge 复用 Chrome manifest）', () => {
  for (const t of ["target === 'edge'", "target === 'pack'", 'buildEdge()', 'packAll()']) {
    assert.ok(buildSrc.includes(t), `build.js 应包含 ${t}`);
  }
  // Edge 包 = Chrome manifest（同一 MV3 代码，Edge 走 Chromium 内核）
  assert.ok(buildSrc.includes('packDir(\'edge\', \'web-share-edge.zip\')'), 'Edge 单独打包但内容与 Chrome 一致');
});

test('build: 自写 zip 打包器产出合法归档（零依赖：deflate + crc32 + 中央目录）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-zip-'));
  try {
    fs.mkdirSync(path.join(tmp, 'sub'));
    fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify({ a: 1 }));
    fs.writeFileSync(path.join(tmp, 'sub', 'big.js'), 'x'.repeat(5000)); // 可压缩
    const files = collectFiles(tmp);
    assert.deepEqual(files.map(f => f.name), ['manifest.json', 'sub/big.js'], '条目名用 POSIX 分隔符且排序稳定');

    const zipPath = path.join(tmp, 'out.zip');
    const n = writeZip(zipPath, files);
    assert.equal(n, 2);

    const buf = fs.readFileSync(zipPath);
    assert.equal(buf.readUInt32LE(0), 0x04034b50, '本地文件头签名');
    // EOCD 在末尾 22 字节（无注释）
    const eocd = buf.subarray(buf.length - 22);
    assert.equal(eocd.readUInt32LE(0), 0x06054b50, 'EOCD 签名');
    assert.equal(eocd.readUInt16LE(10), 2, '条目数 = 2');
    const cdOffset = eocd.readUInt32LE(16);
    assert.equal(buf.readUInt32LE(cdOffset), 0x02014b50, '中央目录签名');
    // 中央目录里的条目名与压缩方法（method 8 = deflate）
    const names = [];
    const methods = [];
    let p = cdOffset;
    for (let i = 0; i < 2; i++) {
      const nameLen = buf.readUInt16LE(p + 28);
      names.push(buf.subarray(p + 46, p + 46 + nameLen).toString('utf8'));
      methods.push(buf.readUInt16LE(p + 10));
      p += 46 + nameLen;
    }
    assert.deepEqual(names, ['manifest.json', 'sub/big.js']);
    // 极小文件 deflate 反而更大 → 回落 store(0)；可压缩内容走 deflate(8)
    assert.deepEqual(methods, [0, 8], '按体积择优选择 store/deflate');
    assert.ok(buf.length < 1200, `可压缩内容应真的被压缩（实际 ${buf.length} 字节）`);
    assert.equal(crc32(Buffer.from('x'.repeat(5000))), crc32(fs.readFileSync(path.join(tmp, 'sub', 'big.js'))), 'crc32 与内容一致');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- 内容脚本构建期精简器（minifyJs）单测 ----

test('build minifyJs: 保留字符串/URL、正则字面量、嵌套模板字面量、除法与 ASI 换行，同时剥除注释与冗余缩进', () => {
  const sample = `
    // 顶部注释
    /* 多行
       块注释 */
    function check(x, obj) {
      const url1 = "https://example.com/a//b/*not-comment*/";
      const url2 = 'http://x.test/path?q=1&b=\\'quoted\\'';
      const re1 = /https?:\\/\\/[^/\\s]+/gi; // 行尾注释
      const re2 = /[a/b/*]/;
      if (x) /foo\\/bar/.test(url1);
      const div1 = (10 + 20) / 2;
      const div2 = obj.return / 2;
      const tmpl = \`line1 // keep
        line2 /* keep */ \${\`nested \${/* inner comment */ x + 1}\`}
      end\`;
      const sum = 1 + /* sep */ +2;
      return { url1, url2, re1, re2, div1, div2, tmpl, sum };
    }
    function asiTest() {
      return/*
      */42;
    }
  `;
  const min = minifyJs(sample, 'sample.js');
  assert.ok(!min.includes('顶部注释') && !min.includes('块注释') && !min.includes('行尾注释') && !min.includes('inner comment'), '剥除全部注释');
  assert.ok(min.includes('"https://example.com/a//b/*not-comment*/"'), '保留双引号 URL 与伪注释');
  assert.ok(min.includes("'http://x.test/path?q=1&b=\\'quoted\\''"), '保留单引号与转义');
  assert.ok(min.includes('/https?:\\/\\/[^/\\s]+/gi'), '保留正则字面量');
  assert.ok(min.includes('/[a/b/*]/'), '保留正则字符类里的斜杠与星号');
  assert.ok(min.includes('line1 // keep\n        line2 /* keep */'), '完整保留模板字面量内的换行、缩进与注释样式文本');

  // 真实执行验证语义完全等价
  const ctx = {};
  vm.runInNewContext(min + '\nthis.res = check(5, { return: 8 }); this.asi = asiTest();', ctx);
  assert.equal(ctx.res.url1, 'https://example.com/a//b/*not-comment*/');
  assert.equal(ctx.res.url2, "http://x.test/path?q=1&b='quoted'");
  assert.equal(ctx.res.re1.test('https://a.test/x'), true);
  assert.equal(ctx.res.re2.test('/'), true);
  assert.equal(ctx.res.div1, 15);
  assert.equal(ctx.res.div2, 4);
  assert.equal(ctx.res.tmpl, 'line1 // keep\n        line2 /* keep */ nested 6\n      end');
  assert.equal(ctx.res.sum, 3);
  assert.equal(ctx.asi, undefined, '含换行的块注释维持 ASI（return 后换行返回 undefined）');
});

test('build minifyJs: 压缩 Readability.js 与全部 content-*.js 且均通过语法校验并显著减小体积', () => {
  assert.ok(CONTENT_MINIFY_FILES.has('vendor/readability/Readability.js'), '包含 Readability.js');
  assert.ok(!CONTENT_MINIFY_FILES.has('vendor/dompurify/purify.min.js'), '跳过已压缩的 .min.js');
  let totalBefore = 0;
  let totalAfter = 0;
  for (const rel of CONTENT_MINIFY_FILES) {
    const raw = fs.readFileSync(path.join(EXT, rel), 'utf8');
    const min = minifyJs(raw, rel);
    assert.doesNotThrow(() => new vm.Script(min, { filename: rel }), `${rel} 精简后为合法 JS`);
    const b = Buffer.byteLength(raw, 'utf8');
    const a = Buffer.byteLength(min, 'utf8');
    assert.ok(a < b, `${rel} 体积应减小（${b} -> ${a}）`);
    totalBefore += b;
    totalAfter += a;
  }
  const ratio = (totalBefore - totalAfter) / totalBefore;
  assert.ok(ratio > 0.3, `内容脚本总压缩率应 > 30%（实际 ${(ratio * 100).toFixed(1)}%，${totalBefore} -> ${totalAfter} bytes）`);
});
