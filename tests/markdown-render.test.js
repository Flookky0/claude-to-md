import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../markdown-render.js';
import { createMockDocument, walkDom } from './mock-dom.js';

test('renderMarkdown builds structured DOM safely and blocks javascript: URLs and script tags', () => {
  const doc = createMockDocument();
  const root = doc.createElement('div');
  const md = [
    '---',
    'title: "Test"',
    'source: "https://claude.ai/chat/123"',
    '---',
    '',
    '# Title',
    '',
    '## You',
    '',
    'Look at [bad](javascript:alert(1)) and [good](https://example.com) and **2 * 3**.',
    '',
    '> [!note]- Thinking',
    '> Thought line',
    '',
    '```js',
    'const x = "<script>";',
    '```',
    '',
    '| A | B |',
    '|---|---|',
    '| 1 | 2 |',
  ].join('\n');

  renderMarkdown(md, root, { doc });

  const tags = [];
  const hrefs = [];
  walkDom(root, (n) => {
    if (n.nodeType === 1) tags.push(n.tagName);
    if (n.href) hrefs.push(n.href);
  });

  assert.ok(!tags.includes('SCRIPT'));
  assert.ok(!tags.includes('IMG'));
  assert.ok(tags.includes('H1'));
  assert.ok(tags.includes('H2'));
  assert.ok(tags.includes('TABLE'));
  assert.ok(tags.includes('DETAILS'));
  assert.ok(tags.includes('PRE'));
  assert.ok(!hrefs.some((h) => h.startsWith('javascript:')));
  assert.ok(hrefs.includes('https://example.com'));
  assert.match(root.textContent, /const x = "<script>";/);
  assert.match(root.textContent, /2 \* 3/);
});

test('renderMarkdown handles snake_case, ***bold italic***, inline triple backticks, 1-col tables, loose lists, and nested fences', () => {
  const doc = createMockDocument();
  const root = doc.createElement('div');
  const md = [
    'Identifier chat_messages and __dunder__ and ***both*** and `` `nested` ``.',
    '',
    '```inline``` should stay a paragraph, not open a code block.',
    '',
    '    ```indented``` stays text.',
    '',
    '| Single |',
    '|--------|',
    '| Value  |',
    '',
    '- Loose item 1',
    '',
    '  ```py',
    '  print(1)',
    '  ```',
    '',
    '- Loose item 2',
    '  1. Nested ordered',
    '',
    '> ---',
    '> key: not-frontmatter',
    '> ---',
  ].join('\n');

  renderMarkdown(md, root, { doc });

  const tags = [];
  walkDom(root, (n) => { if (n.nodeType === 1) tags.push(n.tagName); });

  const emTexts = [];
  walkDom(root, (n) => { if (n.tagName === 'EM') emTexts.push(n.textContent); });
  assert.ok(!emTexts.includes('messages'), 'snake_case must not italicize');
  assert.ok(emTexts.includes('both'), '***bold italic*** renders strong+em');

  assert.ok(tags.includes('TABLE'), 'single-column table renders as <table>');
  const ul = root.children.find((c) => c.tagName === 'UL');
  assert.ok(ul, 'loose list stays a single <ul>');
  assert.equal(ul.children.length, 2);
  assert.ok(ul.children[0].children.some((c) => c.className === 'md-code'), 'code fence nests inside <li>');
  assert.ok(ul.children[1].children.some((c) => c.tagName === 'OL'), 'ordered list nests inside <li>');

  const bq = root.children.find((c) => c.tagName === 'BLOCKQUOTE');
  assert.ok(bq);
  assert.ok(!bq.children.some((c) => c.className === 'md-frontmatter'), 'blockquote cannot parse fake frontmatter');
});

test('renderMarkdown handles tight paragraph-to-table, tab-indented list fences, and escaped link brackets', () => {
  const doc = createMockDocument();
  const root = doc.createElement('div');
  const md = [
    'Table directly after text:',
    '| Col A | Col B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '- Item 1',
    '',
    '\t```js',
    '\tconsole.log(1);',
    '\t```',
    '- Item 2',
    '',
    'Citation [Paper \\[2026\\]](https://example.com/paper) and [User \\[A\\]](#user-a)',
  ].join('\n');

  renderMarkdown(md, root, { doc });

  const tags = [];
  const hrefs = [];
  const codeBlocks = [];
  walkDom(root, (n) => {
    if (n.nodeType === 1) {
      tags.push(n.tagName);
      if (n.tagName === 'A') hrefs.push([n.textContent, n.href]);
      if (n.tagName === 'CODE' && !n.parentNode) codeBlocks.push(n.textContent);
    }
  });
  assert.ok(tags.includes('TABLE'), 'tight GFM table after paragraph must render as <table>');
  const ul = root.children.find((c) => c.tagName === 'UL');
  assert.equal(ul.children.length, 2, 'tab-indented code fence must close cleanly before Item 2');
  const liCode = ul.children[0].children.find((c) => c.className === 'md-code');
  assert.ok(liCode);
  assert.match(liCode.textContent, /console\.log\(1\);/);
  assert.deepEqual(hrefs, [
    ['Paper [2026]', 'https://example.com/paper'],
    ['User [A]', '#user-a'],
  ]);
});
