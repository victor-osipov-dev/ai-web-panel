/**
 * Minimal, line-aware inline markdown parser.
 *
 * Supported: `**bold**`, `*italic*`, `***bold italic***`, backslash escapes.
 * Delimiters never span a newline, and a lone `*` that starts a bullet list
 * item (`* item`, `  * item`) is kept literal. The output is a tree of plain
 * strings and `{ kind: 'strong' | 'em', children }` nodes so it can be
 * unit-tested without React.
 */

const ESCAPABLE = new Set(['*', '\\', '`', '_']);

function isSafeHref(href) {
  return /^(https?:\/\/|mailto:|\/(?!\/)|#)/i.test(href);
}

function isSafeImageSrc(src) {
  return /^(https?:\/\/|\/attachments\/)/i.test(src);
}

/**
 * Find the closing delimiter on the same line.
 * Returns the index of the first character of the delimiter, or -1.
 */
function findClose(source, from, marker, limit) {
  for (let i = from; i < limit; i += 1) {
    if (source[i] === '\\') {
      i += 1;
      continue;
    }
    if (marker === '***') {
      if (source.startsWith('***', i)) return i;
      continue;
    }
    if (marker === '**') {
      if (source[i] === '*' && source[i + 1] === '*') return i;
      continue;
    }
    // Single '*': skip markers that belong to a '**' pair.
    if (source[i] !== '*') continue;
    if (source[i + 1] === '*' || source[i - 1] === '*') continue;
    // The closer must be right-flanking: a non-space before it.
    if (i > from && !/\s/.test(source[i - 1])) return i;
  }
  return -1;
}

export function parseInline(text) {
  const source = String(text ?? '');
  const out = [];
  let buf = '';

  const flush = () => {
    if (buf) {
      out.push(buf);
      buf = '';
    }
  };
  const push = (kind, children) => {
    flush();
    out.push({ kind, children });
  };
  const pushNode = (node) => {
    flush();
    out.push(node);
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\\' && i + 1 < source.length && ESCAPABLE.has(source[i + 1])) {
      buf += source[i + 1];
      i += 1;
      continue;
    }
    if (ch === '`') {
      const lineEnd = source.indexOf('\n', i + 1);
      const limit = lineEnd < 0 ? source.length : lineEnd;
      const close = source.indexOf('`', i + 1);
      if (close > i + 1 && close < limit) {
        pushNode({ kind: 'code', text: source.slice(i + 1, close) });
        i = close;
        continue;
      }
      buf += ch;
      continue;
    }
    // ![alt](/attachments/id/name): inline preview for uploaded images.
    if (ch === '!' && source[i + 1] === '[') {
      const lineEnd = source.indexOf('\n', i + 2);
      const limit = lineEnd < 0 ? source.length : lineEnd;
      const mid = source.indexOf('](', i + 2);
      const close = mid > i && mid < limit ? source.indexOf(')', mid + 2) : -1;
      if (close > mid && close < limit) {
        const alt = source.slice(i + 2, mid);
        const src = source.slice(mid + 2, close).trim();
        if (alt.trim() && isSafeImageSrc(src)) {
          pushNode({ kind: 'image', src, alt });
          i = close;
          continue;
        }
      }
      buf += ch;
      continue;
    }
    // [label](https://example.test): only render links that cannot execute
    // script. Everything else stays literal text.
    if (ch === '[') {
      const lineEnd = source.indexOf('\n', i + 1);
      const limit = lineEnd < 0 ? source.length : lineEnd;
      const mid = source.indexOf('](', i + 1);
      const close = mid > i && mid < limit ? source.indexOf(')', mid + 2) : -1;
      if (close > mid && close < limit) {
        const label = source.slice(i + 1, mid);
        const href = source.slice(mid + 2, close).trim();
        if (label.trim() && isSafeHref(href)) {
          pushNode({ kind: 'link', href, children: parseInline(label) });
          i = close;
          continue;
        }
      }
      buf += ch;
      continue;
    }
    if (ch !== '*') {
      buf += ch;
      continue;
    }

    const next = source[i + 1];

    // A list bullet: '*' at the start of a line (only whitespace before it)
    // followed by a space or tab. Keep it literal.
    const lineStart = source.lastIndexOf('\n', i - 1) + 1;
    const linePrefix = source.slice(lineStart, i);
    if (/^[ \t]*$/.test(linePrefix) && (next === ' ' || next === '\t')) {
      buf += ch;
      continue;
    }

    const lineEnd = source.indexOf('\n', i + 1);
    const limit = lineEnd < 0 ? source.length : lineEnd;

    // ***bold italic***
    if (next === '*' && source[i + 2] === '*') {
      const close = findClose(source, i + 3, '***', limit);
      if (close > i + 3 && !/\s/.test(source[close - 1])) {
        push('strong', [{ kind: 'em', children: parseInline(source.slice(i + 3, close)) }]);
        i = close + 2;
        continue;
      }
    }

    // **bold**
    if (next === '*') {
      const close = findClose(source, i + 2, '**', limit);
      if (close > i + 2 && !/\s/.test(source[close - 1])) {
        push('strong', parseInline(source.slice(i + 2, close)));
        i = close + 1;
        continue;
      }
      // Unmatched pair stays literal.
      buf += '**';
      i += 1;
      continue;
    }

    // *italic*: the opener must not be followed by whitespace.
    if (next && !/\s/.test(next)) {
      const close = findClose(source, i + 1, '*', limit);
      if (close > i + 1) {
        const inner = source.slice(i + 1, close);
        if (inner.trim() && !/\s/.test(source[close - 1])) {
          push('em', parseInline(inner));
          i = close;
          continue;
        }
      }
    }

    buf += ch;
  }

  flush();
  return out;
}

