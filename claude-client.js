// Runs claude.ai API queries inside an open claude.ai tab via scripting.executeScript
// so session cookies, origin, and Cloudflare clearance work transparently across Chrome and Firefox.

const CLAUDE_ORIGIN = 'https://claude.ai/*';

/** Return the active WebExtension API namespace (`browser` in Firefox, `chrome` in Chromium). */
export function getExt() {
  return globalThis.browser ?? globalThis.chrome;
}

/** Check whether host access to claude.ai is currently granted (needed in Firefox MV3 where host permissions are opt-in). */
export async function hasClaudeHostPermission() {
  const api = getExt()?.permissions;
  if (!api?.contains) return true;
  try {
    return await api.contains({ origins: [CLAUDE_ORIGIN] });
  } catch {
    return false;
  }
}

/** Prompt the user to grant claude.ai host access (must be called from a user gesture). */
export async function requestClaudeHostPermission() {
  const api = getExt()?.permissions;
  if (!api?.request) return false;
  try {
    return await api.request({ origins: [CLAUDE_ORIGIN] });
  } catch {
    return false;
  }
}

/** Find a non-discarded open claude.ai tab (preferring `preferredTabId` and active). */
export async function findClaudeTab(preferredTabId = null) {
  const ext = getExt();
  const parsedId = typeof preferredTabId === 'number'
    ? preferredTabId
    : (typeof preferredTabId === 'string' && preferredTabId.trim() ? Number(preferredTabId) : NaN);
  if (Number.isInteger(parsedId) && parsedId >= 0) {
    try {
      const tab = await ext.tabs.get(parsedId);
      if (tab?.url?.startsWith('https://claude.ai/') && !tab.discarded) return tab;
    } catch {
      // Tab may have been closed; fall back to querying open claude.ai tabs.
    }
  }
  const tabs = (await ext.tabs.query({ url: CLAUDE_ORIGIN })).filter((t) => !t.discarded);
  if (!tabs.length) return null;
  tabs.sort((a, b) =>
    Number(Boolean(b.active)) - Number(Boolean(a.active)) ||
    (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0)
  );
  return tabs[0];
}

export async function execInTab(tabId, func, args = []) {
  try {
    const results = await getExt().scripting.executeScript({
      target: { tabId },
      func,
      args,
    });
    const first = results?.[0];
    if (first?.error) {
      return { ok: false, code: 'unexpected', message: String(first.error?.message || first.error) };
    }
    return first?.result ?? { ok: false, code: 'tab-unavailable' };
  } catch (error) {
    return { ok: false, code: 'tab-unavailable', message: error?.message || 'Tab execution failed' };
  }
}

/** List organizations, projects, and conversations for the active (or specified) org. */
export async function fetchWorkspaceCatalog(tabId, requestedOrgId = null) {
  return execInTab(tabId, pageFetchCatalog, [requestedOrgId]);
}

/** Fetch a single conversation or shared snapshot with automatic 429/5xx retry. */
export async function fetchConversation(tabId, { orgId, chatId, shareId }) {
  return execInTab(tabId, pageFetchConversation, [{ orgId, chatId, shareId }]);
}

// ------------------------------------------------ page-context functions
// These functions are serialized by Chrome and MUST be completely self-contained.

async function pageFetchCatalog(requestedOrgId) {
  const fail = (code, status, retryAfter) => ({ ok: false, code, status, retryAfter });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const getJsonWithRetry = async (path) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      let res;
      try {
        res = await fetch(path, {
          credentials: 'include',
          headers: { accept: 'application/json' },
          cache: 'no-store',
          signal: AbortSignal.timeout(45_000),
        });
      } catch {
        if (attempt === 2) throw fail('network');
        await sleep(600 * (attempt + 1));
        continue;
      }

      if (res.ok) {
        try {
          return { ok: true, status: res.status, data: await res.json() };
        } catch {
          return { ok: false, code: 'unexpected', status: res.status, retryAfter: 0, data: null };
        }
      }

      const retryHeader = Number(res.headers.get('retry-after'));
      const retryAfter = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : 0;
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        const waitMs = retryAfter > 0 ? Math.min(retryAfter * 1000, 15_000) : 1000 * (attempt + 1);
        await sleep(waitMs);
        continue;
      }
      return { ok: false, status: res.status, retryAfter, data: null };
    }
    return { ok: false, status: 500, retryAfter: 0, data: null };
  };

  try {
    const orgsRes = await getJsonWithRetry('/api/organizations');
    if (!orgsRes.ok) return fail(orgsRes.code || 'http', orgsRes.status, orgsRes.retryAfter);
    const orgs = (Array.isArray(orgsRes.data) ? orgsRes.data : [])
      .filter((o) => /^[0-9a-f-]{36}$/i.test(o?.uuid))
      .map((o) => ({ uuid: o.uuid, name: o.name || 'Personal' }));

    if (!orgs.length) return fail('http', 404);

    const cookieOrg = document.cookie.match(/(?:^|;\s*)lastActiveOrg=([^;]+)/)?.[1];
    const activeOrg =
      (requestedOrgId && orgs.find((o) => o.uuid === requestedOrgId)?.uuid) ||
      (cookieOrg && orgs.find((o) => o.uuid === cookieOrg)?.uuid) ||
      orgs[0].uuid;

    const extractList = (payload) =>
      Array.isArray(payload)
        ? payload
        : Array.isArray(payload?.conversations)
          ? payload.conversations
          : [];

    const conversations = [];
    const seen = new Set();
    let truncated = false;

    const first = await getJsonWithRetry(`/api/organizations/${activeOrg}/chat_conversations`);
    if (!first.ok) return fail(first.code || 'http', first.status, first.retryAfter);

    const firstBatch = extractList(first.data);
    for (const c of firstBatch) {
      if (c?.uuid && !seen.has(c.uuid)) {
        seen.add(c.uuid);
        conversations.push(c);
      }
    }

    // Probe pagination whenever the initial batch may be a full page (stops immediately if API ignores offset).
    if (firstBatch.length >= 20) {
      let pageLimit = firstBatch.length;
      let rawOffset = firstBatch.length;
      const maxPages = 200;
      for (let page = 0; page < maxPages; page++) {
        let next;
        try {
          next = await getJsonWithRetry(
            `/api/organizations/${activeOrg}/chat_conversations?offset=${rawOffset}&limit=${pageLimit}`
          );
        } catch {
          truncated = true;
          break;
        }
        if (!next.ok) {
          truncated = true;
          break;
        }
        const batch = extractList(next.data);
        rawOffset += batch.length;
        let added = 0;
        for (const c of batch) {
          if (c?.uuid && !seen.has(c.uuid)) {
            seen.add(c.uuid);
            conversations.push(c);
            added++;
          }
        }
        if (added === 0 || batch.length === 0) {
          if (page > 0 && batch.length > 0) truncated = true;
          break;
        }
        if (batch.length < pageLimit) {
          // If the server caps paginated responses below page 1's length (even with partial overlap or cap < 20), adapt and continue.
          if (page === 0 && batch.length >= 10 && added > 0) {
            pageLimit = batch.length;
            continue;
          }
          break;
        }
        if (page === maxPages - 1) truncated = true;
      }
    }

    const projects = [];
    try {
      const projRes = await getJsonWithRetry(`/api/organizations/${activeOrg}/projects`);
      if (projRes.ok && Array.isArray(projRes.data)) {
        for (const p of projRes.data) {
          if (p?.uuid) projects.push({ uuid: p.uuid, name: p.name || 'Untitled project' });
        }
      }
    } catch {
      // Projects are optional metadata.
    }

    return { ok: true, orgs, activeOrg, projects, conversations, truncated };
  } catch (err) {
    return err?.ok === false ? err : fail('unexpected');
  }
}

