import {
  DEFAULTS,
  PRESETS,
  chatStats,
  chatTitle,
  collectCreationItems,
  countContents,
  deduplicatePath,
  listBranches,
  listTurns,
  normalizeImportedChats,
  safeFileName,
  toMarkdown,
} from './converter.js';
import {
  fetchConversation,
  fetchWorkspaceCatalog,
  findClaudeTab,
  getExt,
  hasClaudeHostPermission,
  requestClaudeHostPermission,
} from './claude-client.js';
import { renderMarkdown } from './markdown-render.js';
import {
  buildSingleChatZip,
  detectPreset,
  formatBatchIndexRow,
  formatBytes,
  planBatchChatPaths,
  readSaved,
  saveJson,
  triggerDownload,
} from './ui-shared.js';
import { buildZip } from './zip.js';

const $ = (id) => document.getElementById(id);

const qs = new URLSearchParams(location.search);
let requestedProjectFilter = qs.get('project');
const options = { ...DEFAULTS, ...readSaved('options') };

const rawTabParam = qs.get('tab');
const parsedTabParam = rawTabParam && rawTabParam.trim() ? Number(rawTabParam) : NaN;
let claudeTabId = Number.isInteger(parsedTabParam) && parsedTabParam >= 0 ? parsedTabParam : null;
let currentSource = null; // { chat, url, orgId, untrusted }
let activeLeafUuid = null;
let currentMarkdown = '';
let selectedTurnUuids = null; // null = all turns selected
let activeSubtab = 'preview';
let dirtySubtabs = new Set(['preview', 'raw', 'artifacts']);

// Batch / library state
let catalogSource = 'none'; // 'live' | 'local' | 'none'
let orgs = [];
let activeOrgId = qs.get('org') || null;
let projects = [];
let libraryChats = [];
const MAX_CACHED_CHATS = 40;
const chatCache = new Map(); // LRU-ordered map: uuid -> { chat, url }
const selectedBatchIds = new Set();
let batchCancelFlag = false;
let isBatchExporting = false;
let isLoadingCatalog = false;
let catalogTruncated = false;
let hostPermissionGranted = true;
let pendingRequestedChat = null;
let pendingAutoExportAll = false;
let loadingRequestedChatPromise = null;
let failedExports = [];
let inspectSeq = 0;
let catalogLoadPromise = null;
let catalogLoadSeq = 0;

function cacheGet(uuid) {
  if (!chatCache.has(uuid)) return null;
  const entry = chatCache.get(uuid);
  chatCache.delete(uuid);
  chatCache.set(uuid, entry);
  return entry;
}

function cacheSet(uuid, entry) {
  if (chatCache.has(uuid)) chatCache.delete(uuid);
  chatCache.set(uuid, entry);
  if (chatCache.size > MAX_CACHED_CHATS) {
    const oldest = chatCache.keys().next().value;
    chatCache.delete(oldest);
  }
}

function debounce(fn, delayMs = 140) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delayMs);
  };
}

// ------------------------------------------------------------------ tablists

function initTablist(buttons, onActivate) {
  buttons.forEach((btn, idx) => {
    btn.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const next = (idx + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next].focus();
      onActivate(buttons[next]);
    });
  });
}

function setView(view, { autoLoad = true } = {}) {
  const isInspector = view === 'inspector';
  $('view-inspector').hidden = !isInspector;
  $('view-batch').hidden = isInspector;
  $('tab-inspector').setAttribute('aria-selected', String(isInspector));
  $('tab-inspector').tabIndex = isInspector ? 0 : -1;
  $('tab-batch').setAttribute('aria-selected', String(!isInspector));
  $('tab-batch').tabIndex = isInspector ? -1 : 0;
  if (!isInspector) {
    syncBatchModeControls();
    if (autoLoad && catalogSource === 'none' && !catalogLoadPromise) loadLiveCatalog();
  }
}

const topTabs = [$('tab-inspector'), $('tab-batch')];
for (const btn of topTabs) btn.addEventListener('click', () => setView(btn.dataset.view));
initTablist(topTabs, (btn) => setView(btn.dataset.view));
$('empty-browse').addEventListener('click', () => setView('batch'));
$('empty-export-all').addEventListener('click', () => exportAllConversations());
$('empty-import').addEventListener('click', () => $('import-input').click());

function setSubtab(name) {
  activeSubtab = name;
  for (const btn of document.querySelectorAll('.subtab')) {
    const active = btn.dataset.subtab === name;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
    btn.tabIndex = active ? 0 : -1;
  }
  $('pane-preview').hidden = name !== 'preview';
  $('pane-raw').hidden = name !== 'raw';
  $('pane-artifacts').hidden = name !== 'artifacts';
  flushActiveSubtab();
}

const subtabs = [...document.querySelectorAll('.subtab')];
for (const btn of subtabs) btn.addEventListener('click', () => setSubtab(btn.dataset.subtab));
initTablist(subtabs, (btn) => setSubtab(btn.dataset.subtab));

// ------------------------------------------------------------ connection bar

async function ensureClaudeTab() {
  const permitted = await hasClaudeHostPermission();
  hostPermissionGranted = permitted;
  if (!permitted) {
    claudeTabId = null;
    if (catalogSource !== 'local') {
      updateConnPill('warn', 'claude.ai access needed');
      $('connect-btn').textContent = 'Grant access';
      $('connect-btn').hidden = false;
    }
    return null;
  }
  $('connect-btn').textContent = 'Connect claude.ai';
  const tab = await findClaudeTab(claudeTabId);
  if (tab) {
    claudeTabId = tab.id;
    updateConnPill('ok', catalogSource === 'local' ? `Local JSON · claude.ai ready` : 'Connected to claude.ai');
    $('connect-btn').hidden = true;
    return tab;
  }
  claudeTabId = null;
  if (catalogSource !== 'local') {
    updateConnPill('warn', 'No claude.ai tab open');
    $('connect-btn').hidden = false;
  }
  return null;
}

function updateConnPill(kind, text) {
  const pill = $('conn-pill');
  pill.className = `pill ${kind}`;
  pill.textContent = text;
}

