// Runs inside the claude.ai tab when the popup opens, and hands the open chat
// back to the popup. It asks claude.ai for the chat instead of reading the page,
// because the page only keeps the messages near the scroll position loaded.
//
// These are claude.ai's internal endpoints. If Anthropic changes them, this file
// (where the data comes from) and converter.js (its shape) are what to update.
(async () => {
  const fail = (code, status) => ({ ok: false, code, status });

  const match = location.pathname.match(/^\/(chat|share)\/([0-9a-f-]{36})(?:\/|$)/i);
  if (!match) return fail('no-chat');
  const [, kind, id] = match;

  // Reads the whole answer here, so a connection that drops halfway is reported as that.
  const get = async (path) => {
    try {
      const res = await fetch(path, {
        credentials: 'include',
        headers: { accept: 'application/json' },
        cache: 'no-store',
        signal: AbortSignal.timeout(60_000),
      });
      return { ok: res.ok, status: res.status, text: res.ok ? await res.text() : '' };
    } catch {
      throw fail('network');
    }
  };

  const query = 'rendering_mode=messages&render_all_tools=true';

  const succeed = (res) => {
    // Chrome refuses to pass more than 64 MB from the page to the popup.
    if (new TextEncoder().encode(res.text).length > 60e6) return fail('too-big');
    const chat = JSON.parse(res.text);
    if (!Array.isArray(chat?.chat_messages)) return fail('unexpected');
    return {
      ok: true,
      chat,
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
      if (res.ok) return res;
      status = res.status;
      // Rate limits and server errors would be the same for every organization.
      if (status === 429 || status >= 500) throw fail('http', status);
      return null;
    };

    const cookie = document.cookie.match(/(?:^|;\s*)lastActiveOrg=([^;]+)/);
    let res = await tryOrg(cookie?.[1]);
    if (!res) {
      const list = await get('/api/organizations');
      if (!list.ok) return fail('http', list.status);
      for (const org of JSON.parse(list.text)) {
        res = await tryOrg(org?.uuid);
        if (res) break;
      }
    }
    return res ? succeed(res) : fail('http', status);
  } catch (error) {
    // Anything we didn't raise ourselves means the data wasn't what we expect.
    return error?.ok === false ? error : fail('unexpected');
  }
})();
