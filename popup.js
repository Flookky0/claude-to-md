import {
  DEFAULTS,
  PRESETS,
  chatStats,
  chatTitle,
  countContents,
  safeFileName,
  toMarkdown,
} from './converter.js';
import { findClaudeTab, getExt, hasClaudeHostPermission, requestClaudeHostPermission } from './claude-client.js';
import {
  buildSingleChatZip,
  buildStudioQuery,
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

// If the tab moves to another page while we read it, the browser may never answer. Start over.
getExt().tabs.onUpdated.addListener((tabId, change) => {
  if (tabId === loadingTab && (change.status === 'loading' || Boolean(change.url))) load();
});

async function load() {
  const current = ++attempt;
  loadingTab = null;
  showMessage('Reading this chat…');

  if (!(await hasClaudeHostPermission())) {
    if (current !== attempt) return;
    return showMessage(
      'Allow access to claude.ai',
      'Grant permission to read claude.ai tabs (or open Studio, which stays open during the prompt).',
      {
        label: 'Grant access',
        run: async () => {
          if (await requestClaudeHostPermission()) {
            load();
          } else {
            $('message-text').textContent = 'Access was not granted. Click "Grant access" again, or open Studio to grant access or import JSON.';
          }
        },
      },
      { label: 'Open Studio', run: () => openStudio({ mode: 'batch' }) },
      { label: 'Import JSON', run: () => openStudio({ mode: 'import' }) }
    );
  }

  const ext = getExt();
  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });

  // Browsers only reveal the address of tabs this extension may read: claude.ai.
  if (!tab?.url?.startsWith('https://claude.ai/')) {
    const claudeTab = await findClaudeTab();
    if (current !== attempt) return;
    if (claudeTab) {
      return showMessage(
        'Open a Claude chat first',
        'Click this icon on a claude.ai chat to export it, or export all conversations from your open claude.ai tab.',
        { label: 'Export all (.zip)', run: () => openStudio({ mode: 'batch', tabId: claudeTab.id, autoExport: 'all' }) },
        { label: 'Open Studio', run: () => openStudio({ mode: 'batch', tabId: claudeTab.id }) },
        { label: 'Import JSON', run: () => openStudio({ mode: 'import' }) }
      );
    }
    return showMessage(
      'Open a Claude chat first',
      'Open claude.ai to export chats, or open Studio to import a local JSON archive.',
      { label: 'Go to claude.ai', run: () => ext.tabs.create({ url: 'https://claude.ai/recents' }) },
      { label: 'Open Studio', run: () => openStudio({ mode: 'batch' }) },
      { label: 'Import JSON', run: () => openStudio({ mode: 'import' }) }
    );
  }

  let result;
  loadingTab = tab.id;
  try {
    const executed = await ext.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['read-chat.js'],
    });
    const first = executed?.[0];
    result = first?.error ? { ok: false, code: 'unexpected' } : first?.result;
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
      'Open a specific chat to quick-export it, or export this project or all chats in Export Studio.',
      { label: 'Export project', run: () => openStudio({ mode: 'batch', tabId, projectId }) },
      { label: 'Export all (.zip)', run: () => openStudio({ mode: 'batch', tabId, autoExport: 'all' }) },
      { label: 'Import JSON', run: () => openStudio({ mode: 'import' }) }
    );
  }
  if (code === 'no-chat') {
    return showMessage(
      'No saved chat in this tab',
      'Export all saved conversations in one click, browse in Studio, or open a chat from your history. (Incognito chats aren’t saved by Claude.)',
      { label: 'Export all (.zip)', run: () => openStudio({ mode: 'batch', tabId, autoExport: 'all' }) },
      { label: 'Open Studio', run: () => openStudio({ mode: 'batch', tabId }) },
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
    return showMessage('This chat is too large', 'The browser can’t pass a chat over 50 MB to the popup.');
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

function showMessage(title, text = '', action = null, secondary = null, link = null) {
  const active = document.activeElement;
  const focusWasInteractive = Boolean(
    active &&
    ($('ready').contains(active) || ($('message').contains(active) && active !== $('message')))
  );
  $('ready').hidden = true;
  $('message').hidden = false;
  $('message-title').textContent = title;
  $('message-text').textContent = text;
  const primaryBtn = $('message-action');
  primaryBtn.hidden = !action;
  primaryBtn.onclick = action ? action.run : null;
  if (action) primaryBtn.textContent = action.label;

  const secBtn = $('message-secondary');
  secBtn.hidden = !secondary;
  secBtn.onclick = secondary ? secondary.run : null;
  if (secondary) secBtn.textContent = secondary.label;

  const footer = $('message-footer');
  const linkBtn = $('message-link');
  footer.hidden = !link;
  linkBtn.onclick = link ? link.run : null;
  if (link) linkBtn.textContent = link.label;

  if (focusWasInteractive) (action ? primaryBtn : $('message')).focus();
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
    $('status').textContent = 'The browser blocked the copy. Use Download instead.';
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

  const qs = buildStudioQuery({
    mode: params.mode,
    autoExport: params.autoExport,
    handoffKey: passedHandoff ? handoffKey : null,
    tabId: params.tabId ?? source?.tabId,
    projectId: params.projectId,
    orgId: source?.orgId,
    kind: source?.kind,
    id: source?.id,
  });

  const ext = getExt();
  const url = ext.runtime.getURL(`studio.html${qs.toString() ? `?${qs}` : ''}`);
  ext.tabs.create({ url });
}

$('open-studio').addEventListener('click', () => openStudio());
$('preview-btn').addEventListener('click', () => openStudio());
$('batch-btn').addEventListener('click', () => openStudio({ mode: 'batch' }));
$('export-all').addEventListener('click', () => openStudio({ mode: 'batch', autoExport: 'all' }));

load();
