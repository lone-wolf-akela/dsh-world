import assert from 'node:assert/strict';
import test from 'node:test';
import { isPeak, stepCost } from 'dsh-world-core/internal/life/pricing';

test('peak hours are Beijing weekday 9-12 and 14-18; weekends and statutory holidays are off-peak all day', () => {
  assert.equal(isPeak(new Date('2026-10-23T02:00:00Z')), true, 'Friday 10:00 Beijing');
  assert.equal(isPeak(new Date('2026-10-23T04:30:00Z')), false, 'Friday 12:30 Beijing');
  assert.equal(isPeak(new Date('2026-10-23T07:00:00Z')), true, 'Friday 15:00 Beijing');
  assert.equal(isPeak(new Date('2026-10-23T10:00:00Z')), false, 'Friday 18:00 Beijing');
  assert.equal(isPeak(new Date('2026-10-24T02:00:00Z')), false, 'Saturday');
  assert.equal(isPeak(new Date('2026-10-05T02:00:00Z')), false, 'National Day holiday, a Monday');
});
test('a step costs its cache hits, other input and output at the model\'s price; unknown models are priced as Flash', () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 };
  const offPeak = new Date('2026-10-24T02:00:00Z'); const peak = new Date('2026-10-23T02:00:00Z');
  assert.equal(stepCost(usage, 'deepseek-flash', offPeak), 0.02 + 1 + 4);
  assert.equal(stepCost(usage, 'deepseek-flash', peak), 0.04 + 2 + 8);
  assert.equal(stepCost(usage, 'deepseek-v4-pro', offPeak), 0.15 + 4.5 + 13.5);
  assert.equal(stepCost(usage, 'some-other-model', offPeak), 0.02 + 1 + 4);
  assert.equal(stepCost({ inputTokens: 0, outputTokens: 0 }, 'deepseek-flash', peak), 0);
});
test('gemini-4-helium uses flat USD->CNY rates regardless of Beijing peak hours and accounts for 2027-01-12 cache write billing', () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 };
  const pre2027Peak = new Date('2026-12-21T02:00:00Z');
  const pre2027Off = new Date('2026-12-20T02:00:00Z');
  const post2027 = new Date('2027-01-15T02:00:00Z');
  const expectedPre = 65.79375;
  const expectedPost = 68.5125;
  assert.ok(Math.abs(stepCost(usage, 'gemini-4-helium', pre2027Peak) - expectedPre) < 1e-9);
  assert.ok(Math.abs(stepCost(usage, 'gemini-4-helium', pre2027Off) - expectedPre) < 1e-9);
  assert.ok(Math.abs(stepCost(usage, 'gemini-4-helium', post2027) - expectedPost) < 1e-9);
  assert.ok(Math.abs(stepCost({ inputTokens: 500_000, cacheWriteTokens: 500_000, outputTokens: 0 }, 'gemini-4-helium', post2027) - 12.234375) < 1e-9);
  assert.ok(Math.abs(stepCost(usage, 'gemini-3.5-flash-lite', post2027) - (0.03 + 0.3 + 2.5) * 7.25) < 1e-9);
});
