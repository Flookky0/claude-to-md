// Zero-dependency, XSS-safe DOM Markdown renderer for Export Studio preview.
// Builds DOM nodes exclusively via createElement/createTextNode (never innerHTML).

import { uniqueSlug } from './converter.js';

const SAFE_HREF = /^(?:https?:\/\/|mailto:|#)/i;
const INLINE_HTML_TAGS = {
  b: 'b',
  strong: 'strong',
  i: 'i',
  em: 'em',
  u: 'u',
  sub: 'sub',
  sup: 'sup',
  kbd: 'kbd',
};

/** Render Markdown into `container`, clearing prior children safely. */
export function renderMarkdown(markdown, container, options = {}) {
  const doc = options.doc ?? container.ownerDocument;
  const slugCounts = options.slugCounts ?? new Map();
  container.replaceChildren();

  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  let i = 0;

  // Render leading YAML frontmatter card only at top level.
  if (!options.nested && lines[0] === '---') {
    let end = -1;
    for (let j = 1; j < Math.min(lines.length, 40); j++) {
      if (lines[j] === '---') {
        end = j;
        break;
      }
    }
    if (end > 1) {
      const fm = renderFrontMatter(lines.slice(1, end), doc);
      if (fm) {
        container.appendChild(fm);
        i = end + 1;
      }
    }
  }

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) {
      container.appendChild(doc.createElement('hr'));
      i++;
      continue;
    }

    // Fenced code block (indent < 4; backtick fences cannot contain backticks on opening line)
    const fenceMatch = matchOpenFence(line);
    if (fenceMatch) {
      const { ticks, lang } = fenceMatch;
      const body = [];
      i++;
      while (i < lines.length) {
        const closeMatch = lines[i].match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/);
        if (closeMatch && closeMatch[1][0] === ticks[0] && closeMatch[1].length >= ticks.length) {
          i++;
          break;
        }
        body.push(lines[i]);
        i++;
      }
      container.appendChild(renderCodeBlock(body.join('\n'), lang, doc, options.onCopyCode));
      continue;
    }

    // Heading
    const headingMatch = line.match(/^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const h = doc.createElement(`h${level}`);
      const text = headingMatch[2];
      h.id = uniqueSlug(text, slugCounts);
      appendInline(h, text, doc);
      container.appendChild(h);
      i++;
      continue;
    }

    // Blockquote / Obsidian callout
    if (/^[ \t]*>/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^[ \t]*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^[ \t]*>[ ]?/, ''));
        i++;
      }
      container.appendChild(renderBlockquote(quoteLines, doc, options, slugCounts));
      continue;
    }

    // GFM Table (supports single-column tables with leading/trailing pipe as well as multi-column)
    if (isTableStart(lines, i)) {
      const header = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      container.appendChild(renderTable(header, rows, doc));
      continue;
    }

    // Unordered or ordered list
    const listMatch = matchListItem(line);
    if (listMatch) {
      const { el, nextIndex } = renderList(lines, i, listMatch.ordered, listMatch.indent, doc, options, slugCounts);
      container.appendChild(el);
      i = nextIndex;
      continue;
    }

    // Paragraph
    const paraLines = [line];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !matchOpenFence(lines[i]) &&
      !isTableStart(lines, i) &&
      !/^[ \t]*(?:>|#{1,6}[ \t]|([-*_])(?:[ \t]*\1){2,}[ \t]*$)/.test(lines[i]) &&
      !matchListItem(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    const p = doc.createElement('p');
    appendInline(p, paraLines.join('\n'), doc);
    container.appendChild(p);
  }
}

function isTableStart(lines, idx) {
  if (idx + 1 >= lines.length) return false;
  const headerLine = lines[idx];
  const sepLine = lines[idx + 1];
  return (
    headerLine.includes('|') &&
    /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/.test(sepLine) &&
    (sepLine.includes('|') || (headerLine.trim().startsWith('|') && headerLine.trim().endsWith('|')))
  );
}

