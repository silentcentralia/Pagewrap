#!/usr/bin/env node
/**
 * 构建脚本 - 生成 Chrome 和 Firefox 兼容的扩展包
 * 用法: node build.js [chrome|firefox|edge|all|pack|check]
 *       check = 按 modules.json 清单逐个做 node --check 语法检查（init.sh 用）
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const BASE_DIR = __dirname;
const DIST_DIR = path.join(BASE_DIR, 'dist');

// 读取基础 manifest
const baseManifest = JSON.parse(fs.readFileSync(path.join(BASE_DIR, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(BASE_DIR, 'package.json'), 'utf8'));

/**
 * 版本号单一来源校验：manifest.json 与 package.json 必须一致。
 * 上架时必须同步 bump（Chrome/Edge/AMO 都按 manifest.version 判定更新），
 * 两处不同步是最容易漏的一步 → 构建期直接失败而不是静默发出旧版本号。
 */
function assertVersionSync() {
  if (baseManifest.version !== pkg.version) {
    throw new Error(`版本号不一致：manifest.json=${baseManifest.version}，package.json=${pkg.version}（上架前两处必须同步 bump）`);
  }
}

// ---- 脚本清单（modules.json 是唯一真相）----
// 此前这里、3 个 HTML 的 <script src>、manifest.content_scripts 各写一份文件列表 ⇒ 拆模块后必然漂移。
// 现由 modules.json 派生，并由 test/module-boundary.test.mjs 断言三者逐字一致。
const modules = JSON.parse(fs.readFileSync(path.join(BASE_DIR, 'modules.json'), 'utf8'));

/** 解析组（支持 extends 继承：sidepanel = popup + 自己的文件） */
function resolveGroup(name) {
  const g = modules.groups[name];
  if (!g) throw new Error(`modules.json 里没有组 ${name}`);
  const base = g.extends ? resolveGroup(g.extends) : [];
  return [...base, ...(g.files || [])];
}

/** 随包分发的源文件清单（Chrome / Firefox / Edge 同一份——两个 build 曾各写一遍，容易只改一边） */
const EXT_FILES = [...new Set([
  ...Object.keys(modules.groups).flatMap(resolveGroup),
  ...Object.keys(modules.pages),
  ...(modules.styles || [])
])];

/** 构建期硬失败：清单里的文件必须存在（漏提交/改名后不再是「打包少一个文件」这种静默失败） */
function assertFilesExist() {
  const missing = EXT_FILES.filter(f => !fs.existsSync(path.join(BASE_DIR, f)));
  if (missing.length) throw new Error(`modules.json 清单里的文件不存在：${missing.join(', ')}`);
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * 输出目录重建：先整目录删除再重建。
 * 只 copyFile 不清理会留下上一次构建的产物（实测踩过：实验分支删掉的 jev-client.js 仍躺在
 * dist 里随包分发）。dist/ 是 .gitignore 的纯产物目录，删除安全。
 */
function resetDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  ensureDir(dir);
}

/** 需要压缩拷贝的 content 脚本集合（仅 content 组里的非 .min.js 脚本，如 Readability.js 和 content-*.js） */
const CONTENT_MINIFY_FILES = new Set(
  resolveGroup('content').filter(f => f.endsWith('.js') && !f.endsWith('.min.js'))
);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'else', 'do', 'in', 'instanceof',
  'typeof', 'void', 'delete', 'new', 'of', 'yield', 'await',
  'export', 'default',
]);
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;
}

function isIdentPart(ch) {
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || (c >= 48 && c <= 57);
}

/**
 * 零依赖安全 JS 精简器（构建期仅用于 content 组非 .min.js 脚本）：
 * 仅剥除注释、空行、行首/行尾及冗余水平空白；完整保留单双引号字符串、嵌套模板字面量
 * (`...${...}...`)、正则字面量 (/.../flags) 以及所有 ASI 语义相关的换行。
 * 产出后立即用 vm.Script 做语法校验，任何语法异常立即让构建失败。
 */
