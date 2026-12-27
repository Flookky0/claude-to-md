// Turns a claude.ai conversation (the JSON its API or official export returns)
// into Markdown. No browser or extension APIs in here, so it runs anywhere.
//
// Chat text is untrusted: a web page Claude read, or whoever shared the chat, may
// have shaped it. Names and titles go through inline(), text through safeText(),
// and anything verbatim through fence().

export const DEFAULTS = {
  creations: true, // artifacts, files and widgets Claude made
  attachments: true, // text of uploaded or pasted attachments
  details: true, // title, link and dates at the top of the file
  times: false,
  thinking: false,
  tools: false,
  branches: false, // include alternative edited/retried branches
  separateCreations: false, // link creations as separate files instead of inline fences
  speakerStyle: 'headings', // 'headings' | 'bold' | 'obsidian'
  headingLevel: 2, // 2 or 3 when speakerStyle === 'headings'
  humanLabel: 'You',
  assistantLabel: 'Claude',
  dividers: true, // '---' between speaker turns
  toc: false, // table of contents for multi-turn chats
  timeFormat: 'local', // 'local' | 'iso' | 'date'
  tags: '', // optional comma-separated YAML tags in frontmatter
  selectedUuids: null, // optional Array/Set of message UUIDs to include
  creationsDir: 'artifacts', // folder prefix when separateCreations is true
  untrusted: false, // force inert sanitization on all turns (e.g., imported 3rd-party JSON)
};

export const PRESETS = {
  standard: {
    creations: true,
    attachments: true,
    details: true,
    times: false,
    thinking: false,
    tools: false,
    branches: false,
    speakerStyle: 'headings',
    headingLevel: 2,
    dividers: true,
    toc: false,
    timeFormat: 'local',
    tags: '',
  },
  obsidian: {
    creations: true,
    attachments: true,
    details: true,
    times: true,
    thinking: true,
    tools: false,
    branches: false,
    speakerStyle: 'obsidian',
    headingLevel: 2,
    dividers: true,
    toc: false,
    timeFormat: 'local',
    tags: 'claude, ai-chat',
  },
  minimal: {
    creations: true,
    attachments: false,
    details: false,
    times: false,
    thinking: false,
    tools: false,
    branches: false,
    speakerStyle: 'headings',
    headingLevel: 2,
    dividers: true,
    toc: false,
    timeFormat: 'local',
    tags: '',
  },
  context: {
    creations: true,
    attachments: true,
    details: false,
    times: false,
    thinking: false,
    tools: true,
    branches: false,
    speakerStyle: 'bold',
    headingLevel: 2,
    dividers: true,
    toc: false,
    timeFormat: 'iso',
    tags: '',
  },
};

export function toMarkdown(chat, url = '', options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const branch = activeBranch(chat, opts.leafUuid);
  const selected = normalizeSelectedSet(opts.selectedUuids);
  const creations = collectCreations(branch, selected);
  const usedPaths = new Set();
  const creationFiles = opts.separateCreations && opts.creations
    ? buildCreationFileMap(creations, opts.creationsDir, usedPaths, new Set(creations.keys()))
    : null;
  const title = chatTitle(chat);
  const out = [];
  // Someone else may have written both sides of a shared chat or imported archive.
  const shared = opts.untrusted || /^https:\/\/claude\.ai\/share\//.test(str(url));

  if (opts.details) out.push(frontMatter(chat, title, url, opts));
  out.push(`# ${inline(title)}`);

  const headingCounts = new Map();
  registerHeadingSlugs(title, headingCounts);
  if (opts.toc) registerHeadingSlugs('Contents', headingCounts);

  const renderedTurns = renderMessages(branch, creations, creationFiles, opts, shared, selected, 0, headingCounts);

  if (opts.toc && renderedTurns.toc.length > 1) {
    out.push('## Contents\n\n' + renderedTurns.toc.join('\n'));
  }
  out.push(...renderedTurns.blocks);

  if (opts.branches && !selected) {
    const extras = collectAlternativeBranches(chat, opts, shared, usedPaths);
    if (extras.length) {
      out.push('---', `${'#'.repeat(headingDepth(opts))} Alternative branches`);
      for (const alt of extras) {
        const anchorNote = alt.forkPreview
          ? `Branched after message #${alt.forkNumber} (${alt.forkSender}: "${alt.forkPreview}")`
          : 'Alternative branch from start';
        out.push(`${'#'.repeat(Math.min(6, headingDepth(opts) + 1))} Branch ${alt.index}\n\n*${inline(anchorNote)}*`);
        out.push(...alt.blocks);
      }
    }
  }

  return out.join('\n\n') + '\n';
}

function normalizeSelectedSet(selectedUuids) {
  if (!selectedUuids) return null;
  return selectedUuids instanceof Set ? selectedUuids : new Set(selectedUuids);
}

function renderMessages(messages, creations, creationFiles, opts, shared, selected, skipCount = 0, headingCounts = new Map()) {
  const out = [];
  const toc = [];
  let lastSender = null;

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (selected && !selected.has(message.uuid)) continue;
    const parts = messageParts(message, creations, creationFiles, opts, shared);
    if (!parts.length) continue;
    if (i < skipCount) continue;

    if (message.sender !== lastSender) {
      if (lastSender && opts.dividers) out.push('---');
      const label = speakerHeadingText(message.sender, opts);
      out.push(formatSpeakerHeading(label, opts));
      if (opts.speakerStyle !== 'bold') {
        const slug = uniqueSlug(label, headingCounts);
        const firstLine = previewLine(message);
        const suffix = firstLine ? ` — ${inline(firstLine)}` : '';
        toc.push(`- [${inline(label)}](#${slug})${suffix}`);
      }
      lastSender = message.sender;
    }

    const time = opts.times && formatTime(message.created_at, opts.timeFormat);
    if (time) out.push(`*${time}*`);
    out.push(...parts);

    // Keep headingCounts aligned with any ATX headings inside the message body.
    for (const part of parts) countBodyHeadings(part, headingCounts);
  }

  return { blocks: out, toc };
}

