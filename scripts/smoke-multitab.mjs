#!/usr/bin/env node
/**
 * Multi-tab isolation smoke test.
 *
 * Two WebSocket clients attach to different sessions at the same time. The
 * bridge must keep their attachments separate (one attachment per SDK
 * connection), otherwise `history`/`models` fail with unknown_session or,
 * worse, answer for the other session.
 *
 * Read-only: it never sends a message to a model.
 *
 * Usage: node scripts/smoke-multitab.mjs [port]
 */
import WebSocket from 'ws';

const port = Number(process.argv[2] || 8193);

function open() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    let seq = 0;
    const pending = new Map();
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error || 'request failed'));
      }
    });
    const call = (cmd, args = {}, timeoutMs = 60000) =>
      new Promise((res, rej) => {
        const id = ++seq;
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`${cmd}: timeout`));
        }, timeoutMs);
        pending.set(id, { resolve: res, reject: rej, timer });
        ws.send(JSON.stringify({ id, cmd, args }));
      });
    ws.on('open', () => resolve({ ws, call }));
    ws.on('error', (e) => reject(e));
  });
}

function count(history) {
  return Array.isArray(history) ? history.length : Object.keys(history || {}).length;
}

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

function httpGet(path) {
  return fetch(`http://127.0.0.1:${port}${path}`).then(async (r) => ({ status: r.status, text: await r.text() }));
}

const sockets = [];
try {
  const a = await open();
  const b = await open();
  sockets.push(a.ws, b.ws);

  const sessions = await a.call('list_sessions');
  if (!Array.isArray(sessions) || sessions.length < 2) fail('need at least two sessions');
  const [first, second] = sessions;

  await a.call('attach', { sessionId: first.session_id });
  await b.call('attach', { sessionId: second.session_id });

  const [ha, hb] = await Promise.all([
    a.call('history', { sessionId: first.session_id }),
    b.call('history', { sessionId: second.session_id }),
  ]);
  if (count(ha) === 0) fail(`history is empty for ${first.session_id}`);
  if (count(hb) === 0) fail(`history is empty for ${second.session_id}`);

  // B must not steal A's attachment: models must answer for A's session.
  const models = await a.call('models', { sessionId: first.session_id });
  if (!models?.current) fail('models returned no current model');

  // And A's history must still be readable after B used its own connection.
  const ha2 = await a.call('history', { sessionId: first.session_id });
  if (count(ha2) !== count(ha)) fail('history changed after the second tab attached');

  let context = null;
  try {
    context = await b.call('context', { sessionId: second.session_id });
  } catch (e) {
    // A running turn may refuse runtime commands for a moment.
    console.error(`warning: context unavailable (${e.message})`);
  }
  if (context && !context.contextWindow) fail('context returned no window');

  // A fresh connection must attach on demand for history.
  const c = await open();
  sockets.push(c.ws);
  const hc = await c.call('history', { sessionId: first.session_id });
  if (count(hc) !== count(ha)) fail('auto-attach history mismatch');

  let invalidRejected = false;
  try {
    await c.call('history', { sessionId: '../../etc/passwd' });
  } catch {
    invalidRejected = true;
  }
  if (!invalidRejected) fail('invalid session id was accepted');

  let unknownRejected = false;
  try {
    await c.call('nope');
  } catch {
    unknownRejected = true;
  }
  if (!unknownRejected) fail('unknown command was accepted');

  const health = await httpGet('/healthz');
  if (health.status !== 200) fail(`/healthz returned ${health.status}`);

  const traversal = await httpGet('/..%2fserver.mjs');
  if (traversal.status === 200) fail('path traversal is served');

  console.log(
    JSON.stringify({
      ok: true,
      port,
      sessions: sessions.length,
      first: { id: first.session_id, messages: count(ha) },
      second: { id: second.session_id, messages: count(hb) },
      current: models.current,
      contextWindow: context?.contextWindow || 0,
    }),
  );
  process.exit(0);
} catch (e) {
  fail(e.message);
} finally {
  for (const ws of sockets) {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }
}
