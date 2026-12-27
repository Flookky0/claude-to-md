import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULTS,
  PRESETS,
  activeBranch,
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
} from '../converter.js';
import { renderMarkdown } from '../markdown-render.js';
import { createMockDocument, walkDom } from './mock-dom.js';

function makeSampleChat() {
  return {
    uuid: '11111111-1111-4111-8111-111111111111',
    name: 'Compiler Help',
    model: 'claude-sonnet-4-6',
    project: { uuid: '22222222-2222-4222-8222-222222222222', name: 'Systems' },
    created_at: '2026-06-01T10:00:00.000Z',
    updated_at: '2026-06-01T10:15:00.000Z',
    current_leaf_message_uuid: 'm4',
    chat_messages: [
      {
        uuid: 'm1',
        parent_message_uuid: '00000000-0000-4000-8000-000000000000',
        index: 0,
        sender: 'human',
        created_at: '2026-06-01T10:00:00.000Z',
        attachments: [{ file_name: 'notes.txt', extracted_content: 'alpha\nbeta' }],
        files_v2: [{ file_name: 'diagram.png', file_kind: 'image', file_uuid: 'img-1' }],
        content: [{ type: 'text', text: 'Build a lexer in JS.' }],
      },
      {
        uuid: 'm2-old',
        parent_message_uuid: 'm1',
        index: 1,
        sender: 'assistant',
        created_at: '2026-06-01T10:01:00.000Z',
        content: [{ type: 'text', text: 'Old rejected answer.' }],
      },
      {
        uuid: 'm2',
        parent_message_uuid: 'm1',
        index: 2,
        sender: 'assistant',
        created_at: '2026-06-01T10:02:00.000Z',
        content: [
          { type: 'thinking', thinking: 'Plan the lexer tokens carefully.' },
          { type: 'text', text: 'Here is the lexer.', citations: [{ url: 'https://example.com/lex', title: 'Lexer Docs' }] },
          {
            type: 'tool_use',
            id: 't1',
            name: 'artifacts',
            input: {
              id: 'lex-art',
              command: 'create',
              title: 'Lexer',
              language: 'javascript',
              content: 'export function lex() {\n  return [];\n}\n',
            },
          },
          { type: 'tool_result', tool_use_id: 't1', content: 'OK' },
        ],
      },
      {
        uuid: 'm3',
        parent_message_uuid: 'm2',
        index: 3,
        sender: 'human',
        created_at: '2026-06-01T10:05:00.000Z',
        content: [{ type: 'text', text: 'Add error handling and run repl.' }],
      },
      {
        uuid: 'm4',
        parent_message_uuid: 'm3',
        index: 4,
        sender: 'assistant',
        created_at: '2026-06-01T10:06:00.000Z',
        content: [
          {
            type: 'tool_use',
            id: 't2',
            name: 'artifacts',
            input: {
              id: 'lex-art',
              command: 'update',
              old_str: 'return [];',
              new_str: 'return ["tok"];',
            },
          },
          { type: 'tool_result', tool_use_id: 't2', content: 'Updated' },
          {
            type: 'tool_use',
            id: 't3',
            name: 'repl',
            input: { code: 'console.log(lex());' },
          },
          { type: 'tool_result', tool_use_id: 't3', name: 'repl', content: '["tok"]' },
          { type: 'text', text: 'Done!' },
        ],
      },
    ],
  };
}

test('standard export replays artifact updates and omits inactive branches by default', () => {
  const chat = makeSampleChat();
  const md = toMarkdown(chat, 'https://claude.ai/chat/11111111-1111-4111-8111-111111111111');

  assert.match(md, /^---\n/);
  assert.match(md, /project: "Systems"/);
  assert.match(md, /\*\*Attachment: notes\.txt\*\*/);
  assert.match(md, /\*\*Image: diagram\.png\*\*/);
  assert.match(md, /\*\*Artifact: Lexer\*\*\n\n```javascript\nexport function lex\(\) \{\n  return \["tok"\];\n\}\n```/);
  assert.match(md, /\*Artifact: Lexer \(changed later; final version further down\)\*/);
  assert.match(md, /- \[Lexer Docs\]\(https:\/\/example\.com\/lex\)/);
  assert.doesNotMatch(md, /Old rejected answer/);
  assert.doesNotMatch(md, /Plan the lexer tokens/);
});

