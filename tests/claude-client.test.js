import test from 'node:test';
import assert from 'node:assert/strict';
import {
  execInTab,
  findClaudeTab,
  getExt,
  hasClaudeHostPermission,
  pageFetchCatalog,
  pageFetchConversation,
  requestClaudeHostPermission,
} from '../claude-client.js';

function withMockBrowserGlobals(mockFetch, cookie = '', mockChrome = undefined, mockBrowser = undefined) {
  const prevFetch = globalThis.fetch;
  const prevDoc = globalThis.document;
  const hasPrevChrome = 'chrome' in globalThis;
  const prevChrome = globalThis.chrome;
  const hasPrevBrowser = 'browser' in globalThis;
  const prevBrowser = globalThis.browser;
  globalThis.fetch = mockFetch;
  globalThis.document = { cookie };
  if (mockChrome === undefined) delete globalThis.chrome;
  else globalThis.chrome = mockChrome;
  if (mockBrowser === undefined) delete globalThis.browser;
  else globalThis.browser = mockBrowser;
  return () => {
    globalThis.fetch = prevFetch;
    globalThis.document = prevDoc;
    if (hasPrevChrome) globalThis.chrome = prevChrome;
    else delete globalThis.chrome;
    if (hasPrevBrowser) globalThis.browser = prevBrowser;
    else delete globalThis.browser;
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

test('pageFetchCatalog keeps fetched pages and sets truncated when pagination fails mid-way', async () => {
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
        throw new Error('Transient connection drop');
      }
      if (url.endsWith('/projects')) {
        return { ok: true, status: 200, json: async () => [] };
      }
      return { ok: false, status: 404, headers: new Headers() };
    },
    'lastActiveOrg=11111111-1111-4111-8111-111111111111'
  );

  try {
    const res = await pageFetchCatalog();
    assert.equal(res.ok, true);
    assert.equal(res.conversations.length, 20);
    assert.equal(res.truncated, true);
  } finally {
    restore();
  }
});

test('pageFetchCatalog adapts when paginated endpoint caps page size below batch 1 and detects non-JSON HTML 200s', async () => {
  const page1 = Array.from({ length: 25 }, (_, i) => ({ uuid: `c-${i}`, name: `Chat ${i}` }));
  const page2 = Array.from({ length: 20 }, (_, i) => ({ uuid: `c-${25 + i}`, name: `Chat ${25 + i}` }));
  const page3 = Array.from({ length: 5 }, (_, i) => ({ uuid: `c-${45 + i}`, name: `Chat ${45 + i}` }));
  const seenUrls = [];

  const restore = withMockBrowserGlobals(async (url) => {
    seenUrls.push(url);
    if (url === '/api/organizations') {
      return { ok: true, status: 200, json: async () => [{ uuid: '11111111-1111-4111-8111-111111111111', name: 'Personal' }] };
    }
    if (url.endsWith('/chat_conversations')) {
      return { ok: true, status: 200, json: async () => page1 };
    }
    if (url.includes('offset=25')) {
      return { ok: true, status: 200, json: async () => page2 };
    }
    if (url.includes('offset=45')) {
      return { ok: true, status: 200, json: async () => page3 };
    }
    if (url.endsWith('/projects')) {
      return { ok: true, status: 200, json: async () => [] };
    }
    return { ok: false, status: 404, headers: new Headers() };
  });

  try {
    const res = await pageFetchCatalog();
    assert.equal(res.ok, true);
    assert.equal(res.conversations.length, 50);
    assert.equal(res.truncated, false);
    assert.ok(seenUrls.some((u) => u.includes('offset=45&limit=20')));
  } finally {
    restore();
  }

  const restoreHtml = withMockBrowserGlobals(async () => ({
    ok: true,
    status: 200,
    json: async () => { throw new SyntaxError('Unexpected token <'); },
  }));
  try {
    const htmlRes = await pageFetchCatalog();
    assert.equal(htmlRes.ok, false);
    assert.equal(htmlRes.code, 'unexpected');
  } finally {
    restoreHtml();
  }
});

test('pageFetchConversation falls back to org discovery on stale orgId and findClaudeTab skips all-discarded tabs', async () => {
  const staleOrg = '11111111-1111-4111-8111-111111111111';
  const validOrg = '33333333-3333-4333-8333-333333333333';
  const restore = withMockBrowserGlobals(
    async (url) => {
      if (url.includes(staleOrg)) {
        return { ok: false, status: 404, headers: new Headers() };
      }
      if (url === '/api/organizations') {
        return { ok: true, status: 200, json: async () => [{ uuid: validOrg }], text: async () => JSON.stringify([{ uuid: validOrg }]) };
      }
      if (url.includes(validOrg)) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ chat_messages: [{ uuid: 'm1', sender: 'human', text: 'ok' }] }),
        };
      }
      return { ok: false, status: 404, headers: new Headers() };
    },
    '',
    {
      tabs: {
        query: async () => [
          { id: 10, url: 'https://claude.ai/recents', active: true, discarded: true },
        ],
      },
    }
  );

  try {
    const tab = await findClaudeTab();
    assert.equal(tab, null);

    const chatRes = await pageFetchConversation({
      orgId: staleOrg,
      chatId: '22222222-2222-4222-8222-222222222222',
    });
    assert.equal(chatRes.ok, true);
    assert.equal(chatRes.orgId, validOrg);
  } finally {
    restore();
  }
});