function minifyJs(source, filename = 'script.js') {
  const src = String(source);
  const len = src.length;
  const out = [];
  let i = 0;
  let atLineStart = true;
  let pendingSpace = false;
  let allowRegex = true;
  let lastWord = '';
  let prevWasDot = false;
  const parenStack = [];
  const templateStack = [];

  function emitCode(text) {
    if (!atLineStart && pendingSpace) out.push(' ');
    pendingSpace = false;
    atLineStart = false;
    out.push(text);
  }

  function emitNewline() {
    if (!atLineStart) {
      out.push('\n');
      atLineStart = true;
    }
    pendingSpace = false;
  }

  // 扫描模板字面量的原始文本段（从开头的 ` 或从 ${...} 闭合的 } 之后开始）
  function scanTemplateChunk(isStart) {
    const start = i;
    if (isStart) {
      if (!atLineStart && pendingSpace) out.push(' ');
      pendingSpace = false;
      atLineStart = false;
      i++; // 跳过开头的 `
    }
    while (i < len) {
      const ch = src[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        i++;
        out.push(src.slice(start, i));
        atLineStart = false;
        pendingSpace = false;
        allowRegex = false;
        lastWord = '';
        prevWasDot = false;
        return;
      }
      if (ch === '$' && src[i + 1] === '{') {
        i += 2;
        out.push(src.slice(start, i));
        templateStack.push(0);
        atLineStart = false;
        pendingSpace = false;
        allowRegex = true;
        lastWord = '';
        prevWasDot = false;
        return;
      }
      i++;
    }
    out.push(src.slice(start, len));
  }

  while (i < len) {
    const ch = src[i];

    // 换行：代码模式下保留 ASI 换行、跳过空行并自然丢弃行尾空白
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 2;
      else i++;
      emitNewline();
      continue;
    }

    // 水平空白：行首缩进直接跳过；行内折叠为至多 1 个空格
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v' || ch === '\u00a0') {
      while (i < len && (src[i] === ' ' || src[i] === '\t' || src[i] === '\f' || src[i] === '\v' || src[i] === '\u00a0')) i++;
      if (!atLineStart) pendingSpace = true;
      continue;
    }

    // 单行注释 // ...
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < len && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }

    // 块注释 /* ... */（含换行时按 JS 语法视为 LineTerminator，保证 ASI 等价；同行内视为空格分隔 token）
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      let hasNewline = false;
      while (i < len) {
        if (src[i] === '*' && src[i + 1] === '/') {
          i += 2;
          break;
        }
        if (src[i] === '\n' || src[i] === '\r') hasNewline = true;
        i++;
      }
      if (hasNewline) emitNewline();
      else if (!atLineStart) pendingSpace = true;
      continue;
    }

    // 单引号 / 双引号字符串字面量（原样保留）
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const start = i;
      i++;
      while (i < len) {
        const c = src[i];
        if (c === '\\') {
          if (src[i + 1] === '\r' && src[i + 2] === '\n') i += 3;
          else i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          break;
        }
        i++;
      }
      emitCode(src.slice(start, i));
      allowRegex = false;
      lastWord = '';
      prevWasDot = false;
      continue;
    }

    // 模板字面量 `...${...}...`（原样保留模板文本与换行缩进，递归处理 ${...} 内代码）
    if (ch === '`') {
      scanTemplateChunk(true);
      continue;
    }

    // 正则字面量 vs 除法运算符 /
    if (ch === '/') {
      if (allowRegex) {
        const start = i;
        i++;
        let inClass = false;
        while (i < len) {
          const c = src[i];
          if (c === '\\') {
            i += 2;
            continue;
          }
          if (inClass) {
            if (c === ']') inClass = false;
            i++;
            continue;
          }
          if (c === '[') {
            inClass = true;
            i++;
            continue;
          }
          if (c === '/') {
            i++;
            break;
          }
          if (c === '\n' || c === '\r') break;
          i++;
        }
        while (i < len && /[a-zA-Z]/.test(src[i])) i++;
        emitCode(src.slice(start, i));
        allowRegex = false;
        lastWord = '';
        prevWasDot = false;
        continue;
      }
      if (src[i + 1] === '=') {
        emitCode('/=');
        i += 2;
      } else {
        emitCode('/');
        i++;
      }
      allowRegex = true;
      lastWord = '';
      prevWasDot = false;
      continue;
    }

    // 标识符 / 关键字
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(src[i])) i++;
      const word = src.slice(start, i);
      emitCode(word);
      if (prevWasDot) {
        allowRegex = false;
        lastWord = '';
      } else {
        allowRegex = REGEX_PRECEDING_KEYWORDS.has(word);
        lastWord = word;
      }
      prevWasDot = false;
      continue;
    }

    // 数字字面量（含 0x/0b/0o、小数、科学计数法、BigInt、数字分隔符）
    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < len && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      const start = i;
      if (ch === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X' || src[i + 1] === 'b' || src[i + 1] === 'B' || src[i + 1] === 'o' || src[i + 1] === 'O')) {
        i += 2;
        while (i < len && /[0-9a-fA-F_n]/.test(src[i])) i++;
      } else {
        while (i < len && /[0-9_]/.test(src[i])) i++;
        if (src[i] === '.') {
          i++;
          while (i < len && /[0-9_]/.test(src[i])) i++;
        }
        if (src[i] === 'e' || src[i] === 'E') {
          i++;
          if (src[i] === '+' || src[i] === '-') i++;
          while (i < len && /[0-9_]/.test(src[i])) i++;
        }
        if (src[i] === 'n') i++;
      }
      emitCode(src.slice(start, i));
      allowRegex = false;
      lastWord = '';
      prevWasDot = false;
      continue;
    }

    // 括号与花括号（维护 if/while/for/with 括号栈 + 嵌套模板字面量花括号栈）
    if (ch === '(') {
      parenStack.push(CONTROL_PAREN_KEYWORDS.has(lastWord));
      emitCode('(');
      i++;
      allowRegex = true;
      lastWord = '';
      prevWasDot = false;
      continue;
    }
    if (ch === ')') {
      const isControl = parenStack.length ? parenStack.pop() : false;
      emitCode(')');
      i++;
      allowRegex = isControl;
      lastWord = '';
      prevWasDot = false;
      continue;
    }
    if (ch === '{') {
      if (templateStack.length > 0) templateStack[templateStack.length - 1]++;
      emitCode('{');
      i++;
      allowRegex = true;
      lastWord = '';
      prevWasDot = false;
      continue;
    }
    if (ch === '}') {
      if (templateStack.length > 0) {
        if (templateStack[templateStack.length - 1] === 0) {
          templateStack.pop();
          emitCode('}');
          i++;
          scanTemplateChunk(false);
          continue;
        }
        templateStack[templateStack.length - 1]--;
      }
      emitCode('}');
      i++;
      allowRegex = true;
      lastWord = '';
      prevWasDot = false;
      continue;
    }
    if (ch === ']') {
      emitCode(']');
      i++;
      allowRegex = false;
      lastWord = '';
      prevWasDot = false;
      continue;
    }

    // 展开运算符 ... vs 成员访问 .
    if (ch === '.') {
      if (src[i + 1] === '.' && src[i + 2] === '.') {
        emitCode('...');
        i += 3;
        allowRegex = true;
        prevWasDot = false;
      } else {
        emitCode('.');
        i++;
        allowRegex = false;
        prevWasDot = true;
      }
      lastWord = '';
      continue;
    }

    // 自增/自减 ++ / --（区别于一元/二元 + / -）
    if ((ch === '+' && src[i + 1] === '+') || (ch === '-' && src[i + 1] === '-')) {
      emitCode(src.slice(i, i + 2));
      i += 2;
      allowRegex = false;
      lastWord = '';
      prevWasDot = false;
      continue;
    }

    // 其余标点/运算符
    emitCode(ch);
    i++;
    allowRegex = true;
    lastWord = '';
    prevWasDot = false;
  }

  let result = out.join('');
  if (result.length > 0 && !result.endsWith('\n')) result += '\n';

  // 硬校验：确保精简后仍是合法 JS，任何词法缺陷立刻让构建失败
  new vm.Script(result, { filename });
  return result;
}