async function resumePendingLiveAction() {
  if (pendingAutoExportAll) {
    await exportAllConversations();
    return;
  }
  if (pendingRequestedChat && !$('view-inspector').hidden) {
    await tryLoadRequestedChat(pendingRequestedChat.chatId, pendingRequestedChat.shareId);
    return;
  }
  const tab = await ensureClaudeTab();
  if (tab && !$('view-batch').hidden) await loadLiveCatalog();
}

$('connect-btn').addEventListener('click', async () => {
  // Call requestClaudeHostPermission synchronously before any await to preserve Firefox's user gesture.
  if (!hostPermissionGranted) {
    const granted = await requestClaudeHostPermission();
    hostPermissionGranted = granted;
    if (!granted) {
      updateConnPill('warn', 'claude.ai access denied');
      if (!$('view-batch').hidden) {
        $('batch-message').hidden = false;
        $('batch-message').textContent = 'Access to claude.ai was not granted. Click "Grant access" above to retry, or import a local JSON file.';
      }
      return;
    }
    await resumePendingLiveAction();
    return;
  }
  const tab = await ensureClaudeTab();
  if (tab) await resumePendingLiveAction();
  else getExt().tabs.create({ url: 'https://claude.ai/recents' });
});

const permApi = getExt()?.permissions;
permApi?.onAdded?.addListener(async () => {
  if (!(await hasClaudeHostPermission())) return;
  hostPermissionGranted = true;
  await resumePendingLiveAction();
});
permApi?.onRemoved?.addListener(async () => {
  hostPermissionGranted = await hasClaudeHostPermission();
  await ensureClaudeTab();
});

// --------------------------------------------------------- inspector controls

const optCheckboxes = [...document.querySelectorAll('[data-opt]')];
const optSelects = [...document.querySelectorAll('[data-opt-select]')];
const optTexts = [...document.querySelectorAll('[data-opt-text]')];

function syncInspectorControls(counts = null) {
  const resolvedCounts = counts ?? (currentSource
    ? countContents(currentSource.chat, { ...options, leafUuid: activeLeafUuid, selectedUuids: selectedTurnUuids })
    : null);

  $('opt-preset').value = detectPreset(options);

  for (const box of optCheckboxes) {
    const key = box.dataset.opt;
    if (key === 'separateCreations') {
      const canExtract = resolvedCounts ? resolvedCounts.extractableCreations > 0 && options.creations : true;
      box.disabled = !canExtract;
      box.checked = Boolean(options.separateCreations) && canExtract;
      continue;
    }
    const count = resolvedCounts?.[key];
    box.disabled = count === 0;
    box.checked = Boolean(options[key]) && count !== 0;
    const outEl = $(`cnt-${key}`);
    if (outEl && resolvedCounts) outEl.textContent = count || 'None';
  }

  for (const sel of optSelects) {
    sel.value = String(options[sel.dataset.optSelect]);
  }
  for (const inp of optTexts) {
    if (document.activeElement !== inp) {
      inp.value = String(options[inp.dataset.optText] ?? '');
    }
  }

  const canZip = Boolean(options.creations && (resolvedCounts?.extractableCreations ?? 0) > 0);
  const zipMode = Boolean(options.separateCreations && canZip);
  $('doc-ext').textContent = zipMode ? '.zip' : '.md';
  $('btn-download-zip').hidden = !canZip;
}

const TURN_AFFECTING_OPTS = new Set(['creations', 'attachments', 'thinking', 'tools']);

for (const box of optCheckboxes) {
  box.addEventListener('change', () => {
    const key = box.dataset.opt;
    options[key] = box.checked;
    saveJson('options', options);
    if (key === 'creations') syncBatchModeControls();
    if (TURN_AFFECTING_OPTS.has(key)) populateTurnList();
    renderInspectorOutput();
  });
}

for (const sel of optSelects) {
  sel.addEventListener('change', () => {
    const key = sel.dataset.optSelect;
    options[key] = key === 'headingLevel' ? Number(sel.value) : sel.value;
    saveJson('options', options);
    renderInspectorOutput();
  });
}

let pendingTurnRefresh = false;

const onTextOptionInput = debounce((inp) => {
  options[inp.dataset.optText] = inp.value;
  saveJson('options', options);
  if (pendingTurnRefresh) {
    pendingTurnRefresh = false;
    populateTurnList();
  }
  renderInspectorOutput();
}, 140);

for (const inp of optTexts) {
  inp.addEventListener('input', () => {
    options[inp.dataset.optText] = inp.value;
    if (inp.dataset.optText === 'humanLabel' || inp.dataset.optText === 'assistantLabel') {
      pendingTurnRefresh = true;
    }
    onTextOptionInput(inp);
  });
}

$('opt-preset').addEventListener('change', () => {
  const preset = PRESETS[$('opt-preset').value];
  if (!preset) return;
  Object.assign(options, preset);
  saveJson('options', options);
  syncBatchModeControls();
  populateTurnList();
  renderInspectorOutput();
});

window.addEventListener('storage', (e) => {
  if (e.key !== 'options') return;
  Object.assign(options, DEFAULTS, readSaved('options'));
  syncBatchModeControls();
  if (currentSource) {
    populateTurnList();
    renderInspectorOutput();
  } else {
    syncInspectorControls();
  }
});

// ------------------------------------------------------------ chat loading

function showInspectorEmpty(title, desc, retryFn = null, retryLabel = 'Try again') {
  $('inspector-shell').hidden = true;
  $('inspector-empty').hidden = false;
  $('empty-title').textContent = title;
  $('empty-desc').textContent = desc;
  const retryBtn = $('empty-retry');
  retryBtn.hidden = !retryFn;
  retryBtn.textContent = retryLabel;
  retryBtn.onclick = retryFn;
  $('empty-browse').className = retryFn ? 'secondary' : 'primary';
}

function loadChatIntoInspector(chat, url, orgId = null, untrusted = false) {
  pendingRequestedChat = null;
  currentSource = { chat, url, orgId, untrusted };
  activeLeafUuid = chat.current_leaf_message_uuid ?? null;
  selectedTurnUuids = null;

  const title = chatTitle(chat);
  $('doc-title').textContent = title;
  $('doc-filename').value = safeFileName(title);
  $('inspector-empty').hidden = true;
  $('inspector-shell').hidden = false;

  populateBranchSelector();
  populateTurnList();
  renderInspectorOutput();
  setView('inspector');
}