async function pageFetchConversation({ orgId, chatId, shareId }) {
  const fail = (code, status, retryAfter) => ({ ok: false, code, status, retryAfter });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const query = 'rendering_mode=messages&render_all_tools=true';

  const getWithRetry = async (path, parseJson = true) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      let res;
      try {
        res = await fetch(path, {
          credentials: 'include',
          headers: { accept: 'application/json' },
          cache: 'no-store',
          signal: AbortSignal.timeout(60_000),
        });
      } catch {
        if (attempt === 2) throw fail('network');
        await sleep(600 * (attempt + 1));
        continue;
      }

      if (res.ok) {
        const text = await res.text();
        if (new Blob([text]).size > 50e6) throw fail('too-big');
        if (!parseJson) return text;
        let data;
        try {
          data = JSON.parse(text);
        } catch {
          throw fail('unexpected');
        }
        return data;
      }

      if (res.status === 429 || res.status >= 500) {
        const retryHeader = Number(res.headers.get('retry-after'));
        const retrySec = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : 0;
        if (attempt === 2) throw fail('http', res.status, retrySec);
        const waitMs = retrySec > 0 ? Math.min(retrySec * 1000, 15_000) : 1200 * (attempt + 1);
        await sleep(waitMs);
        continue;
      }

      throw fail('http', res.status);
    }
    throw fail('unexpected');
  };

  try {
    if (shareId) {
      const chat = await getWithRetry(`/api/chat_snapshots/${shareId}?${query}`);
      if (!Array.isArray(chat?.chat_messages)) return fail('unexpected');
      return { ok: true, chat, url: `https://claude.ai/share/${shareId}` };
    }

    const tried = new Set();
    let lastErrorStatus = 404;
    const tryOrg = async (candidate) => {
      if (!/^[0-9a-f-]{36}$/i.test(candidate) || tried.has(candidate)) return null;
      tried.add(candidate);
      try {
        const chat = await getWithRetry(`/api/organizations/${candidate}/chat_conversations/${chatId}?tree=True&${query}`);
        if (!Array.isArray(chat?.chat_messages)) throw fail('unexpected');
        return chat;
      } catch (e) {
        if (e?.status === 403 || e?.status === 404) {
          lastErrorStatus = e.status;
          return null;
        }
        throw e;
      }
    };

    let chat = null;
    let resolvedOrg = null;
    if (orgId) {
      chat = await tryOrg(orgId);
      if (chat) resolvedOrg = orgId;
    }
    if (!chat) {
      const cookie = document.cookie.match(/(?:^|;\s*)lastActiveOrg=([^;]+)/)?.[1];
      chat = await tryOrg(cookie);
      if (chat) resolvedOrg = cookie;
    }
    if (!chat) {
      const orgList = await getWithRetry('/api/organizations');
      if (!Array.isArray(orgList)) return fail('unexpected');
      for (const org of orgList) {
        chat = await tryOrg(org?.uuid);
        if (chat) {
          resolvedOrg = org.uuid;
          break;
        }
      }
    }
    if (!chat) return fail('http', lastErrorStatus);
    return { ok: true, chat, url: `https://claude.ai/chat/${chatId}`, orgId: resolvedOrg };
  } catch (err) {
    return err?.ok === false ? err : fail('unexpected');
  }
}

export { pageFetchCatalog, pageFetchConversation };