test('branches, thinking, tools, obsidian preset, and branch switching work accurately', () => {
  const chat = makeSampleChat();
  const counts = countContents(chat);
  assert.equal(counts.messages, 4);
  assert.equal(counts.creations, 1);
  assert.equal(counts.extractableCreations, 1);
  assert.equal(counts.attachments, 1);
  assert.equal(counts.thinking, 1);
  assert.equal(counts.tools, 1);
  assert.equal(counts.branches, 1);

  const branches = listBranches(chat);
  assert.equal(branches.length, 2);
  assert.equal(branches[0].isActive, true);
  assert.equal(branches[1].leafUuid, 'm2-old');

  const withBranches = toMarkdown(chat, '', { ...PRESETS.obsidian, branches: true, tools: true });
  assert.match(withBranches, /> \[!note\]- Thinking/);
  assert.match(withBranches, /tags: \["claude", "ai-chat"\]/);
  assert.match(withBranches, /## Alternative branches/);
  assert.match(withBranches, /Old rejected answer/);
  assert.match(withBranches, /\*\*Tool: Analysis \(JavaScript\)\*\*\n\n```javascript\nconsole\.log\(lex\(\)\);\n```/);

  const altPrimary = toMarkdown(chat, '', { leafUuid: 'm2-old', branches: true });
  assert.match(altPrimary, /Old rejected answer/);
  assert.match(altPrimary, /Here is the lexer/);
});

test('separateCreations prevents cross-branch collisions, handles dots in titles, and respects creations:false', () => {
  const chat = {
    name: 'Files',
    current_leaf_message_uuid: 'a2',
    chat_messages: [
      {
        uuid: 'a1',
        parent_message_uuid: 'root',
        sender: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'f1',
            name: 'create_file',
            input: { path: '/home/claude/../../etc/passwd', file_text: 'safe-content' },
          },
          {
            type: 'tool_use',
            id: 'f-col',
            name: 'create_file',
            input: { path: '/home/claude/branch-2/foo.js', file_text: 'main-foo' },
          },
          {
            type: 'tool_use',
            id: 'art1',
            name: 'artifacts',
            input: { id: 'ver', command: 'create', title: 'App v1.2', type: 'text/html', content: '<h1>hi</h1>' },
          },
          {
            type: 'tool_use',
            id: 'art1-rw',
            name: 'artifacts',
            input: { id: 'ver', command: 'rewrite', type: 'application/vnd.ant.code', content: '<h1>v2</h1>' },
          },
        ],
      },
      {
        uuid: 'a2',
        parent_message_uuid: 'a1',
        sender: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'w1',
            name: 'visualize:show_widget',
            input: { title: 'Chart', widget_code: '<svg><circle /></svg>' },
          },
        ],
      },
      {
        uuid: 'b2',
        parent_message_uuid: 'a1',
        sender: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'f-b2',
            name: 'create_file',
            input: { path: '/home/claude/foo.js', file_text: 'branch2-foo' },
          },
        ],
      },
    ],
  };

  const items = collectCreationItems(chat, { branches: true });
  const paths = items.map((i) => i.path);
  assert.equal(new Set(paths.map((p) => p.toLowerCase())).size, paths.length, 'all ZIP paths must be unique');
  assert.ok(paths.includes('artifacts/etc/passwd'));
  assert.ok(paths.includes('artifacts/App v1.2.html'), 'title with version dot keeps .html extension');
  assert.ok(paths.includes('artifacts/Chart.svg'));

  const disabled = collectCreationItems(chat, { creations: false });
  assert.equal(disabled.length, 0);

  const md = toMarkdown(chat, '', { separateCreations: true, branches: true });
  assert.match(md, /\[passwd\]\(artifacts\/etc\/passwd\)/);
  assert.match(md, /\[foo \(2\)\.js\]\(artifacts\/branch-2\/foo%20%282%29\.js\)/);
});