function matchOpenFence(line) {
  const m = line.match(/^[ ]{0,3}(`{3,}(?!.*`)|~{3,})(.*)$/);
  if (!m) return null;
  return { ticks: m[1], lang: m[2].trim() };
}

function renderFrontMatter(yamlLines, doc) {
  const entries = [];
  for (const line of yamlLines) {
    const m = line.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/);
    if (!m) return null;
    let val = m[2].trim();
    try {
      const parsed = JSON.parse(val);
      val = Array.isArray(parsed) ? parsed.join(', ') : String(parsed);
    } catch {
      // Keep raw scalar string if not JSON-quoted.
    }
    entries.push([m[1], val]);
  }
  if (!entries.length) return null;

  const details = doc.createElement('details');
  details.className = 'md-frontmatter';
  const summary = doc.createElement('summary');
  summary.textContent = 'Metadata';
  details.appendChild(summary);

  const dl = doc.createElement('dl');
  for (const [k, v] of entries) {
    const dt = doc.createElement('dt');
    dt.textContent = k;
    const dd = doc.createElement('dd');
    if (SAFE_HREF.test(v)) {
      const a = doc.createElement('a');
      a.href = v;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = v;
      dd.appendChild(a);
    } else {
      dd.textContent = v;
    }
    dl.append(dt, dd);
  }
  details.appendChild(dl);
  return details;
}

function renderCodeBlock(code, lang, doc, onCopyCode) {
  const wrap = doc.createElement('div');
  wrap.className = 'md-code';

  const bar = doc.createElement('div');
  bar.className = 'md-code-bar';
  const label = doc.createElement('span');
  label.textContent = lang || 'text';
  bar.appendChild(label);

  const copyBtn = doc.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'md-copy-btn';
  copyBtn.textContent = 'Copy';
  copyBtn.addEventListener('click', async () => {
    try {
      if (onCopyCode) await onCopyCode(code);
      else await navigator.clipboard.writeText(code);
      copyBtn.textContent = 'Copied';
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1400);
    } catch {
      copyBtn.textContent = 'Failed';
    }
  });
  bar.appendChild(copyBtn);

  const pre = doc.createElement('pre');
  const codeEl = doc.createElement('code');
  if (lang) codeEl.className = `language-${lang}`;
  codeEl.textContent = code;
  pre.appendChild(codeEl);
  wrap.append(bar, pre);
  return wrap;
}

function renderBlockquote(quoteLines, doc, options, slugCounts) {
  const callout = quoteLines[0]?.match(/^\[!(\w+)\]([-+]?)(?:\s+(.*))?$/i);
  if (callout) {
    const details = doc.createElement('details');
    details.className = 'md-callout';
    details.open = callout[2] !== '-';
    const summary = doc.createElement('summary');
    summary.textContent = callout[3]?.trim() || callout[1];
    details.appendChild(summary);
    const body = doc.createElement('div');
    body.className = 'md-callout-body';
    renderMarkdown(quoteLines.slice(1).join('\n'), body, { ...options, doc, nested: true, slugCounts });
    details.appendChild(body);
    return details;
  }

  const bq = doc.createElement('blockquote');
  renderMarkdown(quoteLines.join('\n'), bq, { ...options, doc, nested: true, slugCounts });
  return bq;
}

function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.replace(/\\\|/g, '|').trim());
}

