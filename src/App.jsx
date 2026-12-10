import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RichText, ToolOutput } from './RichText.jsx';
import { diffStats, diffTotals, looksLikeDiff } from './highlight.js';

const emptyDraft = () => ({ text: '', reasoning: '', tools: [], usage: null });
const ACTIVE_SESSION_KEY = 'jcode.activeSession';

function readSavedSession() {
  try {
    const fromUrl = new URLSearchParams(location.search).get('session');
    if (fromUrl) return fromUrl;
  } catch {
    /* ignore */
  }
  try {
    return localStorage.getItem(ACTIVE_SESSION_KEY) || '';
  } catch {
    return '';
  }
}

function storeSavedSession(id) {
  try {
    const url = new URL(location.href);
    if (id) url.searchParams.set('session', id);
    else url.searchParams.delete('session');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    /* ignore */
  }
  try {
    if (id) localStorage.setItem(ACTIVE_SESSION_KEY, id);
    else localStorage.removeItem(ACTIVE_SESSION_KEY);
  } catch {
    /* private mode or storage disabled */
  }
}

function statusDot(result, checking) {
  if (checking) return 'wait';
  if (!result) return 'unknown';
  return result.ok ? 'ok' : 'bad';
}

function modelKey(provider, id) {
  return `${provider || ''}|${id || ''}`;
}

function modelDot(health, checking) {
  if (checking) return 'wait';
  if (!health) return 'idle';
  if (health.state === 'ok') return 'ok';
  if (health.state === 'warn') return 'warn';
  if (health.state === 'bad') return 'bad';
  return 'idle';
}

function modelMeta(health, checking) {
  if (checking) return 'проверяю…';
  if (!health) return '';
  if (health.state === 'ok') return `${health.ms} мс`;
  if (health.state === 'warn') return 'лимит';
  if (health.state === 'bad') return 'ошибка';
  return 'н/д';
}

function formatTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1000000) return `${(n / 1000000).toFixed(n >= 10000000 ? 0 : 1)}M`;
  if (n >= 10000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatTimestamp(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(date);
}

// History tool rows carry `tool` as an object on some daemon versions, which
// rendered as "[object Object]". Accept a string, {name}, or anything else.
function toolLabel(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  return String(value.name || value.tool || value.tool_name || '');
}

// The daemon refuses a manual compaction below 10% with a human-readable
// status block. Pull the numbers out so the meter can be corrected and the
// user sees the reason instead of a wall of markdown.
function parseCompactStatus(message) {
  const text = String(message || '');
  const match = /Token usage:\s*~?([\d.]+)k[^/]*\/\s*([\d.]+)k\s*\(([\d.]+)%\)/i.exec(text);
  if (match) {
    const used = Math.round(Number(match[1]) * 1000);
    const window = Math.round(Number(match[2]) * 1000);
    const percent = Number(match[3]);
    if (Number.isFinite(used) && Number.isFinite(window)) {
      const summary = /Has summary:\s*(yes|no)/i.exec(text);
      return {
        used,
        window,
        percent: Number.isFinite(percent) ? percent : 0,
        hasSummary: summary ? summary[1].toLowerCase() === 'yes' : false,
      };
    }
  }
  return null;
}

function compactRefusalReason(message) {
  const text = String(message || '');
  if (/nothing to compact|context usage too low/i.test(text)) {
    return 'контекст ещё слишком мал (сжатие включается с 10%)';
  }
  if (/in progress|turn in flight|busy/i.test(text)) {
    return 'сессия занята ходом, попробуйте после ответа';
  }
  const match = /Cannot compact:\s*(.+)$/im.exec(text);
  return match ? match[1].trim() : '';
}

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

function isImageAttachment(attachment) {
  return /^image\/(png|jpeg|webp|gif)$/i.test(String(attachment?.type || ''));
}

function attachmentIcon(attachment) {
  const type = String(attachment?.type || '').toLowerCase();
  const name = String(attachment?.name || '').toLowerCase();
  if (type === 'application/pdf') return '📕';
  if (/zip|tar|gzip|x-7z|rar/.test(type) || /\.(zip|tar|gz|7z|rar)$/.test(name)) return '📦';
  if (/sheet|csv|excel/.test(type) || /\.(csv|xlsx?|ods)$/.test(name)) return '📊';
  if (/image/.test(type)) return '🖼';
  return '📄';
}

function isAnthropicProvider(provider) {
  return /anthropic|claude/i.test(String(provider || ''));
}

function usageContextTokens(usage, provider) {
  if (!usage) return 0;
  // `input` is the per-call prompt size. `response_stats.input_tokens` is a
  // turn total across every tool round-trip and must never be used here: a
  // long agent turn can easily reach millions of tokens while the real
  // context is still ~150k.
  const input = Number(usage.input ?? usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0;
  const cacheRead = Number(usage.cache_read_input ?? usage.cache_read_input_tokens ?? 0) || 0;
  const cacheCreate = Number(usage.cache_creation_input ?? usage.cache_creation_input_tokens ?? 0) || 0;
  return isAnthropicProvider(provider) ? input + cacheRead + cacheCreate : input;
}

function lastHistoryUsage(messages, provider) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== 'assistant') continue;
    // Deliberately skip response_stats: it is cumulative for the whole turn.
    const candidates = [m.token_usage, m.usage].filter(Boolean);
    for (const usage of candidates) {
      if (usageContextTokens(usage, provider) > 0) return usage;
    }
  }
  return null;
}

function isTransientAttachError(message) {
  return /runtime owner|not attached|connection closed|timed out|timeout/i.test(String(message || ''));
}

