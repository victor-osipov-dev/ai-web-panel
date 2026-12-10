/**
 * Token accounting helpers for the panel.
 *
 * jcode reports a compacted session's context as a char-based estimate:
 * `(summary_bytes + active_message_bytes) / 4 + system_overhead`. The panel
 * used to trust the last assistant row's `token_usage`, but after a compaction
 * that row was produced against the *pre-compaction* transcript and reports
 * 270k while the daemon is really at 25k. These helpers mirror the daemon's
 * formula so the meter and the "compact" button agree with it.
 */

/** UTF-8 byte length, matching Rust's `str::len()` used by the daemon. */
export function utf8Bytes(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8');
}

function blockBytes(block) {
  if (!block || typeof block !== 'object') return 0;
  switch (block.type) {
    case 'text':
    case 'reasoning':
    case 'reasoning_trace':
      return utf8Bytes(block.text);
    case 'anthropic_thinking':
      return utf8Bytes(block.thinking) + utf8Bytes(block.signature);
    case 'openai_reasoning': {
      const summary = Array.isArray(block.summary) ? block.summary.join('') : '';
      return (
        utf8Bytes(block.id) +
        utf8Bytes(summary) +
        utf8Bytes(block.encrypted_content) +
        utf8Bytes(block.status)
      );
    }
    case 'tool_use':
      return utf8Bytes(JSON.stringify(block.input ?? {})) + 50;
    case 'tool_result':
      return utf8Bytes(block.content ?? block.text ?? '') + 20;
    case 'image':
      // The daemon charges a flat 1600-token cost, not the base64 payload.
      return 1600 * 4;
    case 'openai_compaction':
      return 8000 * 4;
    case 'tool_reference':
      return utf8Bytes(block.tool_name) + 20;
    case 'provider_native':
      return utf8Bytes(JSON.stringify(block.item ?? ''));
    default:
      return utf8Bytes(JSON.stringify(block));
  }
}

/** Character/byte size of one persisted session message. */
export function messageBytes(message) {
  if (!message) return 0;
  const content = message.content;
  if (!Array.isArray(content)) return utf8Bytes(content);
  return content.reduce((sum, block) => sum + blockBytes(block), 0);
}

/**
 * Daemon-compatible context estimate for a compacted transcript.
 *
 * `contextWindow` is only used for the fixed system/tool overhead threshold;
 * the daemon adds 18k tokens when the window is at least 200k (half of its
 * default budget).
 */
export function estimateCompactedTokens({ summaryBytes = 0, activeBytes = 0, contextWindow = 0 }) {
  const total = Math.max(0, Number(summaryBytes) || 0) + Math.max(0, Number(activeBytes) || 0);
  const overhead = Number(contextWindow) >= 100000 ? 18000 : 0;
  return Math.floor(total / 4) + overhead;
}
