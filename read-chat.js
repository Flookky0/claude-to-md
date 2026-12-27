// Runs inside the claude.ai tab when the popup opens, and hands the open chat
// back to the popup. It asks claude.ai for the chat instead of reading the page,
// because the page only keeps the messages near the scroll position loaded.
//
// These are claude.ai's internal endpoints. If Anthropic changes them, this file
// (and claude-client.js) plus converter.js (its shape) are what to update.
(async () => {
  const fail = (code, status, extra = {}) => ({ ok: false, code, status, ...extra });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const projectMatch = location.pathname.match(/^\/project\/([0-9a-f-]{36})(?:\/|$)/i);
  if (projectMatch) return fail('no-chat', undefined, { page: 'project', projectId: projectMatch[1] });

  const match = location.pathname.match(/^\/(chat|share)\/([0-9a-f-]{36})(?:\/|$)/i);
  if (!match) return fail('no-chat', undefined, { page: 'library' });
  const [, kind, id] = match;

  // Reads the whole answer with brief backoff on transient 429/5xx responses.
  const get = async (path) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      let res;
      try {
        res = await fetch(path, {
          credentials: 'include',
          headers: { accept: 'application/json' },
          cache: 'no-store',
          signal: AbortSignal.timeout(60_000),
        });
      } catch {
        if (attempt === 1) throw fail('network');
        await sleep(500);
        continue;
      }
      if (res.ok) return { ok: true, status: res.status, text: await res.text() };
      if ((res.status === 429 || res.status >= 500) && attempt === 0) {
        const retrySec = Number(res.headers.get('retry-after'));
        const waitMs = Number.isFinite(retrySec) && retrySec > 0 ? Math.min(retrySec * 1000, 4000) : 900;
        await sleep(waitMs);
        continue;
      }
      return { ok: false, status: res.status, text: '' };
    }
    return { ok: false, status: 500, text: '' };
  };

  const query = 'rendering_mode=messages&render_all_tools=true';

  const succeed = (res, orgId = null) => {
    // Stay well below Chrome's 64 MiB Mojo IPC limit across JSON + structured clone.
    if (new Blob([res.text]).size > 50e6) return fail('too-big');
    const chat = JSON.parse(res.text);
    if (!Array.isArray(chat?.chat_messages)) return fail('unexpected');
    return {
      ok: true,
      chat,
      kind,
      id,
      orgId,
      url: `${location.origin}/${kind}/${id}`,
      replying: Boolean(document.querySelector('[data-is-streaming="true"]')),
    };
  };

  try {
    if (kind === 'share') {
      const res = await get(`/api/chat_snapshots/${id}?${query}`);
      return res.ok ? succeed(res) : fail('http', res.status);
    }

    // A chat belongs to one organization. Try the one in use, then any others.
    const tried = new Set();
    let status = 404;
    const tryOrg = async (org) => {
      if (!/^[0-9a-f-]{36}$/i.test(org) || tried.has(org)) return null;
      tried.add(org);
      const res = await get(
        `/api/organizations/${org}/chat_conversations/${id}?tree=True&${query}`
      );
      if (res.ok) return { res, org };
      status = res.status;
      if (status !== 403 && status !== 404) throw fail('http', status);
      return null;
    };

    const cookie = document.cookie.match(/(?:^|;\s*)lastActiveOrg=([^;]+)/);
    let hit = await tryOrg(cookie?.[1]);
    if (!hit) {
      const list = await get('/api/organizations');
      if (!list.ok) return fail('http', list.status);
      const orgs = JSON.parse(list.text);
      if (!Array.isArray(orgs)) return fail('unexpected');
      for (const org of orgs) {
        hit = await tryOrg(org?.uuid);
        if (hit) break;
      }
    }
    return hit ? succeed(hit.res, hit.org) : fail('http', status);
  } catch (error) {
    return error?.ok === false ? error : fail('unexpected');
  }
})();
