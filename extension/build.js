#!/usr/bin/env node
/**
 * 构建脚本（ESM + esbuild）- 生成 Chrome、Edge 和 Firefox 兼容的扩展包
 * 用法: node build.js [chrome|firefox|edge|all|pack|check]
 *       check = 对 src/ 下所有 JS 源码做 node --check 语法检查
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const BASE_DIR = __dirname;
export const DIST_DIR = path.join(BASE_DIR, 'dist');
export const SRC_DIR = path.join(BASE_DIR, 'src');

// 读取基础 manifest 与 package.json
export const baseManifest = JSON.parse(fs.readFileSync(path.join(BASE_DIR, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(BASE_DIR, 'package.json'), 'utf8'));

/**
 * 版本号单一来源校验：manifest.json 与 package.json 必须一致。
 */
export function assertVersionSync() {
  if (baseManifest.version !== pkg.version) {
    throw new Error(`版本号不一致：manifest.json=${baseManifest.version}，package.json=${pkg.version}（上架前两处必须同步 bump）`);
  }
}

/**
 * 扩展打包入口清单（唯一真相）：
 * - background.js: MV3 Service Worker / Firefox background script (ESM)
 * - content.js: 轻量常驻内容脚本（仅负责主要内容 Readability/提取 + 锚点跳转，零 SingleFile 开销）
 * - singlefile-frames.js: 按需经 chrome.scripting.executeScript 注入子 iframe 的 SingleFile 帧通信脚本
 * - singlefile-capture.js: 按需经 chrome.scripting.executeScript 注入顶层页的 SingleFile 完整页抓取脚本
 * - sidepanel.js: 侧栏主逻辑（抓取/摘要/本地问答/分享与导出）
 * - options.js: 设置页逻辑
 */
export const BUNDLE_ENTRIES = [
  { entry: 'src/background.js', out: 'background.js', format: 'esm' },
  { entry: 'src/content/index.js', out: 'content.js', format: 'iife' },
  { entry: 'src/content/singlefile-frames.js', out: 'singlefile-frames.js', format: 'iife' },
  { entry: 'src/content/singlefile-capture.js', out: 'singlefile-capture.js', format: 'iife' },
  { entry: 'src/panel/sidepanel.js', out: 'sidepanel.js', format: 'iife' },
  { entry: 'src/options/index.js', out: 'options.js', format: 'iife' },
];

export const STATIC_FILES = [
  'sidepanel.html',
  'options.html',
];

export function assertFilesExist() {
  const required = [
    ...BUNDLE_ENTRIES.map((e) => e.entry),
    ...STATIC_FILES,
  ];
  const missing = required.filter((f) => !fs.existsSync(path.join(BASE_DIR, f)));
  if (missing.length) {
    throw new Error(`构建清单里的文件不存在：${missing.join(', ')}`);
  }
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function resetDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  ensureDir(dir);
}

/** 递归收集目录下所有 .js 文件（用于 syntax check） */
export function collectSourceJsFiles(dir = SRC_DIR, prefix = '') {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectSourceJsFiles(abs, rel));
    else if (entry.name.endsWith('.js')) out.push(rel);
  }
  return out.sort();
}

/** 语法检查：对 build.js 与 src/ 下全部 JS 源码运行 node --check */
export function checkSyntax() {
  assertVersionSync();
  assertFilesExist();
  const srcFiles = collectSourceJsFiles(SRC_DIR).map((f) => path.join('src', f));
  const targets = ['build.js', ...srcFiles];
  for (const rel of targets) {
    execFileSync(process.execPath, ['--check', path.join(BASE_DIR, rel)], { stdio: 'inherit' });
  }
  console.log(`✓ 语法检查通过（${targets.length} 个脚本）`);
  return targets.length;
}

/** 使用 esbuild 构建全部 6 个入口到临时/目标目录（单次打包，随后复制给各端） */
async function bundleToDir(outDir) {
  const results = [];
  for (const item of BUNDLE_ENTRIES) {
    const outPath = path.join(outDir, item.out);
    await esbuild.build({
      entryPoints: [path.join(BASE_DIR, item.entry)],
      outfile: outPath,
      bundle: true,
      format: item.format,
      platform: 'browser',
      target: ['chrome114', 'firefox142'],
      charset: 'utf8',
      minify: true,
      legalComments: 'none',
      logLevel: 'silent',
    });
    const size = fs.statSync(outPath).size;
    results.push({ out: item.out, size });
  }
  for (const file of STATIC_FILES) {
    const target = path.join(outDir, file);
    ensureDir(path.dirname(target));
    fs.copyFileSync(path.join(BASE_DIR, file), target);
  }
  return results;
}