function renderTable(header, rows, doc) {
  const wrap = doc.createElement('div');
  wrap.className = 'md-table-wrap';
  const table = doc.createElement('table');

  const thead = doc.createElement('thead');
  const htr = doc.createElement('tr');
  for (const cell of header) {
    const th = doc.createElement('th');
    appendInline(th, cell, doc);
    htr.appendChild(th);
  }
  thead.appendChild(htr);
  table.appendChild(thead);

  if (rows.length) {
    const tbody = doc.createElement('tbody');
    for (const row of rows) {
      const tr = doc.createElement('tr');
      for (let c = 0; c < header.length; c++) {
        const td = doc.createElement('td');
        appendInline(td, row[c] ?? '', doc);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
  }
  wrap.appendChild(table);
  return wrap;
}

function matchListItem(line) {
  const m = line.match(/^([ \t]*)(?:([-*+])|(\d{1,9})[.)])[ \t]+(.*)$/);
  if (!m) return null;
  return {
    indent: m[1].replaceAll('\t', '    ').length,
    ordered: Boolean(m[3]),
    start: m[3] ? Number(m[3]) : 1,
    text: m[4],
  };
}

function measureIndentCols(line) {
  let col = 0;
  for (const ch of line) {
    if (ch === ' ') col += 1;
    else if (ch === '\t') col += 4 - (col % 4);
    else break;
  }
  return col;
}

function stripIndentColumns(line, cols) {
  let col = 0;
  let idx = 0;
  while (idx < line.length && col < cols) {
    if (line[idx] === ' ') {
      col += 1;
      idx += 1;
    } else if (line[idx] === '\t') {
      const nextCol = col + (4 - (col % 4));
      if (nextCol > cols) return ' '.repeat(nextCol - cols) + line.slice(idx + 1);
      col = nextCol;
      idx += 1;
    } else {
      break;
    }
  }
  return line.slice(idx);
}

function renderList(lines, startIndex, ordered, baseIndent, doc, options, slugCounts) {
  const list = doc.createElement(ordered ? 'ol' : 'ul');
  let i = startIndex;
  const first = matchListItem(lines[i]);
  if (ordered && first && first.start !== 1) list.start = first.start;

  while (i < lines.length) {
    // Allow blank lines between items of the same list (loose lists).
    if (!lines[i].trim()) {
      let next = i + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      const upcoming = next < lines.length ? matchListItem(lines[next]) : null;
      if (upcoming && upcoming.indent >= baseIndent && (upcoming.indent > baseIndent || upcoming.ordered === ordered)) {
        i = next;
        continue;
      }
      break;
    }

    const item = matchListItem(lines[i]);
    if (!item || item.indent < baseIndent) break;
    if (item.indent > baseIndent) {
      const prevLi = list.lastElementChild;
      if (!prevLi) break;
      const nested = renderList(lines, i, item.ordered, item.indent, doc, options, slugCounts);
      prevLi.appendChild(nested.el);
      i = nested.nextIndex;
      continue;
    }
    if (item.ordered !== ordered) break;

    const li = doc.createElement('li');
    const itemLines = [item.text];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !matchListItem(lines[i]) &&
      !matchOpenFence(lines[i]) &&
      !/^[ \t]*(?:`{3,}(?!.*`)|~{3,})/.test(lines[i]) &&
      !/^[ \t]*(?:>|#{1,6}[ \t])/.test(lines[i])
    ) {
      itemLines.push(lines[i].trimStart());
      i++;
    }
    appendInline(li, itemLines.join(' '), doc);

    // Handle fenced code block belonging to this list item.
    while (i < lines.length) {
      let peek = i;
      while (peek < lines.length && !lines[peek].trim()) peek++;
      if (peek >= lines.length) break;
      const lineIndent = measureIndentCols(lines[peek]);
      const fence = lineIndent > baseIndent ? lines[peek].trimStart().match(/^(`{3,}(?!.*`)|~{3,})(.*)$/) : null;
      if (!fence) break;
      const ticks = fence[1];
      const lang = fence[2].trim();
      const body = [];
      i = peek + 1;
      while (i < lines.length) {
        const stripped = stripIndentColumns(lines[i], lineIndent);
        const closeMatch = stripped.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
        if (closeMatch && closeMatch[1][0] === ticks[0] && closeMatch[1].length >= ticks.length) {
          i++;
          break;
        }
        body.push(stripped);
        i++;
      }
      li.appendChild(renderCodeBlock(body.join('\n'), lang, doc, options.onCopyCode));
    }

    list.appendChild(li);
  }

  return { el: list, nextIndex: i };
}

