/**
 * Tiny, dependency-free code and diff formatting helpers.
 *
 * This is not a full syntax highlighter: it colours the tokens that carry
 * meaning in agent answers (comments, strings, numbers, keywords, function
 * calls) and leaves everything else as plain text. Diffs get their own
 * line-based viewer with per-file add/remove totals.
 */

const ALIASES = {
  js: 'js',
  javascript: 'js',
  jsx: 'js',
  mjs: 'js',
  cjs: 'js',
  node: 'js',
  ts: 'ts',
  typescript: 'ts',
  tsx: 'ts',
  py: 'python',
  python3: 'python',
  python: 'python',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  console: 'bash',
  bash: 'bash',
  yml: 'yaml',
  yaml: 'yaml',
  rs: 'rust',
  rust: 'rust',
  go: 'go',
  golang: 'go',
  json: 'json',
  jsonc: 'json',
  css: 'css',
  scss: 'css',
  html: 'html',
  xml: 'html',
  sql: 'sql',
  diff: 'diff',
  patch: 'diff',
  udiff: 'diff',
};

const C_LIKE = new Set(['js', 'ts', 'rust', 'go', 'css']);
const HASH_COMMENT = new Set(['python', 'bash', 'yaml']);

const KEYWORDS = {
  js: new Set([
    'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
    'default', 'delete', 'do', 'else', 'export', 'extends', 'finally', 'for',
    'from', 'function', 'get', 'if', 'import', 'in', 'instanceof', 'let', 'new',
    'of', 'return', 'set', 'static', 'super', 'switch', 'this', 'throw', 'try',
    'typeof', 'var', 'void', 'while', 'yield', 'true', 'false', 'null',
    'undefined', 'interface', 'type', 'enum', 'implements', 'readonly', 'public',
    'private', 'protected', 'abstract', 'declare', 'namespace', 'satisfies',
  ]),
  ts: new Set([
    'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
    'default', 'delete', 'do', 'else', 'export', 'extends', 'finally', 'for',
    'from', 'function', 'get', 'if', 'import', 'in', 'instanceof', 'let', 'new',
    'of', 'return', 'set', 'static', 'super', 'switch', 'this', 'throw', 'try',
    'typeof', 'var', 'void', 'while', 'yield', 'true', 'false', 'null',
    'undefined', 'interface', 'type', 'enum', 'implements', 'readonly', 'public',
    'private', 'protected', 'abstract', 'declare', 'namespace', 'satisfies',
  ]),
  python: new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def',
    'del', 'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global',
    'if', 'import', 'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass',
    'raise', 'return', 'True', 'try', 'while', 'with', 'yield',
  ]),
  bash: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'do', 'done', 'case',
    'esac', 'function', 'in', 'return', 'exit', 'export', 'local', 'readonly',
    'set', 'unset', 'shift', 'source', 'alias', 'echo', 'cd', 'pwd', 'test',
  ]),
  rust: new Set([
    'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else',
    'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop',
    'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static',
    'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while',
  ]),
  go: new Set([
    'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else',
    'fallthrough', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'map',
    'package', 'range', 'return', 'select', 'struct', 'switch', 'type', 'var',
    'true', 'false', 'nil',
  ]),
  sql: new Set([
    'select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set',
    'delete', 'create', 'table', 'alter', 'drop', 'join', 'left', 'right',
    'inner', 'outer', 'on', 'group', 'by', 'order', 'having', 'limit', 'offset',
    'and', 'or', 'not', 'null', 'as', 'distinct',
  ]),
};

const EXTRA_WORDS = {
  bash: new Set([
    'sudo', 'apt', 'apt-get', 'npm', 'npx', 'node', 'git', 'docker', 'systemctl',
    'journalctl', 'curl', 'wget', 'mkdir', 'rm', 'cp', 'mv', 'cat', 'grep', 'sed',
    'awk', 'chmod', 'chown', 'tar', 'zip', 'unzip', 'python', 'python3', 'pip',
  ]),
};

export function normalizeLang(lang) {
  const key = String(lang ?? '').trim().toLowerCase().replace(/^language-/, '');
  return ALIASES[key] || key;
}