function countBodyHeadings(markdownBlock, headingCounts) {
  let inFence = null;
  for (const line of str(markdownBlock).split('\n')) {
    const close = inFence && line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/)?.[1];
    if (inFence) {
      if (close && close[0] === inFence[0] && close.length >= inFence.length) inFence = null;
      continue;
    }
    const open = line.match(/^[ ]{0,3}(`{3,}(?!.*`)|~{3,})/)?.[1];
    if (open) {
      inFence = open;
      continue;
    }
    const heading = line.match(/^#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/);
    if (heading) registerHeadingSlugs(heading[1], headingCounts);
  }
}

function registerHeadingSlugs(text, counts) {
  return uniqueSlug(text, counts);
}

function headingDepth(opts) {
  return opts.headingLevel === 3 ? 3 : 2;
}

function speakerHeadingText(sender, opts) {
  if (sender === 'human') return oneLine(str(opts.humanLabel)) || 'You';
  if (sender === 'assistant' || !sender) return oneLine(str(opts.assistantLabel)) || 'Claude';
  return oneLine(str(sender));
}

function formatSpeakerHeading(label, opts) {
  const safe = inline(label);
  if (opts.speakerStyle === 'bold') return `**${safe}**`;
  return `${'#'.repeat(headingDepth(opts))} ${safe}`;
}

