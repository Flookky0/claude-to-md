import {
  DEFAULTS,
  PRESETS,
  chatStats,
  chatTitle,
  countContents,
  safeFileName,
  toMarkdown,
} from './converter.js';
import {
  buildSingleChatZip,
  detectPreset,
  formatBytes,
  readSaved,
  saveJson,
  triggerDownload,
} from './ui-shared.js';

const $ = (id) => document.getElementById(id);
const checkboxes = [...document.querySelectorAll('input[type="checkbox"][name]')];
const presetSelect = $('preset');

let source = null; // { chat, url, kind, id, orgId, tabId }
let counts = null;
let markdown = '';

const options = { ...DEFAULTS, ...readSaved('options') };

// ------------------------------------------------------------ loading a chat

let attempt = 0;
let loadingTab = null;

// If the tab moves to another page while we read it, Chrome may never answer. Start over.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (tabId === loadingTab && change.status === 'loading' && change.url) load();
});

async function load() {
  const current = ++attempt;
  loadingTab = null;
  showMessage('Reading this chat…');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  // Chrome only reveals the address of tabs this extension may read: claude.ai.
  if (!tab?.url?.startsWith('https://claude.ai/')) {
    return showMessage(
      'Open a Claude chat first',
      'Click this icon on a claude.ai tab to export directly, or open Studio to browse another tab or import a JSON archive.',
      { label: 'Go to claude.ai', run: () => chrome.tabs.create({ url: 'https://claude.ai/recents' }) },
      { label: 'Open Studio', run: () => openStudio({ mode: 'batch' }) }
    );
  }

  let result;
  loadingTab = tab.id;
  try {
    const executed = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['read-chat.js'],
    });
    result = executed?.[0]?.result;
  } catch {
    result = { ok: false, code: 'page' };
  }
  if (current !== attempt) return;
  loadingTab = null;
  if (!result?.ok) return showFailure(result ?? { code: 'page' }, tab.id);

  try {
    source = { ...result, tabId: tab.id };
    counts = countContents(result.chat);
    if (!counts.messages) return showFailure({ code: 'no-chat', page: 'library' }, tab.id);
    showReady();
  } catch (error) {
    console.error(error);
    showFailure({ code: 'unexpected' }, tab.id);
  }
}

function showFailure({ code, status, page, projectId }, tabId) {
  const retry = { label: 'Try again', run: load };
  if (code === 'no-chat' && page === 'project') {
    return showMessage(
      'Claude project open',
      'Open a specific chat to quick-export it, or export chats from this project in Export Studio.',
      { label: 'Export project in Studio', run: () => openStudio({ mode: 'batch', tabId, projectId }) },
      { label: 'Import JSON', run: () => openStudio({ mode: 'import' }) }
    );
  }
  if (code === 'no-chat') {
    return showMessage(
      'No saved chat in this tab',
      'Open a chat from your history, or browse and batch-export your chats in Studio. (Incognito chats aren’t saved by Claude.)',
      { label: 'Browse & batch export', run: () => openStudio({ mode: 'batch', tabId }) },
      { label: 'Import JSON', run: () => openStudio({ mode: 'import' }) }
    );
  }
  if (code === 'http' && status === 401) {
    return showMessage('You’re signed out of Claude', 'Sign in on claude.ai, then try again.', retry);
  }
  if (code === 'http' && (status === 403 || status === 404)) {
    return showMessage(
      'Claude wouldn’t open this chat',
      'It may be deleted, or belong to another account. Check that you’re signed in to the right one.',
      retry
    );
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
    return showMessage('This chat is too large', 'Chrome can’t pass a chat over 50 MB to the popup.');
  }
  if (code === 'unexpected') {
    return showMessage(
      'Couldn’t read this chat',
      'Claude sent it in a format this extension doesn’t know. The extension probably needs an update.',
      retry
    );
  }
  return showMessage('Couldn’t read this page', 'Reload the Claude tab, then try again.', retry);
}

function showMessage(title, text = '', action = null, secondary = null) {
  $('ready').hidden = true;
  $('message').hidden = false;
  $('message-title').textContent = title;
  $('message-text').textContent = text;
  const primaryBtn = $('message-action');
  primaryBtn.hidden = !action;
  if (action) {
    primaryBtn.textContent = action.label;
    primaryBtn.onclick = action.run;
  }
  const secBtn = $('message-secondary');
  secBtn.hidden = !secondary;
  if (secondary) {
    secBtn.textContent = secondary.label;
    secBtn.onclick = secondary.run;
  }
}

// ------------------------------------------------------------- ready to save

