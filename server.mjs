import http from 'node:http';
import tls from 'node:tls';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { JcodeClient } from '@1jehuang/jcode-sdk';
import { estimateCompactedTokens, messageBytes } from './src/context.js';
import {
  attachmentInfoText,
  formatBytes,
  imageAlt,
  isImageType,
  isTextLike,
  safeAttachmentName,
} from './src/attachments.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, 'dist');
const PORT = Number(process.env.PORT || 8193);
const DEFAULT_CWD = process.env.JCODE_WEB_CWD || '/root';
const SESSIONS_DIR = process.env.JCODE_SESSIONS_DIR || '/root/.jcode/sessions';
const WORKSPACE_DIR = process.env.JCODE_WORKSPACES_DIR || '/root/.jcode-workspaces';
const VPN_MODES_FILE = '/etc/vpn-modes.json';
const VPN_STATE_FILE = process.env.VPN_STATE_FILE || '/root/.jcode/vpn-port';
const PROVIDER_CONFIG = process.env.JCODE_PROVIDER_CONFIG || '/root/.jcode/config.toml';
const PROVIDER_ENV_DIR = process.env.JCODE_PROVIDER_ENV_DIR || '/root/.jcode/config/jcode';
const UPSTREAM_PROXY = process.env.PANEL_UPSTREAM_PROXY || 'http://127.0.0.1:8118';
const MODEL_CHECK_TIMEOUT_MS = Number(process.env.MODEL_CHECK_TIMEOUT_MS || 20000);
const MODEL_HEALTH_TTL_MS = Number(process.env.MODEL_HEALTH_TTL_MS || 30000);
const ATTACHMENTS_DIR =
  process.env.JCODE_WEB_ATTACHMENTS_DIR || '/root/.jcode/web-attachments';
const MAX_UPLOAD_BYTES = Number(process.env.JCODE_WEB_MAX_UPLOAD_BYTES || 25 * 1024 * 1024);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;
const ATTACHMENT_PREVIEW_CHARS = 1500;

function readVpnPort() {
  try {
    const p = Number(fs.readFileSync(VPN_STATE_FILE, 'utf8').trim());
    return Number.isInteger(p) && p > 0 ? p : 0;
  } catch {
    return 0;
  }
}

function readVpnModes() {
  try {
    const raw = JSON.parse(fs.readFileSync(VPN_MODES_FILE, 'utf8'));
    return [
      { port: 0, name: 'Прямо (без VPN)' },
      ...Object.entries(raw).map(([name, v]) => ({ port: Number(v.port), name })),
    ].filter((m) => Number.isInteger(m.port));
  } catch {
    return [{ port: 0, name: 'Прямо (без VPN)' }];
  }
}

async function checkVpnPort(port) {
  try {
    const res = await fetch('http://127.0.0.1:8118/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ port }),
      signal: AbortSignal.timeout(12000),
    });
    return await res.json();
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

/* ------------------------------------------------------------------ *
 * Live model health.
 *
 * jcode itself only reports whether a route is configured. To answer
 * "does this model work right now" we replay a minimal 1-token chat
 * request through the same VPN proxy the daemon uses and classify the
 * result. Only providers defined in config.toml can be probed: for any
 * other provider the panel reports "not configured" instead of guessing.
 * ------------------------------------------------------------------ */

function parseTomlValue(raw) {
  const v = raw.trim().replace(/\s+#.*$/, '');
  if (v.startsWith('"') && v.endsWith('"')) {
    return v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v.startsWith('{') && v.endsWith('}')) {
    const out = {};
    const re = /"([^"]+)"\s*=\s*"([^"]*)"/g;
    let m;
    while ((m = re.exec(v))) out[m[1]] = m[2];
    return out;
  }
  return v;
}

function readProviderConfig() {
  const providers = {};
  let defaultProvider = 'nanogpt';
  let text = '';
  try {
    text = fs.readFileSync(PROVIDER_CONFIG, 'utf8');
  } catch {
    return { providers, defaultProvider, error: `cannot read ${PROVIDER_CONFIG}` };
  }

  let section = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    let m = line.match(/^\[\[providers\.([A-Za-z0-9_.-]+)\.models\]\]$/);
    if (m) {
      const p = (providers[m[1]] ||= { name: m[1], models: [], headers: {} });
      p.models.push({});
      section = p.models[p.models.length - 1];
      continue;
    }
    m = line.match(/^\[providers\.([A-Za-z0-9_.-]+)\]$/);
    if (m) {
      section = (providers[m[1]] ||= { name: m[1], models: [], headers: {} });
      continue;
    }
    if (line.startsWith('[')) {
      section = line === '[provider]' ? { root: true } : null;
      continue;
    }
    if (!section) continue;
    m = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!m) continue;
    section[m[1]] = parseTomlValue(m[2]);
  }

  const dm = text.match(/^\s*default_provider\s*=\s*"([^"]+)"/m);
  if (dm) defaultProvider = dm[1];
  for (const p of Object.values(providers)) {
    if (!p.headers || typeof p.headers !== 'object') p.headers = {};
    p.models = p.models.map((x) => (typeof x === 'string' ? x : x.id)).filter(Boolean);
  }
  return { providers, defaultProvider };
}

let providerCache = { at: 0, data: null };
function getProviderConfig() {
  const now = Date.now();
  if (providerCache.data && now - providerCache.at < 30000) return providerCache.data;
  providerCache = { at: now, data: readProviderConfig() };
  return providerCache.data;
}

function readEnvFile(provider) {
  const out = {};
  if (!provider.env_file) return out;
  const file = path.isAbsolute(provider.env_file)
    ? provider.env_file
    : path.join(PROVIDER_ENV_DIR, provider.env_file);
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      out[m[1]] = v;
    }
  } catch {
    /* missing env file is not fatal: keyless providers work without it */
  }
  return out;
}

function providerApiKey(provider) {
  if (provider.api_key_env && process.env[provider.api_key_env]) return process.env[provider.api_key_env];
  const env = readEnvFile(provider);
  if (provider.api_key_env && env[provider.api_key_env]) return env[provider.api_key_env];
  return '';
}