function populateBranchSelector() {
  const branches = listBranches(currentSource.chat, activeLeafUuid, options);
  const section = $('branch-section');
  const select = $('branch-select');
  select.replaceChildren();

  if (branches.length <= 1) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  branches.forEach((b, i) => {
    const opt = document.createElement('option');
    opt.value = b.leafUuid || '';
    const label = b.isActive ? 'Primary branch' : `Branch ${i + 1}`;
    const snippet = b.preview ? ` — ${b.preview.slice(0, 32)}` : '';
    opt.textContent = `${label} (${b.messages.length} msgs)${snippet}`;
    select.appendChild(opt);
  });
  select.value = activeLeafUuid || branches[0].leafUuid || '';
}

$('branch-select').addEventListener('change', () => {
  activeLeafUuid = $('branch-select').value || null;
  selectedTurnUuids = null;
  populateTurnList();
  renderInspectorOutput();
});

function populateTurnList() {
  if (!currentSource) return;
  const turns = listTurns(currentSource.chat, { ...options, leafUuid: activeLeafUuid });
  const visibleSet = new Set(turns.map((t) => t.uuid));

  if (selectedTurnUuids) {
    // Keep checked status for previously existing turns; default newly revealed turns to selected.
    for (const uuid of [...selectedTurnUuids]) {
      if (!visibleSet.has(uuid)) selectedTurnUuids.delete(uuid);
    }
  }

  const container = $('turn-list');
  container.replaceChildren();

  for (const turn of turns) {
    const label = document.createElement('label');
    label.className = 'turn-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !selectedTurnUuids || selectedTurnUuids.has(turn.uuid);
    cb.addEventListener('change', () => {
      if (!selectedTurnUuids) selectedTurnUuids = new Set(turns.map((t) => t.uuid));
      if (cb.checked) selectedTurnUuids.add(turn.uuid);
      else selectedTurnUuids.delete(turn.uuid);
      if (selectedTurnUuids.size === turns.length) selectedTurnUuids = null;
      updateTurnCount(turns.length);
      renderInspectorOutput();
    });

    const meta = document.createElement('div');
    meta.className = 'turn-meta';
    const sender = document.createElement('div');
    sender.className = 'turn-sender';
    sender.textContent = `#${turn.index} ${turn.label}`;
    const snippet = document.createElement('div');
    snippet.className = 'turn-snippet';
    snippet.textContent = turn.preview;
    meta.append(sender, snippet);

    label.append(cb, meta);
    container.appendChild(label);
  }
  updateTurnCount(turns.length);
}

function updateTurnCount(total) {
  const active = selectedTurnUuids ? selectedTurnUuids.size : total;
  $('turns-selected-count').textContent = `${active}/${total}`;
}

$('turns-all').addEventListener('click', () => {
  selectedTurnUuids = null;
  populateTurnList();
  renderInspectorOutput();
});

$('turns-none').addEventListener('click', () => {
  selectedTurnUuids = new Set();
  populateTurnList();
  renderInspectorOutput();
});

function renderInspectorOutput() {
  if (!currentSource) return;

  const renderOpts = {
    ...options,
    leafUuid: activeLeafUuid,
    separateCreations: false,
    selectedUuids: selectedTurnUuids,
    untrusted: currentSource.untrusted,
  };

  currentMarkdown = toMarkdown(currentSource.chat, currentSource.url, renderOpts);
  const stats = chatStats(currentSource.chat, currentSource.url, renderOpts, currentMarkdown);
  syncInspectorControls(stats);

  const words = stats.words.toLocaleString();
  const tokens = stats.estimatedTokens >= 1000 ? `${(stats.estimatedTokens / 1000).toFixed(1)}k` : `${stats.estimatedTokens}`;
  $('doc-stats').textContent = `${stats.messages} messages · ${words} words · ~${tokens} tokens · ${formatBytes(stats.bytes)}`;
  $('artifacts-tab-count').textContent = String(stats.extractableCreations);

  dirtySubtabs = new Set(['preview', 'raw', 'artifacts']);
  flushActiveSubtab();
}

function flushActiveSubtab() {
  if (!currentSource || !dirtySubtabs.has(activeSubtab)) return;
  dirtySubtabs.delete(activeSubtab);

  if (activeSubtab === 'preview') {
    renderMarkdown(currentMarkdown, $('pane-preview'));
  } else if (activeSubtab === 'raw') {
    $('raw-output').textContent = currentMarkdown;
  } else if (activeSubtab === 'artifacts') {
    renderArtifactsTab();
  }
}

function renderArtifactsTab() {
  const items = collectCreationItems(currentSource.chat, {
    ...options,
    leafUuid: activeLeafUuid,
    selectedUuids: selectedTurnUuids,
  });
  $('artifacts-tab-count').textContent = String(items.length);
  $('btn-zip-artifacts').hidden = items.length === 0;

  const grid = $('artifacts-grid');
  grid.replaceChildren();

  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = options.creations
      ? 'No extractable artifacts, files, or widgets in the selected messages.'
      : 'Enable "Artifacts & files" in the sidebar to extract artifacts.';
    grid.appendChild(empty);
    return;
  }

  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'artifact-card';

    const head = document.createElement('div');
    head.className = 'artifact-head';
    const info = document.createElement('div');
    info.style.minWidth = '0';
    const title = document.createElement('div');
    title.className = 'artifact-title';
    title.textContent = item.title;
    const sub = document.createElement('div');
    sub.className = 'artifact-sub';
    const lines = item.content.split('\n').length;
    sub.textContent = `${item.kind} · ${item.path} · ${lines} lines`;
    info.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'artifact-actions';
    const copyBtn = document.createElement('button');
    copyBtn.className = 'secondary small';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(item.content);
        copyBtn.textContent = 'Copied';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
      } catch {
        copyBtn.textContent = 'Failed';
      }
    });

    const dlBtn = document.createElement('button');
    dlBtn.className = 'secondary small';
    dlBtn.textContent = 'Save';
    dlBtn.addEventListener('click', () => {
      triggerDownload(new Blob([item.content], { type: 'text/plain;charset=utf-8' }), item.fileName);
    });
    actions.append(copyBtn, dlBtn);
    head.append(info, actions);

    const pre = document.createElement('pre');
    pre.className = 'artifact-preview';
    pre.textContent = item.content.slice(0, 2000) + (item.content.length > 2000 ? '\n…' : '');
    card.append(head, pre);
    grid.appendChild(card);
  }
}

