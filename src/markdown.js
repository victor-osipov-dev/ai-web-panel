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

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\\' && i + 1 < source.length && ESCAPABLE.has(source[i + 1])) {
      buf += source[i + 1];
      i += 1;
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
