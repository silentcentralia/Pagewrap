# Pagewrap

English | [简体中文](README.zh-CN.md)

A browser extension and self-hosted Cloudflare Worker toolkit for capturing, summarizing, questioning, offline-exporting, and sharing web pages (including bilingual pages translated with Immersive Translate).

## Features

- **Two Capture Modes**
  - **Full Page**: Powered by **on-demand `single-file-core`** (`chrome.scripting.executeScript`), loaded only when you click **Full Page** (zero background overhead during normal browsing). Embeds stylesheets, fonts, Shadow DOM (including Immersive Translate), frames, and uncompressed images into a single self-contained HTML file with lossless trimming (unused CSS/fonts/alternative media removal & duplicate image CSS-variable deduplication).
  - **Main Content**: Extracts the clean article body via Mozilla Readability (with a built-in fallback extractor in Settings) and preserves original remote image URLs.
- **Share & Offline Export (`Share ▾`)**
  - **Generate Link**: Uploads the captured HTML to your self-hosted Cloudflare Worker (`POST /api/upload`, up to **50 MB**) and returns a public short link.
  - **Export File (100% Local & Offline)**: Works with **zero server configuration or login** — exports **Full Page** captures as a single `.html` file and **Main Content** captures as a clean `.md` file (YAML frontmatter + GFM tables/code blocks + Immersive Translate bilingual line breaks).
- **AI Summary & Non-Intrusive Embedding**
  - Calls your own OpenAI-compatible API directly from the extension (multi-provider presets, `/models` & `models.dev` catalog support; API keys stay strictly local in `chrome.storage.local`).
  - Both online sharing and local export embed **only the AI Summary** (configurable via **Embed AI summary when sharing and exporting** in Settings, enabled by default).
  - For **Full Page** HTML, the AI summary is injected inside a detached **Declarative Shadow DOM** (`<template shadowrootmode="open">`) floating right-edge drawer — collapsed by default, driven purely by CSS with zero JavaScript, compatible with `script-src 'none'` CSP and offline `file://` viewing, and leaving the original page untouched when disabled or when no summary exists.
- **Local Webpage Q&A**: Multi-turn, multi-conversation streaming Q&A with optional provider web search. Q&A stays strictly local in the side panel and is never uploaded or exported.
- **Single-User Self-Hosted Backend**: Minimal Cloudflare Worker + R2 + D1 protected by a single `ADMIN_PASSWORD` (fail-closed if unconfigured), dual-track authentication (`HttpOnly; Secure; SameSite=Strict` Cookie for web `/app`, Bearer token for extension uploads), strict `ACCOUNT_HOST` / `CONTENT_HOST` domain isolation, and `Content-Security-Policy: script-src 'none'` on shared content pages.

> Note: Full-page / main-content capture, offline `.html` / `.md` export, AI Summary, and Webpage Q&A all work completely locally without deploying or signing into a backend. The Cloudflare Worker is only needed for **Generate Link** and **My Clips (`/app`)**.

## Project Structure

```text
pagewrap/
├── extension/              # Browser extension (Manifest V3, ES Modules + esbuild)
│   ├── manifest.json       # Base manifest (Chrome / Edge / Firefox)
│   ├── build.js            # esbuild multi-entry bundler & zip packer (outputs to dist/)
│   ├── sidepanel.html      # Unified side panel UI
│   ├── options.html        # Settings UI
│   ├── src/
│   │   ├── background.js   # On-demand SingleFile injection, SSRF-safe asset bridge
│   │   ├── content/        # Lightweight main extractor + on-demand SingleFile scripts
│   │   ├── llm/            # Direct-to-LLM client (multi-provider, streaming, schema)
│   │   ├── panel/          # Side panel controllers & per-tab LRU state isolation
│   │   ├── options/        # Options page controller
│   │   └── shared/         # SSRF guard, upload, DSD drawer HTML & Markdown export
│   ├── vendor/             # Readability (Apache-2.0) & third-party license notices
│   └── test/               # ESM unit & flow tests
├── worker/                 # Single-user Cloudflare Worker backend
│   ├── src/                # Routing, auth, upload/view, web pages (/login, /app), utils
│   ├── schema.sql          # Minimal 3-table D1 schema (sessions, shares, login_attempts)
│   ├── wrangler.toml       # Cloudflare deployment configuration
│   └── test/               # Worker unit & integration tests
└── docs/                   # Deployment guide, Worker API, and extension dev docs
```

