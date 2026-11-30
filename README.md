# Pagewrap

English | [简体中文](README.zh-CN.md)

A browser extension and Cloudflare Worker toolkit for summarizing, questioning, and capturing web pages (including bilingual pages translated with Immersive Translate), with optional short-link sharing.

## Features

- **Three Capture Modes**
  - **Full Page**: Embeds referenced styles, fonts, and images into a self-contained HTML snapshot while stripping executable scripts.
  - **Main Content**: Extracts the main article body using Mozilla Readability by default, with options in Settings to switch to the built-in extractor and toggle image embedding.
  - **Selection**: Captures only the currently selected portion of the page.
- **AI Summary**: Calls your own OpenAI-compatible API directly from the extension (API base URL, model, and API key are stored locally in the browser and never sent to the sharing server). Includes three default fields—Summary, Key Points, and Outline—with customizable fields and prompts in Settings, per-tab field toggles in the panel, and clickable outline items that jump directly to the corresponding section in the page.
- **Webpage Q&A**: Multi-turn streaming Q&A based on the captured page content, supporting multiple conversations and selective per-turn inclusion when saving a shared page.
- **Short-Link Sharing & Multi-User Support**: Backed by Cloudflare Workers + R2 (and optional D1). Shared links are publicly accessible without installing the extension or signing in. Runs in open mode when no admin credentials are configured; adding D1 and admin credentials enables multi-user mode with registration approval, an admin dashboard (`/admin`), login brute-force protection, a personal clip library (`/app`), and separate-domain isolation between account pages and shared content.

> Note: Local page capture, thumbnail preview, and direct-to-LLM summaries/Q&A work without signing in or deploying a backend. The Cloudflare Worker backend is only required when saving pages to generate online share links.

## Project Structure

```text
pagewrap/
├── extension/        # Browser extension source (Manifest V3, Chrome / Edge / Firefox)
│   ├── manifest.json # Base extension manifest
│   ├── modules.json  # Script loading and build manifest
│   ├── build.js      # Build & packaging script (outputs to extension/dist/)
│   ├── vendor/       # Bundled third-party libraries (Readability, DOMPurify, OverlayScrollbars)
│   └── test/         # Extension unit tests
├── worker/           # Cloudflare Worker backend
│   ├── src/          # Routing, auth, sharing, admin API, page rendering, and utilities
│   ├── schema.sql    # D1 database schema
│   ├── wrangler.toml # Cloudflare deployment configuration
│   └── test/         # Worker unit and integration tests
└── docs/             # Deployment guide, API reference, and development docs
```

## Loading the Unpacked Extension

The extension is not yet published on official browser stores and can be built and loaded locally from source.

### 1. Build the Extension

Requires Node.js 18 or later (the build script uses only Node built-in modules; no external dependencies needed):

```bash
cd extension
node build.js
```

This generates browser-specific directories under `extension/dist/`:

- `extension/dist/chrome/`
- `extension/dist/firefox/`
- `extension/dist/edge/`

To also produce uploadable zip archives:

```bash
node build.js pack
```

### 2. Load in Chrome / Edge

Requirement: Chrome 114+ (or an equivalent Chromium-based browser such as Edge).

1. Open `chrome://extensions/` in the address bar (`edge://extensions/` for Edge).
2. Enable **Developer mode** in the top-right corner.
3. Click **Load unpacked** in the top-left corner.
4. Select the generated `extension/dist/chrome` directory (or `extension/dist/edge` for Edge).
5. Pin the extension to your toolbar and click its icon to open the side panel.

> Tip: Do not delete or move `extension/dist/chrome`. After making code changes and re-running `node build.js`, click the reload icon on the extension card in `chrome://extensions/` to apply updates.

### 3. Load in Firefox

Requirement: Firefox 142+.

1. Open `about:debugging#/runtime/this-firefox` in the address bar.
2. Click **Load Temporary Add-on…**.
3. Select `extension/dist/firefox/manifest.json` (select the `manifest.json` file itself).
4. Click the toolbar icon or press `Alt+Shift+W` to toggle the sidebar.

> Note: Standard Firefox releases do not allow permanent installation of unsigned extensions. Extensions loaded via `about:debugging` are removed when the browser restarts and must be loaded again on the next session.

## Usage

1. Click the extension icon in the browser toolbar to open the side panel (a data-use notice is shown on first use).
2. In the **Capture** section, choose **Full Page**, **Main Content**, or **Selection** to capture the current page and view the thumbnail preview below.
3. *(Optional)* Configure an OpenAI-compatible API Base URL, model, and API key in Settings to use **AI Summary** and **Webpage Q&A** in the panel.
4. *(Optional)* To generate an online share link, configure your server URL in Settings (in multi-user mode, register and sign in after admin approval), then click **Save & Generate Link** in the top bar.

### Context Menu

- Right-click anywhere on a page → **Share this page**
- Select text and right-click → **Share selection**

## Self-Hosting the Backend (Cloudflare Worker)

To deploy your own sharing backend, first replace `account_id`, custom domain routes (`[[routes]]`, `CONTENT_HOST`, `ACCOUNT_HOST`), and D1 `database_id` in `worker/wrangler.toml` with your own values, then run:

```bash
cd worker
npm install
npx wrangler login
npx wrangler r2 bucket create web-share-storage
```

- **Open mode (no login required)**: Run `npx wrangler deploy` directly. All write endpoints are open without authentication.
- **Multi-user mode (registration with admin approval)**: Create and initialize the D1 database, then set the admin password:

```bash
npx wrangler d1 create web-share-db
# Copy the generated database_id into worker/wrangler.toml
npx wrangler d1 execute web-share-db --remote --file=schema.sql
npx wrangler secret put ADMIN_PASSWORD
npx wrangler deploy
```

After deployment, enter your Worker URL in the extension Settings under **Server URL** (if using separate domains, enter the account domain). See [docs/deploy.md](docs/deploy.md) for full deployment details and database migration steps.

> Security note: For production deployments, configure separate account (`ACCOUNT_HOST`) and content (`CONTENT_HOST`) domains as described in [docs/deploy.md](docs/deploy.md) so shared HTML pages do not share an origin with account management pages.

## Limits

- Self-contained full-page upload limit: **50 MB** (streamed directly to R2); standard JSON share endpoint limit: **5 MB**.
- Local asset embedding budget: **48 MB** (including base64 overhead), up to **25 MB** per source asset and **100** images per page.
- Attached Q&A history per shared page: up to **20** turns.
- Short link IDs: 12 random characters (excluding ambiguous characters).

## Development & Testing

```bash
# Extension syntax check and tests
cd extension
node build.js check
npm install
npm test

# Worker unit tests and local dev server
cd ../worker
npm install
node --test test/*.test.mjs
npx wrangler dev
```

Additional documentation (currently in Chinese):

- [docs/deploy.md](docs/deploy.md) — Deployment and custom domain setup
- [docs/extension-dev.md](docs/extension-dev.md) — Extension architecture and development notes
- [docs/worker-api.md](docs/worker-api.md) — Worker API and storage reference