/** Split one code line into `{ text, cls }` tokens. */
function tokenizeLine(line, lang, state) {
  const tokens = [];
  let plain = '';
  const flush = () => {
    if (plain) {
      tokens.push({ text: plain, cls: '' });
      plain = '';
    }
  };
  const push = (text, cls) => {
    flush();
    tokens.push({ text, cls });
  };

  const keywords = KEYWORDS[lang];
  const extras = EXTRA_WORDS[lang];
  let index = 0;

  while (index < line.length) {
    if (state.blockComment) {
      const end = line.indexOf('*/', index);
      if (end < 0) {
        push(line.slice(index), 'comment');
        index = line.length;
        break;
      }
      push(line.slice(index, end + 2), 'comment');
      index = end + 2;
      state.blockComment = false;
      continue;
    }

    if (C_LIKE.has(lang) && line.startsWith('/*', index)) {
      const end = line.indexOf('*/', index + 2);
      if (end < 0) {
        push(line.slice(index), 'comment');
        state.blockComment = true;
        index = line.length;
        break;
      }
      push(line.slice(index, end + 2), 'comment');
      index = end + 2;
      continue;
    }

    if (lang === 'html' && line.startsWith('<!--', index)) {
      const end = line.indexOf('-->', index + 4);
      if (end < 0) {
        push(line.slice(index), 'comment');
        index = line.length;
        break;
      }
      push(line.slice(index, end + 3), 'comment');
      index = end + 3;
      continue;
    }

    const hashComment =
      HASH_COMMENT.has(lang) &&
      line[index] === '#' &&
      (lang === 'python' || index === 0 || /\s/.test(line[index - 1]));
    const lineComment =
      (C_LIKE.has(lang) && line.startsWith('//', index)) ||
      hashComment ||
      (lang === 'sql' && line.startsWith('--', index));
    if (lineComment) {
      push(line.slice(index), 'comment');
      index = line.length;
      break;
    }

    const quote = line[index];
    if (quote === '"' || quote === "'" || quote === '`') {
      let end = index + 1;
      while (end < line.length) {
        if (line[end] === '\\') {
          end += 2;
          continue;
        }
        if (line[end] === quote) {
          end += 1;
          break;
        }
        end += 1;
      }
      push(line.slice(index, end), 'string');
      index = end;
      continue;
    }

    const number = /^(?:0x[0-9a-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i.exec(line.slice(index));
    if (number && !/[A-Za-z0-9_$]/.test(line[index - 1] || '')) {
      push(number[0], 'number');
      index += number[0].length;
      continue;
    }

    const word = /^[A-Za-z_$][\w$]*/.exec(line.slice(index));
    if (word) {
      const value = word[0];
      let cls = '';
      if (keywords?.has(value) || extras?.has(value)) cls = 'keyword';
      else if (line[index + value.length] === '(') cls = 'fn';
      else if (
        (lang === 'json' || lang === 'yaml') &&
        /^\s*:/.test(line.slice(index + value.length))
      ) {
        cls = 'key';
      }
      push(value, cls);
      index += value.length;
      continue;
    }

    plain += line[index];
    index += 1;
  }

  flush();
  return tokens.length ? tokens : [{ text: '', cls: '' }];
}

/** Return one token array per line; the concatenated text equals the input. */
export function highlightCode(code, lang = '') {
  const normalized = normalizeLang(lang);
  const state = { blockComment: false };
  return String(code ?? '')
    .split('\n')
    .map((line) => tokenizeLine(line, normalized, state));
}

function hasUnifiedDiff(text) {
  return (
    /(^|\n)diff --git /.test(text) ||
    /(^|\n)@@ -\d/.test(text) ||
    (/(^|\n)--- \S/.test(text) && /(^|\n)\+\+\+ \S/.test(text))
  );
}

/** `Edited /path: ...` output uses "123- old" / "123+ new" lines. */
function hasCompactDiff(text) {
  let hits = 0;
  for (const line of String(text ?? '').split('\n')) {
    if (/^\d+[-+]\s/.test(line)) hits += 1;
    if (hits >= 2) return true;
  }
  return false;
}

export function isDiffBlock(lang, code) {
  const key = normalizeLang(lang);
  if (key === 'diff') return true;
  const text = String(code ?? '');
  return hasUnifiedDiff(text) || hasCompactDiff(text);
}

export function looksLikeDiff(text) {
  return isDiffBlock('', text);
}

function shortPath(value) {
  const path = String(value || '').replace(/^[ab]\//, '');
  const parts = path.split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path;
}

/** Per-file added/removed line totals for a unified or compact tool diff. */
export function diffStats(code) {
  const text = String(code ?? '');
  const files = [];
  let current = null;
  const startFile = (path) => {
    current = { path: String(path || 'файл'), add: 0, del: 0 };
    files.push(current);
  };

  if (hasUnifiedDiff(text)) {
    for (const line of text.split('\n')) {
      const git = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (git) {
        startFile(git[2]);
        continue;
      }
      const plus = line.match(/^\+\+\+ (?:b\/)?(.+)$/);
      if (plus && plus[1] !== '/dev/null') {
        if (!current || current.path !== plus[1]) startFile(plus[1]);
        continue;
      }
      if (/^--- /.test(line)) continue;
      if (!current) continue;
      if (line.startsWith('+')) current.add += 1;
      else if (line.startsWith('-')) current.del += 1;
    }
    return files;
  }

  // Compact `edit` tool output: an "Edited /path:" header followed by
  // "706- old" / "706+ new" lines.
  let looseAdd = 0;
  let looseDel = 0;
  for (const line of text.split('\n')) {
    const edited = line.match(/^Edited (.+?):/);
    if (edited) {
      startFile(edited[1]);
      continue;
    }
    const isDel = /^\d+-\s/.test(line);
    const isAdd = /^\d+\+\s/.test(line);
    if (!isDel && !isAdd) continue;
    if (current) {
      if (isDel) current.del += 1;
      else current.add += 1;
    } else if (isDel) {
      looseDel += 1;
    } else {
      looseAdd += 1;
    }
  }
  if (!files.length && hasCompactDiff(text)) {
    startFile('изменения');
    current.add = looseAdd;
    current.del = looseDel;
  }
  return files;
}

export function diffTotals(files) {
  return (files || []).reduce(
    (total, file) => ({ add: total.add + file.add, del: total.del + file.del }),
    { add: 0, del: 0 },
  );
}

export function diffLineKind(line) {
  if (/^diff --git /.test(line) || /^Edited .+?:/.test(line)) return 'file';
  if (/^(index |new file mode|deleted file mode|similarity index|rename from|rename to|old mode|new mode)/.test(line)) {
    return 'meta';
  }
  if (/^--- /.test(line) || /^\+\+\+ /.test(line)) return 'meta';
  if (/^@@/.test(line)) return 'hunk';
  if (/^\\ No newline/.test(line)) return 'meta';
  if (/^(File diff:|Context after edit)\b/.test(line)) return 'meta';
  if (/^\d+-\s/.test(line)) return 'del';
  if (/^\d+\+\s/.test(line)) return 'add';
  if (/^\s*\d+│/.test(line)) return 'ctx';
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return 'ctx';
}

export { shortPath };