function ContextMeter({ usage, contextWindow, provider, compaction }) {
  const used = usageContextTokens(usage, provider);
  if (!used && !contextWindow) return null;
  const ratio = contextWindow > 0 ? Math.min(used / contextWindow, 1) : 0;
  const exactPercent = ratio * 100;
  const percent = contextWindow > 0 ? Math.round(exactPercent) : 0;
  // 2.5% is meaningfully different from 3% when the daemon refuses a
  // compaction below 10%; keep one decimal for small values.
  const percentText = contextWindow > 0
    ? exactPercent < 10
      ? exactPercent.toFixed(1)
      : String(percent)
    : '0';
  const level = percent >= 90 ? 'bad' : percent >= 70 ? 'warn' : '';
  const cacheRead = Number(usage?.cache_read_input ?? usage?.cache_read_input_tokens ?? 0) || 0;
  const output = Number(usage?.output ?? usage?.output_tokens ?? 0) || 0;
  const compacted = Boolean(compaction?.compacted);
  const compactNote = compacted
    ? `\nистория сжата: ${compaction.activeMessages ?? '?'} активных из ${compaction.totalMessages ?? '?'} сообщений`
    : '';
  const title = contextWindow > 0
    ? `контекст: ${used.toLocaleString()} из ${contextWindow.toLocaleString()} токенов (${percentText}%)\n` +
      `ответ: ${output.toLocaleString()}, из кэша: ${cacheRead.toLocaleString()}${compactNote}`
    : `контекст: ${used.toLocaleString()} токенов, лимит неизвестен${compactNote}`;
  return (
    <div className={`ctx ${level}`} title={title}>
      <span className="ctx-label">контекст</span>
      <span className="ctx-bar">
        <span className="ctx-fill" style={{ width: `${contextWindow > 0 ? Math.max(percent, used ? 2 : 0) : 100}%` }} />
      </span>
      <span className="ctx-text">
        {contextWindow > 0
          ? `${percentText}% · ${formatTokens(used)} / ${formatTokens(contextWindow)}`
          : formatTokens(used)}
      </span>
      {compacted ? <span className="ctx-tag">сжато</span> : null}
    </div>
  );
}

function isBusyStatus(status) {
  return /^(processing|busy|working|streaming|thinking|running)$/i.test(String(status || ''));
}

const TOOL_LABELS = {
  bash: 'команда',
  shell: 'команда',
  edit: 'правка',
  write: 'запись',
  apply_patch: 'патч',
  patch: 'патч',
  read: 'чтение',
  read_file: 'чтение',
  agentgrep: 'поиск',
  grep: 'поиск',
  glob: 'файлы',
  find_files: 'файлы',
  todo: 'план',
  todowrite: 'план',
  webfetch: 'сеть',
  web_search: 'поиск в сети',
};

function toolDisplay(value) {
  const name = toolLabel(value);
  if (!name) return '';
  const human = TOOL_LABELS[name.toLowerCase()];
  return human ? `${human} · ${name}` : name;
}

function diffBadge(text) {
  if (!looksLikeDiff(text)) return null;
  const totals = diffTotals(diffStats(text));
  if (!totals.add && !totals.del) return null;
  return totals;
}

function DiffBadge({ totals }) {
  if (!totals) return null;
  return (
    <span className="tool-diff">
      <b className="diff-add">+{totals.add}</b>
      <b className="diff-del">−{totals.del}</b>
    </span>
  );
}