## Loading the Unpacked Extension

### 1. Install Dependencies & Build

Requires Node.js 18+:

```bash
cd extension
npm install
npm run build
```

Outputs under `extension/dist/`:

- `extension/dist/chrome/`
- `extension/dist/edge/`
- `extension/dist/firefox/`

To also generate uploadable zip packages:

```bash
npm run pack
```

### 2. Load in Chrome / Edge (114+)

1. Open `chrome://extensions/` (`edge://extensions/` for Edge).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select `extension/dist/chrome` (or `extension/dist/edge`).
4. Pin the extension and click its toolbar icon to open the side panel.

### 3. Load in Firefox (142+)

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and select `extension/dist/firefox/manifest.json`.
3. Click the toolbar icon or press `Alt+Shift+W` to toggle the sidebar.

## Usage

1. Click the toolbar icon to open the side panel.
2. Under **Web Capture**, choose **Full Page** or **Main Content**.
3. *(Optional)* Configure an OpenAI-compatible provider in **Settings → AI Providers** to generate **AI Summary** or ask questions in **Webpage Q&A**.
4. Click **Share ▾** in the top bar:
   - **Export File**: Immediately saves `.html` (Full Page) or `.md` (Main Content) locally.
   - **Generate Link**: Uploads to your self-hosted Worker (requires Server URL & `ADMIN_PASSWORD` login in Settings).

## Self-Hosting the Backend (Cloudflare Worker)

Edit `worker/wrangler.toml` with your `account_id`, custom domain routes (`ACCOUNT_HOST`, `CONTENT_HOST`), and D1 `database_id`, then run:

```bash
cd worker
npm install
npx wrangler login
npx wrangler r2 bucket create web-share-storage
npx wrangler d1 create web-share-db
# Paste the generated database_id into worker/wrangler.toml
npx wrangler d1 execute web-share-db --remote --file=schema.sql
npx wrangler secret put ADMIN_PASSWORD
npx wrangler deploy
```

> Security note: Configure distinct `ACCOUNT_HOST` and `CONTENT_HOST` domains in production. The Worker strictly separates both hosts (no cross-host redirects), fails closed (`503`) if `DB` / `SHARE_BUCKET` / `ADMIN_PASSWORD` is missing, and serves shared HTML with `Content-Security-Policy: script-src 'none'`. See [docs/deploy.md](docs/deploy.md) for full details.

## Limits

- Online share upload limit (`POST /api/upload`): **50 MB** (pages over 50 MB are blocked with a prompt to use local **Export File**).
- Local Full Page capture safety limit: **100 MB**; single embedded resource limit: **25 MB** (15s timeout).
- Short link IDs: 12 random unambiguous characters.

## Development & Testing

```bash
# Extension syntax check, build, and tests
cd extension
npm install
npm run check
npm run build
npm test

# Worker tests and local dev server
cd ../worker
npm install
npm test
npx wrangler dev
```

Additional documentation (in Chinese):

- [docs/deploy.md](docs/deploy.md) — Deployment and custom domain setup
- [docs/extension-dev.md](docs/extension-dev.md) — Extension architecture and development guide
- [docs/worker-api.md](docs/worker-api.md) — Worker API and storage reference

## License

This project is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** — see [LICENSE](LICENSE) and [extension/vendor/README.md](extension/vendor/README.md) for third-party notices.