export function uniqueSlug(text, counts) {
  const clean = str(text)
    .replace(/\\([\\`*_{}[\]()#+\-.!|<>~])/g, '$1')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-') || 'section';
  const count = counts.get(clean) ?? 0;
  counts.set(clean, count + 1);
  return count === 0 ? clean : `${clean}-${count}`;
}

function previewLine(message) {
  const raw = blocksOf(message).map((b) => str(b.text)).join(' ');
  const line = oneLine(raw.replaceAll(UNSUPPORTED, ''));
  if (!line) return '';
  return line.length > 52 ? `${line.slice(0, 52).trimEnd()}…` : line;
}

/** What the chat contains, so the popup and Studio can show which options matter. */
export function countContents(chat, optionsOrLeaf = chat?.current_leaf_message_uuid) {
  const opts = isObject(optionsOrLeaf) ? { ...DEFAULTS, ...optionsOrLeaf } : { ...DEFAULTS, leafUuid: optionsOrLeaf };
  const messages = activeBranch(chat, opts.leafUuid);
  const selected = normalizeSelectedSet(opts.selectedUuids);
  const creations = collectCreations(messages, selected);
  const counts = {
    messages: 0,
    creations: 0,
    extractableCreations: 0,
    attachments: 0,
    thinking: 0,
    tools: 0,
    branches: 0,
  };
  const everything = { creations: true, attachments: true, thinking: true, tools: true };
  const made = new Set();
  const extractable = new Set();
  const seenToolUseIds = new Set();

  for (const message of messages) {
    if (selected && !selected.has(message.uuid)) continue;
    if (messageParts(message, creations, null, everything).length) counts.messages++;
    counts.attachments += countMessageAttachments(message);
    for (const block of blocksOf(message)) {
      if ((block.type === 'thinking' && thinkingText(block)) || block.type === 'redacted_thinking') {
        counts.thinking++;
      } else if (block.type === 'tool_use') {
        if (block.id) seenToolUseIds.add(block.id);
        const entry = creations.entries.get(block);
        if (entry) {
          made.add(entry.key);
          if (entry.last && !entry.edit && !entry.item.address) extractable.add(entry.key);
        } else {
          counts.tools++;
        }
      } else if (
        block.type === 'tool_result' &&
        !creations.results.has(block) &&
        !seenToolUseIds.has(block.tool_use_id) &&
        resultText(block.content)
      ) {
        counts.tools++;
      }
    }
  }
  counts.creations = made.size;
  counts.extractableCreations = extractable.size;
  counts.branches = listBranches(chat, opts.leafUuid, opts).filter((b) => !b.isActive).length;
  return counts;
}

/** Summary statistics (counts, words, bytes, estimated tokens). */
export function chatStats(chat, url = '', options = {}, precomputedMd = null) {
  const md = precomputedMd ?? toMarkdown(chat, url, options);
  const trimmed = md.trim();
  const words = trimmed ? trimmed.split(/\s+/).length : 0;
  const bytes = new TextEncoder().encode(md).length;
  return {
    ...countContents(chat, options),
    words,
    bytes,
    estimatedTokens: Math.round(md.length / 4),
  };
}

function countMessageAttachments(message) {
  let total = 0;
  for (const a of message.attachments ?? []) {
    if (str(a?.extracted_content)) total++;
  }
  return total;
}

export function chatTitle(chat) {
  const name = chat?.name || chat?.snapshot_name;
  if (str(name).trim()) return oneLine(name);
  const first = activeBranch(chat).find((m) => m.sender === 'human');
  const text = first && oneLine(blocksOf(first).map((b) => str(b.text)).join(' '));
  if (!text) return 'Claude chat';
  return text.length > 60 ? `${text.slice(0, 60).trimEnd()}…` : text;
}

export function safeFileName(name, fallback = 'Claude chat') {
  const letters = Array.from(
    str(name)
      .replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[. ]+/, '')
  ).slice(0, 80);
  // Linux allows 255 bytes, and Chrome adds " (1)" and ".crdownload" to the name.
  const bytes = (text) => new TextEncoder().encode(text).length;
  while (bytes(letters.join('')) > 200) letters.pop();
  const clean = letters.join('').replace(/[. ]+$/, '');
  if (!clean) return fallback;
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean) ? `_${clean}` : clean;
}

// ---------------------------------------------------------------- messages & branches

/** Edits and retries leave old branches behind; keep only the one on screen. */
export function activeBranch(chat, leafUuid = chat?.current_leaf_message_uuid) {
  const all = (chat?.chat_messages ?? []).filter(isObject);
  const byId = new Map();
  for (const m of all) {
    if (str(m.uuid)) byId.set(m.uuid, m);
  }
  const path = [];
  const seen = new Set();
  let message = str(leafUuid) ? byId.get(leafUuid) : undefined;
  while (message && !seen.has(message)) {
    seen.add(message);
    path.push(message);
    message = str(message.parent_message_uuid) ? byId.get(message.parent_message_uuid) : undefined;
  }
  if (path.length) return path.reverse();

  // If current_leaf_message_uuid is missing/invalid in a branched tree, follow the latest leaf instead of mixing branches.
  if (byId.size) {
    const hasChildren = new Set();
    for (const m of byId.values()) {
      if (str(m.parent_message_uuid) && byId.has(m.parent_message_uuid)) {
        hasChildren.add(m.parent_message_uuid);
      }
    }
    if (hasChildren.size) {
      const latestLeaf = [...byId.values()].filter((m) => !hasChildren.has(m.uuid)).at(-1);
      let cursor = latestLeaf;
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        path.push(cursor);
        cursor = str(cursor.parent_message_uuid) ? byId.get(cursor.parent_message_uuid) : undefined;
      }
      if (path.length) return path.reverse();
    }
  }

  // Linear/GDPR exports without UUID links: preserve index/array order.
  return all.map((m, idx) => [m, idx]).sort((a, b) => (a[0].index ?? a[1]) - (b[0].index ?? b[1])).map(([m]) => m);
}

/** List non-empty leaf branches in the conversation tree (active/primary branch first). */
export function listBranches(chat, primaryLeafUuid = chat?.current_leaf_message_uuid, opts = DEFAULTS) {
  const all = (chat?.chat_messages ?? []).filter(isObject);
  if (!all.length) return [];
  const byId = new Map();
  for (const m of all) {
    if (str(m.uuid)) byId.set(m.uuid, m);
  }
  if (!byId.size) {
    const fallback = activeBranch(chat);
    return [{ leafUuid: null, isActive: true, messages: fallback, forkIndex: -1, preview: '' }];
  }

  const hasChildren = new Set();
  for (const m of byId.values()) {
    if (str(m.parent_message_uuid) && byId.has(m.parent_message_uuid)) {
      hasChildren.add(m.parent_message_uuid);
    }
  }
  if (!hasChildren.size && byId.size > 1) {
    const linear = activeBranch(chat);
    return [{ leafUuid: null, isActive: true, messages: linear, forkIndex: -1, preview: previewLine(linear[0]) }];
  }
  const leaves = [...byId.values()].filter((m) => !hasChildren.has(m.uuid));

  const activeLeaf = str(primaryLeafUuid) && byId.has(primaryLeafUuid)
    ? primaryLeafUuid
    : (str(chat?.current_leaf_message_uuid) && byId.has(chat.current_leaf_message_uuid)
      ? chat.current_leaf_message_uuid
      : leaves.at(-1)?.uuid);

  const activePath = activeBranch(chat, activeLeaf);
  const activeIndexById = new Map(activePath.map((m, idx) => [m.uuid, idx]));
  const result = [{
    leafUuid: activeLeaf,
    isActive: true,
    messages: activePath,
    forkIndex: -1,
    preview: previewLine(activePath[0]),
  }];

  const renderCheckOpts = { ...DEFAULTS, ...opts };
  for (const leaf of leaves) {
    if (leaf.uuid === activeLeaf) continue;
    const messages = activeBranch(chat, leaf.uuid);
    let forkIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (activeIndexById.has(messages[i].uuid)) {
        forkIndex = i;
        break;
      }
    }
    const creations = collectCreations(messages);
    const hasContent = messages.slice(forkIndex + 1).some((m) =>
      messageParts(m, creations, null, renderCheckOpts).length > 0
    );
    if (!hasContent) continue;

    result.push({
      leafUuid: leaf.uuid,
      isActive: false,
      messages,
      forkIndex,
      preview: previewLine(messages[forkIndex + 1] ?? leaf),
    });
  }

  return result;
}

function collectAlternativeBranches(chat, opts, shared, usedPaths) {
  const branches = listBranches(chat, opts.leafUuid, opts).filter((b) => !b.isActive);
  const mainBranch = activeBranch(chat, opts.leafUuid);
  const activeNumberById = new Map(mainBranch.map((m, i) => [m.uuid, i + 1]));
  const extras = [];
  let idx = 1;

  for (const branch of branches) {
    idx++;
    const creations = collectCreations(branch.messages);
    const allowedBlocks = new Set(branch.messages.slice(branch.forkIndex + 1).flatMap(blocksOf));
    const creationFiles = opts.separateCreations && opts.creations
      ? buildCreationFileMap(creations, `${opts.creationsDir}/branch-${idx}`, usedPaths, allowedBlocks)
      : null;
    const rendered = renderMessages(
      branch.messages,
      creations,
      creationFiles,
      opts,
      shared,
      null,
      branch.forkIndex + 1
    );
    if (!rendered.blocks.length) continue;

    const forkMsg = branch.forkIndex >= 0 ? branch.messages[branch.forkIndex] : null;
    extras.push({
      index: idx,
      forkNumber: forkMsg ? (activeNumberById.get(forkMsg.uuid) ?? branch.forkIndex + 1) : 0,
      forkSender: forkMsg ? speakerHeadingText(forkMsg.sender, opts) : '',
      forkPreview: forkMsg ? previewLine(forkMsg) : '',
      blocks: rendered.blocks,
    });
  }
  return extras;
}

/** Return simplified turn summaries on the active branch for selective UI. */
export function listTurns(chat, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const branch = activeBranch(chat, opts.leafUuid);
  const creations = collectCreations(branch);
  const turns = [];
  for (let i = 0; i < branch.length; i++) {
    const m = branch[i];
    const parts = messageParts(m, creations, null, opts);
    if (!parts.length) continue;
    turns.push({
      index: i + 1,
      uuid: m.uuid,
      label: speakerHeadingText(m.sender, opts),
      preview: previewLine(m) || oneLine(parts[0].replace(/[#*`>]/g, '')).slice(0, 60) || '(attachment / tool)',
    });
  }
  return turns;
}

function blocksOf(message) {
  if (Array.isArray(message?.content) && message.content.length) return message.content.filter(isObject);
  return str(message?.text) ? [{ type: 'text', text: message.text }] : [];
}

