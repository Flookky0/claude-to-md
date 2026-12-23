# Changelog

All notable changes to this project will be documented in this file.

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
