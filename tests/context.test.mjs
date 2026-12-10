import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateCompactedTokens, messageBytes, utf8Bytes } from '../src/context.js';

test('utf8 bytes match rust string length', () => {
  assert.equal(utf8Bytes('abc'), 3);
  assert.equal(utf8Bytes('привет'), 12);
});

test('message bytes count text, reasoning, tool calls and results', () => {
  const message = {
    role: 'assistant',
    content: [
      { type: 'text', text: 'abcd' },
      { type: 'reasoning', text: 'ef' },
      { type: 'tool_use', input: { path: '/x' } },
    ],
  };
  const result = {
    role: 'user',
    content: [{ type: 'tool_result', content: 'ok' }],
  };
  assert.equal(messageBytes(message), 4 + 2 + utf8Bytes(JSON.stringify({ path: '/x' })) + 50);
  assert.equal(messageBytes(result), 2 + 20);
});

test('compacted estimate mirrors the daemon formula', () => {
  // 4178 summary bytes + 21635 active bytes over 4, plus 18k overhead.
  assert.equal(
    estimateCompactedTokens({ summaryBytes: 4178, activeBytes: 21635, contextWindow: 1000000 }),
    24453,
  );
});

test('small context windows do not get the fixed overhead', () => {
  assert.equal(
    estimateCompactedTokens({ summaryBytes: 4000, activeBytes: 4000, contextWindow: 50000 }),
    2000,
  );
});