function appendInline(parent, text, doc) {
  // Ordered inline tokenizer: escapes, inline code (exact tick run), links, autolinks,
  // ***bold italic***, **bold**, __bold__, ~~strike~~, *italic*, _italic_ (non-intraword), safe inline tags.
  const pattern =
    /\\([\\`*_{}[\]()#+\-.!|<>~])|(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\2(?!`)|\[((?:\\.|[^\]\\])+)\]\(((?:[^()\s]+|\([^()\s]*\))+)(?:\s+"[^"]*")?\)|<(https?:\/\/[^\s<>]+|mailto:[^\s<>]+)>|\*\*\*((?:[^*]|\*(?!\*\*))+?)\*\*\*|\*\*((?:[^*]|\*(?!\*))+?)\*\*|(?<![\p{L}\p{N}])__((?:[^_]|_(?!_))+)__(?![\p{L}\p{N}])|~~([^~]+)~~|\*([^*]+)\*|(?<![\p{L}\p{N}])_([^_]+)_(?![\p{L}\p{N}])|<br\s*\/?>|<(b|strong|i|em|u|sub|sup|kbd)>([^<]*)<\/\13>/giu;
  let last = 0;
  let match;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) {
      appendTextWithLineBreaks(parent, text.slice(last, match.index), doc);
    }

    if (match[1]) {
      parent.appendChild(doc.createTextNode(match[1]));
    } else if (match[2]) {
      const code = doc.createElement('code');
      // Inline code keeps literal characters (do not HTML-entity decode inside code spans).
      code.textContent = match[3].trim();
      parent.appendChild(code);
    } else if (match[4] !== undefined) {
      const label = match[4];
      const href = match[5];
      if (SAFE_HREF.test(href)) {
        const a = doc.createElement('a');
        a.href = href;
        if (!href.startsWith('#')) {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        }
        appendInline(a, label, doc);
        parent.appendChild(a);
      } else {
        parent.appendChild(doc.createTextNode(decodeEntities(match[0])));
      }
    } else if (match[6]) {
      const a = doc.createElement('a');
      a.href = match[6];
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = match[6];
      parent.appendChild(a);
    } else if (match[7] !== undefined) {
      const strong = doc.createElement('strong');
      const em = doc.createElement('em');
      appendInline(em, match[7], doc);
      strong.appendChild(em);
      parent.appendChild(strong);
    } else if (match[8] !== undefined || match[9] !== undefined) {
      const strong = doc.createElement('strong');
      appendInline(strong, match[8] ?? match[9], doc);
      parent.appendChild(strong);
    } else if (match[10] !== undefined) {
      const del = doc.createElement('del');
      appendInline(del, match[10], doc);
      parent.appendChild(del);
    } else if (match[11] !== undefined || match[12] !== undefined) {
      const em = doc.createElement('em');
      appendInline(em, match[11] ?? match[12], doc);
      parent.appendChild(em);
    } else if (match[13]) {
      const tag = INLINE_HTML_TAGS[match[13].toLowerCase()];
      const el = doc.createElement(tag);
      appendInline(el, match[14], doc);
      parent.appendChild(el);
    } else {
      parent.appendChild(doc.createElement('br'));
    }

    last = pattern.lastIndex;
  }

  if (last < text.length) {
    appendTextWithLineBreaks(parent, text.slice(last), doc);
  }
}

function appendTextWithLineBreaks(parent, segment, doc) {
  const parts = segment.split('\n');
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) parent.appendChild(doc.createElement('br'));
    if (parts[i]) parent.appendChild(doc.createTextNode(decodeEntities(parts[i])));
  }
}

function decodeEntities(text) {
  return text.replace(/&(?:lt|gt|amp|quot|apos|#39|#x([0-9a-f]+)|#([0-9]+));/gi, (full, hex, dec) => {
    const low = full.toLowerCase();
    if (low === '&lt;') return '<';
    if (low === '&gt;') return '>';
    if (low === '&amp;') return '&';
    if (low === '&quot;') return '"';
    if (low === '&apos;' || low === '&#39;') return "'";
    const code = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return full;
    return String.fromCodePoint(code);
  });
}