$('btn-copy-md').addEventListener('click', async () => {
  if (!currentSource) return;
  try {
    await navigator.clipboard.writeText(currentMarkdown);
    setStatus('Copied Markdown to clipboard');
  } catch {
    setStatus('Clipboard write blocked by browser');
  }
});

$('btn-download-md').addEventListener('click', () => {
  if (!currentSource) return;
  const baseName = safeFileName($('doc-filename').value.replace(/\.(md|zip)$/i, ''));
  triggerDownload(new Blob([currentMarkdown], { type: 'text/markdown;charset=utf-8' }), `${baseName}.md`);
  setStatus(`Saved ${baseName}.md`);
});

$('doc-filename').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing) return;
  if (options.separateCreations && !$('btn-download-zip').hidden) $('btn-download-zip').click();
  else $('btn-download-md').click();
});

$('btn-download-zip').addEventListener('click', async () => {
  if (!currentSource) return;
  const btn = $('btn-download-zip');
  const baseName = safeFileName($('doc-filename').value.replace(/\.(md|zip)$/i, ''));
  const bundleOpts = {
    ...options,
    leafUuid: activeLeafUuid,
    selectedUuids: selectedTurnUuids,
    untrusted: currentSource.untrusted,
  };
  btn.disabled = true;
  setStatus('Building archive…');
  try {
    const { blob, fileCount } = await buildSingleChatZip(currentSource.chat, currentSource.url, baseName, bundleOpts);
    triggerDownload(blob, `${baseName}.zip`);
    setStatus(`Saved ${baseName}.zip (${fileCount} files)`);
  } catch (err) {
    console.error(err);
    setStatus('Could not build ZIP archive.');
  } finally {
    btn.disabled = false;
  }
});

$('btn-zip-artifacts').addEventListener('click', async () => {
  if (!currentSource) return;
  const btn = $('btn-zip-artifacts');
  const baseName = safeFileName($('doc-filename').value.replace(/\.(md|zip)$/i, ''));
  const items = collectCreationItems(currentSource.chat, {
    ...options,
    leafUuid: activeLeafUuid,
    selectedUuids: selectedTurnUuids,
  });
  btn.disabled = true;
  setStatus('Building artifacts archive…');
  try {
    const blob = await buildZip(
      items.map((item) => ({ path: item.path, content: item.content, date: currentSource.chat.updated_at }))
    );
    triggerDownload(blob, `${baseName}-artifacts.zip`);
    setStatus(`Saved ${items.length} artifacts in ZIP`);
  } catch (err) {
    console.error(err);
    setStatus('Could not build ZIP archive.');
  } finally {
    btn.disabled = false;
  }
});

function setStatus(text) {
  $('inspector-status').textContent = text;
}

// ------------------------------------------------------------ batch & library

function resetBatchProgress() {
  failedExports = [];
  $('batch-progress').hidden = true;
  $('retry-failed').hidden = true;
}

function updateBatchWarning() {
  const banner = $('batch-warning');
  if (catalogSource !== 'live') {
    banner.hidden = true;
    banner.textContent = '';
    banner.className = 'batch-warning';
    return;
  }
  const activeOrgName = orgs.find((o) => o.uuid === activeOrgId)?.name || 'Personal';
  const parts = [];
  if (orgs.length > 1) {
    parts.push(`Workspace: ${activeOrgName} (${orgs.length} workspaces available — switch above to export another).`);
  }
  if (catalogTruncated) {
    parts.push(`Loaded ${libraryChats.length} chats — pagination stopped early, so older conversations may be missing.`);
  }
  if (!parts.length) {
    banner.hidden = true;
    banner.textContent = '';
    banner.className = 'batch-warning';
    return;
  }
  banner.className = catalogTruncated ? 'batch-warning warn' : 'batch-warning';
  banner.textContent = parts.join(' ');
  banner.hidden = false;
}

async function loadLiveCatalog(requestedOrgId = activeOrgId) {
  if (isBatchExporting) return false;
  const seq = ++catalogLoadSeq;
  const task = (async () => {
    isLoadingCatalog = true;
    catalogSource = 'none';
    catalogTruncated = false;
    libraryChats = [];
    projects = [];
    resetBatchProgress();
    updateBatchWarning();
    updateSelectionSummary();
    $('batch-message').hidden = false;
    $('batch-message').textContent = 'Loading Claude conversations…';
    $('batch-list').replaceChildren();

    const tab = await ensureClaudeTab();
    if (seq !== catalogLoadSeq) return false;
    if (!tab) {
      $('batch-message').textContent = (await hasClaudeHostPermission())
        ? 'Open claude.ai in any tab to browse your live chats, or import a local Claude conversations.json file.'
        : 'Click "Grant access" above to allow reading claude.ai tabs, or import a local Claude conversations.json file.';
      return false;
    }

    const res = await fetchWorkspaceCatalog(tab.id, requestedOrgId);
    if (seq !== catalogLoadSeq) return false;
    if (!res?.ok) {
      $('batch-message').textContent = res?.status === 401
        ? 'You are signed out of claude.ai. Sign in there, then click Refresh.'
        : `Could not load library (${res?.code || 'error'}${res?.status ? ` ${res.status}` : ''}).`;
      return false;
    }

    catalogSource = 'live';
    catalogTruncated = Boolean(res.truncated);
    orgs = res.orgs;
    activeOrgId = res.activeOrg;
    projects = res.projects;
    const projectMap = new Map(projects.map((p) => [p.uuid, p.name]));

    libraryChats = res.conversations.map((c) => ({
      uuid: c.uuid,
      name: c.name || 'Untitled chat',
      created_at: c.created_at || '',
      updated_at: c.updated_at || c.created_at || '',
      project_uuid: c.project_uuid || c.project?.uuid || '',
      project_name: c.project?.name || projectMap.get(c.project_uuid) || '',
      is_starred: Boolean(c.is_starred),
      model: c.model || '',
      orgId: activeOrgId,
    }));

    populateCatalogFilters();
    updateBatchWarning();
    renderBatchList();
    return true;
  })();

  catalogLoadPromise = task;
  try {
    return await task;
  } finally {
    if (seq === catalogLoadSeq) isLoadingCatalog = false;
    if (catalogLoadPromise === task) catalogLoadPromise = null;
    updateSelectionSummary();
  }
}

