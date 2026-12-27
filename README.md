<div align="center">

<img src="icons/128.png" alt="Claude Chat to Markdown icon" width="84" height="84">

# Claude Chat to Markdown

**Save your Claude chats, projects, and artifacts as clean Markdown (`.md`) or `.zip` files — in one click.**

**English** · [العربية](README.ar.md)

`Chrome & Firefox (Manifest V3)` · `Chrome 105+` · `Firefox 140+` · `Zero Dependencies` · [GPL-3.0 License](LICENSE)

</div>

---

## Install

### Chrome / Edge / Brave
1. Download the Chrome `.zip` from **Releases** (or click **Code → Download ZIP**) and unzip it into a permanent folder.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and select the folder containing `manifest.json`.

### Firefox
1. Download the Firefox `.zip` from **Releases** and unzip it into a temporary folder (or copy the repo into a separate folder and replace `manifest.json` with `manifest.firefox.json`).
2. Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and select `manifest.json` (unsigned `.zip` builds load as temporary add-ons unless signed). Grant access to `https://claude.ai/*` when prompted.

---

## How It Works

### 1. Quick Export (Popup)
Open any chat or shared link (`claude.ai/share/…`) on **claude.ai**, click the extension icon, and choose **Download**, **Copy**, or **Export all chats (.zip)** (which launches Studio to download your active workspace in one click).

You can choose what to include in your file:
- **Artifacts & created files** — saved in their final edited version, either inside the `.md` file or extracted as separate files in a `.zip`
- **Attachment text** — extracted text from uploaded files and pasted snippets (images are listed by name)
- **Claude’s thinking** — reasoning blocks and summaries
- **Tool calls & results** — web searches, code/analysis runs, bash commands, and file reads
- **Alternative branches** — edited prompts and retried responses alongside the active conversation
- **Timestamps, frontmatter & table of contents** — chat link, model, project name, dates, and optional tags

### 2. Export Studio
Click **Studio** in the popup (or use the popup’s quick buttons while browsing `/recents` or a `/project/…` page) to open the full-page workspace:
- **Preview & Select**: Inspect formatted Markdown or raw source, switch between edited branches, pick individual messages, customize speaker labels or presets (**Standard**, **Obsidian**, **Minimal**, **LLM Context**), and save individual artifacts.
- **Batch & Project Export**: Filter your Claude history by project, date, search, or starred status and export selected chats — or click **Export all** to export every conversation in the active workspace — as a clean `.zip` archive (with optional `_index.md` catalog) or one merged `.md` file.
- **Offline JSON Import**: Drag and drop Claude’s official `conversations.json` export into Studio to convert chats completely offline.

---

## Privacy & Security

- **Minimal permissions**: Only requests access to `https://claude.ai/*` and on-demand script injection.
- **100% local**: Runs only when you click the icon or export in Studio. Nothing is uploaded or shared externally.
- **Safe output**: Automatically closes unclosed code blocks and neutralizes raw HTML, unsafe links, tracking images, and invalid filenames before saving.

---

## Limits

- **Incognito chats** cannot be exported because Claude does not save them.
- **Images** are noted by filename (image binaries are not embedded inside Markdown).
- **Live fetching** uses claude.ai’s internal endpoints, so site updates can affect live reading until updated (offline `conversations.json` import works independently).

---

## Project Structure & Testing

| File | Purpose |
|---|---|
| `manifest.json`, `manifest.firefox.json` | Extension manifests for Chrome and Firefox (MV3) |
| `read-chat.js`, `claude-client.js` | Reads open chats, projects, and conversation history from `claude.ai` |
| `converter.js` | Converts chats, artifacts, tools, and branches into sanitized Markdown |
| `zip.js` | Built-in `.zip` archive creator |
| `markdown-render.js` | Safe Markdown preview renderer for Studio |
| `popup.*`, `studio.*`, `ui-shared.js` | Popup and full-tab Studio interfaces |
| `tests/` | Automated unit and contract tests |

Run the test suite with Node.js:

```bash
npm test
```

---

*Unofficial open-source project, not affiliated with Anthropic.*
