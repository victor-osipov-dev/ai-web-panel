import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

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

function isAnthropicProvider(provider) {
  return /anthropic|claude/i.test(String(provider || ''));
}

function usageContextTokens(usage, provider) {
  if (!usage) return 0;
  const prompt = Number(usage.prompt_tokens ?? usage.total_input_tokens);
  if (Number.isFinite(prompt) && prompt > 0) return prompt;
  const input = Number(usage.input ?? usage.input_tokens ?? 0) || 0;
  const cacheRead = Number(usage.cache_read_input ?? usage.cache_read_input_tokens ?? 0) || 0;
  const cacheCreate = Number(usage.cache_creation_input ?? usage.cache_creation_input_tokens ?? 0) || 0;
  return isAnthropicProvider(provider) ? input + cacheRead + cacheCreate : input;
}

function lastHistoryUsage(messages, provider) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== 'assistant') continue;
    const candidates = [m.usage, m.response_stats, m.token_usage].filter(Boolean);
    for (const usage of candidates) {
      if (usageContextTokens(usage, provider) > 0) return usage;
    }
  }
  return null;
}

function ContextMeter({ usage, contextWindow, provider }) {
  const used = usageContextTokens(usage, provider);
  if (!used && !contextWindow) return null;
  const ratio = contextWindow > 0 ? Math.min(used / contextWindow, 1) : 0;
  const percent = contextWindow > 0 ? Math.round(ratio * 100) : 0;
  const level = percent >= 90 ? 'bad' : percent >= 70 ? 'warn' : '';
  const cacheRead = Number(usage?.cache_read_input ?? usage?.cache_read_input_tokens ?? 0) || 0;
  const output = Number(usage?.output ?? usage?.output_tokens ?? 0) || 0;
  const title = contextWindow > 0
    ? `контекст: ${used.toLocaleString()} из ${contextWindow.toLocaleString()} токенов (${percent}%)\n` +
      `ответ: ${output.toLocaleString()}, из кэша: ${cacheRead.toLocaleString()}`
    : `контекст: ${used.toLocaleString()} токенов, лимит неизвестен`;
  return (
    <div className={`ctx ${level}`} title={title}>
      <span className="ctx-label">контекст</span>
      <span className="ctx-bar">
        <span className="ctx-fill" style={{ width: `${contextWindow > 0 ? Math.max(percent, used ? 2 : 0) : 100}%` }} />
      </span>
      <span className="ctx-text">
        {contextWindow > 0 ? `${percent}% · ${formatTokens(used)} / ${formatTokens(contextWindow)}` : formatTokens(used)}
      </span>
    </div>
  );
}

function isBusyStatus(status) {
  return /^(processing|busy|working|streaming|thinking|running)$/i.test(String(status || ''));
}

function renderBold(text, prefix = 'b') {
  const source = String(text ?? '');
  const parts = [];
  let pos = 0;
  let key = 0;
  while (pos < source.length) {
    const start = source.indexOf('**', pos);
    if (start < 0) {
      parts.push(source.slice(pos));
      break;
    }
    const end = source.indexOf('**', start + 2);
    if (end < 0) {
      parts.push(source.slice(pos));
      break;
    }
    if (start > pos) parts.push(source.slice(pos, start));
    const bold = source.slice(start + 2, end);
    if (bold) parts.push(<strong key={`${prefix}-${key++}`}>{bold}</strong>);
    else parts.push('****');
    pos = end + 2;
  }
  return parts;
}