test('selectedUuids keeps edited creations at last selected turn and excludes deselected artifacts', () => {
  const chat = makeSampleChat();
  // Select only m1 and m2 (m4 updated Lexer, but m4 is deselected)
  const md = toMarkdown(chat, '', { selectedUuids: ['m1', 'm2'], separateCreations: true });
  assert.match(md, /\[Lexer\.js\]\(artifacts\/Lexer\.js\)/);
  assert.doesNotMatch(md, /changed later; final version further down/);

  // Deselect all turns touching Lexer (only m1, m3 selected)
  const itemsNone = collectCreationItems(chat, { selectedUuids: ['m1', 'm3'] });
  assert.equal(itemsNone.length, 0);
});

test('security: blocks quote+list fence breakout, slash-separated HTML attrs, javascript: links, and untrusted JSON', () => {
  const malicious = {
    name: 'You',
    current_leaf_message_uuid: 'x2',
    chat_messages: [
      {
        uuid: 'x1',
        parent_message_uuid: 'root',
        sender: 'human',
        content: [{ type: 'text', text: '<script>humanPayload()</script>' }],
      },
      {
        uuid: 'x2',
        parent_message_uuid: 'x1',
        sender: 'assistant',
        content: [
          {
            type: 'text',
            text: [
              '> - item',
              '>   ```js',
              '> <script>alert(1)</script>',
              '',
              '![tracker](https://evil.com/px.png)',
              '<img / onerror=alert(1)>',
              '<svg/  onload=alert(1)>',
              '[click](javascript:alert(1))',
              '[ref]: data:text/html,<script>alert(2)</script>',
              '<b>',
              '```js',
              'const y = 1;',
            ].join('\n'),
          },
        ],
      },
    ],
  };

  const md = toMarkdown(malicious, 'https://claude.ai/share/11111111-1111-4111-8111-111111111111', { toc: true });
  assert.match(md, /&lt;script>humanPayload\(\)&lt;\/script>/, 'shared chat makes human turns inert');
  assert.match(md, /&lt;script>alert\(1\)&lt;\/script>/, 'quote+list fence breakout must disarm script');
  assert.match(md, /&lt;img \/ onerror=alert\(1\)>/);
  assert.match(md, /&lt;svg\/  onload=alert\(1\)>/);
  assert.match(md, /\[click\]\\\(javascript:alert\(1\)\)/);
  assert.match(md, /\[ref\]: blocked:text\/html/);
  assert.match(md, /\[Image: tracker\]\(https:\/\/evil\.com\/px\.png\)/);
  assert.match(md, /&lt;b>/);
  assert.match(md, /const y = 1;\n```/);
  assert.match(md, /\[You\]\(#you-1\)/);

  // untrusted: true also disarms human messages even without /share/ URL
  const mdUntrusted = toMarkdown(malicious, '', { untrusted: true });
  assert.match(mdUntrusted, /&lt;script>humanPayload\(\)&lt;\/script>/);

  // Filename sanitization
  assert.equal(safeFileName('CON'), '_CON');
  assert.equal(safeFileName('nul.txt'), '_nul.txt');
  assert.equal(safeFileName('bad<>:"/\\|?*name\u202e'), 'bad name');
  assert.ok(new TextEncoder().encode(safeFileName('🚀'.repeat(80))).length <= 200);
});

test('end-to-end toMarkdown -> renderMarkdown decodes disarmed entities cleanly without XSS', () => {
  const chat = {
    name: 'Generics & Safety',
    current_leaf_message_uuid: 'm2',
    chat_messages: [
      {
        uuid: 'm1',
        parent_message_uuid: 'root',
        sender: 'human',
        content: [{ type: 'text', text: 'Show Array<string> and <b>bold</b>' }],
      },
      {
        uuid: 'm2',
        parent_message_uuid: 'm1',
        sender: 'assistant',
        content: [{ type: 'text', text: 'Use Array<string> and avoid <script>alert(1)</script> with <b>care</b>.' }],
      },
    ],
  };

  const md = toMarkdown(chat, '', { details: false, toc: true });
  const doc = createMockDocument();
  const root = doc.createElement('div');
  renderMarkdown(md, root, { doc });

  const tags = [];
  walkDom(root, (n) => { if (n.nodeType === 1) tags.push(n.tagName); });
  assert.ok(!tags.includes('SCRIPT'), 'must never emit live <script> DOM elements');
  assert.ok(tags.includes('B'), 'harmless inline <b> tag renders as <b>');
  assert.match(root.textContent, /Array<string>/, 'TypeScript generics display cleanly in preview');
  assert.match(root.textContent, /<script>alert\(1\)<\/script>/, 'disarmed script shows cleanly as text');
});

test('handles non-leaf current_leaf_message_uuid, empty branches, tool_result-only messages, and GDPR JSON', () => {
  const chat = {
    name: 'Edge Trees',
    current_leaf_message_uuid: 'm1', // intermediate node
    chat_messages: [
      { uuid: 'm1', parent_message_uuid: 'root', sender: 'human', content: [{ type: 'text', text: 'Start' }] },
      { uuid: 'm2', parent_message_uuid: 'm1', sender: 'assistant', content: [{ type: 'text', text: 'Child reply' }] },
      { uuid: 'm-empty', parent_message_uuid: 'm1', sender: 'assistant', content: [{ type: 'text', text: '   ' }] },
      {
        uuid: 'm-orphan',
        parent_message_uuid: 'm1',
        sender: 'assistant',
        content: [
          { type: 'tool_use', id: 'sr1', name: 'str_replace', input: { path: '/up.txt', old_str: 'a', new_str: 'b' } },
          { type: 'tool_result', tool_use_id: 'tr-only', name: 'lookup', content: 'found' },
        ],
      },
      { sender: 'human', content: [{ type: 'text', text: 'Missing uuid should not break tree' }] },
    ],
  };

  const branches = listBranches(chat);
  assert.equal(branches[0].isActive, true);
  assert.equal(branches[0].leafUuid, 'm1');
  assert.ok(!branches.some((b) => b.leafUuid === 'm-empty'), 'empty branch filtered out');

  const counts = countContents(chat, { leafUuid: 'm-orphan' });
  assert.equal(counts.creations, 1);
  assert.equal(counts.extractableCreations, 0, 'orphan str_replace edit is not extractable into ZIP');
  assert.equal(counts.tools, 1, 'standalone tool_result counts toward tools');

  const turns = listTurns(chat);
  assert.equal(turns.length, 1);

  const normalized = normalizeImportedChats([chat, { invalid: true }]);
  assert.equal(normalized.ok, true);
  assert.equal(normalized.chats.length, 1);

  const used = new Set();
  assert.equal(deduplicatePath('Chat.md', used), 'Chat.md');
  assert.equal(deduplicatePath('chat.md', used), 'chat (2).md');
});

test('handles KNOWN_FILE_EXTS, isolated selectedUuids snapshots, creationsDir:"", entity schemes, and missing leaf', () => {
  const chat = {
    name: 'Regression Suite',
    chat_messages: [
      {
        uuid: 't1',
        parent_message_uuid: 'root',
        sender: 'assistant',
        content: [
          { type: 'tool_use', id: 'css', name: 'artifacts', input: { id: 'c', command: 'create', title: 'styles.css', type: 'application/vnd.ant.code', content: 'body{}' } },
          { type: 'tool_use', id: 'size', name: 'artifacts', input: { id: 's', command: 'create', title: 'app.size', type: 'text/plain', content: '123' } },
          { type: 'tool_use', id: 'doc', name: 'artifacts', input: { id: 'd', command: 'create', title: 'OriginalTitle', type: 'text/plain', content: 'V1_SELECTED' } },
        ],
      },
      {
        uuid: 't2',
        parent_message_uuid: 't1',
        sender: 'assistant',
        content: [
          { type: 'tool_use', id: 'doc2', name: 'artifacts', input: { id: 'd', command: 'rewrite', title: 'HijackedByDeselected', type: 'text/plain', content: 'V2_DESELECTED' } },
        ],
      },
      {
        uuid: 'alt',
        parent_message_uuid: 't1',
        sender: 'assistant',
        content: [{ type: 'text', text: 'ALTERNATIVE_BRANCH_TEXT' }],
      },
    ],
  };

  // Without current_leaf_message_uuid, activeBranch follows the latest leaf (alt), not mixing t2 + alt
  const mdMissingLeaf = toMarkdown(chat, '', { branches: false });
  assert.match(mdMissingLeaf, /ALTERNATIVE_BRANCH_TEXT/);
  assert.doesNotMatch(mdMissingLeaf, /V2_DESELECTED/);

  // KNOWN_FILE_EXTS uses Set.has() (no styles.css.txt, while app.size gets .txt), and creationsDir:"" uses root paths
  const itemsRoot = collectCreationItems(chat, { creationsDir: '', leafUuid: 't1' });
  assert.ok(itemsRoot.some((i) => i.path === 'styles.css'));
  assert.ok(itemsRoot.some((i) => i.path === 'app.size.txt'));
  const mdRoot = toMarkdown(chat, '', { creationsDir: '', leafUuid: 't1', separateCreations: true });
  assert.match(mdRoot, /\[styles\.css\]\(styles\.css\)/);

  // selectedUuids isolates deselected later rewrite t2 from selected t1
  const itemsSelected = collectCreationItems(chat, { leafUuid: 't2', selectedUuids: ['t1'] });
  const docSelected = itemsSelected.find((i) => i.key === 'artifact:d');
  assert.equal(docSelected.title, 'OriginalTitle');
  assert.equal(docSelected.content, 'V1_SELECTED');

  // Linear chat with UUIDs but no parent_message_uuid links keeps all messages in order
  const linearUnlinked = {
    name: 'Linear',
    chat_messages: [
      { uuid: 'a', index: 0, sender: 'human', content: [{ type: 'text', text: 'First' }] },
      { uuid: 'b', index: 1, sender: 'assistant', content: [{ type: 'text', text: 'Second' }] },
      { uuid: 'c', index: 2, sender: 'human', content: [{ type: 'text', text: 'Third' }] },
    ],
  };
  assert.deepEqual(activeBranch(linearUnlinked).map((m) => m.uuid), ['a', 'b', 'c']);
  assert.equal(listBranches(linearUnlinked).length, 1);

  // Entity-obfuscated dangerous URI schemes are disarmed
  const obfChat = {
    name: 'Obf',
    current_leaf_message_uuid: 'm1',
    chat_messages: [{
      uuid: 'm1',
      parent_message_uuid: 'root',
      sender: 'assistant',
      content: [{
        type: 'text',
        text: '[a](&#106;avascript:alert(1)) [b](javascript&#58;alert(1)) [c](&#x6a;avascript:alert(1)) [ok](docs/a&b.md)',
      }],
    }],
  };
  const obfMd = toMarkdown(obfChat, '');
  assert.match(obfMd, /\[a\]\\\(&#106;avascript/);
  assert.match(obfMd, /\[b\]\\\(javascript&#58;/);
  assert.match(obfMd, /\[c\]\\\(&#x6a;avascript/);
  assert.match(obfMd, /\[ok\]\(docs\/a&b\.md\)/);
});