function messageParts(message, creations, creationFiles, opts, shared = false) {
  const parts = attachmentParts(message, opts);
  const sources = new Map();

  for (const block of blocksOf(message)) {
    if (block.type === 'text') {
      const text = str(block.text).replaceAll(UNSUPPORTED, '').trim();
      if (text) parts.push(safeText(text, shared || message.sender !== 'human'));
      for (const c of block.citations ?? []) {
        if (isWebLink(c?.url)) {
          const title = str(c.title).trim() || str(c.metadata?.site_name).trim() || c.url;
          sources.set(c.url, title);
        }
      }
    } else if (block.type === 'thinking') {
      const text = opts.thinking && thinkingText(block);
      if (text) parts.push(renderThinking(safeText(text, true), opts));
    } else if (block.type === 'redacted_thinking') {
      if (opts.thinking) parts.push(renderThinking('*Thinking redacted*', opts));
    } else if (block.type === 'image') {
      const media = str(block.source?.media_type);
      parts.push(media ? `*[Image (${inline(media)})]*` : '*[Image]*');
    } else if (block.type === 'tool_use') {
      const entry = creations.entries.get(block);
      if (entry) {
        if (opts.creations) parts.push(renderCreation(entry, creationFiles));
      } else if (opts.tools) {
        parts.push(...formatToolUse(block));
      }
    } else if (block.type === 'tool_result' && opts.tools && !creations.results.has(block)) {
      const text = resultText(block.content);
      if (text) parts.push(`**${block.is_error ? 'Error from' : 'Result from'} ${inline(block.name) || 'tool'}**`, text);
    }
  }

  if (sources.size) {
    parts.push('**Sources**', [...sources].map(([url, title]) => `- ${link(title, url)}`).join('\n'));
  }
  return parts;
}

function renderThinking(body, opts) {
  if (opts.speakerStyle === 'obsidian') {
    return quote(`[!note]- Thinking\n${body}`);
  }
  return quote(`**Thinking**\n\n${body}`);
}

function formatToolUse(block) {
  const name = str(block.name);
  const input = isObject(block.input) ? block.input : null;
  if (!input || !Object.keys(input).length) return [`**Tool: ${inline(name) || 'unnamed'}**`];

  if (name === 'repl' && typeof input.code === 'string') {
    const { code, ...rest } = input;
    const out = ['**Tool: Analysis (JavaScript)**', fence(code, 'javascript')];
    if (Object.keys(rest).length) out.push(fence(JSON.stringify(rest, null, 2), 'json'));
    return out;
  }

  if ((name === 'bash_tool' || name === 'bash') && typeof input.command === 'string') {
    const { command, description, ...rest } = input;
    const header = description ? `**Tool: bash** — ${inline(description)}` : '**Tool: bash**';
    const out = [header, fence(command, 'bash')];
    if (Object.keys(rest).length) out.push(fence(JSON.stringify(rest, null, 2), 'json'));
    return out;
  }

  if (name === 'web_search' && typeof input.query === 'string' && Object.keys(input).length <= 2) {
    return [`**Tool: web_search** — ${inline(input.query)}`];
  }

  if (name === 'web_fetch' && isWebLink(input.url)) {
    return [`**Tool: web_fetch** — ${link(input.url, input.url)}`];
  }

  if ((name === 'view' || (isEditorTool(name) && input.command === 'view')) && str(input.path)) {
    const rangeNums = Array.isArray(input.view_range) ? input.view_range.map((n) => inline(String(n))) : null;
    const range = rangeNums?.length ? ` (lines ${rangeNums.join('–')})` : '';
    return [`**Tool: view** — ${inlineCode(input.path)}${range}`];
  }

  if (name === 'present_files' && Array.isArray(input.file_paths) && input.file_paths.length) {
    const list = input.file_paths.map((p) => `- ${inlineCode(p)}`).join('\n');
    return ['**Presented files**', list];
  }

  return [`**Tool: ${inline(name) || 'unnamed'}**`, fence(JSON.stringify(input, null, 2), 'json')];
}

// What claude.ai sends in place of blocks an older client could not show.
const UNSUPPORTED = '```\nThis block is not supported on your current device yet.\n```';

function thinkingText(block) {
  // With thinking hidden, claude.ai only stores short summaries of it.
  const summaries = (block.summaries ?? []).map((s) => str(s?.summary)).filter(Boolean);
  return (str(block.thinking) || summaries.join('\n\n')).trim();
}

function attachmentParts(message, opts) {
  const parts = [];
  const seenKeys = new Set();
  const seenNames = new Set();

  for (const a of message.attachments ?? []) {
    if (!isObject(a)) continue;
    const rawName = str(a.file_name);
    const name = inline(rawName) || 'Pasted text';
    const key = a.id || a.uuid || `att:${name}`;
    seenKeys.add(key);
    if (rawName) seenNames.add(name);
    parts.push(`**Attachment: ${name}**`);
    if (opts.attachments && str(a.extracted_content)) {
      parts.push(fence(a.extracted_content, rawName ? languageOf(rawName) : 'text'));
    }
  }

  for (const f of [...(message.files ?? []), ...(message.files_v2 ?? [])]) {
    if (!isObject(f)) continue;
    const rawName = str(f.file_name);
    const name = inline(rawName) || 'file';
    const key = f.file_uuid || f.uuid || `file:${name}`;
    if (seenKeys.has(key) || (rawName && seenNames.has(name))) continue;
    seenKeys.add(key);
    if (rawName) seenNames.add(name);
    const kind = f.file_kind === 'image' ? 'Image' : 'Attachment';
    parts.push(`**${kind}: ${name}**`);
  }

  for (const s of message.sync_sources ?? []) {
    if (!isObject(s)) continue;
    const rawName = str(s.config?.name || s.config?.title || s.config?.path || s.type);
    if (!rawName) continue;
    const name = inline(rawName);
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    parts.push(`**Synced source: ${name}**`);
  }

  return parts;
}

