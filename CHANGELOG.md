# Changelog

All notable changes to this project will be documented in this file.

## [1.3.0] - 2026-12-27

### Added
- **Firefox MV3 support** (`manifest.firefox.json` with `gecko` settings and `data_collection_permissions`), cross-browser `browser ?? chrome` API helper (`getExt()`), and runtime `claude.ai` permission prompt (`hasClaudeHostPermission` / `requestClaudeHostPermission` + `permissions.onAdded`/`onRemoved` live sync)
- Dual Chrome and Firefox `.zip` packaging (`-chrome.zip` and `-firefox.zip`) in `.github/workflows/release.yml` using an explicit runtime file allowlist
- Expanded unit, DOM, and contract regression tests across `tests/*.test.js`

### Changed
- Switched project license from MIT to **GNU GPL v3.0** (`LICENSE`, `package.json`, `README.md`, `README.ar.md`)
- Upgraded GitHub Actions workflow steps to `actions/checkout@v6` and `actions/setup-node@v6` (`package-manager-cache: false`)
- Updated `triggerDownload` in `ui-shared.js` to attach temporary anchor links to the DOM with deferred cleanup, added `detectPreset` null safety, ZIP filename collision deduplication, ZWJ grapheme-safe batch path capping, and `_index.md` `updatedAt`/blank-project sanitization
- Added `<meta name="viewport">` and fixed Studio 360px subtabs/preview horizontal overflow, RTL filename padding, speaker-label debounce sync, and popup scrollbar overflow

### Fixed
- Preserved Firefox user-input gesture when requesting `claude.ai` permissions from Studio, handled `InjectionResult.error` cleanly across popup and Studio, and aligned `read-chat.js` fast-fail HTTP statuses
- Fixed `KNOWN_FILE_EXTS.has()` check, `selectedUuids` snapshot isolation (preventing deselected turn edits from leaking back), `creationsDir: ''` path parity, `activeBranch` missing-leaf fallback on branched vs unlinked linear chats, and entity-obfuscated dangerous URI schemes in `converter.js`
- Fixed tight paragraph-to-GFM-table rendering, tab-indented fenced code blocks inside list items, and escaped brackets inside link labels in `markdown-render.js`
- Fixed `claude-client.js` server-clamped pagination overlap/`<20` cap, mid-pagination stall truncation detection, `findClaudeTab` invalid tab ID coercion, negative `Retry-After` clamping, and `403` status preservation across org fallback

## [1.2.0] - 2026-12-27

### Added
- **One-click Export All** from the Popup (open chats, `/recents`, `/project/…`, or an open background `claude.ai` tab) to automatically launch Studio and export all conversations in the active workspace
- **Export all** buttons in Export Studio’s Batch toolbar and Inspector empty state, plus automatic selection when launching from a project page
- Persistent workspace & truncation banner in Studio Batch & Library view
- Expanded unit and contract tests for pagination edge cases, non-JSON `200` responses, stale org fallback, discarded tabs, batch path planning, and `_index.md` link escaping

### Changed
- Improved popup layout, responsive single-line buttons, RTL spacing, disabled button states, and keyboard focus handling
- Synced conversion options across tabs via `storage` events and disabled separate artifact extraction in Batch view when artifacts are turned off
- Updated `_index.md` link encoding (`#`, `%`, `?`, `[`, `]`, `(`, `)`) and avoided full DOM rebuilds on bulk selection

### Fixed
- Prevented silent truncation when `/chat_conversations` pagination is server-capped below page 1 or drops mid-way
- Resolved async race conditions between offline JSON import, live catalog refresh, and batch export
- Halted fatal `401` / disconnected-tab export loops cleanly for `Retry failed`, added adaptive `429` cooldowns, improved immediate `Cancel` handling, and added error handling to Studio Inspector ZIP downloads

## [1.1.0] - 2026-12-23

### Added
- **Export Studio** (`studio.html`) with live formatted Markdown preview, raw Markdown view, branch switcher, message selection, and an Artifacts inspector tab
- **Batch & Library Exporter** to filter Claude chats by project, date, search, or starred status and export as a `.zip` archive (with `_index.md`) or a merged `.md` file
- **Offline JSON Import** supporting drag-and-drop for Claude’s `conversations.json`
- **Built-in `.zip` builder** (`zip.js`) to bundle chats with extracted artifacts/files
- **Presets & Formatting Options**: Standard, Obsidian Notes, Minimal Q&A, LLM Context, custom speaker labels, table of contents, and alternative branches
- **Arabic documentation** (`README.ar.md`) and unit/contract test suite (`tests/`)

### Changed
- Improved formatting for `repl`, `bash_tool`, `web_search`, `web_fetch`, `view`, and `present_files` tool calls
- Expanded support for `files_v2`, `sync_sources`, `redacted_thinking`, and `str_replace_based_edit_tool`
- Simplified `README.md` with extension icon

### Fixed
- Hardened Markdown sanitization against quote/list fence breakouts, slash-separated HTML attributes, and unsafe link schemes
- Added retry/backoff handling for `429` / `5xx` responses and safer tab execution guards

## [1.0.2] - 2026-12-22

### Added
- Initial Chrome MV3 popup exporter for `claude.ai` chats and shared snapshots (`claude.ai/share/...`)
