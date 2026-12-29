import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BASE_DIR,
  BUNDLE_ENTRIES,
  STATIC_FILES,
  FIREFOX_STRIP_PERMISSIONS,
  assertVersionSync,
  assertFilesExist,
  chromeManifest,
  firefoxManifest,
  writeZip,
  collectFiles,
  crc32,
  buildChrome,
  buildFirefox,
} from '../build.js';

test('build: 版本号同步与入口清单存在', () => {
  assert.doesNotThrow(() => assertVersionSync());
  assert.doesNotThrow(() => assertFilesExist());
  assert.equal(BUNDLE_ENTRIES.length, 6);
  assert.deepEqual(STATIC_FILES, ['sidepanel.html', 'options.html']);
});

test('manifest: 声明 scripting 权限，且常驻 content_scripts 仅注入轻量 content.js（绝不含 singlefile）', () => {
  const cm = chromeManifest();
  const fm = firefoxManifest();

  assert.ok(cm.permissions.includes('scripting'), 'Chrome manifest 必须声明 scripting 权限用于按需注入');
  assert.ok(fm.permissions.includes('scripting'), 'Firefox manifest 必须声明 scripting 权限用于按需注入');

  for (const m of [cm, fm]) {
    assert.equal(m.content_scripts.length, 1);
    assert.deepEqual(m.content_scripts[0].js, ['content.js']);
    assert.equal(m.content_scripts[0].run_at, 'document_idle');
    assert.ok(!m.permissions.includes('downloads'), '离线导出走 Blob + <a download>，不申请 downloads 权限');
  }

  // Chrome vs Firefox 专属字段隔离
  assert.equal(cm.browser_specific_settings, undefined);
  assert.equal(cm.sidebar_action, undefined);
  assert.ok(cm.side_panel?.default_path === 'sidepanel.html');

  assert.equal(fm.side_panel, undefined);
  assert.equal(fm.minimum_chrome_version, undefined);
  for (const perm of FIREFOX_STRIP_PERMISSIONS) {
    assert.ok(!fm.permissions.includes(perm), `Firefox 不应包含 Chrome 专属权限 ${perm}`);
  }
  assert.deepEqual(fm.background, { scripts: ['background.js'], type: 'module' });
  assert.equal(fm.browser_specific_settings.gecko.strict_min_version, '142.0');
  assert.ok(fm.commands._execute_sidebar_action);
});

test('esbuild 产物守卫：content.js 零 SingleFile 驻留、singlefile-* 幂等守卫、sidepanel.js 无 domino、协议为 AGPL-3.0', async () => {
  await buildChrome();
  await buildFirefox();

  const chromeDir = path.join(BASE_DIR, 'dist', 'chrome');
  for (const entry of BUNDLE_ENTRIES) {
    assert.ok(fs.existsSync(path.join(chromeDir, entry.out)), `缺少构建产物 ${entry.out}`);
  }
  const contentJs = fs.readFileSync(path.join(chromeDir, 'content.js'), 'utf8');
  assert.ok(!contentJs.includes('singlefile.frameTree'), '常驻 content.js 不得包含 single-file-core 代码');

  const sfFramesJs = fs.readFileSync(path.join(chromeDir, 'singlefile-frames.js'), 'utf8');
  assert.ok(sfFramesJs.includes('__pwSingleFileFramesLoaded'), 'singlefile-frames.js 必须具备防重复注入守卫');

  const sfCapJs = fs.readFileSync(path.join(chromeDir, 'singlefile-capture.js'), 'utf8');
  assert.ok(sfCapJs.includes('__pwSingleFileCaptureLoaded'), 'singlefile-capture.js 必须具备防重复注入守卫');

  const sidepanelJs = fs.readFileSync(path.join(chromeDir, 'sidepanel.js'), 'utf8');
  assert.ok(!sidepanelJs.includes('@mixmark-io/domino'), 'sidepanel.js 不得打包 Node 专用 domino');

  const sidepanelHtml = fs.readFileSync(path.join(chromeDir, 'sidepanel.html'), 'utf8');
  assert.match(sidepanelHtml, /<script src="sidepanel\.js"><\/script>/);
  assert.ok(!sidepanelHtml.includes('captureSelection'), '已移除选中内容抓取按钮');

  const optionsHtml = fs.readFileSync(path.join(chromeDir, 'options.html'), 'utf8');
  assert.match(optionsHtml, /<script src="options\.js"><\/script>/);
  assert.ok(optionsHtml.includes('id="embedSummary"'), 'options.html 必须包含 embedSummary 开关');
  assert.ok(!optionsHtml.includes('id="includeImages"'), 'options.html 应移除旧的 includeImages 选项');

  const license = fs.readFileSync(path.resolve(BASE_DIR, '..', 'LICENSE'), 'utf8');
  assert.ok(license.includes('GNU AFFERO GENERAL PUBLIC LICENSE'), '根目录 LICENSE 必须为 GNU AGPL-3.0');
});

test('zip 打包器：writeZip + crc32 产出合法 PKZip 归档', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-zip-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'hello pagewrap');
    const zipPath = path.join(tmpDir, 'out.zip');
    const files = collectFiles(tmpDir);
    const n = writeZip(zipPath, files);
    assert.equal(n, 1);
    const buf = fs.readFileSync(zipPath);
    assert.equal(buf.readUInt32LE(0), 0x04034b50);
    assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