function resultText(content) {
  if (typeof content === 'string') return content.trim() && fence(content, 'text');
  const links = [];
  const texts = [];
  for (const item of Array.isArray(content) ? content : []) {
    if (isWebLink(item?.url)) links.push(`- ${link(str(item.title).trim() || item.url, item.url)}`);
    else if (typeof item?.text === 'string') texts.push(item.text);
    else if (str(item?.type)) texts.push(`[${item.type}]`);
  }
  const text = texts.join('\n');
  return [text.trim() && fence(text, 'text'), links.join('\n')].filter(Boolean).join('\n\n');
}

// --------------------------------------------- things Claude made in the chat

function isEditorTool(name) {
  return name === 'str_replace_based_edit_tool' || name === 'text_editor' || name === 'str_replace_editor';
}

/**
 * Claude edits artifacts and files by sending small replacements. Replay those so
 * each item appears once, complete, where it was last changed.
 *
 * Returns `{ entries: Map<block, Entry>, results: Set<block>, keys(): Iterable }`
 */
function collectCreations(messages, selectedUuids = null) {
  const entries = new Map();
  const resultsUsed = new Set();
  const items = new Map();

  const messageByBlock = new Map();
  const blocks = [];
  for (const msg of messages) {
    for (const block of blocksOf(msg)) {
      blocks.push(block);
      messageByBlock.set(block, msg.uuid);
    }
  }

  const results = new Map(
    blocks.filter((b) => b.type === 'tool_result' && b.tool_use_id).map((b) => [b.tool_use_id, b])
  );

  const save = (block, key, item) => {
    const previous = items.get(key);
    // Keep one object per item, so an earlier block points at the final version.
    const current = previous ? Object.assign(previous, item) : item;
    items.set(key, current);
    entries.set(block, { key, item: current });
    if (!selectedUuids || selectedUuids.has(messageByBlock.get(block))) {
      current.lastSelectedBlock = block;
      if (selectedUuids) {
        const { selectedSnapshot: _ignored, ...snap } = current;
        current.selectedSnapshot = snap;
      }
    }
    current.lastBlock = block;
  };

  for (const block of blocks) {
    if (block.type !== 'tool_use' || !isObject(block.input)) continue;
    const { name, input } = block;
    const result = results.get(block.id);
    const change = readChange(name, input, result, block);
    if (!change) continue;
    if (result?.is_error) continue; // the change never happened

    if (change.content !== undefined) {
      const { key, ...item } = change;
      save(block, key, item);
    } else if (change.insertLine !== undefined) {
      const item = items.get(change.key);
      if (item && typeof item.content === 'string') {
        const lines = item.content.split('\n');
        const at = Math.max(0, Math.min(lines.length, Number(change.insertLine) || 0));
        lines.splice(at, 0, change.newText);
        save(block, change.key, { content: lines.join('\n') });
      } else {
        const { key, ...edit } = change;
        entries.set(block, { key, item: item ?? edit, edit });
      }
    } else {
      const item = items.get(change.key);
      const patched = item && applyTextPatch(item.content, change.oldText, change.newText);
      if (typeof patched === 'string') {
        save(block, change.key, { content: patched });
      } else {
        // The original isn't in this chat (an uploaded file, say): show just the edit.
        const { key, ...edit } = change;
        entries.set(block, { key, item: item ?? edit, edit });
      }
    }
    if (result) resultsUsed.add(result);
  }

  if (selectedUuids) {
    // Restore each item to its state at the last selected turn so deselected later edits never leak back.
    for (const item of items.values()) {
      if (item.selectedSnapshot) {
        Object.assign(item, item.selectedSnapshot);
        delete item.selectedSnapshot;
      }
    }
  }

  for (const [block, entry] of entries) {
    const targetBlock = selectedUuids ? entry.item.lastSelectedBlock : entry.item.lastBlock;
    entry.last = targetBlock === block;
  }

  return {
    entries,
    results: resultsUsed,
    get: (b) => entries.get(b),
    has: (b) => entries.has(b),
    keys: () => entries.keys(),
  };
}

function applyTextPatch(content, oldText, newText) {
  if (typeof content !== 'string' || !oldText) return null;
  const at = content.indexOf(oldText);
  if (at >= 0) return content.slice(0, at) + newText + content.slice(at + oldText.length);
  // Fall back to LF-normalized matching if CRLF vs LF differs.
  const normContent = content.replace(/\r\n/g, '\n');
  const normOld = oldText.replace(/\r\n/g, '\n');
  const normAt = normContent.indexOf(normOld);
  if (normAt >= 0) {
    return normContent.slice(0, normAt) + newText.replace(/\r\n/g, '\n') + normContent.slice(normAt + normOld.length);
  }
  return null;
}

function readChange(name, input, result, block) {
  if (name === 'artifacts') {
    const key = input.id ? `artifact:${input.id}` : block;
    if (input.command === 'update') {
      return { key, kind: 'Artifact', title: input.title || input.id, oldText: str(input.old_str), newText: str(input.new_str) };
    }
    if (typeof input.content !== 'string') return null;
    const change = { key, kind: 'Artifact', content: input.content };
    // A rewrite may leave these out; then the earlier ones still apply.
    if (input.title || input.command === 'create') change.title = input.title || input.id;
    const resolvedLang = input.language || TYPE_LANGUAGE[input.type] || '';
    if (resolvedLang) change.language = resolvedLang;
    return change;
  }
  if ((name === 'create_file' || (isEditorTool(name) && input.command === 'create')) && typeof input.file_text === 'string') {
    return {
      key: input.path ? `file:${input.path}` : block,
      kind: 'File',
      title: baseName(input.path),
      rawPath: str(input.path),
      language: languageOf(input.path),
      content: input.file_text,
    };
  }
  if ((name === 'str_replace' || (isEditorTool(name) && input.command === 'str_replace')) && input.path) {
    return {
      key: `file:${input.path}`,
      kind: 'File',
      title: baseName(input.path),
      rawPath: str(input.path),
      oldText: str(input.old_str),
      newText: str(input.new_str),
    };
  }
  if (isEditorTool(name) && input.command === 'insert' && input.path && typeof input.new_str === 'string') {
    return {
      key: `file:${input.path}`,
      kind: 'File',
      title: baseName(input.path),
      rawPath: str(input.path),
      insertLine: input.insert_line ?? 0,
      oldText: '',
      newText: input.new_str,
    };
  }
  if (name === 'visualize:show_widget' && typeof input.widget_code === 'string') {
    const code = input.widget_code;
    return {
      key: input, // every widget is its own item
      kind: 'Widget',
      title: input.title || 'Untitled',
      language: /^\s*<svg/i.test(code) ? 'svg' : 'html',
      content: code,
    };
  }
  if (name === 'Artifact') {
    // Published artifacts live at their own address; the chat only has the link.
    const text = JSON.stringify([input.url, result?.content]);
    const address = text.match(/https:\/\/claude\.ai\/artifact\/[\w-]+/)?.[0];
    if (address) return { key: address, kind: 'Artifact', title: input.title || 'Published artifact', address, content: '' };
  }
  return null;
}

