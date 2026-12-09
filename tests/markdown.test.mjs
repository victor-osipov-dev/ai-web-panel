import test from 'node:test';
import assert from 'node:assert/strict';
import { parseInline } from '../src/markdown.js';

const shape = (nodes) =>
  nodes.map((n) => (typeof n === 'string' ? n : { [n.kind]: shape(n.children) }));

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

test('code-ish text is not special to the inline parser', () => {
  // Fences are handled by RichText before inline parsing.
  assert.deepEqual(s('run `a * b` now'), ['run `a * b` now']);
});