test('getExt, hasClaudeHostPermission, requestClaudeHostPermission, and execInTab handle browser/chrome differences and InjectionResult.error', async () => {
  const calls = [];
  const browserMock = {
    permissions: {
      contains: async (args) => {
        calls.push(['browser.contains', args]);
        assert.deepEqual(args, { origins: ['https://claude.ai/*'] });
        return false;
      },
      request: async (args) => {
        calls.push(['browser.request', args]);
        assert.deepEqual(args, { origins: ['https://claude.ai/*'] });
        return true;
      },
    },
    scripting: {
      executeScript: async () => [{ frameId: 0, error: new Error('Cannot structured-clone result') }],
    },
  };
  const chromeMock = {
    permissions: {
      contains: async (args) => {
        calls.push(['chrome.contains', args]);
        assert.deepEqual(args, { origins: ['https://claude.ai/*'] });
        return true;
      },
      request: async (args) => {
        calls.push(['chrome.request', args]);
        assert.deepEqual(args, { origins: ['https://claude.ai/*'] });
        return false;
      },
    },
  };

  const restoreBrowser = withMockBrowserGlobals(async () => ({}), '', chromeMock, browserMock);
  try {
    assert.equal(getExt(), browserMock);
    assert.equal(await hasClaudeHostPermission(), false);
    assert.equal(await requestClaudeHostPermission(), true);
    const errRes = await execInTab(5, () => ({ ok: true }));
    assert.equal(errRes.ok, false);
    assert.equal(errRes.code, 'unexpected');
  } finally {
    restoreBrowser();
  }

  const restoreChromeOnly = withMockBrowserGlobals(async () => ({}), '', chromeMock, undefined);
  try {
    assert.equal(getExt(), chromeMock);
    assert.equal(await hasClaudeHostPermission(), true);
    assert.equal(await requestClaudeHostPermission(), false);
  } finally {
    restoreChromeOnly();
  }

  const throwingPerms = {
    permissions: {
      contains: async () => { throw new Error('Permission API failure'); },
      request: async () => { throw new Error('permissions.request may only be called from a user input handler'); },
    },
  };
  const restoreThrowing = withMockBrowserGlobals(async () => ({}), '', throwingPerms, undefined);
  try {
    assert.equal(await hasClaudeHostPermission(), false);
    assert.equal(await requestClaudeHostPermission(), false);
  } finally {
    restoreThrowing();
  }

  const restoreAbsent = withMockBrowserGlobals(async () => ({}), '', {}, undefined);
  try {
    assert.equal(await hasClaudeHostPermission(), true);
    assert.equal(await requestClaudeHostPermission(), false);
  } finally {
    restoreAbsent();
  }

  assert.deepEqual(calls.map(([name]) => name), [
    'browser.contains',
    'browser.request',
    'chrome.contains',
    'chrome.request',
  ]);
});

test('pageFetchCatalog handles clamped overlap, cap < 20, partial stall, negative retry-after, findClaudeTab(""), and 403 preservation', async () => {
  const page1 = Array.from({ length: 25 }, (_, i) => ({ uuid: `c-${i}`, name: `Chat ${i}` }));
  const page2Overlap = [{ uuid: 'c-24' }, ...Array.from({ length: 14 }, (_, i) => ({ uuid: `c-${25 + i}` }))];
  const page3DupStall = Array.from({ length: 10 }, (_, i) => ({ uuid: `c-${i}` }));
  const restore = withMockBrowserGlobals(
    async (url) => {
      if (url === '/api/organizations') {
        const orgPayload = [{ uuid: '11111111-1111-4111-8111-111111111111' }];
        return {
          ok: true,
          status: 200,
          json: async () => orgPayload,
          text: async () => JSON.stringify(orgPayload),
        };
      }
      if (url.endsWith('/chat_conversations')) {
        return { ok: true, status: 200, json: async () => page1 };
      }
      if (url.includes('offset=25')) {
        return { ok: true, status: 200, json: async () => page2Overlap };
      }
      if (url.includes('offset=40')) {
        return { ok: true, status: 200, json: async () => page3DupStall };
      }
      if (url.endsWith('/projects')) {
        return { ok: false, status: 400, headers: new Headers({ 'retry-after': '-5' }) };
      }
      return { ok: false, status: 403, headers: new Headers({ 'retry-after': '-5' }) };
    },
    '',
    {
      tabs: {
        get: async (id) => { throw new Error(`Should not query invalid tab id ${id}`); },
        query: async () => [{ id: 7, url: 'https://claude.ai/recents', active: true, discarded: false }],
      },
    }
  );

  try {
    const tab = await findClaudeTab('');
    assert.equal(tab.id, 7);

    const catRes = await pageFetchCatalog();
    assert.equal(catRes.ok, true);
    assert.equal(catRes.conversations.length, 39);
    assert.equal(catRes.truncated, true);

    const convRes = await pageFetchConversation({
      orgId: '11111111-1111-4111-8111-111111111111',
      chatId: '22222222-2222-4222-8222-222222222222',
    });
    assert.equal(convRes.ok, false);
    assert.equal(convRes.status, 403);
  } finally {
    restore();
  }
});