/** Extract all final creations for ZIP export (active branch + alternative branches if requested). */
export function collectCreationItems(chat, options = {}) {
  const opts = typeof options === 'string' ? { creationsDir: options } : { ...DEFAULTS, ...options };
  if (!opts.creations) return [];
  const dir = sanitizeRelativeDir(opts.creationsDir ?? 'artifacts');
  const selected = normalizeSelectedSet(opts.selectedUuids);
  const branch = activeBranch(chat, opts.leafUuid);
  const usedPaths = new Set();
  const items = extractCreationFilesFromMessages(branch, dir, 0, usedPaths, selected);

  if (opts.branches && !selected) {
    const extras = listBranches(chat, opts.leafUuid, opts).filter((b) => !b.isActive);
    let idx = 1;
    for (const alt of extras) {
      idx++;
      const altDir = dir ? `${dir}/branch-${idx}` : `branch-${idx}`;
      const altItems = extractCreationFilesFromMessages(
        alt.messages,
        altDir,
        alt.forkIndex + 1,
        usedPaths
      );
      items.push(...altItems);
    }
  }
  return items;
}

function extractCreationFilesFromMessages(messages, dir, minMessageIndex = 0, usedPaths = new Set(), selected = null) {
  const creations = collectCreations(messages, selected);
  const allowedBlocks = new Set(messages.slice(minMessageIndex).flatMap(blocksOf));
  const fileMap = buildCreationFileMap(creations, dir, usedPaths, allowedBlocks);
  const items = [];
  const seen = new Set();

  for (const [block, entry] of creations.entries) {
    if (!entry.last || entry.edit || entry.item.address) continue;
    if (!allowedBlocks.has(block)) continue;
    if (seen.has(entry.item)) continue;
    seen.add(entry.item);
    const relPath = fileMap.get(entry.item);
    items.push({
      key: entry.key,
      kind: entry.item.kind,
      title: str(entry.item.title) || 'Untitled',
      language: str(entry.item.language),
      content: entry.item.content,
      fileName: baseName(relPath),
      path: relPath,
    });
  }
  return items;
}

function buildCreationFileMap(creations, dir = 'artifacts', used = new Set(), allowedBlocks = null) {
  const map = new Map();
  const cleanDir = sanitizeRelativeDir(dir);

  for (const [block, entry] of creations.entries) {
    if (!entry.last || entry.edit || entry.item.address || map.has(entry.item)) continue;
    if (allowedBlocks && !allowedBlocks.has(block)) continue;
    const basePath = creationRelativePath(entry.item);
    const full = cleanDir ? `${cleanDir}/${basePath}` : basePath;
    const unique = deduplicatePath(full, used);
    map.set(entry.item, unique);
  }
  return map;
}

function sanitizeRelativeDir(dir) {
  return str(dir)
    .split(/[\\/]/)
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..')
    .map((s) => safeFileName(s, 'artifacts'))
    .join('/');
}

