import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentLoop, addUsage, emptyUsage } from '../agent/loop.js';
import type { Usage } from '../providers/types.js';

/**
 * Think tokens and the live decode rate: the two figures the footer's `s-tks` group shows beside
 * the session's up/down counts.
 */

test('think tokens accumulate, and are a subset of the output count rather than an addition to it', () => {
  const total = emptyUsage();
  // The real shape, measured against llama-server: 26 completion tokens of which 24 were reasoning.
  addUsage(total, { inputTokens: 24, outputTokens: 26, thinkTokens: 24 } satisfies Usage);
  addUsage(total, { inputTokens: 10, outputTokens: 10, thinkTokens: 4 } satisfies Usage);
  assert.equal(total.outputTokens, 36, 'output is the completion count, unchanged');
  assert.equal(total.thinkTokens, 28);
  assert.ok(total.thinkTokens < total.outputTokens, 'thinking is part of what was generated');
});

test('a provider that reports no reasoning tokens leaves the counter at zero, never NaN', () => {
  const total = emptyUsage();
  addUsage(total, { inputTokens: 5, outputTokens: 5 });
  addUsage(total, undefined);
  assert.equal(total.thinkTokens, 0);
});

/** Drives the loop's private token hook the way a streaming provider does. */
function feed(loop: AgentLoop, gaps: readonly number[], start = 1_000_000): number {
  let now = start;
  const note = (loop as unknown as { noteStreamedToken(now: number): void }).noteStreamedToken.bind(loop);
  note(now);
  for (const gap of gaps) {
    now += gap;
    note(now);
  }
  return now;
}

function bareLoop(): AgentLoop {
  return new AgentLoop({ name: 'test', complete: async () => ({ content: '' }) } as never, [], '');
}

test('the live rate tracks a steady stream', () => {
  const loop = bareLoop();
  // 20 tokens, 50 ms apart: 20 tokens/second.
  const now = feed(loop, Array(20).fill(50));
  const rate = loop.getTokensPerSecond(now);
  assert.ok(rate !== undefined && Math.abs(rate - 20) < 2, `expected about 20 t/s, got ${rate}`);
});

// Why an EMA and not "tokens in the last second": speculative decoding delivers tokens in bursts,
// so a short window reads either a burst or the gap after it. The average has to survive that.
test('a bursty stream does not swing the rate wildly', () => {
  const loop = bareLoop();
  // Four tokens back-to-back, then a pause - MTP's shape - repeated.
  const bursty: number[] = [];
  for (let i = 0; i < 10; i++) bursty.push(5, 5, 5, 185);
  const now = feed(loop, bursty);
  const rate = loop.getTokensPerSecond(now);
  // The true average is 20 t/s (4 tokens per 200 ms). A window sampled inside a burst would read
  // 200, and averaging per-token rates read 86 - counting tokens over time lands on the truth.
  assert.ok(rate !== undefined && Math.abs(rate - 20) < 4, `expected about 20 t/s, got ${rate}`);
});

test('once the stream stops, the completed response figure is what shows - never a decayed 0', () => {
  const loop = bareLoop();
  const now = feed(loop, Array(10).fill(50));
  assert.ok(loop.getTokensPerSecond(now) !== undefined, 'live while streaming');
  // Long after the last token, with nothing generating, there is no live figure to report.
  assert.equal(loop.getTokensPerSecond(now + 60_000), undefined, 'no invented rate when idle');
});

test('before anything has been generated the rate is undefined, not a fabricated number', () => {
  assert.equal(bareLoop().getTokensPerSecond(), undefined);
});
