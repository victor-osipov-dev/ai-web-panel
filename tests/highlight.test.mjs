import test from 'node:test';
import assert from 'node:assert/strict';
import {
  diffLineKind,
  diffStats,
  diffTotals,
  highlightCode,
  isDiffBlock,
  looksLikeDiff,
  normalizeLang,
} from '../src/highlight.js';

const text = (lines) => lines.map((line) => line.map((token) => token.text).join('')).join('\n');

test('language aliases are normalised', () => {
  assert.equal(normalizeLang('JavaScript'), 'js');
  assert.equal(normalizeLang('language-python'), 'python');
  assert.equal(normalizeLang('yml'), 'yaml');
});

test('highlighting preserves the exact source text', () => {
  const code = 'const answer = "forty-two"; // comment\nif (answer) return 42;';
  const lines = highlightCode(code, 'js');
  assert.equal(text(lines), code);
});

test('comments, strings, numbers and keywords get classes', () => {
  const [line] = highlightCode('const answer = "x" + 42; // note', 'js');
  const classes = line.filter((token) => token.cls).map((token) => [token.text, token.cls]);
  assert.deepEqual(classes, [
    ['const', 'keyword'],
    ['"x"', 'string'],
    ['42', 'number'],
    ['// note', 'comment'],
  ]);
});

test('python hashes are comments only at a word boundary', () => {
  const [line] = highlightCode('x = value # note ${y#z}', 'python');
  const comments = line.filter((token) => token.cls === 'comment').map((token) => token.text);
  assert.deepEqual(comments, ['# note ${y#z}']);
});

test('diff detection works for fences and tool output', () => {
  assert.equal(isDiffBlock('diff', ''), true);
  assert.equal(isDiffBlock('', 'diff --git a/x b/x\n@@ -1 +1 @@\n-a\n+b'), true);
  assert.equal(isDiffBlock('js', 'const a = 1;'), false);
  assert.equal(looksLikeDiff('Edited a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@'), true);
});

test('diff line kinds', () => {
  assert.equal(diffLineKind('diff --git a/x b/x'), 'file');
  assert.equal(diffLineKind('@@ -1,2 +1,2 @@'), 'hunk');
  assert.equal(diffLineKind('+added'), 'add');
  assert.equal(diffLineKind('-removed'), 'del');
  assert.equal(diffLineKind(' context'), 'ctx');
  assert.equal(diffLineKind('--- a/x'), 'meta');
  assert.equal(diffLineKind('+++ b/x'), 'meta');
});

test('diff stats count files and lines', () => {
  const patch = [
    'diff --git a/one.js b/one.js',
    '--- a/one.js',
    '+++ b/one.js',
    '@@ -1 +1,2 @@',
    '-old',
    '+new',
    '+more',
    'diff --git a/two.py b/two.py',
    '--- a/two.py',
    '+++ b/two.py',
    '@@ -1 +1 @@',
    '-gone',
    '+kept',
  ].join('\n');
  const files = diffStats(patch);
  assert.deepEqual(files, [
    { path: 'one.js', add: 2, del: 1 },
    { path: 'two.py', add: 1, del: 1 },
  ]);
  assert.deepEqual(diffTotals(files), { add: 3, del: 2 });
});

test('plain unified diff without git headers is still counted', () => {
  const files = diffStats('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b');
  assert.deepEqual(files, [{ path: 'x', add: 1, del: 1 }]);
});

test('edit tool output with 123- / 123+ lines is a diff', () => {
  const output = [
    'Edited /root/app.js: replaced 1 occurrence(s)',
    '10- const port = 3000;',
    '10+ const port = process.env.PORT;',
    '11+ const extra = true;',
    '',
    'Context after edit (lines 9-12):',
    '  9│ before',
    ' 10│ const port = process.env.PORT;',
  ].join('\n');
  assert.equal(looksLikeDiff(output), true);
  assert.deepEqual(diffStats(output), [{ path: '/root/app.js', add: 2, del: 1 }]);
  assert.equal(diffLineKind('10- old'), 'del');
  assert.equal(diffLineKind('10+ new'), 'add');
  assert.equal(diffLineKind('Edited /root/app.js: replaced'), 'file');
});

test('a unified diff wins over the compact header to avoid double counting', () => {
  const output = [
    'Edited /root/app.js: replaced 1 occurrence(s)',
    '10- old',
    '10+ new',
    'File diff:',
    '```diff',
    '--- a//root/app.js',
    '+++ b//root/app.js',
    '@@ -10 +10 @@',
    '-old',
    '+new',
    '```',
  ].join('\n');
  assert.deepEqual(diffStats(output), [{ path: '/root/app.js', add: 1, del: 1 }]);
});
