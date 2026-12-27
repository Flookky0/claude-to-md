// Shared UI helpers used by both popup.js and studio.js.

import {
  PRESETS,
  chatTitle,
  collectCreationItems,
  deduplicatePath,
  inline,
  safeFileName,
  toMarkdown,
} from './converter.js';
import { buildZip } from './zip.js';

const UTF8_ENCODER = new TextEncoder();

export function readSaved(key, fallback = {}) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

export function saveJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors.
  }
}

export function detectPreset(options) {
  if (!options || typeof options !== 'object') return 'custom';
  for (const [name, preset] of Object.entries(PRESETS)) {
    if (Object.keys(preset).every((k) => options[k] === preset[k])) return name;
  }
  return 'custom';
}

export function formatBytes(bytes) {
  return bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1e3))} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
}

export function triggerDownload(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.style.display = 'none';
  (document.body ?? document.documentElement)?.append(anchor);
  anchor.click();
  setTimeout(() => {
    anchor.remove();
    URL.revokeObjectURL(url);
  }, 60_000);
}

export async function buildSingleChatZip(chat, url, baseName, options) {
  const bundleOpts = { ...options, separateCreations: true };
  const bundleMd = toMarkdown(chat, url, bundleOpts);
  const items = collectCreationItems(chat, bundleOpts);
  const usedPaths = new Set();
  const entries = [
    { path: deduplicatePath(`${baseName}.md`, usedPaths), content: bundleMd, date: chat.updated_at || chat.created_at },
    ...items.map((item) => ({
      path: deduplicatePath(item.path, usedPaths),
      content: item.content,
      date: chat.updated_at || chat.created_at,
    })),
  ];
  const blob = await buildZip(entries);
  return { blob, fileCount: entries.length };
}

/** Build query parameters for launching Studio from the popup. */
export function buildStudioQuery({ mode, autoExport, handoffKey, tabId, projectId, orgId, kind, id } = {}) {
  const qs = new URLSearchParams();
  if (mode) qs.set('mode', mode);
  if (autoExport) qs.set('autoExport', autoExport);
  if (handoffKey) qs.set('handoff', handoffKey);
  if (tabId != null) qs.set('tab', String(tabId));
  if (projectId) qs.set('project', projectId);
  if (orgId && mode !== 'import') qs.set('org', orgId);
  if (mode !== 'batch' && mode !== 'import') {
    if (kind === 'share' && id) qs.set('share', id);
    else if (id) qs.set('chat', id);
  }
  return qs;
}

/** Encode each path segment for Markdown link targets so #, %, ?, [, ], (, ), and spaces never break links. */
export function encodeMarkdownHref(filePath) {
  return String(filePath || '')
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`))
    .join('/');
}

const GRAPHEME_SEGMENTER = typeof Intl?.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

function splitGraphemes(text) {
  return GRAPHEME_SEGMENTER ? Array.from(GRAPHEME_SEGMENTER.segment(text), (s) => s.segment) : Array.from(text);
}

/** Compute deduplicated Markdown and artifact paths for a batch-exported chat within filename/byte caps. */
export function planBatchChatPaths(chat, row, usedPaths, { byProject = true, datePrefix = true, extractArtifacts = false } = {}) {
  const title = chatTitle(chat);
  const dateStr = (chat.created_at || row?.created_at || '').slice(0, 10);
  // Reserve room for deduplication suffix + "-artifacts" within 80 chars and 200 UTF-8 bytes without splitting ZWJ graphemes.
  const rawStem = datePrefix && dateStr ? `${dateStr} ${title}` : title;
  const stemUnits = splitGraphemes(safeFileName(rawStem)).slice(0, 60);
  while (stemUnits.length && stemUnits.join('').length > 60) stemUnits.pop();
  while (stemUnits.length && UTF8_ENCODER.encode(stemUnits.join('')).length > 170) stemUnits.pop();
  const cappedStem = stemUnits.join('').replace(/[. ]+$/, '') || 'Claude chat';
  const folder = byProject && row?.project_name ? `${safeFileName(row.project_name, 'Project')}/` : '';
  const mdPath = deduplicatePath(`${folder}${cappedStem}.md`, usedPaths);
  const mdDir = mdPath.slice(0, mdPath.lastIndexOf('/') + 1);
  const mdStem = mdPath.slice(mdDir.length, -3);
  const chatArtifactsDir = extractArtifacts ? `${mdStem}-artifacts` : 'artifacts';
  return { title, mdPath, mdDir, chatArtifactsDir };
}

/** Build a single escaped Markdown table row for _index.md. */
export function formatBatchIndexRow({ title, mdPath, projectName, messageCount, updatedAt }) {
  const safeHref = encodeMarkdownHref(mdPath);
  const safeTitle = inline(title).replace(/\|/g, '\\|');
  const trimmedProject = String(projectName || '').trim();
  const safeProject = trimmedProject ? inline(trimmedProject).replace(/\|/g, '\\|') : '—';
  const safeUpdated = inline(String(updatedAt || '').slice(0, 10)).replace(/\|/g, '\\|');
  return `| [${safeTitle}](${safeHref}) | ${safeProject} | ${messageCount} | ${safeUpdated} |`;
}
