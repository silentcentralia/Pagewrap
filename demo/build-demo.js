#!/usr/bin/env node
/**
 * 构建单 HTML 高保真交互式演示页（输出至 docs/index.html）
 *
 * 构建流程：
 * 1. 构建期用 Node + jsdom 运行真实的 content/capture.js（Readability & 自研算法）与 content/anchor.js，
 *    预生成完整页与主要内容两份高保真快照及精确锚点表（运行时不打包 Readability / DOMPurify / SingleFile，极度轻量）；
 * 2. 构建期调用真实 worker/src/pages.js 生成 /app、/login、/privacy 真实管理页面模板；
 * 3. 用 esbuild 分别打包真实 sidepanel、真实 options、以及工作台宿主脚本；
 * 4. 全部内联装配进单一零外链文件 docs/index.html（支持 GitHub Pages、博客 iframe 嵌入与本地 file:// 双击打开）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, '..');
export const DEMO_DIR = __dirname;
export const EXT_DIR = path.join(ROOT_DIR, 'extension');
export const DOCS_DIR = path.join(ROOT_DIR, 'docs');
export const OUTPUT_HTML = path.join(DOCS_DIR, 'index.html');

const extRequire = createRequire(path.join(EXT_DIR, 'package.json'));
const esbuild = extRequire('esbuild');
const { JSDOM } = extRequire('jsdom');

import { MOCK_ARTICLE_HTML, MOCK_ARTICLE_META, MOCK_ARTICLE_URL } from './mock-article.js';
import { handleMainCapture, extractCleanTextForAi } from '../extension/src/content/capture.js';
import {
  withDoctype,
  ensureCharsetMeta,
  injectHeadingAnchors,
  injectParagraphAnchors,
} from '../extension/src/content/anchor.js';
import { extractMetadata } from '../extension/src/content/meta.js';
import { handlePage } from '../worker/src/pages.js';

function escapeInlineScript(code) {
  return String(code).replace(/<\/(script)/gi, '<\\/$1');
}

function escapeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * 构建期使用真实内容抓取与锚点代码预生成 full / main 快照
 */
async function prebuildSnapshots() {
  const dom = new JSDOM(MOCK_ARTICLE_HTML, { url: MOCK_ARTICLE_URL });
  const win = dom.window;
  const doc = win.document;

  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    DOMParser: globalThis.DOMParser,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    NodeFilter: globalThis.NodeFilter,
  };

  Object.assign(globalThis, {
    window: win,
    document: doc,
    DOMParser: win.DOMParser,
    Node: win.Node,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    NodeFilter: win.NodeFilter,
  });

  try {
    // 1. 完整页面快照：保留整页导航/边栏/双语样式，注入真实标题与段落锚点
    ensureCharsetMeta(doc);
    const fullHeadings = injectHeadingAnchors(doc, doc.body);
    const fullParagraphs = injectParagraphAnchors(doc, doc.body);
    const fullMeta = {
      ...MOCK_ARTICLE_META,
      ...extractMetadata(doc, win.location),
      capturedAt: '2026-12-20T09:30:00.000Z',
    };
    const fullText = extractCleanTextForAi(doc);
    const articleLiveHtml = withDoctype(doc.documentElement.outerHTML);

    const fullCapture = {
      html: articleLiveHtml,
      title: MOCK_ARTICLE_META.title,
      url: MOCK_ARTICLE_URL,
      text: fullText,
      meta: fullMeta,
      headings: fullHeadings,
      paragraphs: fullParagraphs,
    };

    // 2. 主要内容快照（同时预生成 Readability 与自研算法两版，设置页切换算法时真实生效）
    const mainReadability = await handleMainCapture('readability', doc, win.location);
    mainReadability.meta = { ...(mainReadability.meta || {}), ...fullMeta, capturedAt: fullMeta.capturedAt };

    const mainCustom = await handleMainCapture('custom', doc, win.location);
    mainCustom.meta = { ...(mainCustom.meta || {}), ...fullMeta, capturedAt: fullMeta.capturedAt };

    return {
      articleLiveHtml,
      fullCapture,
      mainCaptures: {
        readability: mainReadability,
        custom: mainCustom,
      },
    };
  } finally {
    for (const [k, v] of Object.entries(savedGlobals)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
    win.close();
  }
}

/**
 * 构建期复用真实 worker/src/pages.js 生成 /app、/login、/privacy HTML
 */