function providerKey(hint) {
  const { providers } = getProviderConfig();
  if (!hint) return '';
  if (providers[hint]) return hint;
  // jcode reports display names ("OpenCode Go") in runtime routes while the
  // config uses slugs ("opencode-go"); match them without inventing a mapping.
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const want = norm(hint);
  return Object.keys(providers).find((key) => norm(key) === want) || '';
}

function resolveModelProvider(model, hint) {
  const { providers, defaultProvider } = getProviderConfig();
  const key = providerKey(hint);
  if (key) return key;
  const owners = Object.values(providers)
    .filter((p) => p.models.includes(model))
    .map((p) => p.name);
  if (owners.length === 1) return owners[0];
  // Catalog-only models (or a display name we do not know) are probed against
  // the configured default provider instead of reporting "not configured".
  return defaultProvider;
}

function dechunk(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf('\r\n', i);
    if (nl < 0) break;
    const size = parseInt(buf.slice(i, nl).toString('latin1'), 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const start = nl + 2;
    out.push(buf.slice(start, start + size));
    i = start + size + 2;
  }
  return Buffer.concat(out);
}

function parseHttpResponse(buf) {
  const sep = buf.indexOf('\r\n\r\n');
  const head = (sep < 0 ? buf : buf.slice(0, sep)).toString('latin1');
  let body = sep < 0 ? Buffer.alloc(0) : buf.slice(sep + 4);
  const lines = head.split('\r\n');
  const m = (lines[0] || '').match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})\s*(.*)$/);
  const headers = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  if ((headers['transfer-encoding'] || '').toLowerCase() === 'chunked') body = dechunk(body);
  return { status: m ? Number(m[1]) : 0, headers, text: body.toString('utf8') };
}

function requestViaProxy(rawUrl, { method = 'GET', headers = {}, body = null, timeoutMs = MODEL_CHECK_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    let proxy;
    try {
      target = new URL(rawUrl);
      proxy = new URL(UPSTREAM_PROXY);
    } catch (e) {
      reject(e);
      return;
    }
    const proxyPort = Number(proxy.port || 8118);
    const authority = `${target.hostname}:${target.port || (target.protocol === 'https:' ? 443 : 80)}`;
    const creq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority },
      timeout: timeoutMs,
    });

    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };

    creq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        done(new Error(`upstream proxy HTTP ${res.statusCode}`));
        return;
      }
      let stream = socket;
      const send = () => {
        const pathPart = `${target.pathname || '/'}${target.search || ''}`;
        const allHeaders = {
          Host: target.host,
          Connection: 'close',
          'Accept-Encoding': 'identity',
          ...headers,
        };
        if (body != null) allHeaders['Content-Length'] = Buffer.byteLength(body);
        const head = [
          `${method} ${pathPart} HTTP/1.1`,
          ...Object.entries(allHeaders).map(([k, v]) => `${k}: ${v}`),
        ].join('\r\n');
        stream.write(`${head}\r\n\r\n`);
        if (body != null) stream.write(body);
        const chunks = [];
        let size = 0;
        stream.on('data', (chunk) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size > 1_000_000) stream.destroy(new Error('response too large'));
        });
        stream.on('end', () => done(null, parseHttpResponse(Buffer.concat(chunks))));
        stream.on('error', (e) => done(e));
      };
      if (target.protocol === 'https:') {
        stream = tls.connect({ socket, servername: target.hostname });
        stream.once('secureConnect', send);
        stream.on('error', (e) => done(e));
      } else {
        send();
      }
    });
    creq.on('timeout', () => creq.destroy(new Error('timeout')));
    creq.on('error', (e) => done(e));
    creq.end();
  });
}

function modelErrorText(text) {
  try {
    const j = JSON.parse(text);
    return String(j?.error?.message || j?.error?.error?.message || j?.message || '').slice(0, 300);
  } catch {
    return String(text || '').slice(0, 300);
  }
}

function classifyModelResponse(status, text) {
  if (status >= 200 && status < 300) return { state: 'ok', error: '' };
  const message = modelErrorText(text);
  if (status === 429) return { state: 'warn', error: message || 'лимит запросов' };
  if (status === 401 || status === 403) return { state: 'bad', error: message || 'нет авторизации' };
  if (status === 400 || status === 404) return { state: 'bad', error: message || `HTTP ${status}` };
  if (status === 0) return { state: 'bad', error: message || 'нет ответа' };
  return { state: 'bad', error: message || `HTTP ${status}` };
}

const modelHealthCache = new Map();
const modelHealthInflight = new Map();

async function probeModel(model, providerHint, force = false) {
  const providerName = resolveModelProvider(model, providerHint);
  const { providers } = getProviderConfig();
  const provider = providerName ? providers[providerName] : null;
  const cacheKey = `${providerName || providerHint || '?'}|${model}`;

  if (!provider) {
    return {
      ok: false,
      state: 'unknown',
      provider: providerHint || providerName || '',
      model,
      ms: 0,
      error: 'провайдер не настроен в панели',
    };
  }

  const now = Date.now();
  const cached = modelHealthCache.get(cacheKey);
  if (!force && cached && now - cached.at < MODEL_HEALTH_TTL_MS) return { ...cached.result, cached: true };
  if (modelHealthInflight.has(cacheKey)) return modelHealthInflight.get(cacheKey);

  const base = String(provider.base_url || '').replace(/\/+$/, '');
  if (!base) {
    return { ok: false, state: 'unknown', provider: providerName, model, ms: 0, error: 'нет base_url' };
  }
  const headers = { 'Content-Type': 'application/json', ...(provider.headers || {}) };
  const key = providerApiKey(provider);
  if (key && !headers.Authorization) headers.Authorization = `Bearer ${key}`;
  const body = JSON.stringify({
    model,
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: 1,
    temperature: 0,
    stream: false,
  });

  const started = Date.now();
  const promise = (async () => {
    let result;
    try {
      const res = await requestViaProxy(`${base}/chat/completions`, { method: 'POST', headers, body });
      const cls = classifyModelResponse(res.status, res.text);
      result = {
        ok: cls.state === 'ok',
        state: cls.state,
        provider: providerName,
        model,
        ms: Date.now() - started,
        status: res.status,
        error: cls.error,
      };
    } catch (e) {
      result = {
        ok: false,
        state: 'bad',
        provider: providerName,
        model,
        ms: Date.now() - started,
        status: 0,
        error: String(e?.message || e).slice(0, 300),
      };
    }
    modelHealthCache.set(cacheKey, { at: Date.now(), result });
    return result;
  })();

  modelHealthInflight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    modelHealthInflight.delete(cacheKey);
  }
}
const MODEL_CATALOG_TTL_MS = Number(process.env.MODEL_CATALOG_TTL_MS || 10 * 60_000);
const MODEL_CATALOG_FAIL_TTL_MS = Number(process.env.MODEL_CATALOG_FAIL_TTL_MS || 60_000);
const MODEL_CATALOG_TIMEOUT_MS = Number(process.env.MODEL_CATALOG_TIMEOUT_MS || 2000);
const modelCatalogCache = new Map();
const modelCatalogInflight = new Map();

