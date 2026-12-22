// Turns a claude.ai conversation (the JSON its API returns) into Markdown.
// No browser or extension APIs in here, so it can be tested on its own.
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
};

export function toMarkdown(chat, url, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const messages = activeBranch(chat);
  const creations = collectCreations(messages);
  const title = chatTitle(chat);
  const out = [];
  // Someone else may have written both sides of a shared chat.
  const shared = /^https:\/\/claude\.ai\/share\//.test(url);

  if (opts.details) out.push(frontMatter(chat, title, url));
  out.push(`# ${inline(title)}`);

  let lastSender = null;
  for (const message of messages) {
    const parts = messageParts(message, creations, opts, shared);
    if (!parts.length) continue;
    if (message.sender !== lastSender) {
      if (lastSender) out.push('---');
      out.push(message.sender === 'human' ? '## You' : '## Claude');
      lastSender = message.sender;
    }
    const time = opts.times && localTime(message.created_at);
    if (time) out.push(`*${time}*`);
    out.push(...parts);
  }
  return out.join('\n\n') + '\n';
}

/** What the chat contains, so the popup can show which options matter. */
export function countContents(chat) {
  const messages = activeBranch(chat);
  const creations = collectCreations(messages);
  const counts = { messages: 0, creations: 0, attachments: 0, thinking: 0, tools: 0 };
  const everything = { creations: true, attachments: true, thinking: true, tools: true };
  const made = new Set();
  for (const message of messages) {
    if (messageParts(message, creations, everything).length) counts.messages++;
    counts.attachments += (message.attachments ?? []).filter((a) => str(a.extracted_content)).length;
    for (const block of blocksOf(message)) {
      if (block.type === 'thinking' && thinkingText(block)) counts.thinking++;
      if (block.type !== 'tool_use') continue;
      const entry = creations.get(block);
      if (entry) made.add(entry.key);
      else counts.tools++;
    }
  }
  counts.creations = made.size;
  return counts;
}

export function chatTitle(chat) {
  const name = chat.name || chat.snapshot_name;
  if (str(name).trim()) return oneLine(name);
  const first = activeBranch(chat).find((m) => m.sender === 'human');
  const text = first && oneLine(blocksOf(first).map((b) => str(b.text)).join(' '));
  if (!text) return 'Claude chat';
  return text.length > 60 ? `${text.slice(0, 60).trimEnd()}…` : text;
}

export function safeFileName(name) {
  const letters = Array.from(
    name
      .replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[. ]+/, '')
  ).slice(0, 80);
  // Linux allows 255 bytes, and Chrome adds " (1)" and ".crdownload" to the name.
  const bytes = (text) => new TextEncoder().encode(text).length;
  while (bytes(letters.join('')) > 200) letters.pop();
  const clean = letters.join('').replace(/[. ]+$/, '');
  if (!clean) return 'Claude chat';
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean) ? `_${clean}` : clean;
}

// ---------------------------------------------------------------- messages

/** Edits and retries leave old branches behind; keep only the one on screen. */
export function activeBranch(chat) {
  const all = (chat.chat_messages ?? []).filter(isObject);
  const byId = new Map(all.map((m) => [m.uuid, m]));
  const path = [];
  const seen = new Set();
  let message = byId.get(chat.current_leaf_message_uuid);
  while (message && !seen.has(message)) {
    seen.add(message);
    path.push(message);
    message = byId.get(message.parent_message_uuid);
  }
  // Shared chats have no leaf: they are already a single branch.
  return path.length ? path.reverse() : [...all].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
}

function blocksOf(message) {
  if (Array.isArray(message.content) && message.content.length) return message.content.filter(isObject);
  return str(message.text) ? [{ type: 'text', text: message.text }] : [];
}