async function prebuildWorkerPages() {
  const env = {
    ACCOUNT_HOST: 'account.pagewrap.demo',
    CONTENT_HOST: 'share.pagewrap.demo',
    PRIVACY_CONTACT: 'privacy@pagewrap.demo',
  };
  const out = {};
  for (const p of ['/app', '/login', '/privacy']) {
    const res = handlePage(p, env);
    out[p] = await res.text();
  }
  return out;
}

async function bundleEntry(entryPath) {
  const res = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['chrome114', 'firefox142'],
    charset: 'utf8',
    minify: true,
    legalComments: 'none',
    nodePaths: [path.join(EXT_DIR, 'node_modules')],
    logLevel: 'silent',
  });
  if (!res.outputFiles || !res.outputFiles.length) {
    throw new Error(`esbuild 未产出内容: ${entryPath}`);
  }
  return res.outputFiles[0].text;
}

function inlineHtmlScript(htmlPath, scriptTagPattern, bundledJs) {
  const raw = fs.readFileSync(htmlPath, 'utf8');
  if (!scriptTagPattern.test(raw)) {
    throw new Error(`未在 ${htmlPath} 中找到脚本标签 ${scriptTagPattern}`);
  }
  return raw.replace(scriptTagPattern, () => `<script>${escapeInlineScript(bundledJs)}</script>`);
}

export async function buildDemo() {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));

  const [snapshots, workerPages, sidepanelJs, optionsJs, workbenchJs] = await Promise.all([
    prebuildSnapshots(),
    prebuildWorkerPages(),
    bundleEntry(path.join(DEMO_DIR, 'entries', 'sidepanel-entry.js')),
    bundleEntry(path.join(DEMO_DIR, 'entries', 'options-entry.js')),
    bundleEntry(path.join(DEMO_DIR, 'workbench.js')),
  ]);

  const sidepanelHtml = inlineHtmlScript(
    path.join(EXT_DIR, 'sidepanel.html'),
    /<script\s+src=["']sidepanel\.js["']\s*><\/script>/i,
    sidepanelJs
  );

  const optionsHtml = inlineHtmlScript(
    path.join(EXT_DIR, 'options.html'),
    /<script\s+src=["']options\.js["']\s*><\/script>/i,
    optionsJs
  );

  const payload = {
    version: manifest.version || '2.0.1',
    articleMeta: MOCK_ARTICLE_META,
    articleLiveHtml: snapshots.articleLiveHtml,
    fullCapture: snapshots.fullCapture,
    mainCaptures: snapshots.mainCaptures,
    sidepanelHtml,
    optionsHtml,
    workerPages,
  };

  const shellTemplate = fs.readFileSync(path.join(DEMO_DIR, 'workbench.html'), 'utf8');
  const payloadTag = `<script>window.__PW_DEMO_PAYLOAD__=${escapeJsonForScript(payload)};</script>`;
  const scriptTag = `<script>${escapeInlineScript(workbenchJs)}</script>`;

  const finalHtml = shellTemplate
    .replace('<!--__PW_DEMO_PAYLOAD__-->', () => payloadTag)
    .replace('<!--__PW_DEMO_SCRIPT__-->', () => scriptTag);

  fs.mkdirSync(DOCS_DIR, { recursive: true });
  fs.writeFileSync(OUTPUT_HTML, finalHtml, 'utf8');

  const kb = (Buffer.byteLength(finalHtml, 'utf8') / 1024).toFixed(1);
  console.log(`✓ 单 HTML 高保真演示页已生成：docs/index.html (${kb} KB)`);
  console.log(
    `  - sidepanel bundle: ${(Buffer.byteLength(sidepanelJs) / 1024).toFixed(1)} KB | ` +
    `options bundle: ${(Buffer.byteLength(optionsJs) / 1024).toFixed(1)} KB | ` +
    `host bundle: ${(Buffer.byteLength(workbenchJs) / 1024).toFixed(1)} KB`
  );
  console.log(
    `  - prebuilt anchors: ${snapshots.fullCapture.headings.length} headings, ${snapshots.fullCapture.paragraphs.length} paragraphs`
  );
  return { outputPath: OUTPUT_HTML, bytes: Buffer.byteLength(finalHtml, 'utf8') };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  buildDemo().catch((err) => {
    console.error('构建演示页失败:', err);
    process.exit(1);
  });
}