function providerCatalogTarget(providerName) {
  const key = providerKey(providerName);
  const { providers } = getProviderConfig();
  const provider = key ? providers[key] : null;
  return provider ? { key, provider } : null;
}

async function fetchProviderCatalog(providerName) {
  const target = providerCatalogTarget(providerName);
  if (!target) return null;
  const { key, provider } = target;
  const now = Date.now();
  const cached = modelCatalogCache.get(key);
  if (cached) {
    const ttl = cached.byId ? MODEL_CATALOG_TTL_MS : MODEL_CATALOG_FAIL_TTL_MS;
    if (now - cached.at < ttl) return cached.byId;
  }
  if (modelCatalogInflight.has(key)) return modelCatalogInflight.get(key);

  const base = String(provider.base_url || '').replace(/\/+$/, '');
  if (!base) return null;
  const headers = { ...(provider.headers || {}) };
  const apiKey = providerApiKey(provider);
  if (apiKey && !headers.Authorization) headers.Authorization = `Bearer ${apiKey}`;

  const promise = (async () => {
    try {
      const res = await requestViaProxy(`${base}/models`, {
        method: 'GET',
        headers,
        timeoutMs: MODEL_CATALOG_TIMEOUT_MS,
      });
      if (res.status < 200 || res.status >= 300) {
        modelCatalogCache.set(key, { at: Date.now(), byId: null });
        return null;
      }
      const parsed = JSON.parse(res.text);
      const rows = Array.isArray(parsed?.data)
        ? parsed.data
        : Array.isArray(parsed?.models)
          ? parsed.models
          : [];
      const byId = new Map();
      for (const row of rows) {
        if (!row?.id) continue;
        byId.set(String(row.id), {
          name: String(row.name || row.display_name || ''),
          canonical: String(row.canonical_id || ''),
        });
      }
      modelCatalogCache.set(key, { at: Date.now(), byId });
      return byId;
    } catch {
      modelCatalogCache.set(key, { at: Date.now(), byId: null });
      return null;
    } finally {
      modelCatalogInflight.delete(key);
    }
  })();
  modelCatalogInflight.set(key, promise);
  return promise;
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

async function enrichModelNames(models) {
  const providers = [...new Set((models || []).map((m) => m.provider).filter(Boolean))];
  if (!providers.length) return models;
  const catalogs = new Map(
    await Promise.all(
      providers.map(async (provider) => [
        provider,
        await withTimeout(fetchProviderCatalog(provider), MODEL_CATALOG_TIMEOUT_MS + 500),
      ]),
    ),
  );
  for (const model of models) {
    const info = catalogs.get(model.provider)?.get(model.id);
    if (info?.name) model.name = info.name;
    if (info?.canonical) model.canonical = info.canonical;
  }
  return models;
}

/* ------------------------------------------------------------------ *
 * jcode connections
 *
 * Every browser WebSocket gets its own SDK connection. The harness allows
 * exactly one attachment per connection, so a single shared client makes
 * two open tabs fight over it: history and send then either fail with
 * `unknown_session` or, worse, land in the other tab's session. A per-tab
 * client also survives a daemon restart: a closed client is replaced on
 * the next command and the session is re-attached automatically.
 * ------------------------------------------------------------------ */

const clients = new Set();

async function connectJcode() {
  const c = await JcodeClient.connect({
    clientName: `jcode-web/${randomUUID().slice(0, 8)}`,
    requestTimeoutMs: 60000,
  });
  clients.add(c);
  c.on('close', () => clients.delete(c));
  return c;
}

// Keep the shared harness warm. With one connection per browser tab an idle
// panel has no clients at all, and the daemon hibernates after ~5 minutes;
// the next page load would then fail until the bridge is restarted. This
// connection never attaches to a session, it only holds the socket open.
let keepaliveClient = null;
async function keepDaemonWarm() {
  if (keepaliveClient && !keepaliveClient.closed) return;
  try {
    const c = await connectJcode();
    keepaliveClient = c;
    c.on('close', () => {
      if (keepaliveClient === c) keepaliveClient = null;
    });
  } catch {
    /* the daemon is down; retry on the next tick */
  }
}
void keepDaemonWarm();
setInterval(keepDaemonWarm, 60_000).unref?.();

// A browser tab is not a reliable owner: a sleeping phone, a reload or a
// network blip closes its WebSocket, and jcode then treats the owner as gone
// and cancels the running turn (the session is marked "crashed"). Keep a
// server-side connection attached to the session the user is working on, so
// the turn survives a tab disconnect and only the view is lost for a moment.
let anchor = { client: null, session: '' };
let anchorLock = Promise.resolve();

function anchorSession(sessionId) {
  const run = async () => {
    if (!anchor.client || anchor.client.closed) {
      anchor = { client: await connectJcode(), session: '' };
    }
    if (!sessionId || anchor.session === sessionId) return;
    await anchor.client.attachSession(sessionId);
    anchor.session = sessionId;
  };
  const p = anchorLock.then(run, run);
  anchorLock = p.then(
    () => {},
    () => {},
  );
  return p.catch((err) => console.error(`anchor attach failed: ${err?.message || err}`));
}

async function releaseAnchor(sessionId) {
  if (anchor.session !== sessionId) return;
  anchor.session = '';
  try {
    await anchor.client?.detachSession(sessionId);
  } catch {
    /* the session or the client may already be gone */
  }
}

function makeConnection(ws) {  const conn = {
    ws,
    client: null,
    clientPromise: null,
    attached: '',
    attachLock: Promise.resolve(),
    watcher: null,
    closed: false,
  };

  conn.getClient = async () => {
    if (conn.closed) throw new Error('connection closed');
    if (conn.client && !conn.client.closed) return conn.client;
    if (!conn.clientPromise) {
      conn.clientPromise = connectJcode()
        .then((c) => {
          if (conn.closed) {
            void c.close();
            throw new Error('connection closed');
          }
          conn.client = c;
          conn.attached = '';
          return c;
        })
        .finally(() => {
          conn.clientPromise = null;
        });
    }
    return conn.clientPromise;
  };

  conn.attach = (sessionId) => {
    const run = async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const c = await conn.getClient();
        try {
          const session = await c.attachSession(sessionId);
          conn.attached = sessionId;
          conn.watch(sessionId);
          return session;
        } catch (e) {
          const message = String(e?.message || e);
          if (!/runtime owner|connection closed/i.test(message) || attempt === 2) throw e;
          await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
        }
      }
      throw new Error('attach failed');
    };
    // Two concurrent attach_session calls on one connection can interleave
    // and leave the wrong session attached, so serialise them.
    const p = conn.attachLock.then(run, run);
    conn.attachLock = p.then(
      () => {},
      () => {},
    );
    return p;
  };

  conn.ensure = (sessionId) =>
    conn.attached === sessionId ? Promise.resolve(null) : conn.attach(sessionId);

  conn.watch = (sessionId) => {
    if (conn.watcher?.id === sessionId) return;
    conn.watcher?.stop();
    const c = conn.client;
    if (!c) return;
    const stream = c.events(sessionId);
    const watcher = {
      id: sessionId,
      stop: () => {
        watcher.id = '';
        try {
          void stream.return?.();
        } catch {
          /* already stopped */
        }
      },
    };
    conn.watcher = watcher;
    (async () => {
      try {
        for await (const ev of stream) {
          if (!watcher.id) break;
          wsSend(ws, { type: 'event', sessionId, event: ev });
          if (ev.ev === 'sessions') wsSend(ws, { type: 'sessions', sessions: ev.sessions });
          if (ev.ev === 'session_forked' || ev.ev === 'attached') {
            wsSend(ws, { type: 'sessions', sessions: await c.listSessions() });
          }
        }
      } catch (err) {
        if (watcher.id) wsSend(ws, { type: 'notice', text: `event stream: ${err.message}` });
      }
    })();
  };

  conn.close = () => {
    if (conn.closed) return;
    conn.closed = true;
    conn.watcher?.stop();
    const c = conn.client;
    conn.client = null;
    if (c) void c.close();
  };

  return conn;
}

