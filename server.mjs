import http from 'node:http';
import tls from 'node:tls';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { JcodeClient } from '@1jehuang/jcode-sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, 'dist');
const PORT = Number(process.env.PORT || 8193);
const DEFAULT_CWD = process.env.JCODE_WEB_CWD || '/root';
const SESSIONS_DIR = process.env.JCODE_SESSIONS_DIR || '/root/.jcode/sessions';
const VPN_MODES_FILE = '/etc/vpn-modes.json';
const VPN_STATE_FILE = process.env.VPN_STATE_FILE || '/root/.jcode/vpn-port';
const PROVIDER_CONFIG = process.env.JCODE_PROVIDER_CONFIG || '/root/.jcode/config.toml';
const PROVIDER_ENV_DIR = process.env.JCODE_PROVIDER_ENV_DIR || '/root/.jcode/config/jcode';
const UPSTREAM_PROXY = process.env.PANEL_UPSTREAM_PROXY || 'http://127.0.0.1:8118';
const MODEL_CHECK_TIMEOUT_MS = Number(process.env.MODEL_CHECK_TIMEOUT_MS || 20000);
const MODEL_HEALTH_TTL_MS = Number(process.env.MODEL_HEALTH_TTL_MS || 30000);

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

function resolveModelProvider(model, hint) {
  const { providers, defaultProvider } = getProviderConfig();
  if (hint && providers[hint]) return hint;
  const owners = Object.values(providers)
    .filter((p) => p.models.includes(model))
    .map((p) => p.name);
  if (owners.length === 1) return owners[0];
  // The panel labels catalog-only models as "jcode"; test those against the
  // configured default provider instead of reporting "unknown".
  if (!hint || hint === 'jcode') return defaultProvider;
  return '';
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

const client = await JcodeClient.connect({ clientName: 'jcode-web/0.1' });
const sockets = new Set();
const attached = new Set();

function wsSend(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function broadcast(obj) {
  for (const ws of sockets) wsSend(ws, obj);
}

function watchSession(sessionId) {
  if (attached.has(sessionId)) return;
  attached.add(sessionId);
  (async () => {
    try {
      for await (const ev of client.events(sessionId)) {
        broadcast({ type: 'event', sessionId, event: ev });
        if (ev.ev === 'sessions') broadcast({ type: 'sessions', sessions: ev.sessions });
        if (ev.ev === 'session_forked' || ev.ev === 'attached') {
          broadcast({ type: 'sessions', sessions: await client.listSessions() });
        }
      }
    } catch (err) {
      attached.delete(sessionId);
      broadcast({ type: 'notice', text: `event stream: ${err.message}` });
    }
  })();
}

async function handleCommand(msg) {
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
        const port = Number(args.port);
        if (!Number.isInteger(port) || port < 0) throw new Error('invalid vpn port');
        if (port !== 0 && !readVpnModes().some((m) => m.port === port)) throw new Error('unknown vpn mode');
        fs.writeFileSync(VPN_STATE_FILE, String(port));
        result = { port };
        broadcast({ type: 'vpn', port });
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
        result = await client.listSessions({ includeArchived: false });
        break;
      case 'create_session':
      case 'new_session': {
        const cwd = args.workingDir || DEFAULT_CWD;
        let s;
        if (cmd === 'new_session') {
          // jcode reuses the current session when the requested working_dir and
          // system prompt match it. A unique symlink to the real cwd forces a
          // genuinely new session without touching the agent's prompt or files.
          const linkDir = '/root/.jcode-workspaces';
          fs.mkdirSync(linkDir, { recursive: true });
          const link = `${linkDir}/${randomUUID()}`;
          try { fs.symlinkSync(cwd, link); } catch { /* already exists (uuid collision) */ }
          // The long-lived bridge client keeps an "active session": calling
          // createSession on it mutates that session instead of making a new
          // one. A short-lived fresh client always creates a real new session.
          const fresh = await JcodeClient.connect({ clientName: `jcode-web-new/${randomUUID()}` });
          try {
            s = await fresh.createSession({ workingDir: link });
          } finally {
            await fresh.close();
          }
        } else {
          s = await client.createSession(cwd);
        }
        watchSession(s.session_id);
        result = s;
        broadcast({ type: 'sessions', sessions: await client.listSessions() });
        break;
      }
      case 'attach':
        result = await client.attachSession(args.sessionId);
        watchSession(args.sessionId);
        break;
      case 'detach':
        await client.detachSession(args.sessionId);
        attached.delete(args.sessionId);
        result = { ok: true };
        break;
      case 'history':
        result = await client.getHistory(args.sessionId);
        break;
      case 'send':
        result = await client.sendMessage(args.sessionId, args.content, { waitForAccept: false });
        break;
      case 'cancel':
        result = await client.cancel(args.sessionId);
        break;
      case 'models': {
        const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        let listed = null;
        let listedError = null;
        for (let attempt = 0; attempt < 3 && !listed; attempt += 1) {
          try {
            listed = await client.listModels(args.sessionId);
          } catch (e) {
            // The daemon occasionally refuses to build its catalog while
            // providers are refreshing; retry briefly, then use routes.
            listedError = e;
            if (attempt < 2) await pause(300 * (attempt + 1));
          }
        }
        let runtime = null;
        for (let attempt = 0; attempt < 2 && !runtime; attempt += 1) {
          try {
            runtime = await client.getRuntimeInfo(args.sessionId);
          } catch {
            // The daemon may be rebuilding its catalog; the listed models are
            // still useful, so do not fail the whole request.
            if (attempt < 1) await pause(300);
          }
        }
        if (!listed && !runtime) throw listedError || new Error('model catalog unavailable');
        const current = listed?.current || runtime?.model || '';
        const byId = new Map();
        for (const rt of runtime?.routes || []) {
          if (!rt?.model || rt.available === false) continue;
          if (!byId.has(rt.model)) byId.set(rt.model, { id: rt.model, provider: rt.provider || 'jcode' });
        }
        for (const id of listed?.models || []) {
          if (!byId.has(id)) byId.set(id, { id, provider: 'jcode' });
        }
        result = { models: [...byId.values()], current, provider: runtime?.provider || '' };
        break;
      }
      case 'set_model':
        result = await client.setModel(args.sessionId, args.model);
        break;
      case 'set_effort':
        result = await client.setReasoningEffort(args.sessionId, args.effort);
        break;
      case 'compact':
        result = await client.compact(args.sessionId);
        break;
      case 'context': {
        // The harness exposes the effective context window through the
        // `context` runtime command. It can refuse while a turn is running,
        // which is fine: the UI retries after the turn finishes.
        const frame = await client.requestFrame({
          req: 'runtime_command',
          session_id: args.sessionId,
          command: 'context',
          args: [],
        });
        if (frame?.ev !== 'runtime_command_result') {
          throw new Error(frame?.message || 'context unavailable');
        }
        const data = frame.data || {};
        result = {
          contextWindow: Number(data.context_window) || 0,
          messageCount: Array.isArray(data.messages) ? data.messages.length : 0,
          toolCount: Array.isArray(data.current_tools) ? data.current_tools.length : 0,
        };
        break;
      }
      case 'permission':
        result = await client.respondToPermission(args.sessionId, args.requestId, args.decision);
        break;
      case 'rename':
        result = await client.renameSession(args.sessionId, args.title);
        broadcast({ type: 'sessions', sessions: await client.listSessions() });
        break;
      case 'delete': {
        const id = args.sessionId;
        if (!/^session_[A-Za-z0-9_]+$/.test(String(id))) throw new Error('invalid session id');
        try { await client.detachSession(id); } catch { /* not attached */ }
        try { await client.archiveSession(id); } catch { /* already archived */ }
        let removed = 0;
        try {
          for (const name of fs.readdirSync(SESSIONS_DIR)) {
            if (name === id || name.startsWith(`${id}.`)) {
              fs.rmSync(path.join(SESSIONS_DIR, name), { force: true });
              removed++;
            }
          }
        } catch { /* directory may be missing */ }
        attached.delete(id);
        result = { ok: true, removed };
        broadcast({ type: 'sessions', sessions: await client.listSessions() });
        break;
      }
      case 'rewind':
        result = await client.rewind(args.sessionId, args.index);
        break;
      case 'clear':
        result = await client.clear(args.sessionId);
        break;
      case 'runtime':
        result = await client.getRuntimeInfo(args.sessionId);
        break;
      default:
        throw new Error(`unknown command: ${cmd}`);
    }
    return { id, ok: true, result };
  } catch (err) {
    return { id, ok: false, error: err?.message || String(err) };
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  let file = path.join(DIST, urlPath === '/' ? 'index.html' : urlPath);
  if (!file.startsWith(DIST)) {
    res.writeHead(403).end();
    return;
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html');
  if (!fs.existsSync(file)) {
    res.writeHead(404).end('not built');
    return;
  }
  const isIndex = path.basename(file) === 'index.html';
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    ...(isIndex ? { 'Cache-Control': 'no-store' } : {}),
  });
  fs.createReadStream(file).pipe(res);
});

const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws) => {
  sockets.add(ws);
  wsSend(ws, { type: 'hello', server: 'jcode-web', version: '0.1.0' });
  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg && msg.id !== undefined && msg.cmd) {
      wsSend(ws, await handleCommand(msg));
    }
  });
  ws.on('close', () => sockets.delete(ws));
  ws.on('error', () => sockets.delete(ws));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`jcode-web listening on http://127.0.0.1:${PORT}`);
});
