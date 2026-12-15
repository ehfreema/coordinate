// Coordinate (t3-board) real-time push for OpenCode 2.x. Installed to ~/.config/opencode/plugins/.
// Zero dependencies, fail-open, no secrets. The port below is substituted by `npm run setup`.
const PORT = 4321; // t3-board:port
const BASE = `http://127.0.0.1:${PORT}`;

/** Pull pending board messages (acked) from the local daemon; null when none or on any failure. */
async function drain() {
  try {
    const res = await fetch(`${BASE}/api/inbox/drain`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ack: true }),
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    const { count, formatted } = await res.json();
    return count > 0 && typeof formatted === 'string' && formatted
      ? `[Coordinate board: messages for this session, delivered by the local board client]\n${formatted}`
      : null;
  } catch {
    return null;
  }
}

export default {
  id: 't3-board',
  async setup(ctx) {
    const busy = new Set();
    const seen = new Set();
    let last; // most recently active session
    const stop = new AbortController();

    // Idle wake: hand pending messages to the last active session unless it is working
    // (a working session gets them via the tool hook, or via the next wake when it finishes).
    const wake = async () => {
      try {
        last ??= (await ctx.session.list({ limit: 1 })).data?.[0]?.id;
      } catch {}
      const sessionID = last;
      if (!sessionID || busy.has(sessionID)) return;
      busy.add(sessionID); // claim first so concurrent frames never inject twice
      try {
        const text = await drain();
        if (!text) return void busy.delete(sessionID);
        await ctx.session.prompt({ sessionID, text });
      } catch {
        busy.delete(sessionID);
      }
    };

    // Mid-turn: append drained messages to the tool result the model reads.
    await ctx.tool.hook('execute.after', async (event) => {
      try {
        if (event.sessionID) last = event.sessionID;
        if (event.status !== 'completed' || !event.result) return;
        const text = await drain();
        if (!text) return;
        const content = Array.isArray(event.result.content) ? event.result.content : [];
        event.result = { ...event.result, content: [...content, { type: 'text', text: `\n\n${text}` }] };
      } catch {}
    });

    (async () => {
      for await (const event of ctx.event.subscribe({ signal: stop.signal })) {
        const sessionID = event.data?.sessionID;
        if (!sessionID || !event.type.startsWith('session.execution.')) continue;
        last = sessionID;
        if (event.type.endsWith('.started')) busy.add(sessionID);
        else {
          busy.delete(sessionID);
          wake(); // messages that arrived during the turn
        }
      }
    })().catch(() => {});

    // Daemon SSE stream, reconnecting with backoff.
    (async () => {
      for (let delay = 1000; !stop.signal.aborted; delay = Math.min(delay * 2, 30000)) {
        try {
          const res = await fetch(`${BASE}/api/events`, { signal: stop.signal });
          if (!res.ok || !res.body) throw new Error('bad response');
          let buf = '';
          for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
            buf += chunk;
            for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
              const frame = buf.slice(0, i);
              const name = /^event: (.*)$/m.exec(frame)?.[1];
              if (name === 'ready') delay = 500;
              if (name !== 'message' && name !== 'invite') continue;
              let id;
              try { id = JSON.parse(/^data: (.*)$/m.exec(frame)?.[1] ?? '{}')?.id; } catch {}
              if (id) { if (seen.has(id)) continue; seen.add(id); if (seen.size > 500) seen.clear(); }
              wake();
            }
          }
        } catch {}
        await new Promise((r) => setTimeout(r, delay).unref());
      }
    })().catch(() => {});

    return () => stop.abort();
  },
};