/* ------------------------------------------------------------------ *
 * Command layer
 * ------------------------------------------------------------------ */

const SESSION_ID_RE = /^session_[A-Za-z0-9_]+$/;
const MAX_MESSAGE_CHARS = 200_000;

function wsSend(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function requireSessionId(value) {
  const id = String(value ?? '');
  if (id.length > 200 || !SESSION_ID_RE.test(id)) throw new Error('invalid session id');
  return id;
}

function requireWorkingDir(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_CWD;
  const dir = String(value);
  if (dir.length > 400 || !path.isAbsolute(dir)) throw new Error('invalid working dir');
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch {
    throw new Error('working dir not found');
  }
  if (!fs.statSync(real).isDirectory()) throw new Error('working dir is not a directory');
  return real;
}

function requirePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('invalid port');
  return port;
}

async function listSessionsOf(conn) {
  const c = await conn.getClient();
  return c.listSessions({ includeArchived: false });
}

/* ------------------------------------------------------------------ *
 * History enrichment
 *
 * The SDK's getHistory()/peekSession() return only role and content: no
 * timestamps and, for tool rows, `tool` as an object (rendered as
 * "[object Object]"). The persisted session snapshot still has per-message
 * timestamps and the tool names, so index it and attach those fields to the
 * rows the daemon returned. Missing matches simply leave the row as is.
 * ------------------------------------------------------------------ */

function toolName(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  return String(value.name || value.tool || value.tool_name || value.id || '');
}

function contentText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .filter((p) => p && p.type === 'text')
      .map((p) => p.text || '')
      .join('');
  }
  return value == null ? '' : JSON.stringify(value);
}

