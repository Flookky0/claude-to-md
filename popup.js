import { DEFAULTS, chatTitle, countContents, safeFileName, toMarkdown } from './converter.js';

const $ = (id) => document.getElementById(id);
const checkboxes = [...document.querySelectorAll('fieldset input')];

let source = null; // { chat, url } from read-chat.js
let counts = null;
let markdown = '';

const options = { ...DEFAULTS, ...readSavedOptions() };

function readSavedOptions() {
  try {
    return JSON.parse(localStorage.getItem('options')) ?? {};
  } catch {
    return {};
  }
}

// ------------------------------------------------------------ loading a chat

let attempt = 0;
let loadingTab = null;

// If the tab moves to another page while we read it, Chrome may never answer. Start over.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (tabId === loadingTab && change.status === 'loading') load();
});

async function load() {
  const current = ++attempt;
  loadingTab = null;
  showMessage('Reading this chat…');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  // Chrome only reveals the address of tabs this extension may read: claude.ai.
  if (!tab?.url?.startsWith('https://claude.ai/')) {
    return showMessage('Open a Claude chat first', 'Then click this icon again to export it.', {
      label: 'Go to claude.ai',
      run: () => chrome.tabs.create({ url: 'https://claude.ai/recents' }),
    });
  }

  let result;
  loadingTab = tab.id;
  try {
    [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['read-chat.js'],
    });
  } catch {
    result = { ok: false, code: 'page' };
  }
  if (current !== attempt) return;
  loadingTab = null;
  if (!result?.ok) return showFailure(result ?? { code: 'page' });

  try {
    source = result;
    counts = countContents(result.chat);
    if (!counts.messages) return showFailure({ code: 'no-chat' });
    showReady();
  } catch (error) {
    console.error(error);
    showFailure({ code: 'unexpected' });
  }
}

function showFailure({ code, status }) {
  const retry = { label: 'Try again', run: load };
  if (code === 'no-chat') {
    return showMessage('No saved chat in this tab', 'Open a chat from your history. Incognito chats can’t be exported, because Claude doesn’t save them.');
  }
  if (code === 'http' && status === 401) {
    return showMessage('You’re signed out of Claude', 'Sign in on claude.ai, then try again.', retry);
  }
  if (code === 'http' && (status === 403 || status === 404)) {
    return showMessage('Claude wouldn’t open this chat', 'It may be deleted, or belong to another account. Check that you’re signed in to the right one.', retry);
  }
  if (code === 'http' && status === 429) {
    return showMessage('Claude is limiting requests', 'Wait a minute, then try again.', retry);
  }
  if (code === 'http') {
    return showMessage('Claude had a problem', `claude.ai answered with error ${status}. Try again in a moment.`, retry);
  }
  if (code === 'network') {
    return showMessage('Couldn’t reach Claude', 'Check your connection, then try again.', retry);
  }
  if (code === 'too-big') {
    return showMessage('This chat is too large', 'Chrome can’t pass a chat over 60 MB to the extension.');
  }
  if (code === 'unexpected') {
    return showMessage('Couldn’t read this chat', 'Claude sent it in a format this extension doesn’t know. The extension probably needs an update.', retry);
  }
  return showMessage('Couldn’t read this page', 'Reload the Claude tab, then try again.', retry);
}

function showMessage(title, text = '', action = null) {
  $('ready').hidden = true;
  $('message').hidden = false;
  $('message-title').textContent = title;
  $('message-text').textContent = text;
  $('message-action').hidden = !action;
  if (action) {
    $('message-action').textContent = action.label;
    $('message-action').onclick = action.run;
  }
}

// ------------------------------------------------------------- ready to save

function showReady() {
  const title = chatTitle(source.chat);
  $('title').textContent = title;
  $('name').value = safeFileName(title);
  $('replying').hidden = !source.replying;
  $('status').textContent = '';

  for (const box of checkboxes) {
    const count = counts[box.name]; // undefined for times and details
    box.disabled = count === 0;
    box.checked = options[box.name] && count !== 0;
    const output = box.parentElement.querySelector('output');
    if (output) output.textContent = count || 'None';
  }

  convert();
  $('message').hidden = true;
  $('ready').hidden = false;
  $('download').focus({ focusVisible: false });
}

function convert() {
  markdown = toMarkdown(source.chat, source.url, options);
  const bytes = new Blob([markdown]).size;
  const size = bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1e3))} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
  $('summary').textContent = `${counts.messages} ${counts.messages === 1 ? 'message' : 'messages'}, ${size}`;
}

for (const box of checkboxes) {
  box.addEventListener('change', () => {
    options[box.name] = box.checked;
    localStorage.setItem('options', JSON.stringify(options));
    $('status').textContent = '';
    convert();
  });
}

$('download').addEventListener('click', () => {
  const name = `${safeFileName($('name').value.replace(/\.md$/i, ''))}.md`;
  const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  $('status').textContent = 'Download started';
});

$('name').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) $('download').click();
});

$('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(markdown);
    $('status').textContent = 'Copied to clipboard';
  } catch {
    $('status').textContent = 'Chrome blocked the copy. Use Download instead.';
  }
});

$('reload').addEventListener('click', load);

load();