function messageParts(message, creations, opts, shared = false) {
  const parts = attachmentParts(message, opts);
  const sources = new Map();

  for (const block of blocksOf(message)) {
    if (block.type === 'text') {
      const text = str(block.text).replaceAll(UNSUPPORTED, '').trim();
      if (text) parts.push(safeText(text, shared || message.sender !== 'human'));
      for (const c of block.citations ?? []) {
        if (isWebLink(c?.url)) sources.set(c.url, str(c.title) || c.url);
      }
    } else if (block.type === 'thinking') {
      const text = opts.thinking && thinkingText(block);
      if (text) parts.push(quote(`**Thinking**\n\n${safeText(text, true)}`));
    } else if (block.type === 'tool_use') {
      const entry = creations.get(block);
      if (entry) {
        if (opts.creations) parts.push(renderCreation(entry));
      } else if (opts.tools) {
        const input = block.input && Object.keys(block.input).length ? block.input : null;
        parts.push(`**Tool: ${inline(block.name) || 'unnamed'}**`);
        if (input) parts.push(fence(JSON.stringify(input, null, 2), 'json'));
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

// What claude.ai sends in place of blocks an older client could not show.
const UNSUPPORTED = '```\nThis block is not supported on your current device yet.\n```';

function thinkingText(block) {
  // With thinking hidden, claude.ai only stores short summaries of it.
  const summaries = (block.summaries ?? []).map((s) => str(s?.summary)).filter(Boolean);
  return (str(block.thinking) || summaries.join('\n\n')).trim();
}

function attachmentParts(message, opts) {
  const parts = [];
  const named = new Set();
  for (const a of message.attachments ?? []) {
    const name = inline(a.file_name) || 'Pasted text';
    named.add(name);
    parts.push(`**Attachment: ${name}**`);
    if (opts.attachments && str(a.extracted_content)) {
      parts.push(fence(a.extracted_content, a.file_name ? languageOf(a.file_name) : 'text'));
    }
  }
  for (const f of message.files ?? []) {
    const name = inline(f.file_name) || 'file';
    if (!named.has(name)) parts.push(`**Attachment: ${name}**`);
  }
  return parts;
}

function resultText(content) {
  if (typeof content === 'string') return content.trim() && fence(content, 'text');
  const links = [];
  const texts = [];
  for (const item of Array.isArray(content) ? content : []) {
    if (isWebLink(item?.url)) links.push(`- ${link(str(item.title) || item.url, item.url)}`);
    else if (typeof item?.text === 'string') texts.push(item.text);
    else if (str(item?.type)) texts.push(`[${item.type}]`);
  }
  const text = texts.join('\n');
  return [text.trim() && fence(text, 'text'), links.join('\n')].filter(Boolean).join('\n\n');
}

// --------------------------------------------- things Claude made in the chat

/**
 * Claude edits artifacts and files by sending small replacements. Replay those so
 * each item appears once, complete, where it was last changed.
 *
 * Returns a Map from tool_use block to { key, item, last, edit? }, where `last` marks
 * the block to print the item at, and `edit` is a change that could not be replayed.
 */
function collectCreations(messages) {
  const entries = new Map();
  entries.results = new Set();
  const items = new Map();
  const blocks = messages.flatMap(blocksOf);
  const results = new Map(
    blocks.filter((b) => b.type === 'tool_result' && b.tool_use_id).map((b) => [b.tool_use_id, b])
  );

  const save = (block, key, item) => {
    const previous = items.get(key);
    // Keep one object per item, so an earlier block points at the final version.
    const current = previous ? Object.assign(previous, item) : item;
    items.set(key, current);
    entries.set(block, { key, item: current });
    current.lastBlock = block;
  };

  for (const block of blocks) {
    if (block.type !== 'tool_use' || !block.input) continue;
    const { name, input } = block;
    const result = results.get(block.id);
    const change = readChange(name, input, result, block);
    if (!change) continue;
    if (result?.is_error) continue; // the change never happened

    if (change.content !== undefined) {
      const { key, ...item } = change;
      save(block, key, item);
    } else {
      const item = items.get(change.key);
      const at = item && change.oldText ? item.content.indexOf(change.oldText) : -1;
      if (at >= 0) {
        const content =
          item.content.slice(0, at) + change.newText + item.content.slice(at + change.oldText.length);
        save(block, change.key, { content });
      } else {
        // The original isn't in this chat (an uploaded file, say): show just the edit.
        const { key, ...edit } = change;
        entries.set(block, { key, item: item ?? edit, edit });
      }
    }
    if (result) entries.results.add(result);
  }

  for (const [block, entry] of entries) entry.last = entry.item.lastBlock === block;
  return entries;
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
    if (input.type || input.language) change.language = input.language || TYPE_LANGUAGE[input.type] || '';
    return change;
  }
  if (name === 'create_file' && typeof input.file_text === 'string') {
    return {
      key: input.path ? `file:${input.path}` : block,
      kind: 'File',
      title: baseName(input.path),
      language: languageOf(input.path),
      content: input.file_text,
    };
  }
  if (name === 'str_replace' && input.path) {
    return { key: `file:${input.path}`, kind: 'File', title: baseName(input.path), oldText: str(input.old_str), newText: str(input.new_str) };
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

function renderCreation({ item, last, edit }) {
  if (edit) {
    const lines = [
      ...edit.oldText.split('\n').map((l) => `- ${l}`),
      ...(edit.newText ? edit.newText.split('\n').map((l) => `+ ${l}`) : []),
    ];
    return `**Edit to ${inline(edit.title) || 'an artifact'}**\n\n${fence(lines.join('\n'), 'diff')}`;
  }
  const label = `${item.kind}: ${inline(item.title) || 'Untitled'}`;
  if (item.address) return last ? `**${label}** <${item.address}>` : `*${label} (linked further down)*`;
  if (!last) return `*${label} (changed later; final version further down)*`;
  return `**${label}**\n\n${fence(item.content, item.language)}`;
}

// -------------------------------------------------------------- formatting

function frontMatter(chat, title, url) {
  const fields = {
    title,
    source: url,
    model: chat.model,
    created: chat.created_at,
    updated: chat.updated_at,
    exported: new Date().toISOString(),
  };
  const lines = Object.entries(fields)
    .filter(([, value]) => value)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`); // a JSON string is valid YAML
  return ['---', ...lines, '---'].join('\n');
}

/** A code fence that is longer than any run of backticks inside it. */
function fence(text, language = '') {
  let longest = 2;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const ticks = '`'.repeat(longest + 1);
  let end = text.length;
  while (text[end - 1] === '\n') end--;
  // The language can come from the chat too; it must not break out of this line.
  const label = /^[\w+#.-]{1,30}$/.test(language) ? language : '';
  return `${ticks}${label}\n${text.slice(0, end)}\n${ticks}`;
}

/**
 * Message text, kept as written except for what could affect the rest of the file
 * or its reader. A code block left open is closed, so it can't swallow the messages
 * after it. When `inert`, text outside code also loses what would run or load by
 * itself when the file is opened: images become links and HTML tags are shown as text.
 */
function safeText(text, inert) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let open = null; // the code block we are in
  let item = 0; // how far the current list item's text is indented
  let paragraph = { loose: false };

  const out = lines.map((line) => {
    const blank = !line.trim();
    const indent = blank ? Infinity : line.match(/^[ \t]*/)[0].replaceAll('\t', '    ').length;

    // A code block also ends with the quote or list item that contains it.
    if (open && (open.quoted ? !/^[ \t]*>/.test(line) : indent < open.item)) open = null;
    if (open) {
      const close = line.match(open.quoted ? /^[ \t>]*(`{3,}|~{3,})[ \t]*$/ : /^[ \t]*(`{3,}|~{3,})[ \t]*$/)?.[1];
      if (close && (open.quoted || indent < open.item + 4) && close[0] === open.ticks[0] && close.length >= open.ticks.length) open = null;
      return line;
    }

    const start = line.match(/^((?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*[ \t]*)(`{3,}(?!.*`)|~{3,})/);
    const marker = line.match(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/);
    if (marker) item = marker[0].replaceAll('\t', '    ').length;
    else if (indent < item) item = 0;
    if (blank || marker) paragraph = { loose: false };

    // Indented by four or more, it is plain indented code rather than a code block.
    if (start && (marker || indent < item + 4)) {
      const [, prefix, ticks] = start;
      open = { ticks, item, quoted: prefix.includes('>'), prefix: prefix.replace(/[^\s>]/g, ' ') };
      paragraph = { loose: false };
      return line;
    }
    return inert ? inertLine(line, paragraph) : line;
  });

  if (open) out.push(open.prefix + open.ticks);
  return out.join('\n');
}

const RISKY = /!\[|<(?=(?:script|style|textarea|pre)\b|\/?[a-z][\w-]*(?:\s*$|\s*\/?>|\s+[a-z_:@])|\?|!(?:--|[a-z]|\[))/gi;
const HARMLESS_TAG = /^<\/?(?:br|sub|sup|kbd|b|i|u|em|strong)\s*\/?>/i;
// In order: escapes, links in angle brackets, inline code, stray backticks, then the rest.
const INLINE = new RegExp(
  /\\.|<(?:https?:\/\/|mailto:)[^\s<>]*>|(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|`+|/.source + RISKY.source,
  'gi'
);

function inertLine(line, paragraph) {
  const disarm = (found, at, whole) => {
    if (found === '![') return '[Image: ';
    // An entity rather than a backslash, which wouldn't work inside raw HTML.
    return HARMLESS_TAG.test(whole.slice(at, at + 20)) ? found : '&lt;';
  };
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
    if (found === '![' || found === '<') return disarm(found, at, line);
    if (ticks) {
      // Not certainly code if a backtick is open from a line above, or in table cells.
      const doubtful = paragraph.loose || found.includes('|');
      return doubtful ? found.replace(RISKY, disarm) : found;
    }
    if (found[0] === '`') paragraph.loose = true;
    return found;
  });
}

const quote = (text) => text.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n');
const str = (value) => (typeof value === 'string' ? value : '');
const isObject = (value) => typeof value === 'object' && value !== null;
const isWebLink = (url) => /^https?:\/\//i.test(str(url));
const oneLine = (text) => text.replace(/\s+/g, ' ').trim();
const inline = (name) => oneLine(str(name)).replace(/[\\`*<[\]]/g, '\\$&');
const baseName = (path) => String(path ?? '').split('/').pop() || 'file';
const link = (title, url) =>
  `[${inline(title)}](${url.replace(/[()\s<>]/g, (c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0'))})`;

function localTime(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '';
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

const TYPE_LANGUAGE = {
  'text/markdown': 'markdown',
  'text/html': 'html',
  'image/svg+xml': 'svg',
  'application/vnd.ant.mermaid': 'mermaid',
  'application/vnd.ant.react': 'jsx',
};

const EXTENSION_LANGUAGE = {
  bat: 'batch', cc: 'cpp', cs: 'csharp', h: 'c', hpp: 'cpp', htm: 'html', js: 'javascript', kt: 'kotlin',
  md: 'markdown', mjs: 'javascript', pdf: 'text', docx: 'text', pptx: 'text', xlsx: 'text', ps1: 'powershell',
  py: 'python', rb: 'ruby', rs: 'rust', sh: 'bash', ts: 'typescript', txt: 'text', yml: 'yaml',
};

function languageOf(path) {
  const ext = baseName(path).match(/\.([a-z0-9]{1,10})$/i)?.[1].toLowerCase();
  return ext ? EXTENSION_LANGUAGE[ext] ?? ext : '';
}
