import React, { useState } from 'react';
import { parseBlocks, parseInline } from './markdown.js';
import {
  diffLineKind,
  diffStats,
  diffTotals,
  highlightCode,
  isDiffBlock,
  looksLikeDiff,
  shortPath,
} from './highlight.js';

function renderInlineNodes(nodes, prefix) {
  return nodes.map((node, index) => {
    if (typeof node === 'string') return node;
    const key = `${prefix}-${index}`;
    if (node.kind === 'code') {
      return (
        <code className="inline-code" key={key}>
          {node.text}
        </code>
      );
    }
    if (node.kind === 'image') {
      return (
        <a className="md-image-link" href={node.src} target="_blank" rel="noreferrer" key={key}>
          <img className="md-image" src={node.src} alt={node.alt} loading="lazy" />
        </a>
      );
    }
    if (node.kind === 'link') {
      return (
        <a className="md-link" href={node.href} target="_blank" rel="noreferrer" key={key}>
          {renderInlineNodes(node.children || [], key)}
        </a>
      );
    }
    const children = renderInlineNodes(node.children || [], key);
    return node.kind === 'strong' ? (
      <strong key={key}>{children}</strong>
    ) : (
      <em key={key}>{children}</em>
    );
  });
}

export function InlineText({ text, prefix = 't' }) {
  return <>{renderInlineNodes(parseInline(text), prefix)}</>;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* clipboard API is unavailable on insecure origins and old browsers */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

function CopyButton({ text }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="code-copy"
      onClick={async () => {
        if (await copyText(text)) {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        }
      }}
    >
      {copied ? 'скопировано' : 'копировать'}
    </button>
  );
}

function CodeBlock({ lang, code }) {
  const lines = String(code ?? '').split('\n');
  const shown = lines.slice(0, 800);
  const tokens = highlightCode(shown.join('\n'), lang);
  return (
    <div className="code-block">
      <div className="code-head">
        <span className="code-lang">{lang || 'код'}</span>
        <span className="code-meta">{lines.length} стр.</span>
        <CopyButton text={code} />
      </div>
      <div className="code-body">
        {tokens.map((line, index) => (
          <div className="code-line" key={index}>
            <span className="code-ln">{index + 1}</span>
            <code>
              {line.map((token, tokenIndex) =>
                token.cls ? (
                  <span className={`tok ${token.cls}`} key={tokenIndex}>
                    {token.text}
                  </span>
                ) : (
                  token.text
                ),
              )}
            </code>
          </div>
        ))}
        {lines.length > shown.length ? (
          <div className="code-more">… ещё {lines.length - shown.length} строк</div>
        ) : null}
      </div>
    </div>
  );
}

function DiffBlock({ code, title = 'diff' }) {
  const lines = String(code ?? '').split('\n');
  const shown = lines.slice(0, 1200);
  const files = diffStats(code);
  const totals = diffTotals(files);
  return (
    <div className="code-block diff-block">
      <div className="code-head">
        <span className="code-lang">{title}</span>
        {files.length ? (
          <span className="diff-files">
            {files.slice(0, 4).map((file) => (
              <span className="diff-file" key={file.path} title={file.path}>
                {shortPath(file.path)}
                <b className="diff-add">+{file.add}</b>
                <b className="diff-del">−{file.del}</b>
              </span>
            ))}
            {files.length > 4 ? (
              <span className="diff-file" title={files.slice(4).map((f) => f.path).join('\n')}>
                +{files.length - 4} файл(а)
              </span>
            ) : null}
          </span>
        ) : null}
        <span className="code-meta diff-total">
          <b className="diff-add">+{totals.add}</b>
          <b className="diff-del">−{totals.del}</b>
        </span>
        <CopyButton text={code} />
      </div>
      <div className="diff-body">
        {shown.map((line, index) => {
          const kind = diffLineKind(line);
          return (
            <div className={`diff-line d-${kind}`} key={index}>
              <span className="diff-mark">
                {kind === 'add' ? '+' : kind === 'del' ? '−' : ' '}
              </span>
              <span className="diff-text">{line || ' '}</span>
            </div>
          );
        })}
        {lines.length > shown.length ? (
          <div className="code-more">… ещё {lines.length - shown.length} строк</div>
        ) : null}
      </div>
    </div>
  );
}

function ListBlock({ items }) {
  return (
    <div className="md-list">
      {items.map((item, index) => (
        <div
          className={`md-li${item.checked != null ? ' md-task' : ''}`}
          key={index}
          style={{ paddingLeft: `${item.depth * 18}px` }}
        >
          <span className={`md-marker${item.ordered ? ' ordered' : ''}`}>
            {item.checked === true ? '☑' : item.checked === false ? '☐' : item.marker}
          </span>
          <span className="md-li-text">
            <InlineText text={item.text} prefix={`li${index}`} />
          </span>
        </div>
      ))}
    </div>
  );
}

function TableBlock({ header, rows }) {
  return (
    <div className="md-table-wrap">
      <table className="md-table">
        <thead>
          <tr>
            {header.map((cell, index) => (
              <th key={index}>
                <InlineText text={cell} prefix={`th${index}`} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {header.map((_, cellIndex) => (
                <td key={cellIndex}>
                  <InlineText text={row[cellIndex] ?? ''} prefix={`td${rowIndex}-${cellIndex}`} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Block({ block, index }) {
  switch (block.kind) {
    case 'heading':
      return (
        <div
          className={`md-h md-h${Math.min(block.level, 4)}`}
          role="heading"
          aria-level={block.level}
        >
          <InlineText text={block.text} prefix={`h${index}`} />
        </div>
      );
    case 'list':
      return <ListBlock items={block.items} />;
    case 'table':
      return <TableBlock header={block.header} rows={block.rows} />;
    case 'code':
      return isDiffBlock(block.lang, block.code) ? (
        <DiffBlock code={block.code} title={block.lang || 'diff'} />
      ) : (
        <CodeBlock lang={block.lang} code={block.code} />
      );
    case 'quote':
      return (
        <blockquote className="md-quote">
          {block.lines.map((line, lineIndex) => (
            <div key={lineIndex}>
              <InlineText text={line || ' '} prefix={`q${index}-${lineIndex}`} />
            </div>
          ))}
        </blockquote>
      );
    case 'hr':
      return <hr className="md-hr" />;
    case 'paragraph':
    default:
      return (
        <div className="md-p">
          <InlineText text={block.text} prefix={`p${index}`} />
        </div>
      );
  }
}

/** Render an agent answer with block markdown, code colours and diffs. */
export function RichText({ text }) {
  const blocks = parseBlocks(text);
  return (
    <>
      {blocks.map((block, index) => (
        <Block block={block} index={index} key={index} />
      ))}
    </>
  );
}

/** Tool output: colour unified diffs, otherwise a bounded <pre>. */
export function ToolOutput({ text, max = 4000 }) {
  const source = String(text ?? '');
  if (looksLikeDiff(source)) return <DiffBlock code={source} title="изменения" />;
  return (
    <pre>
      {source.slice(0, max)}
      {source.length > max ? '\n…' : ''}
    </pre>
  );
}
