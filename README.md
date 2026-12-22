# Claude Chat to Markdown

A Chrome extension that saves the Claude chat you have open as a Markdown (`.md`) file, or copies it to the clipboard.

## Install

1. On this page, click **Code → Download ZIP** and unzip it somewhere permanent.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the unzipped folder that contains `manifest.json`.

## Use

Open a chat on claude.ai, click the extension's icon, then choose **Download** or **Copy**.

You can include or leave out:

- artifacts and files Claude made (in their final version)
- text from attachments
- Claude's thinking
- tool calls and results
- message times
- the chat's link, model and dates

If you edited or retried a message, the export follows the version currently showing. Shared chats (`claude.ai/share/…`) work too.

## Privacy

The extension only has access to claude.ai and only reads a chat when you click its icon. Your chats are not sent anywhere else.

## Limits

- Incognito chats can't be exported, because Claude doesn't save them.
- Images are listed by name only.
- It uses claude.ai's internal, undocumented API, so a change on their side can break it until it's updated.

## Files

| File | What it does |
|---|---|
| `read-chat.js` | Fetches the open chat from claude.ai |
| `converter.js` | Turns the chat into Markdown |
| `popup.html`, `popup.css`, `popup.js` | The popup |

Unofficial project, not affiliated with Anthropic.