// The daemon renders reasoning in history as one or more "*<U+2063>thinking*"
// segments with escaped backticks. This normalisation is only used to find
// the matching snapshot row; it never changes what the UI displays.
function normalizeHistoryText(value) {
  return String(value ?? '')
    .replace(/[\u200B-\u200F\u2060-\u2064\uFEFF]/g, '')
    .replace(/\\`/g, '`')
    .replace(/\\/g, '')
    .replace(/\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Merge the periodic snapshot with the append-only journal. The snapshot is
 * written occasionally; the journal has the newest turn (including an answer
 * produced a second ago). Messages are de-duplicated by id.
 */
function readSessionMessages(sessionId) {
  const messages = [];
  const seen = new Set();
  const add = (message) => {
    if (!message) return;
    if (message.id) {
      if (seen.has(message.id)) return;
      seen.add(message.id);
    }
    messages.push(message);
  };
  try {
    const file = path.join(SESSIONS_DIR, `${sessionId}.json`);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const message of Array.isArray(data.messages) ? data.messages : []) add(message);
  } catch {
    /* the journal below may still have the transcript */
  }
  try {
    const journal = fs.readFileSync(path.join(SESSIONS_DIR, `${sessionId}.journal.jsonl`), 'utf8');
    for (const line of journal.split('\n')) {
      if (!line.includes('append_messages')) continue;
      try {
        const entry = JSON.parse(line);
        for (const message of entry?.append_messages || []) add(message);
      } catch {
        /* ignore a torn line */
      }
    }
  } catch {
    /* no journal for old sessions */
  }
  return messages;
}

function buildHistoryIndex(sessionId) {
  const byContent = new Map();
  const toolById = new Map();
  const toolByContent = new Map();
  const messages = readSessionMessages(sessionId);
  const push = (map, key, value) => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };
  for (const message of messages) {
    if (!message) continue;
    const timestamp = message.timestamp || '';
    const parts = Array.isArray(message.content) ? message.content : [];
    for (const part of parts) {
      if (part?.type === 'tool_use' && part.id) toolById.set(part.id, part.name || 'tool');
    }
    const rawText = contentText(message.content);
    const rawReasoning = parts
      .filter((p) => p?.type === 'reasoning')
      .map((p) => p.text || '')
      .join('');
    const text = normalizeHistoryText(rawText);
    const reasoning = normalizeHistoryText(rawReasoning);
    const payload = {
      timestamp,
      usage: message.token_usage,
      reasoning: rawReasoning,
      answer: rawText,
    };
    if (text) push(byContent, `${message.role}\u0000${text}`, payload);
    if (reasoning) {
      push(byContent, `${message.role}\u0000${reasoning}`, payload);
    }
    if (text && reasoning) {
      // Both parts are already whitespace-normalised, so join them with a
      // space: the SDK's italic reasoning renderer collapses its newlines.
      // `getHistory` puts reasoning first; `peekSession` puts the answer first.
      push(byContent, `${message.role}\u0000${reasoning} ${text}`, payload);
      push(byContent, `${message.role}\u0000${text} ${reasoning}`, payload);
    }
    for (const part of parts) {
      if (part?.type !== 'tool_result') continue;
      const name = toolById.get(part.tool_use_id) || toolName(part.name) || 'tool';
      const result = normalizeHistoryText(contentText(part.content ?? part.text ?? ''));
      if (!result) continue;
      push(toolByContent, result, { name, timestamp, duration: message.tool_duration_ms });
    }
  }
  return { byContent, toolByContent };
}

function enrichHistory(messages, sessionId) {
  if (!Array.isArray(messages) || !messages.length) return messages;
  const { byContent, toolByContent } = buildHistoryIndex(sessionId);
  // The SDK history is the compacted view: walk it backwards so duplicate
  // contents ("Продолжи" twice) line up with the newest snapshot entries.
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || typeof message !== 'object') continue;
    if (message.tool && typeof message.tool === 'object') message.tool = toolName(message.tool);
    const text = normalizeHistoryText(message.content);
    if (message.role === 'tool') {
      const hit = toolByContent.get(text)?.pop();
      if (hit) {
        if (!message.tool) message.tool = hit.name;
        if (!message.timestamp) message.timestamp = hit.timestamp;
        if (message.tool_duration_ms == null) message.tool_duration_ms = hit.duration;
      }
      continue;
    }
    if (text) {
      const hit = byContent.get(`${message.role}\u0000${text}`)?.pop();
      if (hit) {
        if (!message.timestamp) message.timestamp = hit.timestamp;
        if (!message.token_usage && hit.usage) message.token_usage = hit.usage;
        if (message.role === 'assistant' && hit.reasoning) {
          // The SDK renders reasoning as italic text before the answer. Move
          // it to the collapsible "размышление" row and keep only the answer
          // in the message body.
          message.reasoning = hit.reasoning;
          message.content = hit.answer || '';
        }
      }
    }
  }
  return messages;
}

/* ------------------------------------------------------------------ *
 * Compaction state
 *
 * After a compaction the session keeps a summary plus the last N active
 * messages. The last assistant row in that tail still carries the prompt
 * size of the pre-compaction turn (often ~270k), which made the panel claim
 * 27% while the daemon itself saw 2.5%. The journal stores the summary and
 * the compacted count, so the same estimate as the daemon can be rebuilt:
 * (summary_bytes + active_message_bytes) / 4 + system overhead.
 * ------------------------------------------------------------------ */

function readSessionCompaction(sessionId) {
  let compaction = null;
  // A merged/saved session keeps the summary in the snapshot itself; while the
  // session is live, the journal carries the newest state.
  try {
    const data = JSON.parse(
      fs.readFileSync(path.join(SESSIONS_DIR, `${sessionId}.json`), 'utf8'),
    );
    if (data?.compaction && Number.isFinite(Number(data.compaction.compacted_count))) {
      compaction = data.compaction;
    }
  } catch {
    /* a live session may not have a snapshot yet */
  }
  try {
    const journal = fs.readFileSync(path.join(SESSIONS_DIR, `${sessionId}.journal.jsonl`), 'utf8');
    for (const line of journal.split('\n')) {
      if (!line.includes('"compaction"')) continue;
      try {
        const entry = JSON.parse(line);
        const value = entry?.meta?.compaction;
        if (value && Number.isFinite(Number(value.compacted_count))) compaction = value;
      } catch {
        /* a torn journal line is not fatal */
      }
    }
  } catch {
    /* no journal for saved sessions */
  }
  return compaction;
}

function compactionSnapshot(sessionId, contextWindow) {
  try {
    const messages = readSessionMessages(sessionId);
    const compaction = readSessionCompaction(sessionId);
    if (!compaction) return null;
    const compacted = Math.max(
      0,
      Math.min(Number(compaction.compacted_count) || 0, messages.length),
    );
    if (!compacted) return null;
    const active = messages.slice(compacted);
    const activeBytes = active.reduce((sum, message) => sum + messageBytes(message), 0);
    const summaryBytes = Buffer.byteLength(String(compaction.summary_text || ''), 'utf8');
    return {
      compacted: true,
      usedTokens: estimateCompactedTokens({ summaryBytes, activeBytes, contextWindow }),
      activeMessages: active.length,
      compactedMessages: compacted,
      totalMessages: messages.length,
    };
  } catch {
    return null;
  }
}

function attachmentUrl(id, name) {
  return `/attachments/${id}/${encodeURIComponent(name)}`;
}

function guessMediaType(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return (
    {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.pdf': 'application/pdf',
      '.txt': 'text/plain',
      '.log': 'text/plain',
      '.json': 'application/json',
      '.md': 'text/markdown',
      '.csv': 'text/csv',
    }[ext] || 'application/octet-stream'
  );
}