function plainPreview(text, max = 90) {
  const flat = String(text ?? '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function sessionLabel(session) {
  return session.title || String(session.session_id || '').replace('session_', '').slice(0, 18);
}

function HomePage({ sessions, onOpen, onNew, onMenu }) {
  return (
    <div className="home">
      <div className="home-head">
        <button className="menu" onClick={onMenu} title="сессии">
          ☰ <span className="menu-label">сессии</span>
        </button>
        <div className="home-title">
          <div className="home-brand">
            jcode<span>·web</span>
          </div>
          <div className="home-sub">выберите сессию или создайте новую</div>
        </div>
        <button type="button" className="home-new" onClick={onNew}>
          + новая сессия
        </button>
      </div>
      {sessions.length > 0 ? (
        <div className="home-grid">
          {sessions.map((s) => (
            <button
              type="button"
              className="home-card"
              key={s.session_id}
              onClick={() => onOpen(s.session_id)}
              title={s.working_dir || s.session_id}
            >
              <span className="home-card-title">{sessionLabel(s)}</span>
              <span className="home-card-dir">{s.working_dir || s.session_id}</span>
              {s.status && <span className="home-card-status">{s.status}</span>}
            </button>
          ))}
        </div>
      ) : (
        <div className="home-empty">Сессий пока нет. Создайте первую.</div>
      )}
    </div>
  );
}

function PromptNav({ prompts, onJump }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!prompts.length) return null;
  return (
    <div className="prompt-nav" ref={ref}>
      <button
        type="button"
        className="prompt-nav-trigger"
        onClick={() => setOpen(!open)}
        title="перейти к своему сообщению"
      >
        ⇡ промты <span className="prompt-nav-count">{prompts.length}</span>
      </button>
      {open && (
        <div className="prompt-nav-menu">
          <div className="prompt-nav-head">мои сообщения</div>
          <div className="prompt-nav-list">
            {prompts.map((p) => (
              <button
                type="button"
                key={p.index}
                className="prompt-nav-item"
                title={p.text}
                onClick={() => {
                  onJump(p.index);
                  setOpen(false);
                }}
              >
                <span className="prompt-nav-num">{p.number}</span>
                <span className="prompt-nav-text">{plainPreview(p.text)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function VpnSelect({ modes, value, status, checking, onChange, onRefresh }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const current = (modes || []).find((m) => m.port === value);
  return (
    <div className="vpn-select" ref={ref}>
      <button type="button" className="vpn-trigger" onClick={() => setOpen(!open)}>
        <span className={'dot ' + statusDot(status?.[value], checking)} />
        <span className="vpn-value">{current?.name || 'VPN'}</span>
        <span className="caret">▾</span>
      </button>
      {open && (
        <div className="vpn-menu">
          <div className="vpn-menu-head">
            <span>подключения</span>
            <button type="button" onClick={onRefresh} disabled={checking}>
              {checking ? 'проверяю…' : 'проверить'}
            </button>
          </div>
          <div className="vpn-list">
            {(modes || []).map((m) => {
              const s = status?.[m.port];
              return (
                <button
                  type="button"
                  key={m.port}
                  className={'vpn-item' + (m.port === value ? ' active' : '')}
                  onClick={() => {
                    onChange(m.port);
                    setOpen(false);
                  }}
                >
                  <span className={'dot ' + statusDot(s, checking)} />
                  <span className="vpn-item-name">{m.name}</span>
                  <span className="vpn-item-meta">
                    {checking ? '…' : s ? (s.ok ? `${s.ms} мс` : 'нет связи') : '—'}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function ModelSelect({ models, value, provider, health, checking, onChange, onCheck }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const q = query.trim().toLowerCase();
  const filtered = (models || []).filter((m) => {
    if (!q) return true;
    return [m.id, m.name, m.canonical, m.provider].some((value) =>
      String(value || '').toLowerCase().includes(q),
    );
  });
  const groups = filtered.reduce((acc, m) => {
    const key = m.provider || 'jcode';
    (acc[key] ||= []).push(m);
    return acc;
  }, {});
  const currentKey = modelKey(provider, value);
  const currentHealth = health?.[currentKey];
  const currentChecking = Boolean(checking?.[currentKey]);
  const selected = (models || []).find(
    (m) => m.id === value && (!provider || m.provider === provider),
  );
  const selectedLabel = selected?.name || value;

  return (
    <div className="model-select" ref={ref}>
      <button
        type="button"
        className="model-trigger"
        onClick={() => setOpen(!open)}
        title={
          currentHealth?.error
            ? currentHealth.error
            : currentHealth?.state === 'ok'
              ? `модель отвечает, ${currentHealth.ms} мс`
              : 'состояние модели'
        }
      >
        <span className={'dot ' + modelDot(currentHealth, currentChecking)} />
        <span className="model-value">{selectedLabel || 'модель…'}</span>
        {provider && (
          <span className="model-provider" title={provider}>
            {provider}
          </span>
        )}
        <span className="caret">▾</span>
      </button>
      {open && (
        <div className="model-menu">
          <div className="model-menu-head">
            <span>модели</span>
            <button
              type="button"
              disabled={!value || currentChecking}
              onClick={() => onCheck?.(value, provider, true)}
            >
              {currentChecking ? 'проверяю…' : 'проверить'}
            </button>
          </div>
          <input
            className="model-search"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="поиск модели…"
          />
          <div className="model-list">
            {Object.entries(groups).map(([provider, items]) => (
              <div className="model-group" key={provider}>
                <div className="model-group-title">{provider} · {items.length}</div>
                {items.map((m) => {
                  const k = modelKey(provider, m.id);
                  const h = health?.[k];
                  const busy = Boolean(checking?.[k]);
                  return (
                    <div className={'model-row' + (m.id === value ? ' active' : '')} key={`${provider}/${m.id}`}>
                      <button
                        type="button"
                        className="model-pick"
                        title={[m.id, m.canonical, h?.error].filter(Boolean).join('\n')}
                        onClick={() => {
                          onChange(m.id, provider);
                          setOpen(false);
                          setQuery('');
                        }}
                      >
                        <span className={'dot ' + modelDot(h, busy)} />
                        <span className="model-name">{m.name || m.id}</span>
                        <span className="model-meta">{modelMeta(h, busy)}</span>
                      </button>
                      <button
                        type="button"
                        className="model-check"
                        title="проверить модель"
                        disabled={busy}
                        onClick={() => onCheck?.(m.id, provider, true)}
                      >
                        ↻
                      </button>
                    </div>
                  );
                })}
              </div>
            ))}
            {!filtered.length && <div className="model-empty">ничего не найдено</div>}
          </div>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [sessions, setSessions] = useState([]);
  const [activeId, setActiveId] = useState('');
  const [history, setHistory] = useState([]);
  const [draft, setDraft] = useState(emptyDraft());
  const [input, setInput] = useState('');
  const [models, setModels] = useState([]);
  const [currentModel, setCurrentModel] = useState('');
  const [modelProvider, setModelProvider] = useState('');
  const [modelHealth, setModelHealth] = useState({});
  const [modelChecking, setModelChecking] = useState({});
  const [contextWindow, setContextWindow] = useState(0);
  const [contextUsage, setContextUsage] = useState(null);
  const [contextInfo, setContextInfo] = useState(null);
  const [compacting, setCompacting] = useState(false);
  const [permission, setPermission] = useState(null);
  const [status, setStatus] = useState('');
  const [modelBusy, setModelBusy] = useState(false);
  const [restoring, setRestoring] = useState(() => {
    return Boolean(readSavedSession());
  });
  const [notice, setNotice] = useState('');
  const [vpnModes, setVpnModes] = useState([]);
  const [vpnPort, setVpnPort] = useState(0);
  const [vpnStatus, setVpnStatus] = useState({});
  const [vpnChecking, setVpnChecking] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [editingId, setEditingId] = useState('');
  const [editTitle, setEditTitle] = useState('');
  const [attachments, setAttachments] = useState([]);
  const [uploading, setUploading] = useState(0);
  const [dragging, setDragging] = useState(false);

  const wsRef = useRef(null);
  const seq = useRef(0);
  const pending = useRef(new Map());
  const activeRef = useRef('');
  const providerRef = useRef('');
  const contextInfoRef = useRef(null);
  const openSeq = useRef(0);
  const modelSeq = useRef(0);
  const creatingRef = useRef(false);
  const chatRef = useRef(null);
  const stickRef = useRef(true);
  const taRef = useRef(null);
  const fileInputRef = useRef(null);
  const msgRefs = useRef(new Map());
  const flashTimer = useRef(0);
  const attachTimer = useRef(0);
  const [flashIndex, setFlashIndex] = useState(-1);

  const userPrompts = useMemo(() => {
    const out = [];
    let number = 0;
    history.forEach((m, index) => {
      if (m.role !== 'user') return;
      const text = String(m.content ?? '');
      // The first message of every session is the injected <system-reminder>
      // block, and tool results also have role "user" on some providers.
      if (!text.trim() || text.startsWith('<system-reminder>')) return;
      number += 1;
      out.push({ index, number, text });
    });
    return out;
  }, [history]);

  const jumpToPrompt = useCallback((index) => {
    const el = msgRefs.current.get(index);
    if (!el) return;
    stickRef.current = false;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setFlashIndex(index);
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlashIndex(-1), 1600);
  }, []);

  useEffect(() => () => {
    clearTimeout(flashTimer.current);
    clearTimeout(attachTimer.current);
  }, []);

  useEffect(() => {
    providerRef.current = modelProvider;
  }, [modelProvider]);

  const call = useCallback((cmd, args = {}, timeoutMs = 45000) => {
    const id = ++seq.current;
    return new Promise((resolve, reject) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== 1) {
        reject(new Error('нет соединения с панелью'));
        return;
      }
      const timer = setTimeout(() => {
        pending.current.delete(id);
        reject(new Error(`таймаут запроса: ${cmd}`));
      }, timeoutMs);
      pending.current.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, cmd, args }));
      } catch (e) {
        clearTimeout(timer);
        pending.current.delete(id);
        reject(e);
      }
    });
  }, []);

  const settlePending = useCallback((error) => {
    for (const [, p] of pending.current) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    pending.current.clear();
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      const list = await call('list_sessions');
      setSessions(Array.isArray(list) ? list : []);
      return Array.isArray(list) ? list : [];
    } catch (e) {
      setNotice(String(e.message || e));
      return [];
    }
  }, [call]);

  const runVpnCheck = useCallback(async () => {
    setVpnChecking(true);
    try {
      const list = await call('vpn_check');
      const map = {};
      for (const item of list || []) map[item.port] = item;
      setVpnStatus(map);
    } catch (e) {
      setNotice(String(e.message || e));
    } finally {
      setVpnChecking(false);
    }
  }, [call]);

  const changeVpn = useCallback(
    async (port) => {
      const prev = vpnPort;
      setVpnPort(port);
      try {
        await call('vpn_set', { port });
        setNotice(`VPN: ${vpnModes.find((m) => m.port === port)?.name || port}`);
      } catch (e) {
        setVpnPort((cur) => (cur === port ? prev : cur));
        setNotice(String(e.message || e));
      }
    },
    [call, vpnModes, vpnPort],
  );

  const checkModel = useCallback(
    async (model, provider, force = false) => {
      if (!model) return;
      const key = modelKey(provider, model);
      setModelChecking((s) => ({ ...s, [key]: true }));
      try {
        const r = await call('model_check', { provider, model, force });
        setModelHealth((s) => ({ ...s, [key]: { ...r, at: Date.now() } }));
      } catch (e) {
        setModelHealth((s) => ({
          ...s,
          [key]: { state: 'bad', ok: false, ms: 0, error: String(e.message || e), at: Date.now() },
        }));
      } finally {
        setModelChecking((s) => {
          const next = { ...s };
          delete next[key];
          return next;
        });
      }
    },
    [call],
  );

  const refreshContext = useCallback(
    async (sessionId) => {
      if (!sessionId) return;
      try {
        const r = await call('context', { sessionId });
        if (sessionId !== activeRef.current) return;
        if (r?.contextWindow) setContextWindow(r.contextWindow);
        // After a compaction the last assistant row still carries the prompt
        // size of the pre-compaction turn (~270k). The daemon computes usage
        // from the summary plus the active tail; trust that number instead.
        const info = r?.compacted
          ? {
              compacted: true,
              usedTokens: Number(r.usedTokens) || 0,
              activeMessages: r.activeMessages,
              totalMessages: r.totalMessages,
            }
          : null;
        contextInfoRef.current = info;
        setContextInfo(info);
        if (info?.usedTokens > 0) setContextUsage({ input: info.usedTokens });
      } catch {
        // Busy sessions refuse runtime commands; the next turn will retry.
      }
    },
    [call],
  );

  const loadHistory = useCallback(
    async (sessionId) => {
      if (!sessionId) return;
      try {
        const h = await call('history', { sessionId });
        if (sessionId !== activeRef.current) return;
        const messages = Array.isArray(h) ? h : h?.messages || [];
        setHistory(messages);
        const usage = lastHistoryUsage(messages, providerRef.current);
        if (usage && !contextInfoRef.current?.compacted) setContextUsage(usage);
      } catch {
        // A running turn can refuse history; the next event reloads it.
      }
    },
    [call],
  );

  const compactNow = useCallback(async () => {
    if (!activeRef.current || compacting) return;
    const used = usageContextTokens(contextUsage, modelProvider);
    const ratio = contextWindow > 0 ? used / contextWindow : 0;
    // The daemon requires 10% context usage before a manual compaction. Asking
    // anyway produces an `invalid_request` with a long status block; explain
    // it locally instead of showing that error.
    if (used > 0 && contextWindow > 0 && ratio < 0.05) {
      setNotice(
        `Сжимать нечего: контекст ${(ratio * 100).toFixed(1)}% ` +
          `(${formatTokens(used)} из ${formatTokens(contextWindow)}). ` +
          'Сжатие включается, когда контекст заполнен хотя бы на 10%.',
      );
      return;
    }
    setCompacting(true);
    try {
      await call('compact', { sessionId: activeRef.current });
      setNotice('сжатие контекста запущено…');
    } catch (e) {
      const message = String(e?.message || e);
      const status = parseCompactStatus(message);
      if (status?.hasSummary) {
        setContextWindow(status.window || contextWindow);
        setContextUsage({ input: status.used });
        const info = {
          compacted: true,
          usedTokens: status.used,
          totalMessages: contextInfoRef.current?.totalMessages,
        };
        contextInfoRef.current = info;
        setContextInfo(info);
        setNotice(
          `Сжимать нечего: контекст ${status.percent.toFixed(1)}% ` +
            `(${formatTokens(status.used)} из ${formatTokens(status.window)}). ` +
            'Сжатие включается, когда контекст заполнен хотя бы на 10%.',
        );
      } else {
        const reason = compactRefusalReason(message);
        setNotice(reason ? `Сжимать нечего: ${reason}.` : message);
      }
    } finally {
      setCompacting(false);
    }
  }, [call, compacting, contextUsage, contextWindow, modelProvider]);

  const loadSessionData = useCallback(
    async (id, token, { withModels = true } = {}) => {
      if (!id || token !== openSeq.current) return;
      // History first: it is what the user is waiting to see. The model catalog
      // can be enriched from provider /models afterwards without blocking it.
      try {
        const h = await call('history', { sessionId: id });
        if (token !== openSeq.current) return;
        const messages = Array.isArray(h) ? h : h?.messages || [];
        setHistory(messages);
        const usage = lastHistoryUsage(messages, providerRef.current);
        if (usage && !contextInfoRef.current?.compacted) setContextUsage(usage);
      } catch {
        // Keep whatever is already on screen; a busy turn may refuse history
        // for a moment and the next event will resync it.
      }
      if (withModels) {
        try {
          const m = await call('models', { sessionId: id });
          if (token !== openSeq.current) return;
          setModels(Array.isArray(m?.models) ? m.models : []);
          setCurrentModel(m?.current || '');
          const provider = m?.provider || '';
          setModelProvider(provider);
        } catch {
          // The daemon may be rebuilding its model catalog; keep the previous
          // list instead of showing a transient error on every switch.
        }
      }
      refreshContext(id);
    },
    [call, refreshContext],
  );

  const openSession = useCallback(
    async (id) => {
      if (!id) return;
      const token = (openSeq.current += 1);
      const switching = id !== activeRef.current;
      clearTimeout(attachTimer.current);
      activeRef.current = id;
      setActiveId(id);
      setMenuOpen(false);
      if (switching) {
        setNotice('');
        setDraft(emptyDraft());
        setHistory([]);
        setPermission(null);
        setModelBusy(false);
        setContextWindow(0);
        setContextUsage(null);
        setContextInfo(null);
        contextInfoRef.current = null;
      }
      stickRef.current = true;

      const loadPeek = async () => {
        try {
          const h = await call('peek_history', { sessionId: id }, 8000);
          if (token !== openSeq.current) return;
          const messages = Array.isArray(h) ? h : h?.messages || [];
          if (messages.length) {
            setHistory(messages);
            const usage = lastHistoryUsage(messages, providerRef.current);
            if (usage && !contextInfoRef.current?.compacted) setContextUsage(usage);
          }
        } catch {
          /* keep whatever is already on screen */
        }
      };
      // Show the persisted transcript immediately; attaching can be blocked
      // while another connection owns the live session.
      void loadPeek();

      const retry = (attempt) => {
        if (token !== openSeq.current || activeRef.current !== id) return;
        const delay = attempt < 4 ? 500 * 2 ** attempt : 5000;
        attachTimer.current = setTimeout(async () => {
          if (token !== openSeq.current || activeRef.current !== id) return;
          try {
            const info = await call('attach', { sessionId: id }, 6000);
            if (token !== openSeq.current) return;
            setModelBusy(isBusyStatus(info?.status));
            storeSavedSession(id);
            setNotice('');
            await loadSessionData(id, token);
          } catch (e) {
            if (token !== openSeq.current) return;
            const message = String(e?.message || e);
            setNotice(message);
            if (isTransientAttachError(message) && attempt < 60) retry(attempt + 1);
          }
        }, delay);
      };

      try {
        const info = await call('attach', { sessionId: id }, 6000);
        if (token !== openSeq.current) return;
        setModelBusy(isBusyStatus(info?.status));
        storeSavedSession(id);
        setNotice('');
        await loadSessionData(id, token);
      } catch (e) {
        if (token !== openSeq.current) return;
        const message = String(e?.message || e);
        setNotice(message);
        if (isTransientAttachError(message)) {
          // The session is busy in another connection. The peek above already
          // restored the transcript; keep retrying the live attachment.
          retry(0);
        } else {
          // Deleted session or the daemon is unreachable.
          activeRef.current = '';
          setActiveId('');
          storeSavedSession('');
        }
      }
    },
    [call, loadSessionData],
  );

  const goHome = useCallback(() => {
    openSeq.current += 1;
    clearTimeout(attachTimer.current);
    activeRef.current = '';
    setActiveId('');
    setHistory([]);
    setDraft(emptyDraft());
    setPermission(null);
    setModelBusy(false);
    setStatus('');
    setRestoring(false);
    setMenuOpen(false);
    setContextWindow(0);
    setContextUsage(null);
    setContextInfo(null);
    contextInfoRef.current = null;
    storeSavedSession('');
  }, []);

  useEffect(() => {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws = null;
    let stopped = false;
    let reconnectTimer = 0;
    let attempt = 0;

    const scheduleReconnect = () => {
      if (stopped) return;
      const delay = Math.min(15000, 1000 * 2 ** Math.min(attempt, 4));
      attempt += 1;
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, delay);
    };

    const connect = () => {
      if (stopped) return;
      ws = new WebSocket(`${proto}//${location.host}/ws`);
      wsRef.current = ws;

      ws.onopen = async () => {
        attempt = 0;
        setNotice('');
        const list = await refreshSessions();
        call('vpn_modes')
          .then((r) => {
            setVpnModes(r?.modes || []);
            setVpnPort(r?.current || 0);
            runVpnCheck();
          })
          .catch(() => {});
        if (activeRef.current && list.some((s) => s.session_id === activeRef.current)) {
          // Re-attach after a reconnect so streaming resumes in this tab.
          await openSession(activeRef.current);
        } else if (!activeRef.current) {
          const saved = readSavedSession();
          if (saved && list.some((s) => s.session_id === saved)) {
            await openSession(saved);
          } else if (saved) {
            storeSavedSession('');
          }
        }
        setRestoring(false);
      };
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        settlePending(new Error('соединение с панелью потеряно'));
        setRestoring(false);
        if (stopped) return;
        setNotice('соединение с панелью потеряно — переподключаюсь…');
        scheduleReconnect();
      };
      ws.onerror = () => {
        /* onclose follows and schedules the reconnect */
      };

      ws.onmessage = onMessage;
    };

    const onMessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.id !== undefined && pending.current.has(msg.id)) {
        const p = pending.current.get(msg.id);
        pending.current.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error || 'request failed'));
        return;
      }
      if (msg.type === 'sessions') {
        setSessions(msg.sessions || []);
        return;
      }
      if (msg.type === 'notice') {
        setNotice(msg.text);
        return;
      }
      if (msg.type === 'vpn') {
        setVpnPort(msg.port);
        return;
      }
      if (msg.type !== 'event') return;

      const ev = msg.event || {};
      const sid = ev.session_id || msg.sessionId;
      if (sid && sid !== activeRef.current) return;

      switch (ev.ev) {
        case 'history': {
          const messages = ev.messages || [];
          setHistory(messages);
          const usage = lastHistoryUsage(messages, providerRef.current);
          if (usage) setContextUsage(usage);
          break;
        }
        case 'message_accepted':
          stickRef.current = true;
          setModelBusy(true);
          break;
        case 'text_delta':
          setModelBusy(true);
          setDraft((d) => ({ ...d, text: d.text + (ev.text || '') }));
          break;
        case 'reasoning_delta':
          setModelBusy(true);
          setDraft((d) => ({ ...d, reasoning: d.reasoning + (ev.text || '') }));
          break;
        case 'text_replace':
          setModelBusy(true);
          setDraft((d) => ({ ...d, text: ev.text || '' }));
          break;
        case 'tool_start':
          setModelBusy(true);
          setDraft((d) => ({
            ...d,
            tools: [...d.tools, { id: ev.call_id, name: ev.name, status: 'running', output: '' }],
          }));
          break;
        case 'tool_done':
          setDraft((d) => ({
            ...d,
            tools: d.tools.map((t) =>
              t.id === ev.call_id
                ? { ...t, status: ev.error ? 'error' : 'done', output: ev.output || ev.error || '' }
                : t,
            ),
          }));
          break;
        case 'permission_request':
          setPermission({ requestId: ev.request_id, tool: ev.tool_name, description: ev.description });
          break;
        case 'token_usage':
          setDraft((d) => ({ ...d, usage: ev }));
          setContextUsage(ev);
          if (ev.effective_budget) setContextWindow(Number(ev.effective_budget) || 0);
          break;
        case 'model_info':
          if (ev.provider) setModelProvider(ev.provider);
          if (ev.model) setCurrentModel(ev.model);
          if (ev.context_window) setContextWindow(Number(ev.context_window) || 0);
          refreshContext(activeRef.current);
          break;
        case 'model_changed':
          if (ev.model) setCurrentModel(ev.model);
          if (ev.context_window) setContextWindow(Number(ev.context_window) || 0);
          refreshContext(activeRef.current);
          break;
        case 'context_cap_changed':
          setContextWindow(Number(ev.effective_budget || ev.max_context_tokens) || 0);
          break;
        case 'compaction': {
          const post = Number(ev.post_tokens) || 0;
          if (post > 0) {
            const info = {
              compacted: true,
              usedTokens: post,
              activeMessages: ev.active_messages,
              totalMessages: contextInfoRef.current?.totalMessages,
            };
            contextInfoRef.current = info;
            setContextInfo(info);
            setContextUsage({ input: post });
          }
          if (ev.pre_tokens || post) {
            setNotice(`контекст сжат: ${formatTokens(ev.pre_tokens || 0)} → ${formatTokens(post)}`);
          }
          refreshContext(activeRef.current);
          break;
        }
        case 'compacted':
          refreshContext(activeRef.current);
          break;
        case 'models':
          setModels((ev.models || []).map((m) => (typeof m === 'string' ? { id: m, provider: 'jcode' } : m)));
          setCurrentModel((c) => ev.current || c);
          break;
        case 'session_status':
          // The daemon reports technical states ("attached", "active") that are
          // not worth showing; the footer is reserved for real problems.
          setModelBusy(isBusyStatus(ev.status));
          if (isBusyStatus(ev.status) || /^(active|attached|idle|ready|ok)$/i.test(String(ev.status || ''))) {
            setStatus('');
          } else {
            setStatus(ev.status || '');
          }
          break;
        case 'turn_done':
          setDraft((d) => {
            if (d.text.trim() || d.reasoning.trim() || d.tools.length) {
              setHistory((h) => [
                ...h,
                {
                  role: 'assistant',
                  content: d.text,
                  reasoning: d.reasoning,
                  tools: d.tools,
                  usage: d.usage,
                  timestamp: new Date().toISOString(),
                },
              ]);
            }
            return emptyDraft();
          });
          setStatus('');
          setModelBusy(false);
          refreshContext(activeRef.current);
          break;
        case 'turn_stopped':
          setStatus(ev.message || ev.reason || '');
          setDraft(emptyDraft());
          setModelBusy(false);
          // The daemon may have persisted a partial answer or the user message
          // for the failed turn, so re-sync instead of keeping a stale view.
          loadHistory(activeRef.current);
          refreshContext(activeRef.current);
          break;
        default:
          break;
      }
    };

    connect();

    return () => {
      stopped = true;
      clearTimeout(reconnectTimer);
      settlePending(new Error('страница закрыта'));
      try {
        ws?.close();
      } catch {
        /* already closed */
      }
      wsRef.current = null;
    };
  }, [refreshSessions, openSession, runVpnCheck, refreshContext, settlePending, loadHistory]);

  useEffect(() => {
    const el = chatRef.current;
    if (!el || !stickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [history, draft, modelBusy]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(''), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  useEffect(() => {
    if (!currentModel || !activeId) return;
    const provider = modelProvider || models.find((m) => m.id === currentModel)?.provider || '';
    const t = setTimeout(() => checkModel(currentModel, provider, false), 500);
    return () => clearTimeout(t);
  }, [currentModel, modelProvider, models, checkModel, activeId]);

  useEffect(() => {
    if (!currentModel || !activeId) return;
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      const provider = modelProvider || models.find((m) => m.id === currentModel)?.provider || '';
      checkModel(currentModel, provider, false);
    };
    const id = setInterval(tick, 60000);
    return () => clearInterval(id);
  }, [currentModel, modelProvider, models, checkModel, activeId]);

  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const max = 176;
    const h = Math.max(56, Math.min(el.scrollHeight, max));
    el.style.height = `${h}px`;
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }, [input]);

  const uploadFiles = useCallback(
    async (fileList) => {
      const files = Array.from(fileList || []);
      if (!files.length) return;
      const room = Math.max(0, 10 - attachments.length);
      if (!room) {
        setNotice('Можно прикрепить не больше 10 файлов к одному сообщению.');
        return;
      }
      for (const file of files.slice(0, room)) {
        if (file.size > MAX_UPLOAD_BYTES) {
          setNotice(`Файл «${file.name}» больше ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} МБ.`);
          continue;
        }
        setUploading((n) => n + 1);
        try {
          const response = await fetch('/upload', {
            method: 'POST',
            headers: {
              'x-filename': encodeURIComponent(file.name || 'file'),
              'content-type': file.type || 'application/octet-stream',
            },
            body: file,
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
          setAttachments((list) => [...list, data]);
        } catch (e) {
          setNotice(`Не удалось прикрепить «${file.name}»: ${e.message || e}`);
        } finally {
          setUploading((n) => n - 1);
        }
      }
    },
    [attachments.length],
  );

  const removeAttachment = (id) => {
    setAttachments((list) => list.filter((item) => item.id !== id));
  };

  const onFilesPicked = (event) => {
    // Snapshot the FileList before clearing the input: in Chrome the live
    // FileList is emptied together with the input value, which made every
    // file-picker selection silently do nothing.
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    void uploadFiles(files);
  };

  const onComposerPaste = (event) => {
    const files = event.clipboardData?.files;
    if (files?.length) {
      event.preventDefault();
      void uploadFiles(files);
    }
  };

  const onDragOver = (event) => {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    event.preventDefault();
    setDragging(true);
  };

  const onDragLeave = (event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false);
  };

  const onDrop = (event) => {
    event.preventDefault();
    setDragging(false);
    void uploadFiles(event.dataTransfer?.files);
  };

  const send = async () => {
    const text = input.trim();
    const pendingAttachments = attachments;
    if (uploading > 0) {
      setNotice('Файлы ещё загружаются, подождите пару секунд.');
      return;
    }
    if ((!text && !pendingAttachments.length) || !activeId) return;
    const target = activeId;
    const temp = `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const preview = [
      text,
      ...pendingAttachments.map((item) =>
        isImageAttachment(item)
          ? `![${String(item.name).replace(/[[\]]/g, '')}](${item.url})`
          : `📎 ${item.name}\n[открыть](${item.url})`,
      ),
    ]
      .filter(Boolean)
      .join('\n\n');
    setInput('');
    setAttachments([]);
    stickRef.current = true;
    setModelBusy(true);
    setHistory((h) => [
      ...h,
      {
        role: 'user',
        content: preview,
        attachments: pendingAttachments,
        _tmp: temp,
        timestamp: new Date().toISOString(),
      },
    ]);
    setDraft(emptyDraft());
    try {
      // 120 s: large images are base64-encoded, and the bridge may have to
      // re-attach a session after a daemon restart before accepting it.
      const result = await call(
        'send',
        {
          sessionId: target,
          content: text,
          attachments: pendingAttachments.map((item) => ({ id: item.id })),
        },
        120000,
      );
      if (result?.content) {
        setHistory((h) =>
          h.map((m) => (m._tmp === temp ? { ...m, content: result.content } : m)),
        );
      }
    } catch (e) {
      // The optimistic message never reached the daemon; drop it and give the
      // text and files back so nothing is lost.
      setHistory((h) => h.filter((m) => m._tmp !== temp));
      setInput((cur) => cur || text);
      setAttachments(pendingAttachments);
      setModelBusy(false);
      setNotice(String(e.message || e));
    }
  };

  const newSession = async () => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    setNotice('создаю сессию…');
    try {
      const s = await call('new_session', { workingDir: '/root' }, 60000);
      const id = s?.session_id || s?.session?.session_id;
      if (!id) throw new Error('сервер не вернул id новой сессии');
      await openSession(id);
      await refreshSessions();
      setNotice(`новая сессия: ${id}`);
    } catch (e) {
      setNotice(`не удалось создать сессию: ${e.message || e}`);
    } finally {
      creatingRef.current = false;
    }
  };

  const saveEdit = async () => {
    const id = editingId;
    if (!id) return;
    const title = editTitle.trim();
    // Clear before awaiting: the input's onBlur fires after Enter and would
    // otherwise send the same rename twice.
    setEditingId('');
    setEditTitle('');
    try {
      await call('rename', { sessionId: id, title: title || undefined });
      await refreshSessions();
    } catch (e) {
      setNotice(String(e.message || e));
    }
  };

  const removeSession = async (s) => {
    if (!window.confirm(`Удалить сессию «${s.title || s.session_id}»?`)) return;
    try {
      await call('delete', { sessionId: s.session_id });
      if (activeRef.current === s.session_id) {
        openSeq.current += 1;
        activeRef.current = '';
        setActiveId('');
        setHistory([]);
        setDraft(emptyDraft());
        setModelBusy(false);
        storeSavedSession('');
      }
      await refreshSessions();
    } catch (e) {
      setNotice(String(e.message || e));
    }
  };

  const decide = async (decision) => {
    if (!permission || !activeId) return;
    try {
      await call('permission', {
        sessionId: activeId,
        requestId: permission.requestId,
        decision,
      });
      setPermission(null);
    } catch (e) {
      // Keep the prompt visible so the decision can be retried.
      setNotice(String(e.message || e));
    }
  };

  const changeModel = useCallback(
    async (model, provider) => {
      if (!activeId || !model) return;
      const token = (modelSeq.current += 1);
      const prevModel = currentModel;
      const prevProvider = modelProvider;
      setCurrentModel(model);
      if (provider) setModelProvider(provider);
      checkModel(model, provider || modelProvider, true);
      try {
        await call('set_model', { sessionId: activeId, model }, 60000);
      } catch (e) {
        if (token === modelSeq.current) {
          setCurrentModel(prevModel);
          setModelProvider(prevProvider);
        }
        setNotice(String(e.message || e));
      }
    },
    [activeId, currentModel, modelProvider, call, checkModel],
  );

  return (
    <div className="app">
      <div className={'overlay' + (menuOpen ? ' show' : '')} onClick={() => setMenuOpen(false)} />
      <aside className={'sidebar' + (menuOpen ? ' open' : '')}>
        <div
          className="brand"
          role="button"
          tabIndex={0}
          title="на главную"
          onClick={goHome}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              goHome();
            }
          }}
        >
          jcode<span>·web</span>
          <button
            className="close-menu"
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen(false);
            }}
          >
            ✕
          </button>
        </div>
        <button className="new" onClick={newSession}>+ новая сессия</button>
        <div className="sessions">
          {sessions.map((s) => {
            const label = s.title || s.session_id.replace('session_', '').slice(0, 18);
            if (editingId === s.session_id) {
              return (
                <div className="session-row editing" key={s.session_id}>
                  <input
                    autoFocus
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                    onBlur={saveEdit}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') saveEdit();
                      if (e.key === 'Escape') {
                        setEditingId('');
                        setEditTitle('');
                      }
                    }}
                  />
                  <button className="icon" onClick={saveEdit} title="сохранить">✓</button>
                </div>
              );
            }
            return (
              <div className={'session-row' + (s.session_id === activeId ? ' active' : '')} key={s.session_id}>
                <button
                  className="session-open"
                  onClick={() => openSession(s.session_id)}
                  title={s.working_dir || s.session_id}
                >
                  <span className="dot" />
                  <span className="title">{label}</span>
                </button>
                <button
                  className="icon"
                  title="переименовать"
                  onClick={() => {
                    setEditingId(s.session_id);
                    setEditTitle(s.title || '');
                  }}
                >
                  ✎
                </button>
                <button className="icon danger" title="удалить" onClick={() => removeSession(s)}>
                  ✕
                </button>
              </div>
            );
          })}
        </div>
        <div className="foot">
          {status && <div className="status">{status}</div>}
          {notice && <div className="notice">{notice}</div>}
        </div>
      </aside>

      <main className="main">
        {!activeId ? (
          restoring ? (
            <div className="home-loading">загружаю сессию…</div>
          ) : (
            <HomePage
              sessions={sessions}
              onOpen={openSession}
              onNew={newSession}
              onMenu={() => setMenuOpen(true)}
            />
          )
        ) : (
          <>
        <header className="topbar">
          <button className="menu" onClick={() => setMenuOpen(!menuOpen)} title="сессии">
            ☰ <span className="menu-label">сессии</span>
          </button>
          <span className="cwd">{activeId || 'выберите сессию'}</span>
          <VpnSelect
            modes={vpnModes}
            value={vpnPort}
            status={vpnStatus}
            checking={vpnChecking}
            onChange={changeVpn}
            onRefresh={runVpnCheck}
          />
          <ModelSelect
            models={models}
            value={currentModel}
            provider={modelProvider}
            health={modelHealth}
            checking={modelChecking}
            onChange={changeModel}
            onCheck={checkModel}
          />
          <ContextMeter
            usage={contextUsage}
            contextWindow={contextWindow}
            provider={modelProvider}
            compaction={contextInfo}
          />
          <PromptNav prompts={userPrompts} onJump={jumpToPrompt} />
          <button
            onClick={compactNow}
            disabled={modelBusy || compacting}
            title="сжать контекст"
          >
            {compacting ? 'сжимаю…' : 'сжать'}
          </button>
          <button
            onClick={() => call('cancel', { sessionId: activeId }).catch((e) => setNotice(String(e.message || e)))}
            title="остановить"
          >
            стоп
          </button>
        </header>

        <div
          className="chat"
          ref={chatRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
        >
          {history.map((m, i) => (
            <div
              key={i}
              ref={(el) => {
                if (el) msgRefs.current.set(i, el);
                else msgRefs.current.delete(i);
              }}
              className={`msg ${m.role}${flashIndex === i ? ' flash' : ''}`}
            >
              <div className="role">
                {m.role === 'user' ? 'вы' : m.role === 'assistant' ? 'агент' : 'инструмент'}
                {m.role === 'tool' && toolDisplay(m.tool) ? ` · ${toolDisplay(m.tool)}` : ''}
                {m.timestamp ? <span className="msg-time">{formatTimestamp(m.timestamp)}</span> : null}
              </div>
              {m.reasoning ? (
                <details className="thinking">
                  <summary>размышление</summary>
                  <pre>{m.reasoning}</pre>
                </details>
              ) : null}
              {m.role === 'tool' || m.role === 'user' || String(m.content ?? '').trim() ? (
                <div className="content">
                  {m.role === 'tool' ? (
                    <details className="tool-result">
                      <summary>
                        {diffBadge(m.content) ? 'изменения' : 'вывод инструмента'} ·{' '}
                        {String(m.content ?? '').length.toLocaleString()} симв.
                        <DiffBadge totals={diffBadge(m.content)} />
                        {m.tool_duration_ms
                          ? ` · ${(Number(m.tool_duration_ms) / 1000).toFixed(2)} с`
                          : ''}
                      </summary>
                      <ToolOutput text={m.content} />
                    </details>
                  ) : (
                    <RichText text={m.content} />
                  )}
                </div>
              ) : null}
              {m.tools?.length > 0 && (
                <div className="tools">
                  {m.tools.map((t, j) => (
                    <details key={j} className={'tool ' + t.status}>
                      <summary>
                        {t.status === 'running' ? '⋯' : '✓'} {toolDisplay(t.name)}
                        <DiffBadge totals={diffBadge(t.output)} />
                      </summary>
                      <ToolOutput text={t.output} />
                    </details>
                  ))}
                </div>
              )}
            </div>
          ))}

          {(modelBusy || draft.text || draft.reasoning || draft.tools.length > 0) && (
            <div className="msg assistant live">
              <div className="role">агент</div>
              {modelBusy && (
                <div className="activity">
                  <span className="activity-dot" />
                  {draft.tools.some((t) => t.status === 'running')
                    ? 'выполняет инструмент…'
                    : draft.text
                      ? 'модель пишет ответ…'
                      : 'модель думает…'}
                </div>
              )}
              {draft.reasoning && (
                <details className="thinking live" open>
                  <summary>размышление</summary>
                  <pre>{draft.reasoning}</pre>
                </details>
              )}
              {draft.tools.map((t, j) => (
                <details key={j} className={'tool ' + t.status}>
                  <summary>
                    {t.status === 'running' ? '⋯' : '✓'} {toolDisplay(t.name)}
                    <DiffBadge totals={diffBadge(t.output)} />
                  </summary>
                  <ToolOutput text={t.output} />
                </details>
              ))}
              <div className="content">
                {draft.text ? <RichText text={draft.text} /> : !modelBusy ? <span className="muted">…</span> : null}
              </div>
              {draft.usage && (
                <div className="usage">
                  in{' '}
                  {Number(draft.usage.input ?? draft.usage.prompt_tokens ?? 0).toLocaleString()} · out{' '}
                  {Number(draft.usage.output ?? draft.usage.output_tokens ?? 0).toLocaleString()} · cache{' '}
                  {Number(
                    draft.usage.cache_read_input ?? draft.usage.cache_read_input_tokens ?? 0,
                  ).toLocaleString()}
                </div>
              )}
            </div>
          )}

          {permission && (
            <div className="permission">
              <div><b>Разрешение:</b> {permission.tool} — {permission.description}</div>
              <div className="row">
                <button onClick={() => decide('allow')}>разрешить</button>
                <button onClick={() => decide('allow_always')}>всегда</button>
                <button onClick={() => decide('deny')}>отклонить</button>
              </div>
            </div>
          )}

        </div>

        <div
          className={`composer${dragging ? ' dragging' : ''}`}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
        >
          {attachments.length > 0 || uploading > 0 ? (
            <div className="attach-list">
              {attachments.map((item) => (
                <div className="attach-chip" key={item.id}>
                  {isImageAttachment(item) ? (
                    <img className="attach-thumb" src={item.url} alt={item.name} />
                  ) : (
                    <span className="attach-icon">{attachmentIcon(item)}</span>
                  )}
                  <span className="attach-meta">
                    <span className="attach-name" title={item.name}>
                      {item.name}
                    </span>
                    <span className="attach-size">
                      {item.sizeLabel || item.type || 'файл'}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="attach-remove"
                    title="убрать"
                    onClick={() => removeAttachment(item.id)}
                  >
                    ×
                  </button>
                </div>
              ))}
              {uploading > 0 ? (
                <span className="attach-uploading">загрузка… {uploading}</span>
              ) : null}
            </div>
          ) : null}
          <input
            ref={fileInputRef}
            className="file-input"
            type="file"
            multiple
            onChange={onFilesPicked}
          />
          <div className="composer-row">
            <button
              type="button"
              className="attach"
              title="прикрепить изображение или файл"
              onClick={() => fileInputRef.current?.click()}
            >
              📎
            </button>
            <textarea
              ref={taRef}
              value={input}
              placeholder={activeId ? 'сообщение…' : 'сначала выберите сессию'}
              onChange={(e) => setInput(e.target.value)}
              onPaste={onComposerPaste}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
            />
            <button
              className="send"
              onClick={send}
              disabled={!activeId || uploading > 0 || (!input.trim() && !attachments.length)}
            >
              отправить
            </button>
          </div>
        </div>
          </>
        )}
      </main>
      {notice ? (
        <div className="toast" role="status">
          {notice}
        </div>
      ) : null}
    </div>
  );
}