function showReady() {
  const title = chatTitle(source.chat);
  $('title').textContent = title;
  $('name').value = safeFileName(title);
  $('replying').hidden = !source.replying;
  $('status').textContent = '';

  syncControls();
  convert();
  $('message').hidden = true;
  $('ready').hidden = false;
  $('download').focus();
}

function syncControls() {
  for (const box of checkboxes) {
    if (box.name === 'separateCreations') {
      const canExtract = counts.extractableCreations > 0 && options.creations;
      box.disabled = !canExtract;
      box.checked = Boolean(options.separateCreations) && canExtract;
      continue;
    }
    const count = counts[box.name]; // undefined for times, details, toc
    box.disabled = count === 0;
    box.checked = Boolean(options[box.name]) && count !== 0;
    const output = box.parentElement.querySelector('output');
    if (output) output.textContent = count || 'None';
  }
  presetSelect.value = detectPreset(options);
}

function useZipBundle() {
  return Boolean(options.separateCreations && options.creations && counts.extractableCreations > 0);
}

function convert() {
  markdown = toMarkdown(source.chat, source.url, { ...options, separateCreations: false });
  const stats = chatStats(source.chat, source.url, options, markdown);
  const words = stats.words >= 1000 ? `${(stats.words / 1000).toFixed(1)}k` : `${stats.words}`;
  $('summary').textContent = `${counts.messages} ${counts.messages === 1 ? 'message' : 'messages'} · ~${words} words · ${formatBytes(stats.bytes)}`;

  const zipMode = useZipBundle();
  $('ext').textContent = zipMode ? '.zip' : '.md';
  $('download').textContent = zipMode ? 'Download .zip' : 'Download';
}

for (const box of checkboxes) {
  box.addEventListener('change', () => {
    options[box.name] = box.checked;
    saveJson('options', options);
    syncControls();
    $('status').textContent = '';
    convert();
  });
}

presetSelect.addEventListener('change', () => {
  const preset = PRESETS[presetSelect.value];
  if (!preset) return;
  Object.assign(options, preset);
  saveJson('options', options);
  syncControls();
  $('status').textContent = '';
  convert();
});

$('download').addEventListener('click', async () => {
  const baseName = safeFileName($('name').value.replace(/\.(md|zip)$/i, ''));
  if (useZipBundle()) {
    $('download').disabled = true;
    $('status').textContent = 'Building archive…';
    try {
      const { blob, fileCount } = await buildSingleChatZip(source.chat, source.url, baseName, options);
      triggerDownload(blob, `${baseName}.zip`);
      $('status').textContent = `Archive ready (${fileCount} files)`;
    } catch (err) {
      console.error(err);
      $('status').textContent = 'Could not build ZIP archive.';
    } finally {
      $('download').disabled = false;
    }
    return;
  }

  triggerDownload(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }), `${baseName}.md`);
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

function openStudio(params = {}) {
  const handoffKey = `studioHandoff_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  let passedHandoff = false;
  if (source?.chat && params.mode !== 'batch' && params.mode !== 'import') {
    try {
      // Clean up any stale handoff keys older than 60s before writing.
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k?.startsWith('studioHandoff')) {
          const item = readSaved(k, null);
          if (!item?.ts || Date.now() - item.ts > 60_000) localStorage.removeItem(k);
        }
      }
      const payload = JSON.stringify({ chat: source.chat, url: source.url, ts: Date.now() });
      if (payload.length < 1_500_000) {
        localStorage.setItem(handoffKey, payload);
        passedHandoff = true;
      }
    } catch {
      // Studio falls back to fetching from tabId/chatId.
    }
  }

  const qs = new URLSearchParams();
  if (params.mode) qs.set('mode', params.mode);
  if (passedHandoff) qs.set('handoff', handoffKey);
  if (params.tabId ?? source?.tabId) qs.set('tab', String(params.tabId ?? source.tabId));
  if (params.projectId) qs.set('project', params.projectId);
  if (params.mode !== 'batch' && params.mode !== 'import' && source) {
    if (source.kind === 'share') qs.set('share', source.id);
    else if (source.id) qs.set('chat', source.id);
    if (source.orgId) qs.set('org', source.orgId);
  }

  const url = chrome.runtime.getURL(`studio.html${qs.toString() ? `?${qs}` : ''}`);
  chrome.tabs.create({ url });
}

$('open-studio').addEventListener('click', () => openStudio());
$('preview-btn').addEventListener('click', () => openStudio());
$('batch-btn').addEventListener('click', () => openStudio({ mode: 'batch' }));

load();