function resolveAttachments(value) {
  const list = Array.isArray(value) ? value.slice(0, MAX_ATTACHMENTS) : [];
  const out = [];
  for (const item of list) {
    const id = String(item?.id || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) continue;
    try {
      const meta = JSON.parse(
        fs.readFileSync(path.join(ATTACHMENTS_DIR, `${id}.json`), 'utf8'),
      );
      const file = path.join(ATTACHMENTS_DIR, `${id}-${meta.safeName}`);
      if (!fs.existsSync(file)) continue;
      out.push({
        id,
        name: meta.name,
        safeName: meta.safeName,
        type: meta.type || guessMediaType(meta.name),
        size: Number(meta.size) || fs.statSync(file).size,
        file,
        url: attachmentUrl(id, meta.name),
      });
    } catch {
      /* unknown or deleted attachment */
    }
  }
  return out;
}

function readTextPreview(file, type, name) {
  if (!isTextLike(type, name)) return null;
  try {
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(ATTACHMENT_PREVIEW_CHARS * 4);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    fs.closeSync(fd);
    let text = buffer.subarray(0, read).toString('utf8').replace(/\u0000/g, '');
    let truncated = read >= buffer.length;
    if (text.length > ATTACHMENT_PREVIEW_CHARS) {
      text = text.slice(0, ATTACHMENT_PREVIEW_CHARS);
      truncated = true;
    }
    return text ? { text, truncated } : null;
  } catch {
    return null;
  }
}

/**
 * Build the message the model sees. Images become real multimodal attachments
 * and markdown thumbnails; other files become a clickable link, an absolute
 * path for the agent's tools, and a short text preview when possible.
 */
async function buildOutgoingMessage(content, attachments) {
  const parts = [];
  if (String(content || '').trim()) parts.push(String(content).trim());
  const images = [];
  let imageBytes = 0;
  for (const attachment of attachments) {
    const image = isImageType(attachment.type);
    if (
      image &&
      attachment.size <= MAX_IMAGE_BYTES &&
      imageBytes + attachment.size <= MAX_TOTAL_IMAGE_BYTES
    ) {
      const data = await fs.promises.readFile(attachment.file);
      images.push([attachment.type, data.toString('base64')]);
      imageBytes += attachment.size;
      parts.push(`![${imageAlt(attachment.name)}](${attachment.url})`);
      continue;
    }
    let block = attachmentInfoText(attachment);
    if (image) {
      block += '\n\n(изображение слишком большое для прямой передачи — откройте по ссылке)';
    } else {
      const preview = readTextPreview(attachment.file, attachment.type, attachment.name);
      if (preview) {
        // Four backticks keep a preview that itself contains ``` intact.
        block += `\n\n\`\`\`\`\n${preview.text}${preview.truncated ? '\n…' : ''}\n\`\`\`\``;
      }
    }
    parts.push(block);
  }
  return { text: parts.join('\n\n'), images };
}

async function handleUpload(req, res) {
  let name = 'file';
  try {
    name = safeAttachmentName(decodeURIComponent(String(req.headers['x-filename'] || 'file')));
  } catch {
    name = safeAttachmentName(String(req.headers['x-filename'] || 'file'));
  }
  let type = String(req.headers['content-type'] || '').split(';')[0].trim();
  if (!type || type === 'application/octet-stream') type = guessMediaType(name);
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > MAX_UPLOAD_BYTES) {
    res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: `файл больше ${formatBytes(MAX_UPLOAD_BYTES)}` }));
    return;
  }
  fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });
  const id = randomUUID();
  const file = path.join(ATTACHMENTS_DIR, `${id}-${name}`);
  const temporary = `${file}.part`;
  let size = 0;
  let failure = null;
  const out = fs.createWriteStream(temporary);
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_UPLOAD_BYTES) {
        failure = failure || { status: 413, message: `файл больше ${formatBytes(MAX_UPLOAD_BYTES)}` };
        req.destroy();
        out.destroy();
        finish();
      }
    });
    req.on('aborted', () => {
      failure = failure || { status: 400, message: 'загрузка прервана' };
      out.destroy();
      finish();
    });
    req.on('error', (e) => {
      failure = failure || { status: 400, message: e.message };
      out.destroy();
      finish();
    });
    out.on('error', (e) => {
      failure = failure || { status: 500, message: e.message };
      finish();
    });
    out.on('finish', finish);
    req.pipe(out);
  });
  if (failure) {
    fs.rmSync(temporary, { force: true });
    res.writeHead(failure.status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: failure.message }));
    return;
  }
  fs.renameSync(temporary, file);
  const meta = {
    id,
    name,
    safeName: name,
    type,
    size,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(ATTACHMENTS_DIR, `${id}.json`), JSON.stringify(meta));
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(
    JSON.stringify({
      ...meta,
      sizeLabel: formatBytes(size),
      url: attachmentUrl(id, name),
    }),
  );
}

function serveAttachment(req, res, urlPath) {
  const match = /^\/attachments\/([0-9a-f-]{36})(?:\/|$)/i.exec(urlPath);
  if (!match) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
    return;
  }
  let meta;
  try {
    meta = JSON.parse(
      fs.readFileSync(path.join(ATTACHMENTS_DIR, `${match[1]}.json`), 'utf8'),
    );
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
    return;
  }
  const file = path.join(ATTACHMENTS_DIR, `${match[1]}-${meta.safeName}`);
  if (!fs.existsSync(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
    return;
  }
  const type = meta.type || 'application/octet-stream';
  const inline = isImageType(type) || type === 'application/pdf';
  const headers = {
    'Content-Type': type,
    'Content-Length': String(fs.statSync(file).size),
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
    'Cache-Control': 'private, max-age=86400',
  };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(file).pipe(res);
}

