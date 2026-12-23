// Shared UI helpers used by both popup.js and studio.js.

import { PRESETS, collectCreationItems, toMarkdown } from './converter.js';
import { buildZip } from './zip.js';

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
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function buildSingleChatZip(chat, url, baseName, options) {
  const bundleOpts = { ...options, separateCreations: true };
  const bundleMd = toMarkdown(chat, url, bundleOpts);
  const items = collectCreationItems(chat, bundleOpts);
  const entries = [
    { path: `${baseName}.md`, content: bundleMd, date: chat.updated_at || chat.created_at },
    ...items.map((item) => ({ path: item.path, content: item.content, date: chat.updated_at || chat.created_at })),
  ];
  const blob = await buildZip(entries);
  return { blob, fileCount: entries.length };
}