function populateCatalogFilters() {
  const orgSelect = $('batch-org');
  orgSelect.replaceChildren();
  if (orgs.length > 1) {
    orgSelect.hidden = false;
    for (const o of orgs) {
      const opt = document.createElement('option');
      opt.value = o.uuid;
      opt.textContent = o.name;
      orgSelect.appendChild(opt);
    }
    orgSelect.value = activeOrgId || orgs[0].uuid;
  } else {
    orgSelect.hidden = true;
  }

  const projSelect = $('batch-project');
  const prevProj = projSelect.value;
  projSelect.replaceChildren();
  const addOpt = (value, label) => {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    projSelect.appendChild(o);
  };
  addOpt('all', 'All projects');
  addOpt('none', 'No project');

  const seenProj = new Map();
  for (const p of projects) seenProj.set(p.uuid, p.name);
  for (const c of libraryChats) {
    if (c.project_uuid && !seenProj.has(c.project_uuid)) {
      seenProj.set(c.project_uuid, c.project_name || 'Project');
    }
  }
  for (const [uuid, name] of seenProj) addOpt(uuid, name);

  if (requestedProjectFilter && seenProj.has(requestedProjectFilter)) {
    projSelect.value = requestedProjectFilter;
    for (const c of libraryChats) {
      if (c.project_uuid === requestedProjectFilter) selectedBatchIds.add(c.uuid);
    }
    requestedProjectFilter = null;
  } else if ([...projSelect.options].some((o) => o.value === prevProj)) {
    projSelect.value = prevProj;
  }
}

$('batch-org').addEventListener('change', () => {
  if (isBatchExporting || isLoadingCatalog) return;
  selectedBatchIds.clear();
  loadLiveCatalog($('batch-org').value);
});

$('batch-refresh').addEventListener('click', async () => {
  if (isBatchExporting || isLoadingCatalog) return;
  if (catalogSource === 'local') {
    if (!(await hasClaudeHostPermission())) {
      await ensureClaudeTab();
      updateConnPill('ok', `Local JSON (${libraryChats.length})`);
      $('batch-message').hidden = false;
      $('batch-message').textContent = 'claude.ai access not granted — keeping loaded local JSON chats.';
      return;
    }
    const tab = await findClaudeTab(claudeTabId);
    if (!tab) {
      updateConnPill('ok', `Local JSON (${libraryChats.length})`);
      $('batch-message').hidden = false;
      $('batch-message').textContent = 'No open claude.ai tab found — keeping loaded local JSON chats.';
      return;
    }
  }
  selectedBatchIds.clear();
  loadLiveCatalog($('batch-org').value || activeOrgId);
});