async function handleCommand(conn, msg) {
  const { id, cmd, args = {} } = msg;
  try {
    let result;
    switch (cmd) {
      case 'ping':
        result = { ok: true };
        break;
      case 'vpn_modes':
        result = { modes: readVpnModes(), current: readVpnPort() };
        break;
      case 'vpn_check':
        result = await Promise.all(
          readVpnModes().map(async (m) => ({ port: m.port, name: m.name, ...(await checkVpnPort(m.port)) })),
        );
        break;
      case 'vpn_set': {
        const port = requirePort(args.port);
        if (port !== 0 && !readVpnModes().some((m) => m.port === port)) throw new Error('unknown vpn mode');
        fs.writeFileSync(VPN_STATE_FILE, String(port));
        result = { port };
        for (const ws of wss.clients) wsSend(ws, { type: 'vpn', port });
        break;
      }
      case 'model_check': {
        const model = String(args.model || '').trim();
        if (!model || model.length > 200) throw new Error('invalid model');
        const provider = String(args.provider || '').trim().slice(0, 80);
        result = await probeModel(model, provider, Boolean(args.force));
        break;
      }
      case 'list_sessions':
        result = await listSessionsOf(conn);
        break;
      case 'create_session':
      case 'new_session': {
        const cwd = requireWorkingDir(args.workingDir);
        let s;
        if (cmd === 'new_session') {
          // jcode reuses the current session when the requested working_dir and
          // system prompt match it. A unique symlink to the real cwd forces a
          // genuinely new session without touching the agent's prompt or files.
          fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
          const link = path.join(WORKSPACE_DIR, randomUUID());
          try {
            fs.symlinkSync(cwd, link);
          } catch {
            /* already exists (uuid collision) */
          }
          // Long-lived clients keep an "active session": createSession on one
          // mutates that session instead of making a new one. A short-lived
          // fresh client always creates a real new session.
          const fresh = await connectJcode();
          try {
            s = await fresh.createSession({ workingDir: link });
          } finally {
            await fresh.close();
          }
          await conn.attach(s.session_id);
          await anchorSession(s.session_id);
        } else {
          s = await (await conn.getClient()).createSession(cwd);
          conn.attached = s.session_id;
          conn.watch(s.session_id);
          await anchorSession(s.session_id);
        }
        result = s;
        wsSend(conn.ws, { type: 'sessions', sessions: await listSessionsOf(conn) });
        break;
      }
      case 'attach': {
        const sid = requireSessionId(args.sessionId);
        result = await conn.attach(sid);
        // Anchor after the tab attached: if the tab disappears right now the
        // turn must keep running on the server.
        await anchorSession(sid);
        break;
      }
      case 'detach': {
        const sid = requireSessionId(args.sessionId);
        const c = await conn.getClient();
        await c.detachSession(sid);
        if (conn.attached === sid) conn.attached = '';
        if (conn.watcher?.id === sid) conn.watcher.stop();
        result = { ok: true };
        break;
      }
      case 'history': {
        const sid = requireSessionId(args.sessionId);
        const c = await conn.getClient();
        try {
          await conn.ensure(sid);
          result = enrichHistory(await c.getHistory(sid), sid);
        } catch (e) {
          const message = String(e?.message || e);
          // A live turn keeps the runtime owner, so a cold attach can be
          // refused. The persisted transcript is still readable and lets the
          // panel keep the chat visible while it retries the attachment.
          if (!/runtime owner|not attached|connection closed/i.test(message)) throw e;
          result = enrichHistory(await c.peekSession(sid, 5000), sid);
        }
        break;
      }
      case 'peek_history': {
        const sid = requireSessionId(args.sessionId);
        const c = await conn.getClient();
        result = enrichHistory(await c.peekSession(sid, 5000), sid);
        break;
      }
      case 'send': {
        const sid = requireSessionId(args.sessionId);
        const content = String(args.content ?? '');
        const attachments = resolveAttachments(args.attachments);
        if (!content.trim() && !attachments.length) throw new Error('empty message');
        const outgoing = await buildOutgoingMessage(content, attachments);
        if (!outgoing.text.trim()) throw new Error('empty message');
        if (outgoing.text.length > MAX_MESSAGE_CHARS) throw new Error('message too large');
        // Anchor first: the tab may close the moment the turn starts.
        await anchorSession(sid);
        await conn.ensure(sid);
        // Wait for the daemon to accept the message before answering the tab:
        // with waitForAccept:false a tab that closes right after send could
        // lose the request before the daemon reads it.
        await (await conn.getClient()).sendMessage(sid, outgoing.text, outgoing.images, {
          waitForAccept: true,
          acceptTimeoutMs: 30000,
        });
        result = { content: outgoing.text, images: outgoing.images.length };
        break;
      }
      case 'cancel': {
        const sid = requireSessionId(args.sessionId);
        await conn.ensure(sid);
        result = await (await conn.getClient()).cancel(sid);
        break;
      }
      case 'models': {
        const sid = requireSessionId(args.sessionId);
        await conn.ensure(sid);
        const c = await conn.getClient();
        const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        let listed = null;
        let listedError = null;
        for (let attempt = 0; attempt < 4 && !listed; attempt += 1) {
          try {
            listed = await c.listModels(sid);
          } catch (e) {
            // The daemon occasionally refuses to build its catalog while
            // providers are refreshing; retry briefly, then use routes.
            listedError = e;
            if (attempt < 3) await pause(300 * (attempt + 1));
          }
        }
        let runtime = null;
        for (let attempt = 0; attempt < 3 && !runtime; attempt += 1) {
          try {
            runtime = await c.getRuntimeInfo(sid);
          } catch {
            // Listing models is still useful without runtime routes.
            if (attempt < 2) await pause(300);
          }
        }
        if (!listed && !runtime) throw listedError || new Error('model catalog unavailable');
        const current = listed?.current || runtime?.model || '';
        // Key routes by provider+model, not model alone. The same id is often
        // offered by several providers (deepseek-v4.1-flash exists on both
        // opencode-free and OpenCode Go); keying by id drops every provider
        // after the first and makes models look missing from OpenCode Go.
        const byRoute = new Map();
        const routedModels = new Set();
        for (const rt of runtime?.routes || []) {
          if (!rt?.model || rt.available === false) continue;
          const provider = rt.provider || 'jcode';
          routedModels.add(rt.model);
          const key = `${provider}\u0000${rt.model}`;
          if (!byRoute.has(key)) byRoute.set(key, { id: rt.model, provider });
        }
        for (const id of listed?.models || []) {
          if (routedModels.has(id)) continue;
          const key = `jcode\u0000${id}`;
          if (!byRoute.has(key)) byRoute.set(key, { id, provider: 'jcode' });
        }
        result = { models: await enrichModelNames([...byRoute.values()]), current, provider: runtime?.provider || '' };
        break;
      }
      case 'set_model': {
        const sid = requireSessionId(args.sessionId);
        const model = String(args.model || '').trim();
        if (!model || model.length > 200) throw new Error('invalid model');
        await conn.ensure(sid);
        result = await (await conn.getClient()).setModel(sid, model);
        break;
      }
      case 'set_effort': {
        const sid = requireSessionId(args.sessionId);
        await conn.ensure(sid);
        result = await (await conn.getClient()).setReasoningEffort(sid, String(args.effort || ''));
        break;
      }
      case 'compact': {
        const sid = requireSessionId(args.sessionId);
        await conn.ensure(sid);
        result = await (await conn.getClient()).compact(sid);
        break;
      }
      case 'context': {
        // The harness exposes the effective context window through the
        // `context` runtime command. It can refuse while a turn is running,
        // which is fine: the UI retries after the turn finishes.
        const sid = requireSessionId(args.sessionId);
        await conn.ensure(sid);
        const frame = await (await conn.getClient()).requestFrame({
          req: 'runtime_command',
          session_id: sid,
          command: 'context',
          args: [],
        });
        if (frame?.ev !== 'runtime_command_result') {
          throw new Error(frame?.message || 'context unavailable');
        }
        const data = frame.data || {};
        const contextWindow = Number(data.context_window) || 0;
        result = {
          contextWindow,
          messageCount: Array.isArray(data.messages) ? data.messages.length : 0,
          toolCount: Array.isArray(data.current_tools) ? data.current_tools.length : 0,
          ...(compactionSnapshot(sid, contextWindow) || {}),
        };
        break;
      }
      case 'permission': {
        const sid = requireSessionId(args.sessionId);
        await conn.ensure(sid);
        result = await (await conn.getClient()).respondToPermission(sid, args.requestId, args.decision);
        break;
      }
      case 'rename': {
        const sid = requireSessionId(args.sessionId);
        const title = args.title === undefined ? undefined : String(args.title).slice(0, 500);
        result = await (await conn.getClient()).renameSession(sid, title);
        wsSend(conn.ws, { type: 'sessions', sessions: await listSessionsOf(conn) });
        break;
      }
      case 'delete': {
        const sid = requireSessionId(args.sessionId);
        const c = await conn.getClient();
        await releaseAnchor(sid);
        try {
          await c.detachSession(sid);
        } catch {
          /* not attached */
        }
        try {
          await c.archiveSession(sid);
        } catch {
          /* already archived */
        }
        let removed = 0;
        try {
          for (const name of fs.readdirSync(SESSIONS_DIR)) {
            if (name === sid || name.startsWith(`${sid}.`)) {
              fs.rmSync(path.join(SESSIONS_DIR, name), { force: true });
              removed++;
            }
          }
        } catch {
          /* directory may be missing */
        }
        if (conn.attached === sid) conn.attached = '';
        if (conn.watcher?.id === sid) conn.watcher.stop();
        result = { ok: true, removed };
        wsSend(conn.ws, { type: 'sessions', sessions: await listSessionsOf(conn) });
        break;
      }
      case 'rewind': {
        const sid = requireSessionId(args.sessionId);
        const index = Number(args.index);
        if (!Number.isInteger(index) || index < 0) throw new Error('invalid index');
        await conn.ensure(sid);
        result = await (await conn.getClient()).rewind(sid, index);
        break;
      }
      case 'clear': {
        const sid = requireSessionId(args.sessionId);
        await conn.ensure(sid);
        result = await (await conn.getClient()).clear(sid);
        break;
      }
      case 'runtime': {
        const sid = requireSessionId(args.sessionId);
        await conn.ensure(sid);
        result = await (await conn.getClient()).getRuntimeInfo(sid);
        break;
      }
      default:
        throw new Error(`unknown command: ${cmd}`);
    }
    return { id, ok: true, result };
  } catch (err) {
    const message = err?.message || String(err);
    console.error(`[${new Date().toISOString()}] ${cmd} failed: ${message}`);
    return { id, ok: false, error: message };
  }
}