// Chrome / Edge manifest：去掉 Firefox 专属字段
export function chromeManifest() {
  const manifest = structuredClone(baseManifest);
  delete manifest.browser_specific_settings;
  delete manifest.sidebar_action;
  return manifest;
}

// Firefox manifest：去掉 Chrome 专属字段与权限，background 改 scripts 数组，添加侧栏快捷键
export const FIREFOX_STRIP_PERMISSIONS = ['offscreen', 'sidePanel'];

export function firefoxManifest() {
  const manifest = structuredClone(baseManifest);

  manifest.background = {
    scripts: ['background.js'],
    type: 'module',
  };

  if (!manifest.browser_specific_settings) {
    manifest.browser_specific_settings = {
      gecko: {
        id: 'web-share-helper@example.com',
        strict_min_version: '142.0',
      },
    };
  }

  delete manifest.side_panel;
  delete manifest.minimum_chrome_version;
  if (manifest.permissions) {
    manifest.permissions = manifest.permissions.filter((p) => !FIREFOX_STRIP_PERMISSIONS.includes(p));
  }
  if (manifest.action) {
    delete manifest.action.default_popup;
  }

  manifest.commands = {
    _execute_sidebar_action: {
      suggested_key: {
        default: 'Alt+Shift+W',
        mac: 'Alt+Shift+W',
      },
      description: '打开/关闭网页分享侧栏',
    },
  };

  return manifest;
}

function logBundleSizes(label, stats) {
  const summary = stats.map((s) => `${s.out} ${(s.size / 1024).toFixed(1)}KB`).join(', ');
  console.log(`✓ ${label} (${summary})`);
}

export async function buildChrome() {
  const outDir = path.join(DIST_DIR, 'chrome');
  resetDir(outDir);
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(chromeManifest(), null, 2));
  const stats = await bundleToDir(outDir);
  logBundleSizes('Chrome 扩展已构建到 dist/chrome/', stats);
}

export async function buildFirefox() {
  const outDir = path.join(DIST_DIR, 'firefox');
  resetDir(outDir);
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(firefoxManifest(), null, 2));
  const stats = await bundleToDir(outDir);
  logBundleSizes('Firefox 扩展已构建到 dist/firefox/', stats);
}

export async function buildEdge() {
  const outDir = path.join(DIST_DIR, 'edge');
  resetDir(outDir);
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(chromeManifest(), null, 2));
  const stats = await bundleToDir(outDir);
  logBundleSizes('Edge 扩展已构建到 dist/edge/', stats);
}

// ---- zip 打包（零依赖：自写 deflate + crc32）----

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function collectFiles(dir, prefix = '') {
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

export function writeZip(zipPath, files) {
  const { time, date } = dosDateTime();
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const raw = fs.readFileSync(f.abs);
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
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

export async function packAll() {
  await buildChrome();
  await buildFirefox();
  await buildEdge();
  packDir('chrome', 'web-share-chrome.zip');
  packDir('edge', 'web-share-edge.zip');
  packDir('firefox', 'web-share-firefox.zip');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const target = process.argv[2] || 'all';

  assertVersionSync();
  assertFilesExist();

  if (target === 'check') {
    checkSyntax();
    process.exit(0);
  }

  if (target === 'chrome') {
    await buildChrome();
  } else if (target === 'firefox') {
    await buildFirefox();
  } else if (target === 'edge') {
    await buildEdge();
  } else if (target === 'pack') {
    await packAll();
  } else {
    await buildChrome();
    await buildFirefox();
    await buildEdge();
  }

  console.log('\n构建完成！');
  console.log('Chrome:  加载 dist/chrome 目录到 chrome://extensions');
  console.log('Edge:    加载 dist/edge 目录到 edge://extensions');
  console.log('Firefox: 加载 dist/firefox 目录到 about:debugging');
  if (target !== 'pack') console.log('上传包:  npm run pack → dist/web-share-{chrome,edge,firefox}.zip');
}
