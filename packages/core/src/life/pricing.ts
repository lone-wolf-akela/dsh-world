// DeepSeek prices and peak hours follow dsh-whale-widget (MIT, Copyright (c) 2026 MeteorNOX),
// https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget, which tracks the official page
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing.
import type { TokenUsage } from '@deepseek-ai/dsh-llm';

/** CNY per million tokens: [off-peak, peak] for cache hits, cache misses and output. */
interface Price { hit: [number, number]; miss: [number, number]; out: [number, number]; cacheWriteMultiplier?: number }
const USD_TO_CNY = 7.25;
const flatUsd = (hit: number, miss: number, out: number, cacheWriteMultiplier = 1): Price => {
  const h = hit * USD_TO_CNY, m = miss * USD_TO_CNY, o = out * USD_TO_CNY;
  return { hit: [h, h], miss: [m, m], out: [o, o], cacheWriteMultiplier };
};
const FLASH: Price = { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] };
const PRO: Price = { hit: [0.15, 0.3], miss: [4.5, 9], out: [13.5, 27] };
const GEMINI_4_HELIUM: Price = flatUsd(0.075, 1.5, 7.5, 1.25);
const GEMINI_4_NEON: Price = flatUsd(0.15, 3.0, 15.0, 1.25);
const GEMINI_4_CARBON: Price = flatUsd(0.2, 4.0, 20.0, 1.25);
const GEMINI_3_5_FLASH_LITE: Price = flatUsd(0.03, 0.3, 2.5);
const GEMINI_4_CACHE_WRITE_BILLING_AT = Date.parse('2027-01-12T00:00:00Z');
/** Matched as substrings of the model id; anything else is priced as Flash. */
const PRICES: [string, Price][] = [
  ['deepseek-v4-pro', PRO],
  ['deepseek-flash', FLASH],
  ['deepseek-v4-flash', FLASH],
  ['gemini-4-helium', GEMINI_4_HELIUM],
  ['gemini-helium', GEMINI_4_HELIUM],
  ['gemini-4-hydrogen', GEMINI_4_HELIUM],
  ['gemini-4-neon', GEMINI_4_NEON],
  ['gemini-4-carbon', GEMINI_4_CARBON],
  ['gemini-3.5-flash-lite', GEMINI_3_5_FLASH_LITE],
];
/** Beijing weekday hours priced as peak; weekends and the statutory holidays below are off-peak all day. */
const PEAK_HOURS: [number, number][] = [[9, 12], [14, 18]];
/** Days off by the State Council's 2026 schedule; the working weekends are off-peak as weekends anyway. Add each new year's. */
const HOLIDAYS = new Set([
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07',
]);

export function isPeak(at: Date): boolean {
  const beijing = new Date(at.getTime() + 8 * 3_600_000);
  const day = beijing.getUTCDay();
  if (day === 0 || day === 6 || HOLIDAYS.has(beijing.toISOString().slice(0, 10))) return false;
  const hour = beijing.getUTCHours();
  return PEAK_HOURS.some(([from, to]) => hour >= from && hour < to);
}
export interface PricedUsage {
  yuan: number;
  unknownPrice: boolean;
  tokens: { hit: number; miss: number; write: number; out: number };
}

/** Provider-aware cost estimate; falls back to Flash pricing for yuan while flagging unknown models explicitly. */
export function priceUsage(provider: string | undefined, model: string, usage: TokenUsage, at: Date): PricedUsage {
  const lower = model.toLowerCase();
  const matched = PRICES.find(([id]) => lower.includes(id))?.[1];
  const isLocal = Boolean(provider && /^(ollama|local|vllm|lmstudio|llama\.?cpp)/i.test(provider.trim()));
  const price = matched ?? (isLocal ? { hit: [0, 0] as [number, number], miss: [0, 0] as [number, number], out: [0, 0] as [number, number] } : FLASH);
  const peak = isPeak(at) ? 1 : 0;
  const hit = usage.cacheReadTokens ?? 0;
  const miss = usage.inputTokens;
  const write = usage.cacheWriteTokens ?? 0;
  const out = usage.outputTokens;
  const writeRate = price.miss[peak] * (price.cacheWriteMultiplier ?? 1);
  // From 2027-01-12, Gemini 4 implicit cache writes bill at 1.25x when not already broken out in cacheWriteTokens.
  const missRate = (lower.includes('gemini-4-') || lower.includes('gemini-helium')) && write === 0 && at.getTime() >= GEMINI_4_CACHE_WRITE_BILLING_AT
    ? writeRate
    : price.miss[peak];
  const yuan = (hit * price.hit[peak] + write * writeRate + miss * missRate + out * price.out[peak]) / 1e6;
  return { yuan, unknownPrice: !matched && !isLocal, tokens: { hit, miss, write, out } };
}

/** What one model step cost in CNY. Cache hits and cache writes are reported apart from uncached input; reasoning is part of the output. */
export function stepCost(usage: TokenUsage, model: string, at: Date): number {
  return priceUsage(undefined, model, usage, at).yuan;
}