function copyFile(src, dest, stats) {
  // dest 是 outDir；src 可能含子路径（如 vendor/dompurify/purify.min.js），需先保证目标父目录存在
  const target = path.join(dest, src);
  ensureDir(path.dirname(target));
  const fullSrc = path.join(BASE_DIR, src);
  if (CONTENT_MINIFY_FILES.has(src)) {
    const raw = fs.readFileSync(fullSrc, 'utf8');
    const minified = minifyJs(raw, src);
    fs.writeFileSync(target, minified, 'utf8');
    if (stats) {
      stats.before += Buffer.byteLength(raw, 'utf8');
      stats.after += Buffer.byteLength(minified, 'utf8');
      stats.count += 1;
    }
    return;
  }
  fs.copyFileSync(fullSrc, target);
}

function copyAll(outDir) {
  const stats = { before: 0, after: 0, count: 0 };
  EXT_FILES.forEach(f => copyFile(f, outDir, stats));
  if (stats.count > 0) {
    const savedPct = (((stats.before - stats.after) / stats.before) * 100).toFixed(1);
    console.log(`  内容脚本精简（${stats.count} 个文件）：${stats.before} -> ${stats.after} bytes (-${savedPct}%)`);
  }
  return stats;
}

/** 按清单做语法检查（init.sh 用；清单新增文件自动纳入，不再手工维护 --check 列表） */
function checkSyntax() {
  assertFilesExist();
  const jsFiles = EXT_FILES.filter(f => f.endsWith('.js'));
  for (const f of jsFiles) {
    execFileSync(process.execPath, ['--check', path.join(BASE_DIR, f)], { stdio: 'inherit' });
  }
  console.log(`✓ 语法检查通过（${jsFiles.length} 个脚本，清单来自 modules.json）`);
  return jsFiles.length;
}

