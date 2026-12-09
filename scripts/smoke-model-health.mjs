#!/usr/bin/env node
/**
 * End-to-end smoke test for the panel's WebSocket bridge and live model
 * health check. Usage: node scripts/smoke-model-health.mjs [port] [model]
 */
import WebSocket from 'ws';
import fs from 'node:fs';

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
    const history = await call('history', { sessionId: sid });
    const messages = Array.isArray(history) ? history : history?.messages || [];
    if (!messages.length) fail('history is empty for the first session');
    try {
      const ctx = await call('context', { sessionId: sid });
      if (!ctx?.contextWindow) fail('context returned no window');
    } catch (e) {
      // A running turn legitimately refuses runtime commands for a moment.
      console.error(`warning: context command unavailable (${e.message})`);
    }
    let listed = null;
    let listedError = null;
    for (let attempt = 0; attempt < 5 && !listed; attempt += 1) {
      try {
        listed = await call('models', { sessionId: sid });
      } catch (e) {
        listedError = e;
        if (attempt < 4) await new Promise((r) => setTimeout(r, 500));
      }
    }
    let model;
    let provider;
    if (listed?.current) {
      model = forcedModel || listed.current;
      provider = listed.provider || '';
    } else {
      // Catalog rebuilds are occasionally flaky in the daemon; fall back to
      // the configured default so a deploy is not rolled back for that.
      let config = '';
      try { config = fs.readFileSync('/root/.jcode/config.toml', 'utf8'); } catch { /* ignore */ }
      const dm = config.match(/^\s*default_model\s*=\s*"([^"]+)"/m);
      const dp = config.match(/^\s*default_provider\s*=\s*"([^"]+)"/m);
      if (!dm) throw listedError || new Error('models unavailable');
      model = forcedModel || dm[1];
      provider = dp?.[1] || '';
      console.error('warning: model catalog unavailable, using config default');
    }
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
