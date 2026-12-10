import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBlocks, parseInline } from '../src/markdown.js';

const shape = (nodes) =>
  nodes.map((n) => {
    if (typeof n === 'string') return n;
    if (n.kind === 'code') return { code: n.text };
    if (n.kind === 'image') return { image: n.src, alt: n.alt };
    if (n.kind === 'link') return { link: n.href, children: shape(n.children) };
    return { [n.kind]: shape(n.children) };
  });

const s = (text) => shape(parseInline(text));

test('plain text is untouched', () => {
  assert.deepEqual(s('hello world'), ['hello world']);
});

test('bold', () => {
  assert.deepEqual(s('a **b** c'), ['a ', { strong: ['b'] }, ' c']);
});

test('italic', () => {
  assert.deepEqual(s('a *b* c'), ['a ', { em: ['b'] }, ' c']);
});

test('bold italic', () => {
  assert.deepEqual(s('x ***y*** z'), ['x ', { strong: [{ em: ['y'] }] }, ' z']);
});

test('nested bold inside italic', () => {
  assert.deepEqual(s('*a **b** c*'), [{ em: ['a ', { strong: ['b'] }, ' c'] }]);
});

test('nested italic inside bold', () => {
  assert.deepEqual(s('**a *b* c**'), [{ strong: ['a ', { em: ['b'] }, ' c'] }]);
});

test('bullet lists stay literal', () => {
  assert.deepEqual(s('* one\n* two'), ['* one\n* two']);
  assert.deepEqual(s('  * nested\n\t* tabbed'), ['  * nested\n\t* tabbed']);
});

test('inline emphasis after a bullet marker still works', () => {
  assert.deepEqual(s('* item with *emphasis* here'), ['* item with ', { em: ['emphasis'] }, ' here']);
  assert.deepEqual(s('- *x*'), ['- ', { em: ['x'] }]);
  assert.deepEqual(s('1. *x*'), ['1. ', { em: ['x'] }]);
});

test('emphasis never spans a newline', () => {
  assert.deepEqual(s('*a\nb*'), ['*a\nb*']);
  assert.deepEqual(s('**a\nb**'), ['**a\nb**']);
});

test('a star surrounded by spaces is literal', () => {
  assert.deepEqual(s('2 * 3 = 6'), ['2 * 3 = 6']);
  assert.deepEqual(s('a * b * c'), ['a * b * c']);
});

test('intraword emphasis works', () => {
  assert.deepEqual(s('a*b*c'), ['a', { em: ['b'] }, 'c']);
});

test('escaped delimiters are literal', () => {
  assert.deepEqual(s('\\*not italic\\*'), ['*not italic*']);
  assert.deepEqual(s('\\**not bold\\**'), ['**not bold**']);
});

test('unmatched delimiters stay literal', () => {
  assert.deepEqual(s('a * b'), ['a * b']);
  assert.deepEqual(s('a ** b'), ['a ** b']);
  assert.deepEqual(s('***'), ['***']);
});

test('empty delimiters stay literal', () => {
  assert.deepEqual(s('****'), ['****']);
  assert.deepEqual(s('** **'), ['** **']);
});

test('multiple spans and text between', () => {
  assert.deepEqual(s('*a* and **b** and *c*'), [
    { em: ['a'] },
    ' and ',
    { strong: ['b'] },
    ' and ',
    { em: ['c'] },
  ]);
});

test('inline code survives emphasis characters', () => {
  assert.deepEqual(s('run `a * b` now'), ['run ', { code: 'a * b' }, ' now']);
  assert.deepEqual(s('`**x**`'), [{ code: '**x**' }]);
});

test('only safe links are rendered', () => {
  assert.deepEqual(s('[docs](https://example.test/a)'), [
    { link: 'https://example.test/a', children: ['docs'] },
  ]);
  assert.deepEqual(s('[file](/attachments/abc/file.txt)'), [
    { link: '/attachments/abc/file.txt', children: ['file'] },
  ]);
  assert.deepEqual(s('[bad](javascript:alert(1))'), ['[bad](javascript:alert(1))']);
  assert.deepEqual(s('[bad](//evil.test/x)'), ['[bad](//evil.test/x)']);
  assert.deepEqual(s('plain [not a link] text'), ['plain [not a link] text']);
});

test('attached images become image nodes', () => {
  assert.deepEqual(s('![shot.png](/attachments/abc/shot.png)'), [
    { image: '/attachments/abc/shot.png', alt: 'shot.png' },
  ]);
  assert.deepEqual(s('![x](https://example.test/x.png)'), [
    { image: 'https://example.test/x.png', alt: 'x' },
  ]);
  assert.deepEqual(s('![x](javascript:alert(1))'), ['![x](javascript:alert(1))']);
});

test('block: paragraphs and headings', () => {
  assert.deepEqual(parseBlocks('# Title\n\nfirst line\nsecond line'), [
    { kind: 'heading', level: 1, text: 'Title' },
    { kind: 'paragraph', text: 'first line\nsecond line' },
  ]);
});

test('block: unordered list with nesting and tasks', () => {
  const blocks = parseBlocks('- one\n  - two\n- [x] done\n- [ ] todo');
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, 'list');
  assert.deepEqual(
    blocks[0].items.map((item) => [item.depth, item.text, item.checked]),
    [
      [0, 'one', null],
      [1, 'two', null],
      [0, 'done', true],
      [0, 'todo', false],
    ],
  );
});

test('block: ordered list keeps its numbers', () => {
  const blocks = parseBlocks('1. first\n2. second');
  assert.equal(blocks[0].kind, 'list');
  assert.deepEqual(
    blocks[0].items.map((item) => item.marker),
    ['1.', '2.'],
  );
  assert.ok(blocks[0].items.every((item) => item.ordered));
});

test('block: fenced code keeps language and body', () => {
  assert.deepEqual(parseBlocks('before\n```js\nconst a = 1;\n```\nafter'), [
    { kind: 'paragraph', text: 'before' },
    { kind: 'code', lang: 'js', code: 'const a = 1;' },
    { kind: 'paragraph', text: 'after' },
  ]);
});

test('block: an unclosed fence becomes a growing code block', () => {
  assert.deepEqual(parseBlocks('```diff\n+added\n-removed'), [
    { kind: 'code', lang: 'diff', code: '+added\n-removed' },
  ]);
});

test('block: a four-backtick fence protects inner triple backticks', () => {
  assert.deepEqual(parseBlocks('````\n```js\nconst a = 1;\n```\n````'), [
    { kind: 'code', lang: '', code: '```js\nconst a = 1;\n```' },
  ]);
});

test('block: blockquote, table and rule', () => {
  const blocks = parseBlocks('> quoted\n> line\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n---');
  assert.deepEqual(blocks[0], { kind: 'quote', lines: ['quoted', 'line'] });
  assert.deepEqual(blocks[1], { kind: 'table', header: ['a', 'b'], rows: [['1', '2']] });
  assert.deepEqual(blocks[2], { kind: 'hr' });
});

test('block: a horizontal rule does not swallow a list bullet', () => {
  assert.deepEqual(parseBlocks('- item\n---'), [
    { kind: 'list', items: [{ ordered: false, marker: '•', depth: 0, text: 'item', checked: null }] },
    { kind: 'hr' },
  ]);
});
