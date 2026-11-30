# vendor/ — 第三方库（浏览器 content_scripts 以全局形式加载）

这些文件在 `manifest.json` 的 `content_scripts[].js` 里**先于内容脚本组**（`content-runtime.js` 等，见 `extension/modules.json`）加载，
由此把全局 `Readability`、`DOMPurify` 暴露给抓取代码。Node 环境（单元测试）则
`require()` 它们（两者都是 UMD / CommonJS 出口）。

| 文件 | 来源 / 版本 | 许可 |
|------|------------|------|
| `readability/Readability.js` | Mozilla Readability (自 `ref/readability-main`) | Apache-2.0 |
| `dompurify/purify.min.js` | `dompurify@3.4.14` (jsDelivr) | Apache-2.0 / MPL-2.0 双许可 |
| `overlayscrollbars/overlayscrollbars.browser.es6.min.js`、`overlayscrollbars.min.css` | `overlayscrollbars@2.16.0` (KingSora) | MIT |

许可头均已随文件保留在各自文件顶部；更新时同步替换本表版本号。