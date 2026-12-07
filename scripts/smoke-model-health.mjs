#!/usr/bin/env node
/**
 * End-to-end smoke test for the panel's WebSocket bridge and live model
 * health check. Usage: node scripts/smoke-model-health.mjs [port] [model]
 */
import WebSocket from 'ws';

const port = Number(process.argv[2] || 8193);
const forcedModel = process.argv[3] || '';
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
let seq = 0;
const pending = new Map();

function call(cmd, args = {}) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, cmd, args }));
  });
}

function fail(message) {
  console.error(`FAIL: ${message}`);
  try { ws.close(); } catch { /* ignore */ }
  process.exit(1);
}

ws.on('message', (raw) => {
  let msg;
  try { msg = JSON.parse(String(raw)); } catch { return; }
  if (msg.id !== undefined && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || 'request failed'));
  }
});

const timer = setTimeout(() => fail('timeout'), 45000);
ws.on('error', (e) => fail(`websocket: ${e.message}`));

ws.on('open', async () => {
  try {
    const pong = await call('ping');
    if (!pong?.ok) fail('ping returned no ok');
    const sessions = await call('list_sessions');
    if (!Array.isArray(sessions) || !sessions.length) fail('no sessions');
    const sid = sessions[0].session_id;
    await call('attach', { sessionId: sid });
    const listed = await call('models', { sessionId: sid });
    if (!listed?.current) fail('no current model');
    const model = forcedModel || listed.current;
    const provider = forcedModel ? 'nanogpt' : listed.provider || '';
    const health = await call('model_check', { model, provider, force: true });
    if (!health || typeof health.state !== 'string') fail('model_check has no state');
    console.log(JSON.stringify({
      ok: true,
      port,
      current: model,
      provider: health.provider,
      state: health.state,
      ms: health.ms,
      error: health.error || '',
    }));
    clearTimeout(timer);
    ws.close();
    process.exit(health.state === 'ok' ? 0 : 3);
  } catch (e) {
    fail(e.message);
  }
});