function buildChrome() {
  const outDir = path.join(DIST_DIR, 'chrome');
  resetDir(outDir);

  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(chromeManifest(), null, 2));
  copyAll(outDir);
  console.log('✓ Chrome 扩展已构建到 dist/chrome/');
}

// Chrome manifest：去掉 Firefox 专属字段（sidebar_action / browser_specific_settings），其余保持原样
// 注意：必须深拷贝——浅展开（{ ...baseManifest }）会让两个 build 共享嵌套对象（action / permissions 等），
// 导致其中一个目标的修改污染另一个目标。
function chromeManifest() {
  const manifest = structuredClone(baseManifest);
  delete manifest.browser_specific_settings; // Chrome 不需要这个字段
  delete manifest.sidebar_action; // Firefox 专属侧栏，Chrome 用 side_panel
  return manifest;
}

// Firefox manifest：去 Chrome 专属字段与权限（side_panel / sidePanel 权限，Firefox 用 sidebar_action 侧栏），
// 后台改 scripts 数组（Firefox 109-132 不支持 service_worker），加 _execute_sidebar_action 快捷键。
// 注意：permissions 里的 Chrome 专属项必须逐个过滤——Firefox 加载时会对未知权限报
// 「Value "sidePanel" must either...」警告（实测过）。
const FIREFOX_STRIP_PERMISSIONS = ['offscreen', 'sidePanel'];
function firefoxManifest() {
  const manifest = structuredClone(baseManifest);

  manifest.background = {
    scripts: ['background.js'],
    type: 'module'
  };

  // 确保 browser_specific_settings 存在
  if (!manifest.browser_specific_settings) {
    manifest.browser_specific_settings = {
      gecko: {
        id: 'web-share-helper@example.com',
        strict_min_version: '109.0'
      }
    };
  }

  // 移除 Chrome 特有的 side_panel（Firefox 用 sidebar_action 侧栏）与 Chrome 专属权限
  delete manifest.side_panel;
  // minimum_chrome_version 是 Chrome 专属键：Firefox 不识别，留着会被 web-ext lint 报 unsupported key
  delete manifest.minimum_chrome_version;
  if (manifest.permissions) {
    manifest.permissions = manifest.permissions.filter(p => !FIREFOX_STRIP_PERMISSIONS.includes(p));
  }

  // 侧栏模式：action 不再设置 default_popup（Firefox 点图标触发 action.onClicked → sidebarAction.open()）
  if (manifest.action) {
    delete manifest.action.default_popup;
  }

  // Firefox 侧栏快捷键：_execute_sidebar_action 为 Firefox 专用特殊命令（开/关侧栏）。
  // 不能用 Alt+Shift+S（Firefox 截图快捷键，会冲突导致 suggested_key 不被分配）。
  manifest.commands = {
    '_execute_sidebar_action': {
      suggested_key: {
        default: 'Alt+Shift+W',
        mac: 'Alt+Shift+W'
      },
      description: '打开/关闭网页分享侧栏'
    }
  };

  return manifest;
}