/* ------------------------------------------------------------------ *
 * Block-level markdown
 *
 * Agent answers are mostly plain prose with lists, headings, tables and
 * fenced code. This parser is deliberately small: it recognises those
 * blocks, splits them, and leaves inline emphasis to parseInline(). It must
 * also tolerate streaming output, so an unclosed fence becomes a growing
 * code block instead of an error.
 * ------------------------------------------------------------------ */

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+.#-]*)?\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE_RE = /^\s{0,3}>\s?/;
const UL_RE = /^(\s*)[-*+]\s+(.*)$/;
const OL_RE = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

function listMatch(line) {
  const ordered = line.match(OL_RE);
  if (ordered) {
    return {
      ordered: true,
      indent: ordered[1],
      marker: `${ordered[2]}.`,
      text: ordered[3],
    };
  }
  const bullet = line.match(UL_RE);
  if (bullet) {
    return { ordered: false, indent: bullet[1], marker: '•', text: bullet[2] };
  }
  return null;
}

function isTableStart(lines, index) {
  return (
    index + 1 < lines.length &&
    lines[index].includes('|') &&
    lines[index + 1].includes('-') &&
    TABLE_SEP_RE.test(lines[index + 1])
  );
}

function isBlockStart(lines, index) {
  const line = lines[index];
  return (
    FENCE_RE.test(line) ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    QUOTE_RE.test(line) ||
    Boolean(listMatch(line)) ||
    isTableStart(lines, index)
  );
}

function parseTable(lines, start) {
  const split = (line) => {
    let body = line.trim();
    if (body.startsWith('|')) body = body.slice(1);
    if (body.endsWith('|')) body = body.slice(0, -1);
    return body.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'));
  };
  const header = split(lines[start]);
  let index = start + 2;
  const rows = [];
  while (index < lines.length && lines[index].trim() && lines[index].includes('|')) {
    rows.push(split(lines[index]));
    index += 1;
  }
  return { block: { kind: 'table', header, rows }, next: index };
}

function parseList(lines, start) {
  const items = [];
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) break;
    const match = listMatch(line);
    if (match) {
      let text = match.text;
      let checked = null;
      const task = text.match(/^\[( |x|X)\]\s+(.*)$/);
      if (task) {
        checked = task[1].toLowerCase() === 'x';
        text = task[2];
      }
      const width = match.indent.replace(/\t/g, '  ').length;
      items.push({
        ordered: match.ordered,
        marker: match.marker,
        depth: Math.max(0, Math.floor(width / 2)),
        text,
        checked,
      });
      index += 1;
      continue;
    }
    // A wrapped continuation line belongs to the previous item, but only
    // when it is indented like one. Otherwise the list has ended.
    if (items.length && /^\s{2,}/.test(line)) {
      items[items.length - 1].text += `\n${line.trim()}`;
      index += 1;
      continue;
    }
    break;
  }
  return { block: { kind: 'list', items }, next: index };
}

export function parseBlocks(text) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n');
  const lines = source.split('\n');
  const blocks = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = line.match(FENCE_RE);
    if (fence) {
      const marker = fence[1][0];
      const minimum = fence[1].length;
      const lang = (fence[2] || '').toLowerCase();
      const body = [];
      index += 1;
      while (index < lines.length) {
        const close = lines[index].match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
        if (close && close[1][0] === marker && close[1].length >= minimum) break;
        body.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ kind: 'code', lang, code: body.join('\n') });
      continue;
    }

    const heading = line.match(HEADING_RE);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1].length, text: heading[2] });
      index += 1;
      continue;
    }

    if (isTableStart(lines, index)) {
      const table = parseTable(lines, index);
      blocks.push(table.block);
      index = table.next;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ kind: 'hr' });
      index += 1;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const quote = [];
      while (index < lines.length && QUOTE_RE.test(lines[index])) {
        quote.push(lines[index].replace(QUOTE_RE, ''));
        index += 1;
      }
      blocks.push({ kind: 'quote', lines: quote });
      continue;
    }

    if (listMatch(line)) {
      const list = parseList(lines, index);
      blocks.push(list.block);
      index = list.next;
      continue;
    }

    const paragraph = [];
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines, index)) {
      paragraph.push(lines[index]);
      index += 1;
    }
    if (!paragraph.length) {
      // Defensive: never loop forever on a line the block detectors dislike.
      paragraph.push(lines[index]);
      index += 1;
    }
    blocks.push({ kind: 'paragraph', text: paragraph.join('\n') });
  }

  return blocks;
}