function filteredBatchChats() {
  const query = $('batch-search').value.trim().toLowerCase();
  const proj = $('batch-project').value;
  const days = $('batch-date').value === 'all' ? 0 : Number($('batch-date').value);
  const cutoff = days ? Date.now() - days * 86_400_000 : 0;
  const starredOnly = $('batch-starred').checked;
  const sortMode = $('batch-sort').value;

  const filtered = libraryChats.filter((c) => {
    if (query && !c.name.toLowerCase().includes(query) && !c.uuid.toLowerCase().includes(query)) return false;
    if (proj === 'none' && c.project_uuid) return false;
    if (proj !== 'all' && proj !== 'none' && c.project_uuid !== proj) return false;
    if (starredOnly && !c.is_starred) return false;
    if (cutoff) {
      const t = Date.parse(c.updated_at || c.created_at);
      if (Number.isNaN(t) || t < cutoff) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    if (sortMode === 'title') return a.name.localeCompare(b.name);
    if (sortMode === 'oldest') return (a.created_at || '').localeCompare(b.created_at || '');
    if (sortMode === 'created') return (b.created_at || '').localeCompare(a.created_at || '');
    return (b.updated_at || '').localeCompare(a.updated_at || '');
  });

  return filtered;
}

function renderBatchList() {
  const list = $('batch-list');
  list.replaceChildren();
  const rows = filteredBatchChats();

  if (!rows.length) {
    $('batch-message').hidden = false;
    $('batch-message').textContent = libraryChats.length
      ? 'No conversations match your current filters.'
      : 'No conversations found.';
  } else {
    $('batch-message').hidden = true;
  }

  const frag = document.createDocumentFragment();
  for (const row of rows) {
    const el = document.createElement('div');
    el.className = 'batch-row';

    const title = row.name || 'Untitled chat';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.dataset.uuid = row.uuid;
    cb.checked = selectedBatchIds.has(row.uuid);
    cb.setAttribute('aria-label', `Select ${title}`);
    cb.addEventListener('change', () => {
      if (cb.checked) selectedBatchIds.add(row.uuid);
      else selectedBatchIds.delete(row.uuid);
      updateSelectionSummary();
    });

    const titleBtn = document.createElement('button');
    titleBtn.type = 'button';
    titleBtn.className = 'batch-title-btn';
    titleBtn.dir = 'auto';
    titleBtn.textContent = title;
    titleBtn.disabled = isBatchExporting;
    titleBtn.addEventListener('click', () => inspectLibraryChat(row));

    const projEl = document.createElement('span');
    projEl.className = 'tag-pill';
    if (row.project_name && row.is_starred) projEl.textContent = `★ ${row.project_name}`;
    else projEl.textContent = row.project_name || (row.is_starred ? 'Starred' : 'Chat');
    if (!row.project_name && !row.is_starred) projEl.style.visibility = 'hidden';
    else projEl.title = projEl.textContent;

    const dateEl = document.createElement('span');
    dateEl.className = 'muted';
    dateEl.textContent = (row.updated_at || row.created_at || '').slice(0, 10);

    const inspectBtn = document.createElement('button');
    inspectBtn.type = 'button';
    inspectBtn.className = 'secondary small';
    inspectBtn.textContent = 'Inspect';
    inspectBtn.disabled = isBatchExporting;
    inspectBtn.addEventListener('click', () => inspectLibraryChat(row));

    el.append(cb, titleBtn, projEl, dateEl, inspectBtn);
    frag.appendChild(el);
  }
  list.appendChild(frag);
  updateSelectionSummary();
}

function syncBatchCheckboxes() {
  for (const cb of $('batch-list').querySelectorAll('input[type="checkbox"][data-uuid]')) {
    cb.checked = selectedBatchIds.has(cb.dataset.uuid);
  }
}

function updateSelectionSummary() {
  const count = selectedBatchIds.size;
  const total = libraryChats.length;
  const busy = isBatchExporting || isLoadingCatalog;
  $('sel-summary').textContent = `${count} selected`;
  $('batch-export').disabled = busy || count === 0;
  $('batch-export-all').disabled = busy || total === 0;
  $('batch-export-all').textContent = total ? `Export all (${total})` : 'Export all';
  $('batch-refresh').disabled = busy;
  $('batch-org').disabled = busy;
  $('import-btn').disabled = isBatchExporting;
  $('empty-export-all').disabled = isBatchExporting;
  $('retry-failed').disabled = isBatchExporting;
  for (const btn of $('batch-list').querySelectorAll('.batch-row button')) {
    btn.disabled = isBatchExporting;
  }
}

$('batch-search').addEventListener('input', debounce(renderBatchList, 140));
for (const id of ['batch-project', 'batch-date', 'batch-sort', 'batch-starred']) {
  $(id).addEventListener('change', renderBatchList);
}

function syncBatchModeControls() {
  const isZip = $('batch-mode').value === 'zip';
  const creationsOn = Boolean(options.creations);
  $('batch-folders').disabled = !isZip;
  $('batch-date-prefix').disabled = !isZip;
  $('batch-index').disabled = !isZip;
  $('batch-artifacts').disabled = !isZip || !creationsOn;
  $('batch-artifacts').title = creationsOn
    ? ''
    : 'Enable "Artifacts & files" in Inspector or Popup options to extract artifacts';
}
$('batch-mode').addEventListener('change', syncBatchModeControls);
syncBatchModeControls();

$('sel-all').addEventListener('click', () => {
  for (const row of filteredBatchChats()) selectedBatchIds.add(row.uuid);
  syncBatchCheckboxes();
  updateSelectionSummary();
});

$('sel-none').addEventListener('click', () => {
  selectedBatchIds.clear();
  syncBatchCheckboxes();
  updateSelectionSummary();
});

$('sel-invert').addEventListener('click', () => {
  for (const row of filteredBatchChats()) {
    if (selectedBatchIds.has(row.uuid)) selectedBatchIds.delete(row.uuid);
    else selectedBatchIds.add(row.uuid);
  }
  syncBatchCheckboxes();
  updateSelectionSummary();
});

async function resolveFullChat(row, cacheResult = true) {
  const cached = cacheGet(row.uuid);
  if (cached) return cached;
  if (row._fullChat) {
    return { chat: row._fullChat, url: row._url || '', untrusted: true };
  }
  const tab = await ensureClaudeTab();
  if (!tab) {
    const err = new Error(
      hostPermissionGranted
        ? 'No claude.ai tab open'
        : 'claude.ai access needed — click "Grant access" above'
    );
    err.code = 'tab-unavailable';
    err.fatal = true;
    throw err;
  }
  const res = await fetchConversation(tab.id, { orgId: row.orgId || activeOrgId, chatId: row.uuid });
  if (!res?.ok) {
    const err = new Error(`${res?.code || 'error'}${res?.status ? ` ${res.status}` : ''}`);
    err.code = res?.code;
    err.status = res?.status;
    err.retryAfter = res?.retryAfter ?? 0;
    err.fatal = res?.status === 401 || res?.code === 'tab-unavailable';
    throw err;
  }
  const chat = row.project_name && !res.chat.project
    ? { ...res.chat, project: { name: row.project_name } }
    : res.chat;
  const entry = { chat, url: res.url, untrusted: false };
  if (cacheResult) cacheSet(row.uuid, entry);
  return entry;
}

async function inspectLibraryChat(row) {
  if (isBatchExporting) return;
  const seq = ++inspectSeq;
  $('batch-message').hidden = false;
  $('batch-message').textContent = `Opening "${row.name}"…`;
  try {
    const { chat, url, untrusted } = await resolveFullChat(row, true);
    if (seq !== inspectSeq || isBatchExporting) return;
    $('batch-message').hidden = true;
    loadChatIntoInspector(chat, url, row.orgId, untrusted);
  } catch (err) {
    if (seq !== inspectSeq) return;
    $('batch-message').hidden = false;
    $('batch-message').textContent = `Could not open "${row.name}": ${err.message}`;
  }
}

$('batch-export').addEventListener('click', () => runBatchExport());
$('batch-export-all').addEventListener('click', () => exportAllConversations());
$('retry-failed').addEventListener('click', () => runBatchExport(failedExports));
$('batch-cancel').addEventListener('click', () => {
  batchCancelFlag = true;
  $('batch-cancel').disabled = true;
  $('batch-cancel').textContent = 'Cancelling…';
  $('progress-text').textContent = 'Cancelling after current request…';
});

async function exportAllConversations() {
  if (isBatchExporting) return;
  setView('batch');
  let awaitedLoad = false;
  while (catalogSource === 'none' && catalogLoadPromise) {
    awaitedLoad = true;
    await catalogLoadPromise;
  }
  if (catalogSource === 'none') {
    if (awaitedLoad) return;
    const loaded = await loadLiveCatalog();
    if (!loaded) return;
  }
  pendingAutoExportAll = false;
  if (!libraryChats.length) {
    $('batch-message').hidden = false;
    $('batch-message').textContent = 'No conversations found to export.';
    return;
  }
  await runBatchExport(libraryChats);
}

async function runBatchExport(overrideRows = null) {
  const targets = [...(overrideRows ?? libraryChats.filter((c) => selectedBatchIds.has(c.uuid)))];
  if (!targets.length || isBatchExporting) return;

  isBatchExporting = true;
  batchCancelFlag = false;
  failedExports = [];
  const failureNotes = [];
  let consecutiveRateLimits = 0;

  const focusWasOnExport = document.activeElement === $('batch-export') || document.activeElement === $('batch-export-all');
  $('batch-progress').hidden = false;
  $('retry-failed').hidden = true;
  $('batch-cancel').hidden = false;
  $('batch-cancel').disabled = false;
  $('batch-cancel').textContent = 'Cancel';
  $('progress-bar').max = targets.length;
  $('progress-bar').value = 0;
  updateSelectionSummary();
  if (focusWasOnExport) $('batch-cancel').focus();

  const isZip = $('batch-mode').value === 'zip';
  const byProject = $('batch-folders').value === 'project';
  const datePrefix = $('batch-date-prefix').checked;
  const includeIndex = $('batch-index').checked;
  const extractArtifacts = $('batch-artifacts').checked && options.creations;
  const stamp = new Date().toISOString().slice(0, 10);
  const activeOrgName = catalogSource === 'live' && orgs.length > 1
    ? orgs.find((o) => o.uuid === activeOrgId)?.name
    : '';
  const orgSuffix = activeOrgName ? ` from ${activeOrgName}` : '';

  const entries = [];
  const usedPaths = new Set();
  const indexRows = [];
  const mergedSections = [];
  let exportedCount = 0;

  try {
    for (let i = 0; i < targets.length; i++) {
      if (batchCancelFlag) break;
      const row = targets[i];
      const wasCached = Boolean(cacheGet(row.uuid) || row._fullChat);
      $('progress-text').textContent = `Exporting ${i + 1} / ${targets.length}${orgSuffix}: ${row.name}`;
      $('progress-bar').value = i;

      let cooldownMs = 150;
      try {
        // Do not cache every batch chat into RAM when exporting large libraries.
        const { chat, url, untrusted } = await resolveFullChat(row, false);
        if (batchCancelFlag) break;

        consecutiveRateLimits = 0;
        const chatOpts = { ...options, untrusted };
        exportedCount++;

        if (!isZip) {
          const md = toMarkdown(chat, url, { ...chatOpts, details: false, separateCreations: false });
          const meta = options.details && (url || chat.model || chat.created_at)
            ? `*${[chat.model, (chat.created_at || '').slice(0, 10), url].filter(Boolean).join(' · ')}*\n\n`
            : '';
          mergedSections.push(meta + md);
        } else {
          const { title, mdPath, mdDir, chatArtifactsDir } = planBatchChatPaths(chat, row, usedPaths, {
            byProject,
            datePrefix,
            extractArtifacts,
          });

          const md = toMarkdown(chat, url, {
            ...chatOpts,
            separateCreations: extractArtifacts,
            creationsDir: chatArtifactsDir,
          });

          entries.push({ path: mdPath, content: md, date: chat.updated_at || chat.created_at });

          if (extractArtifacts) {
            const items = collectCreationItems(chat, { ...chatOpts, creationsDir: chatArtifactsDir });
            for (const item of items) {
              const artifactPath = deduplicatePath(`${mdDir}${item.path}`, usedPaths);
              entries.push({ path: artifactPath, content: item.content, date: chat.updated_at || chat.created_at });
            }
          }

          const counts = countContents(chat, chatOpts);
          indexRows.push(formatBatchIndexRow({
            title,
            mdPath,
            projectName: row.project_name,
            messageCount: counts.messages,
            updatedAt: chat.updated_at || chat.created_at || row.updated_at || row.created_at,
          }));
        }
      } catch (err) {
        failedExports.push(row);
        failureNotes.push(`${row.name}: ${err.message}`);
        if (err.fatal) {
          failedExports.push(...targets.slice(i + 1));
          break;
        }
        if (err.status === 429) {
          consecutiveRateLimits++;
          cooldownMs = err.retryAfter > 0
            ? Math.min(err.retryAfter * 1000, 15_000)
            : Math.min(15_000, 1500 * consecutiveRateLimits);
        }
      }

      if (!wasCached && i + 1 < targets.length && !batchCancelFlag) {
        await new Promise((r) => setTimeout(r, cooldownMs));
      }
    }
    $('progress-bar').value = targets.length;

    if (!exportedCount) {
      $('progress-text').textContent = batchCancelFlag
        ? 'Export cancelled.'
        : `No chats could be exported.${failureNotes.length ? ` (${failureNotes[0]})` : ''}`;
      $('retry-failed').hidden = failedExports.length === 0;
      return;
    }

    $('progress-text').textContent = `Packaging ${exportedCount} ${exportedCount === 1 ? 'chat' : 'chats'}…`;

    if (!isZip) {
      const merged = [
        `# Claude Chat Export (${exportedCount} conversations)`,
        `*Exported on ${new Date().toISOString()}*`,
        ...mergedSections,
      ].join('\n\n---\n\n');
      triggerDownload(new Blob([merged], { type: 'text/markdown;charset=utf-8' }), `claude-chats-${stamp}.md`);
    } else {
      if (includeIndex) {
        const indexMd = [
          '# Claude Chat Archive',
          `Exported ${exportedCount} conversations on ${stamp}.`,
          '',
          '| Chat | Project | Messages | Updated |',
          '|---|---|---:|---|',
          ...indexRows,
          '',
        ].join('\n');
        entries.unshift({ path: deduplicatePath('_index.md', usedPaths), content: indexMd });
      }
      const zipBlob = await buildZip(entries);
      triggerDownload(zipBlob, `claude-chats-${stamp}.zip`);
    }

    const unit = exportedCount === 1 ? 'chat' : 'chats';
    const truncNote = catalogTruncated ? ' — catalog was truncated' : '';
    const failMsg = failedExports.length ? ` (${failedExports.length} failed: ${failureNotes.slice(0, 2).join('; ')})` : '';
    $('progress-text').textContent = batchCancelFlag
      ? `Cancelled after exporting ${exportedCount} ${unit}${orgSuffix}${truncNote}${failMsg}.`
      : `Done! Exported ${exportedCount} ${unit}${orgSuffix}${truncNote}${failMsg}.`;
    $('retry-failed').hidden = failedExports.length === 0;
  } catch (err) {
    console.error(err);
    $('progress-text').textContent = `Could not package export: ${err?.message || 'unexpected error'}.`;
  } finally {
    isBatchExporting = false;
    $('batch-cancel').disabled = false;
    $('batch-cancel').textContent = 'Cancel';
    $('batch-cancel').hidden = true;
    updateSelectionSummary();
  }
}

// ------------------------------------------------ local JSON / drag-and-drop

$('import-btn').addEventListener('click', () => {
  if (!isBatchExporting) $('import-input').click();
});
$('import-input').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (file) await importJsonFile(file);
});

