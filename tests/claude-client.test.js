import test from 'node:test';
import assert from 'node:assert/strict';
import { execInTab, findClaudeTab, pageFetchCatalog, pageFetchConversation } from '../claude-client.js';

function withMockBrowserGlobals(mockFetch, cookie = '', mockChrome = null) {
  const prevFetch = globalThis.fetch;
  const prevDoc = globalThis.document;
  const prevChrome = globalThis.chrome;
  globalThis.fetch = mockFetch;
  globalThis.document = { cookie };
  if (mockChrome) globalThis.chrome = mockChrome;
  return () => {
    globalThis.fetch = prevFetch;
    globalThis.document = prevDoc;
    globalThis.chrome = prevChrome;
  };
}

test('pageFetchCatalog handles cookie org, pagination with truncation reporting, and project metadata', async () => {
  const page1 = Array.from({ length: 20 }, (_, i) => ({ uuid: `c-${i}`, name: `Chat ${i}` }));
  const restore = withMockBrowserGlobals(
    async (url) => {
      if (url === '/api/organizations') {
        return { ok: true, status: 200, json: async () => [{ uuid: '11111111-1111-4111-8111-111111111111', name: 'Org1' }] };
      }
      if (url.endsWith('/chat_conversations')) {
        return { ok: true, status: 200, json: async () => page1 };
      }
      if (url.includes('offset=20')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ uuid: 'c-20', name: 'Chat 20' }],
        };
      }
      if (url.endsWith('/projects')) {
        return { ok: true, status: 200, json: async () => [{ uuid: 'p-1', name: 'Proj' }] };
      }
      return { ok: false, status: 404, headers: new Headers() };
    },
    'lastActiveOrg=11111111-1111-4111-8111-111111111111'
  );

  try {
    const res = await pageFetchCatalog();
    assert.equal(res.ok, true);
    assert.equal(res.conversations.length, 21);
    assert.equal(res.projects.length, 1);
    assert.equal(res.truncated, false);
  } finally {
    restore();
  }
});

test('pageFetchConversation retries 429 and rejects >50MB payloads cleanly', async () => {
  let calls = 0;
  const restore = withMockBrowserGlobals(async (url) => {
    calls++;
    if (calls === 1) {
      return { ok: false, status: 429, headers: new Headers({ 'retry-after': '0' }) };
    }
    if (url.includes('too-big')) {
      return { ok: true, status: 200, text: async () => 'x'.repeat(51_000_000) };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ chat_messages: [{ uuid: 'm1', sender: 'human', text: 'hi' }] }),
    };
  });

  try {
    const okRes = await pageFetchConversation({
      orgId: '11111111-1111-4111-8111-111111111111',
      chatId: '22222222-2222-4222-8222-222222222222',
    });
    assert.equal(okRes.ok, true);
    assert.equal(calls, 2);

    const bigRes = await pageFetchConversation({ shareId: 'too-big' });
    assert.equal(bigRes.ok, false);
    assert.equal(bigRes.code, 'too-big');
  } finally {
    restore();
  }
});

test('execInTab and findClaudeTab guard rejected tab execution and prefer non-discarded tabs', async () => {
  const restore = withMockBrowserGlobals(
    async () => ({}),
    '',
    {
      tabs: {
        get: async () => { throw new Error('No tab'); },
        query: async () => [
          { id: 1, url: 'https://claude.ai/recents', active: true, discarded: true, lastAccessed: 200 },
          { id: 2, url: 'https://claude.ai/chat/abc', active: false, discarded: false, lastAccessed: 100 },
        ],
      },
      scripting: {
        executeScript: async () => { throw new Error('Tab closed during execution'); },
      },
    }
  );

  try {
    const tab = await findClaudeTab(999);
    assert.equal(tab.id, 2);

    const failed = await execInTab(2, () => ({ ok: true }));
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'tab-unavailable');
  } finally {
    restore();
  }
});