function creationRelativePath(item) {
  if (item.rawPath) {
    const stripped = item.rawPath
      .replace(/\\/g, '/')
      .replace(/^\/?(?:home\/claude|mnt\/user-data\/(?:outputs|uploads)|tmp|workspace)\//i, '')
      .replace(/^\/+/, '');
    const parts = stripped
      .split('/')
      .filter((s) => s && s !== '.' && s !== '..')
      .map((s) => safeFileName(s, 'file'));
    if (parts.length) return parts.join('/');
  }

  const title = str(item.title) || 'Untitled';
  const lang = str(item.language).toLowerCase();
  const ext = LANGUAGE_EXTENSION[lang] || (lang.match(/^[a-z0-9]{1,8}$/)?.[0]) || 'txt';
  const cleanBase = safeFileName(title, 'artifact');
  const existingExt = cleanBase.match(/\.([a-z0-9]{1,10})$/i)?.[1].toLowerCase();
  if (existingExt && (existingExt === ext || existingExt in EXTENSION_LANGUAGE || KNOWN_FILE_EXTS.has(existingExt))) {
    return cleanBase;
  }
  return `${cleanBase}.${ext}`;
}

export function deduplicatePath(path, usedCaseInsensitive) {
  const lower = path.toLowerCase();
  if (!usedCaseInsensitive.has(lower)) {
    usedCaseInsensitive.add(lower);
    return path;
  }
  const slash = path.lastIndexOf('/');
  const dir = slash >= 0 ? path.slice(0, slash + 1) : '';
  const file = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = file.lastIndexOf('.');
  const stem = dot > 0 ? file.slice(0, dot) : file;
  const ext = dot > 0 ? file.slice(dot) : '';

  for (let n = 2; ; n++) {
    const candidate = `${dir}${stem} (${n})${ext}`;
    const candidateLower = candidate.toLowerCase();
    if (!usedCaseInsensitive.has(candidateLower)) {
      usedCaseInsensitive.add(candidateLower);
      return candidate;
    }
  }
}

function renderCreation({ item, last, edit }, creationFiles) {
  if (edit) {
    const lines = [
      ...(edit.oldText ? edit.oldText.split('\n').map((l) => `- ${l}`) : []),
      ...(edit.newText ? edit.newText.split('\n').map((l) => `+ ${l}`) : []),
    ];
    return `**Edit to ${inline(edit.title) || 'an artifact'}**\n\n${fence(lines.join('\n'), 'diff')}`;
  }
  const label = `${item.kind}: ${inline(item.title) || 'Untitled'}`;
  if (item.address) return last ? `**${label}** <${item.address}>` : `*${label} (linked further down)*`;
  if (!last) return `*${label} (changed later; final version further down)*`;
  const filePath = creationFiles?.get(item);
  if (filePath) return `**${label}** — ${link(baseName(filePath), filePath)}`;
  return `**${label}**\n\n${fence(item.content, item.language)}`;
}

// -------------------------------------------------------------- formatting

function frontMatter(chat, title, url, opts = {}) {
  const tagsList = str(opts.tags)
    .split(',')
    .map((t) => oneLine(t))
    .filter(Boolean);

  const fields = {
    title,
    source: url || undefined,
    model: chat?.model,
    project: oneLine(str(chat?.project?.name || chat?.project_name)) || undefined,
    created: chat?.created_at,
    updated: chat?.updated_at,
    exported: new Date().toISOString(),
  };

  const lines = Object.entries(fields)
    .filter(([, value]) => value)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`); // a JSON string is valid YAML

  if (tagsList.length) {
    lines.push(`tags: [${tagsList.map((t) => JSON.stringify(t)).join(', ')}]`);
  }
  return ['---', ...lines, '---'].join('\n');
}

/** A code fence that is longer than any run of backticks inside it. */
function fence(text, language = '') {
  const normalized = str(text).replace(/\r\n?/g, '\n');
  let longest = 2;
  for (const run of normalized.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const ticks = '`'.repeat(longest + 1);
  let end = normalized.length;
  while (normalized[end - 1] === '\n') end--;
  // The language can come from the chat too; it must not break out of this line.
  const label = /^[\w+#.-]{1,30}$/.test(language) ? language : '';
  return `${ticks}${label}\n${normalized.slice(0, end)}\n${ticks}`;
}

function inlineCode(text) {
  const s = oneLine(str(text));
  let longest = 0;
  for (const run of s.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const ticks = '`'.repeat(longest + 1);
  const pad = s.startsWith('`') || s.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${s}${pad}${ticks}`;
}

function splitQuotePrefix(line) {
  let rest = line;
  let depth = 0;
  let prefix = '';
  while (true) {
    const m = rest.match(/^[ ]{0,3}>[ ]?/);
    if (!m) break;
    depth++;
    prefix += m[0];
    rest = rest.slice(m[0].length);
  }
  return { depth, prefix, rest };
}

function stripQuoteLayers(line, count) {
  let rest = line;
  for (let i = 0; i < count; i++) {
    const m = rest.match(/^[ ]{0,3}>[ ]?/);
    if (!m) return null;
    rest = rest.slice(m[0].length);
  }
  return rest;
}

/**
 * Message text, kept as written except for what could affect the rest of the file
 * or its reader. A code block left open is closed, so it can't swallow the messages
 * after it. When `inert`, text outside code also loses what would run or load by
 * itself when the file is opened: images become links, unsafe link schemes are
 * disarmed, and HTML tags are shown as text.
 */
function safeText(text, inert) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let open = null; // { ticks, item, quoteDepth, prefix }
  let item = 0;
  let lastQuoteDepth = 0;
  let paragraph = { loose: false };
  const out = [];

  for (const line of lines) {
    if (open) {
      const stripped = stripQuoteLayers(line, open.quoteDepth);
      if (stripped === null) {
        out.push(open.prefix + open.ticks);
        open = null;
      } else {
        const blank = !stripped.trim();
        const indent = blank ? Infinity : stripped.match(/^[ \t]*/)[0].replaceAll('\t', '    ').length;
        if (indent < open.item) {
          out.push(open.prefix + open.ticks);
          open = null;
        } else {
          const close = stripped.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/)?.[1];
          if (close && indent < open.item + 4 && close[0] === open.ticks[0] && close.length >= open.ticks.length) {
            open = null;
          }
          out.push(line);
          continue;
        }
      }
    }

    const q = splitQuotePrefix(line);
    if (q.depth !== lastQuoteDepth) {
      item = 0;
      lastQuoteDepth = q.depth;
    }

    const inner = q.rest;
    const blank = !inner.trim();
    const indent = blank ? Infinity : inner.match(/^[ \t]*/)[0].replaceAll('\t', '    ').length;

    const start = inner.match(/^((?:[ \t]*(?:[-*+]|\d{1,9}[.)])(?=[ \t]))*[ \t]*)(`{3,}(?!.*`)|~{3,})/);
    const marker = inner.match(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/);
    if (marker) item = marker[0].replaceAll('\t', '    ').length;
    else if (indent < item) item = 0;
    if (blank || marker) paragraph = { loose: false };

    // Indented by four or more, it is plain indented code rather than a code block.
    if (start && (marker || indent < item + 4)) {
      const [, innerPrefix, ticks] = start;
      const closePrefix = q.prefix + innerPrefix.replace(/[^\s]/g, ' ');
      open = { ticks, item, quoteDepth: q.depth, prefix: closePrefix };
      paragraph = { loose: false };
      out.push(line);
      continue;
    }
    out.push(inert ? inertLine(line, paragraph) : line);
  }

  if (open) out.push(open.prefix + open.ticks);
  return out.join('\n');
}

const RISKY = /!\[|<(?=\/?[a-z][\w-]*(?:[\s/>]|$)|\?|!(?:--|[a-z]|\[))/gi;
const UNSAFE_MD_LINK = /\]\((?=\s*<?\s*(?!https?:\/\/|mailto:|#|\/(?![\/\\])|\.)(?:[a-z][a-z0-9+.-]*:|[^)\s]*&#\d|[^)\s]*&#x[0-9a-f]|[^)\s]*&colon;))/i;
const HARMLESS_TAG = /^<\/?(?:br|sub|sup|kbd|b|i|u|em|strong)\s*\/?>/i;
// In order: escapes, safe autolinks, inline code, stray backticks, markdown link schemes, then risky sequences.
const INLINE = new RegExp(
  /\\.|<(?:https?:\/\/|mailto:)[^\s<>]*>|(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|`+|/.source +
  UNSAFE_MD_LINK.source + '|' + RISKY.source,
  'gi'
);

function inertLine(line, paragraph) {
  const disarm = (found, at, whole) => {
    if (found === '![') return '[Image: ';
    if (found === '](') return ']\\(';
    // An entity rather than a backslash, which wouldn't work inside raw HTML.
    return HARMLESS_TAG.test(whole.slice(at, at + 20)) ? found : '&lt;';
  };

  // Disarm unsafe reference-style link definitions (e.g. `[ref]: javascript:alert(1)`).
  line = line.replace(
    /^([ \t]*\[[^\]]+\]:[ \t]*)<?\s*(?!https?:\/\/|mailto:|#|\/(?![\/\\])|\.)(?:[a-z][a-z0-9+.-]*:|[^\s]*&#\d|[^\s]*&#x[0-9a-f]|[^\s]*&colon;)/i,
    '$1blocked:'
  );

  // A tag that starts a line can turn the lines after it into raw HTML, even a
  // harmless one if it stands alone.
  const lead = line.match(/^([\s>*+\d.)-]*)<(?!https?:\/\/|mailto:)[a-z/!?]/i)?.[1];
  if (lead !== undefined) {
    const tag = line.slice(lead.length).match(HARMLESS_TAG)?.[0];
    if (!tag || !line.slice(lead.length + tag.length).trim()) {
      line = `${lead}&lt;${line.slice(lead.length + 1)}`;
    }
  }
  return line.replace(INLINE, (found, ticks, at) => {
    if (found === '![' || found === '<' || found === '](') return disarm(found, at, line);
    if (ticks) {
      // Not certainly code if a backtick is open from a line above, or in table cells.
      const doubtful = paragraph.loose || found.includes('|');
      return doubtful ? found.replace(RISKY, disarm) : found;
    }
    if (found[0] === '`') paragraph.loose = true;
    return found;
  });
}

// ------------------------------------------------ official GDPR JSON import

/** Normalize a live chat JSON, single exported chat, or Claude `conversations.json` array. */
export function normalizeImportedChats(data) {
  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(data?.conversations)
      ? data.conversations
      : Array.isArray(data?.chats)
        ? data.chats
        : isObject(data) && Array.isArray(data.chat_messages)
          ? [data]
          : null;

  if (!rawList) return { ok: false, error: 'Not a recognized Claude conversation JSON file.' };

  const chats = [];
  for (const item of rawList) {
    if (!isObject(item) || !Array.isArray(item.chat_messages)) continue;
    if (!item.chat_messages.length) continue;
    chats.push({
      ...item,
      uuid: str(item.uuid) || `imported-${chats.length + 1}`,
      name: str(item.name || item.snapshot_name),
      created_at: str(item.created_at),
      updated_at: str(item.updated_at || item.created_at),
    });
  }
  return { ok: true, chats };
}

const quote = (text) => text.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n');
const str = (value) => (typeof value === 'string' ? value : '');
const isObject = (value) => typeof value === 'object' && value !== null;
const isWebLink = (url) => /^https?:\/\//i.test(str(url));
const oneLine = (text) => text.replace(/\s+/g, ' ').trim();
export const inline = (name) => oneLine(str(name)).replace(/[\\`*<[\]]/g, '\\$&');
const baseName = (path) => String(path ?? '').split('/').pop() || 'file';
const link = (title, url) =>
  `[${inline(title)}](${url.replace(/[()\s<>]/g, (c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0'))})`;

function formatTime(iso, format = 'local') {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '';
  if (format === 'iso') return d.toISOString();
  const two = (n) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  if (format === 'date') return date;
  return `${date} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

const TYPE_LANGUAGE = {
  'text/markdown': 'markdown',
  'text/html': 'html',
  'text/css': 'css',
  'text/csv': 'csv',
  'text/plain': 'text',
  'text/javascript': 'javascript',
  'application/javascript': 'javascript',
  'application/json': 'json',
  'application/xml': 'xml',
  'text/xml': 'xml',
  'image/svg+xml': 'svg',
  'application/vnd.ant.mermaid': 'mermaid',
  'application/vnd.ant.react': 'jsx',
};

const EXTENSION_LANGUAGE = {
  bat: 'batch', cc: 'cpp', cs: 'csharp', h: 'c', hpp: 'cpp', htm: 'html', js: 'javascript', kt: 'kotlin',
  md: 'markdown', mjs: 'javascript', pdf: 'text', docx: 'text', pptx: 'text', xlsx: 'text', ps1: 'powershell',
  py: 'python', rb: 'ruby', rs: 'rust', sh: 'bash', ts: 'typescript', txt: 'text', yml: 'yaml',
};

const KNOWN_FILE_EXTS = new Set([
  'html', 'css', 'svg', 'mmd', 'json', 'xml', 'csv', 'jsx', 'tsx', 'c', 'cpp', 'go', 'java', 'php', 'sql', 'toml',
]);

const LANGUAGE_EXTENSION = {
  javascript: 'js',
  typescript: 'ts',
  jsx: 'jsx',
  tsx: 'tsx',
  python: 'py',
  markdown: 'md',
  html: 'html',
  css: 'css',
  svg: 'svg',
  mermaid: 'mmd',
  json: 'json',
  yaml: 'yml',
  bash: 'sh',
  shell: 'sh',
  powershell: 'ps1',
  batch: 'bat',
  ruby: 'rb',
  rust: 'rs',
  kotlin: 'kt',
  csharp: 'cs',
  'c#': 'cs',
  cpp: 'cpp',
  'c++': 'cpp',
  'f#': 'fs',
  'objective-c': 'm',
  text: 'txt',
};

function languageOf(path) {
  const ext = baseName(path).match(/\.([a-z0-9]{1,10})$/i)?.[1].toLowerCase();
  return ext ? EXTENSION_LANGUAGE[ext] ?? ext : '';
}
