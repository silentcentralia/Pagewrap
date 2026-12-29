# 第三方依赖与开源许可声明

Pagewrap 扩展（`extension/`）自 v2 起采用 ES Modules + `esbuild` 统一构建，本项目整体遵循 **GNU AGPL-3.0** 协议（见仓库根目录 `LICENSE`）。

## 运行时依赖（随扩展打包分发）

| 依赖 | 版本 / 来源 | 许可 | 用途 |
|------|------------|------|------|
| `single-file-core` | `^1.37.0` (npm) | AGPL-3.0-or-later | 按需注入的完整页面单 HTML 抓取引擎（仅在点击「完整页面」时经 `chrome.scripting.executeScript` 按需加载） |
| `vendor/readability/Readability.js` | Mozilla Readability | Apache-2.0 | 「主要内容」正文提取与 AI 总结纯文本提取 |
| `dompurify` | `^3.4.14` (npm) | Apache-2.0 / MPL-2.0 | 「主要内容」抓取结果 HTML 源头安全消毒 |
| `turndown` | `^7.2.5` (npm) | MIT | 「主要内容」本地离线导出 Markdown |
| `turndown-plugin-gfm` | `^1.0.2` (npm) | MIT | Markdown 导出 GFM 表格 / 删除线 / 任务列表支持 |

## 构建与测试依赖（仅开发期，不随扩展分发）

| 依赖 | 版本 | 许可 | 用途 |
|------|------|------|------|
| `esbuild` | `^0.28.2` | MIT | 扩展多入口打包（Chrome / Edge / Firefox） |
| `jsdom` | `^22.1.0` | MIT | 单元测试 DOM 环境 |

> `vendor/readability/Readability.js` 保留原始 Apache-2.0 许可头未作修改；同目录 `package.json` 仅声明 `{"type": "commonjs"}` 以便 Node ESM 测试环境直接导入。