async function importJsonFile(file) {
  if (isBatchExporting) return;
  if (file.size > 150e6) {
    setView('batch', { autoLoad: false });
    $('batch-message').hidden = false;
    $('batch-message').textContent = 'File is over 150 MB; split or export a smaller archive.';
    return;
  }

  try {
    const parsed = JSON.parse(await file.text());
    const res = normalizeImportedChats(parsed);
    if (!res.ok || !res.chats.length) {
      setView('batch', { autoLoad: false });
      $('batch-message').hidden = false;
      $('batch-message').textContent = res.error || 'No conversations found in that JSON file.';
      return;
    }

    catalogLoadSeq++;
    isLoadingCatalog = false;
    pendingAutoExportAll = false;
    pendingRequestedChat = null;
    catalogSource = 'local';
    catalogTruncated = false;
    orgs = [];
    projects = [];
    selectedBatchIds.clear();
    chatCache.clear();
    resetBatchProgress();
    updateBatchWarning();
    $('connect-btn').hidden = true;
    updateConnPill('ok', `Local JSON (${res.chats.length})`);

    libraryChats = res.chats.map((c) => ({
      uuid: c.uuid,
      name: chatTitle(c),
      created_at: c.created_at || '',
      updated_at: c.updated_at || c.created_at || '',
      project_uuid: c.project_uuid || '',
      project_name: c.project?.name || '',
      is_starred: Boolean(c.is_starred),
      model: c.model || '',
      _fullChat: c,
      _url: '',
    }));
    populateCatalogFilters();
    renderBatchList();

    if (res.chats.length === 1) {
      loadChatIntoInspector(res.chats[0], '', null, true);
      return;
    }
    setView('batch', { autoLoad: false });
  } catch {
    setView('batch', { autoLoad: false });
    $('batch-message').hidden = false;
    $('batch-message').textContent = 'Could not parse JSON file.';
  }
}