/* ------------------------------------------------------------------ *
 * HTTP + WebSocket server
 * ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

const DIST_ROOT = path.resolve(DIST);

function serveStatic(req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (req.method === 'POST' && urlPath === '/upload') {
    void handleUpload(req, res).catch((e) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      }
      res.end(JSON.stringify({ error: e?.message || String(e) }));
    });
    return;
  }
  if (urlPath.startsWith('/attachments/')) {
    serveAttachment(req, res, urlPath);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD, POST' }).end();
    return;
  }
  if (urlPath === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, uptime: Math.round(process.uptime()) }));
    return;
  }
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  let file = path.resolve(DIST_ROOT, rel);
  // Directory-boundary check: a plain startsWith() also accepts siblings such
  // as /root/forks/jcode-web/dist-old.
  if (file !== DIST_ROOT && !file.startsWith(DIST_ROOT + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  try {
    if (fs.statSync(file).isDirectory()) file = path.join(DIST_ROOT, 'index.html');
  } catch {
    file = path.join(DIST_ROOT, 'index.html');
  }
  if (!fs.existsSync(file)) {
    res.writeHead(404).end('not built');
    return;
  }
  const isIndex = path.basename(file) === 'index.html';
  const headers = {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  if (isIndex) headers['Cache-Control'] = 'no-store';
  else if (rel.startsWith('assets/')) headers['Cache-Control'] = 'public, max-age=31536000, immutable';
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(file)
    .on('error', () => res.destroy())
    .pipe(res);
}

const server = http.createServer(serveStatic);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8 * 1024 * 1024 });

wss.on('connection', (ws) => {
  const conn = makeConnection(ws);
  let alive = true;

  ws.on('pong', () => {
    alive = true;
  });
  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || msg.id === undefined || typeof msg.cmd !== 'string') return;
    wsSend(ws, await handleCommand(conn, msg));
  });
  ws.on('close', (code, reason) => {
    console.error(`ws closed code=${code}${reason?.length ? ` reason=${reason.toString()}` : ''}`);
    conn.close();
  });
  ws.on('error', () => conn.close());

  const heartbeat = setInterval(() => {
    if (!alive) {
      ws.terminate();
      return;
    }
    alive = false;
    try {
      ws.ping();
    } catch {
      /* socket already closing */
    }
  }, 30_000);
  heartbeat.unref?.();
  ws.on('close', () => clearInterval(heartbeat));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`jcode-web listening on http://127.0.0.1:${PORT}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  for (const ws of wss.clients) {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }
  for (const c of clients) void c.close();
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