function buildFirefox() {
  const outDir = path.join(DIST_DIR, 'firefox');
  resetDir(outDir);

  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(firefoxManifest(), null, 2));
  copyAll(outDir);
  console.log('✓ Firefox 扩展已构建到 dist/firefox/');
}

// Edge：直接复用 Chrome 包（同一 MV3 代码，Edge 走 Chromium 内核）。单独一个 target 只为
// 命名/素材差异与提交清晰（Partner Center 上传的 zip 与 Chrome 包内容一致）。
function buildEdge() {
  const outDir = path.join(DIST_DIR, 'edge');
  resetDir(outDir);
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(chromeManifest(), null, 2));
  copyAll(outDir);
  console.log('✓ Edge 扩展已构建到 dist/edge/');
}

// ---- zip 打包（零依赖：自写 deflate + crc32，不依赖系统 zip 命令）----

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 递归收集目录内文件（相对路径，POSIX 分隔符；用于 zip 条目名） */
function collectFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(abs, rel));
    else out.push({ name: rel, abs });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : 1));
}

function dosDateTime(d = new Date()) {
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() / 2) & 0x1f);
  const date = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { time, date };
}

/** 写一个 store/deflate zip（method 8）。返回条目数。 */
function writeZip(zipPath, files) {
  const { time, date } = dosDateTime();
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const raw = fs.readFileSync(f.abs);
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    // 极小文件 deflate 反而更大时用 store（method 0）
    const useStore = deflated.length >= raw.length;
    const data = useStore ? raw : deflated;
    const method = useStore ? 0 : 8;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    chunks.push(local, nameBuf, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }

  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(zipPath, Buffer.concat([...chunks, centralBuf, eocd]));
  return files.length;
}

function packDir(dirName, zipName) {
  const dir = path.join(DIST_DIR, dirName);
  if (!fs.existsSync(path.join(dir, 'manifest.json'))) throw new Error(`先构建再打包：缺少 ${dir}/manifest.json`);
  const files = collectFiles(dir);
  const zipPath = path.join(DIST_DIR, zipName);
  const n = writeZip(zipPath, files);
  const kb = Math.round(fs.statSync(zipPath).size / 1024);
  console.log(`✓ ${zipName}（${n} 个文件，${kb} KB）`);
}

/** 构建三端 + 打出可直接上传的 zip（Chrome/Edge 内容一致，Firefox 独立） */
function packAll() {
  buildChrome();
  buildFirefox();
  buildEdge();
  packDir('chrome', 'web-share-chrome.zip');
  packDir('edge', 'web-share-edge.zip');
  packDir('firefox', 'web-share-firefox.zip');
}

// ---- 导出（供单测直接断言两个 manifest 的差异，不必跑构建）----
// 只在直接执行（node build.js）时跑构建；被 require 时仅提供函数。
module.exports = { EXT_FILES, CONTENT_MINIFY_FILES, modules, resolveGroup, assertFilesExist, checkSyntax, minifyJs, chromeManifest, firefoxManifest, FIREFOX_STRIP_PERMISSIONS, assertVersionSync, packAll, writeZip, collectFiles, crc32 };

if (require.main === module) {
  // 解析命令行参数
  const target = process.argv[2] || 'all';

  assertVersionSync();
  assertFilesExist();

  if (target === 'check') {
    checkSyntax();
    process.exit(0);
  }

  if (target === 'chrome') {
    buildChrome();
  } else if (target === 'firefox') {
    buildFirefox();
  } else if (target === 'edge') {
    buildEdge();
  } else if (target === 'pack') {
    packAll();
  } else {
    buildChrome();
    buildFirefox();
    buildEdge();
  }

  console.log('\n构建完成！');
  console.log('Chrome: 加载 dist/chrome 目录到 chrome://extensions');
  console.log('Edge:   加载 dist/edge 目录到 edge://extensions');
  console.log('Firefox: 加载 dist/firefox 目录到 about:debugging');
  if (target !== 'pack') console.log('上传包: node build.js pack → dist/web-share-{chrome,edge,firefox}.zip');
}