function RichText({ text }) {
  const source = String(text ?? '');
  const nodes = [];
  let pos = 0;
  let block = 0;
  let textBlock = 0;
  while (pos <= source.length) {
    const start = source.indexOf('```', pos);
    if (start < 0) {
      nodes.push(...renderBold(source.slice(pos), `t${textBlock++}`));
      break;
    }
    const lineEnd = source.indexOf('\n', start + 3);
    if (lineEnd < 0) {
      nodes.push(...renderBold(source.slice(pos), `t${textBlock++}`));
      break;
    }
    const close = source.indexOf('```', lineEnd + 1);
    if (close < 0) {
      nodes.push(...renderBold(source.slice(pos), `t${textBlock++}`));
      break;
    }
    if (start > pos) nodes.push(...renderBold(source.slice(pos, start), `t${textBlock++}`));
    const lang = source.slice(start + 3, lineEnd).trim().split(/\s+/)[0] || '';
    const code = source.slice(lineEnd + 1, close).replace(/\n$/, '');
    const lines = code ? code.split('\n').length : 0;
    nodes.push(
      <details className="code-block" key={`code-${block++}`}>
        <summary>
          {lang || 'код'} <span className="code-meta">{lines} стр.</span>
        </summary>
        <pre>{code}</pre>
      </details>,
    );
    pos = close + 3;
  }
  return <>{nodes}</>;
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
  const filtered = (models || []).filter(
    (m) => !q || String(m.id || '').toLowerCase().includes(q) || String(m.provider || '').toLowerCase().includes(q),
  );
  const groups = filtered.reduce((acc, m) => {
    const key = m.provider || 'jcode';
    (acc[key] ||= []).push(m);
    return acc;
  }, {});
  const currentKey = modelKey(provider, value);
  const currentHealth = health?.[currentKey];
  const currentChecking = Boolean(checking?.[currentKey]);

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
        <span className="model-value">{value || 'модель…'}</span>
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
                <div className="model-group-title">{provider}</div>
                {items.map((m) => {
                  const k = modelKey(provider, m.id);
                  const h = health?.[k];
                  const busy = Boolean(checking?.[k]);
                  return (
                    <div className={'model-row' + (m.id === value ? ' active' : '')} key={`${provider}/${m.id}`}>
                      <button
                        type="button"
                        className="model-pick"
                        title={h?.error || m.id}
                        onClick={() => {
                          onChange(m.id, provider);
                          setOpen(false);
                          setQuery('');
                        }}
                      >
                        <span className={'dot ' + modelDot(h, busy)} />
                        <span className="model-name">{m.id}</span>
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

  const wsRef = useRef(null);
  const seq = useRef(0);
  const pending = useRef(new Map());
  const activeRef = useRef('');
  const providerRef = useRef('');
  const chatRef = useRef(null);
  const stickRef = useRef(true);
  const taRef = useRef(null);
  const msgRefs = useRef(new Map());
  const flashTimer = useRef(0);
  const [flashIndex, setFlashIndex] = useState(-1);

  const userPrompts = useMemo(() => {
    const out = [];
    let number = 0;
    history.forEach((m, index) => {
      if (m.role !== 'user') return;
      number += 1;
      out.push({ index, number, text: String(m.content ?? '') });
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

  useEffect(() => () => clearTimeout(flashTimer.current), []);

  useEffect(() => {
    providerRef.current = modelProvider;
  }, [modelProvider]);

  const call = useCallback((cmd, args = {}) => {
    const id = ++seq.current;
    return new Promise((resolve, reject) => {
      pending.current.set(id, { resolve, reject });
      wsRef.current?.send(JSON.stringify({ id, cmd, args }));
    });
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
      setVpnPort(port);
      try {
        await call('vpn_set', { port });
        setNotice(`VPN: ${vpnModes.find((m) => m.port === port)?.name || port}`);
      } catch (e) {
        setNotice(String(e.message || e));
      }
    },
    [call, vpnModes],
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
        if (sessionId === activeRef.current && r?.contextWindow) setContextWindow(r.contextWindow);
      } catch {
        // Busy sessions refuse runtime commands; the next turn will retry.
      }
    },
    [call],
  );

  const compactNow = useCallback(async () => {
    if (!activeRef.current || compacting) return;
    setCompacting(true);
    try {
      await call('compact', { sessionId: activeRef.current });
      setNotice('сжатие контекста запущено…');
    } catch (e) {
      setNotice(String(e.message || e));
    } finally {
      setCompacting(false);
    }
  }, [call, compacting]);

  const openSession = useCallback(
    async (id) => {
      if (!id) return;
      activeRef.current = id;
      setActiveId(id);
      setMenuOpen(false);
      setNotice('');
      setDraft(emptyDraft());
      setHistory([]);
      setPermission(null);
      setModelBusy(false);
      setContextWindow(0);
      setContextUsage(null);
      stickRef.current = true;
      try {
        const info = await call('attach', { sessionId: id });
        setModelBusy(isBusyStatus(info?.status));
        storeSavedSession(id);
        const h = await call('history', { sessionId: id });
        const messages = Array.isArray(h) ? h : h?.messages || [];
        setHistory(messages);
        try {
          const m = await call('models', { sessionId: id });
          setModels(Array.isArray(m?.models) ? m.models : []);
          setCurrentModel(m?.current || '');
          const provider = m?.provider || '';
          setModelProvider(provider);
          setContextUsage(lastHistoryUsage(messages, provider));
        } catch {
          // The daemon may be rebuilding its model catalog; keep the previous
          // list instead of showing a transient error on every switch.
        }
        refreshContext(id);
      } catch (e) {
        setNotice(String(e.message || e));
      }
    },
    [call, refreshContext],
  );

  const goHome = useCallback(() => {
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
    storeSavedSession('');
  }, []);

  useEffect(() => {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    wsRef.current = ws;

    ws.onopen = async () => {
      const list = await refreshSessions();
      call('vpn_modes')
        .then((r) => {
          setVpnModes(r?.modes || []);
          setVpnPort(r?.current || 0);
          runVpnCheck();
        })
        .catch(() => {});
      const saved = readSavedSession();
      if (saved && !activeRef.current && list.some((s) => s.session_id === saved)) {
        await openSession(saved);
      } else if (saved && !list.some((s) => s.session_id === saved)) {
        storeSavedSession('');
      }
      setRestoring(false);
    };
    ws.onclose = () => {
      setRestoring(false);
      setNotice('connection lost — reload the page');
    };
    ws.onerror = () => {
      setRestoring(false);
      setNotice('websocket error');
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.id !== undefined && pending.current.has(msg.id)) {
        const p = pending.current.get(msg.id);
        pending.current.delete(msg.id);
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
        case 'compaction':
          if (ev.pre_tokens || ev.post_tokens) {
            setNotice(`контекст сжат: ${formatTokens(ev.pre_tokens || 0)} → ${formatTokens(ev.post_tokens || 0)}`);
          }
          refreshContext(activeRef.current);
          break;
        case 'compacted':
          refreshContext(activeRef.current);
          break;
        case 'models':
          setModels((ev.models || []).map((m) => (typeof m === 'string' ? { id: m, provider: 'jcode' } : m)));
          setCurrentModel((c) => ev.current || c);
          break;
        case 'session_status':
          setStatus(ev.status || '');
          setModelBusy(isBusyStatus(ev.status));
          break;
        case 'turn_done':
          setDraft((d) => {
            if (d.text.trim() || d.reasoning.trim() || d.tools.length) {
              setHistory((h) => [
                ...h,
                { role: 'assistant', content: d.text, reasoning: d.reasoning, tools: d.tools, usage: d.usage },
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
          refreshContext(activeRef.current);
          break;
        default:
          break;
      }
    };

    return () => {
      ws.close();
      wsRef.current = null;
    };
  }, [refreshSessions, openSession, runVpnCheck, refreshContext]);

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
    if (!currentModel) return;
    const provider = modelProvider || models.find((m) => m.id === currentModel)?.provider || '';
    const t = setTimeout(() => checkModel(currentModel, provider, false), 500);
    return () => clearTimeout(t);
  }, [currentModel, modelProvider, models, checkModel]);

  useEffect(() => {
    if (!currentModel) return;
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      const provider = modelProvider || models.find((m) => m.id === currentModel)?.provider || '';
      checkModel(currentModel, provider, false);
    };
    const id = setInterval(tick, 60000);
    return () => clearInterval(id);
  }, [currentModel, modelProvider, models, checkModel]);

  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const max = 176;
    const h = Math.max(56, Math.min(el.scrollHeight, max));
    el.style.height = `${h}px`;
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }, [input]);

  const send = async () => {
    const text = input.trim();
    if (!text || !activeId) return;
    setInput('');
    setHistory((h) => [...h, { role: 'user', content: text }]);
    setDraft(emptyDraft());
    try {
      await call('send', { sessionId: activeId, content: text });
    } catch (e) {
      setNotice(String(e.message || e));
    }
  };

  const newSession = async () => {
    try {
      setNotice('создаю сессию…');
      const s = await call('new_session', { workingDir: '/root' });
      const id = s?.session_id || s?.session?.session_id;
      if (!id) throw new Error('сервер не вернул id новой сессии');
      // Switch immediately, before any optional cleanup step can fail.
      activeRef.current = id;
      setActiveId(id);
      setMenuOpen(false);
      setHistory([]);
      setDraft(emptyDraft());
      stickRef.current = true;
      await call('attach', { sessionId: id });
      await refreshSessions();
      await openSession(id);
      setNotice(`новая сессия: ${id}`);
    } catch (e) {
      setNotice(`не удалось создать сессию: ${e.message || e}`);
    }
  };

  const saveEdit = async () => {
    if (!editingId) return;
    const title = editTitle.trim();
    try {
      await call('rename', { sessionId: editingId, title: title || undefined });
      await refreshSessions();
    } catch (e) {
      setNotice(String(e.message || e));
    } finally {
      setEditingId('');
      setEditTitle('');
    }
  };

  const removeSession = async (s) => {
    if (!window.confirm(`Удалить сессию «${s.title || s.session_id}»?`)) return;
    try {
      await call('delete', { sessionId: s.session_id });
      if (activeRef.current === s.session_id) {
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
    } catch (e) {
      setNotice(String(e.message || e));
    }
    setPermission(null);
  };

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
            onChange={(model, provider) => {
              setCurrentModel(model);
              if (provider) setModelProvider(provider);
              checkModel(model, provider || modelProvider, true);
              call('set_model', { sessionId: activeId, model }).catch((err) =>
                setNotice(String(err.message || err)),
              );
            }}
            onCheck={checkModel}
          />
          <ContextMeter usage={contextUsage} contextWindow={contextWindow} provider={modelProvider} />
          <PromptNav prompts={userPrompts} onJump={jumpToPrompt} />
          <button
            onClick={compactNow}
            disabled={modelBusy || compacting}
            title="сжать контекст"
          >
            {compacting ? 'сжимаю…' : 'сжать'}
          </button>
          <button onClick={() => call('cancel', { sessionId: activeId })} title="остановить">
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
              <div className="role">{m.role === 'user' ? 'вы' : m.role === 'assistant' ? 'агент' : m.role}</div>
              <div className="content">
                {m.role === 'tool' ? String(m.content ?? '') : <RichText text={m.content} />}
              </div>
              {m.reasoning && <details className="thinking"><summary>размышление</summary><pre>{m.reasoning}</pre></details>}
              {m.tools?.length > 0 && (
                <div className="tools">
                  {m.tools.map((t, j) => (
                    <details key={j} className={'tool ' + t.status}>
                      <summary>{t.status === 'running' ? '⋯' : '✓'} {t.name}</summary>
                      <pre>{String(t.output).slice(0, 4000)}</pre>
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
              {draft.reasoning && <details className="thinking"><summary>размышление</summary><pre>{draft.reasoning}</pre></details>}
              {draft.tools.map((t, j) => (
                <details key={j} className={'tool ' + t.status}>
                  <summary>{t.status === 'running' ? '⋯' : '✓'} {t.name}</summary>
                  <pre>{String(t.output).slice(0, 4000)}</pre>
                </details>
              ))}
              <div className="content">
                {draft.text ? <RichText text={draft.text} /> : !modelBusy ? <span className="muted">…</span> : null}
              </div>
              {draft.usage && (
                <div className="usage">
                  in {draft.usage.input} · out {draft.usage.output} · cache {draft.usage.cache_read_input || 0}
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

        <div className="composer">
          <textarea
            ref={taRef}
            value={input}
            placeholder={activeId ? 'сообщение…' : 'сначала выберите сессию'}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
          />
          <button className="send" onClick={send} disabled={!activeId || !input.trim()}>
            отправить
          </button>
        </div>
          </>
        )}
      </main>
    </div>
  );
}