window.addEventListener('dragenter', (e) => {
  if (isBatchExporting || !e.dataTransfer?.types?.includes('Files')) return;
  $('drop-overlay').hidden = false;
});
window.addEventListener('dragleave', (e) => {
  if (e.relatedTarget === null) $('drop-overlay').hidden = true;
});
window.addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  $('drop-overlay').hidden = true;
  if (isBatchExporting) return;
  const file = e.dataTransfer?.files?.[0];
  if (file) await importJsonFile(file);
});

// ------------------------------------------------------------------ startup

async function init() {
  const mode = qs.get('mode');
  const autoExport = qs.get('autoExport');
  const chatId = qs.get('chat');
  const shareId = qs.get('share');
  const handoffKey = qs.get('handoff');

  if (autoExport) {
    const cleanQs = new URLSearchParams(location.search);
    cleanQs.delete('autoExport');
    const cleanUrl = `${location.pathname}${cleanQs.toString() ? `?${cleanQs}` : ''}`;
    try { history.replaceState(null, '', cleanUrl); } catch {}
  }

  if (mode === 'import') {
    setView('batch', { autoLoad: false });
    await ensureClaudeTab();
    $('batch-message').hidden = false;
    $('batch-message').textContent = 'Choose or drag & drop a Claude conversations.json file to export offline.';
    return;
  }

  if (mode === 'batch' || autoExport === 'all') {
    if (autoExport === 'all') {
      pendingAutoExportAll = true;
      await exportAllConversations();
    } else {
      setView('batch');
    }
    return;
  }

  if (handoffKey) {
    try {
      const raw = localStorage.getItem(handoffKey);
      localStorage.removeItem(handoffKey);
      if (raw) {
        const handoff = JSON.parse(raw);
        if (handoff?.chat && Date.now() - (handoff.ts ?? 0) < 60_000) {
          loadChatIntoInspector(handoff.chat, handoff.url, qs.get('org'), false);
          ensureClaudeTab();
          return;
        }
      }
    } catch {
      // Fall through to live fetch.
    }
  }

  if (chatId || shareId) {
    await tryLoadRequestedChat(chatId, shareId);
    return;
  }

  await ensureClaudeTab();
  showInspectorEmpty(
    'No chat loaded yet',
    'Open a chat on claude.ai and click the extension icon, pick any chat from Batch & Library, or drop a Claude JSON export file anywhere on this page.'
  );
}

async function tryLoadRequestedChat(chatId, shareId) {
  if (loadingRequestedChatPromise) return loadingRequestedChatPromise;
  const task = (async () => {
    pendingRequestedChat = { chatId, shareId };
    showInspectorEmpty('Loading chat…', 'Fetching conversation from claude.ai…');
    const tab = await ensureClaudeTab();
    if (!tab) {
      if (!hostPermissionGranted) {
        showInspectorEmpty(
          'Allow access to claude.ai',
          'Grant permission to read claude.ai tabs so Studio can fetch this chat, or import a local JSON archive.',
          async () => {
            if (await requestClaudeHostPermission()) {
              hostPermissionGranted = true;
              await tryLoadRequestedChat(chatId, shareId);
            }
          },
          'Grant access'
        );
        return;
      }
      showInspectorEmpty(
        'Could not connect to claude.ai',
        'Make sure a claude.ai tab is open and signed in, then try again or browse your library.',
        () => tryLoadRequestedChat(chatId, shareId)
      );
      return;
    }
    const res = await fetchConversation(tab.id, { orgId: activeOrgId, chatId, shareId });
    if (res?.ok) {
      loadChatIntoInspector(res.chat, res.url, res.orgId, false);
      return;
    }
    const detail = res?.status ? `claude.ai responded with HTTP ${res.status}` : (res?.code || 'connection error');
    showInspectorEmpty(
      'Couldn’t load that chat',
      `Studio could not open the requested chat (${detail}). Check that you are signed in to the right Claude account, or browse your library.`,
      () => tryLoadRequestedChat(chatId, shareId)
    );
  })();
  loadingRequestedChatPromise = task;
  try {
    return await task;
  } finally {
    if (loadingRequestedChatPromise === task) loadingRequestedChatPromise = null;
  }
}

init();
