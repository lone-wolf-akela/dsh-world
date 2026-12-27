import { appendFileSync, closeSync, constants, existsSync, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivateFile } from '../life/lifeStore.ts';
import { moodLabelZh } from './mood.ts';

export type CfcHistoryRange = '4h' | '24h' | '7d' | '30d';

export const CFC_HISTORY_RANGES: readonly CfcHistoryRange[] = ['4h', '24h', '7d', '30d'];

const RANGE_MS: Record<CfcHistoryRange, number> = {
  '4h': 4 * 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
  '30d': 30 * 24 * 60 * 60_000,
};

const SAMPLE_INTERVAL_MS = 5 * 60_000;
const RETENTION_MS = 35 * 24 * 60 * 60_000;
const COMPACT_BYTES = 2 * 1024 * 1024;
const MAX_RETURNED_POINTS = 240;

export interface CfcHistorySampleInput {
  ts: string;
  valence: number;
  arousal: number;
  reflection_urge?: number;
  expression_urge?: number;
  mood_label: string;
}

export interface CfcHistoryPoint {
  ts: string;
  t: number;
  v: number;
  a: number;
  r: number | null;
  e: number | null;
  mood: string;
  kind?: string;
}

export interface CfcHistoryResponse {
  range: CfcHistoryRange;
  from: string;
  to: string;
  points: CfcHistoryPoint[];
  hasLegacyBackfill: boolean;
}

interface StoredRow {
  ts: string;
  v: number;
  a: number;
  r: number | null;
  e: number | null;
  m: string;
  k?: string;
}

export function validCfcHistoryRange(value: unknown): value is CfcHistoryRange {
  return value === '4h' || value === '24h' || value === '7d' || value === '30d';
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function toPoint(input: CfcHistorySampleInput, kind?: string): CfcHistoryPoint | undefined {
  const t = Date.parse(input.ts);
  if (!Number.isFinite(t) || !finite(input.valence) || !finite(input.arousal)) return undefined;
  return {
    ts: input.ts,
    t,
    v: round4(clamp(input.valence, -1, 1)),
    a: round4(clamp(input.arousal, -1, 1)),
    r: finite(input.reflection_urge) ? round4(clamp(input.reflection_urge, 0, 1)) : null,
    e: finite(input.expression_urge) ? round4(clamp(input.expression_urge, 0, 1)) : null,
    mood: moodLabelZh(input.mood_label),
    ...(kind ? { kind } : {}),
  };
}

function readJsonlLines(file: string): string[] {
  if (!existsSync(file)) return [];
  try {
    const raw = readFileSync(file, 'utf8');
    return raw ? raw.split(/\r?\n/).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function parseHistoryFile(file: string, fromMs: number, toMs: number): CfcHistoryPoint[] {
  const out: CfcHistoryPoint[] = [];
  for (const line of readJsonlLines(file)) {
    try {
      const row = JSON.parse(line) as Partial<StoredRow>;
      if (typeof row.ts !== 'string' || !finite(row.v) || !finite(row.a)) continue;
      const t = Date.parse(row.ts);
      if (!Number.isFinite(t) || t < fromMs || t > toMs) continue;
      out.push({
        ts: row.ts,
        t,
        v: round4(clamp(row.v, -1, 1)),
        a: round4(clamp(row.a, -1, 1)),
        r: finite(row.r) ? round4(clamp(row.r, 0, 1)) : null,
        e: finite(row.e) ? round4(clamp(row.e, 0, 1)) : null,
        mood: moodLabelZh(typeof row.m === 'string' ? row.m : 'calm'),
        ...(typeof row.k === 'string' && row.k ? { kind: row.k } : {}),
      });
    } catch { /* skip malformed line */ }
  }
  return out;
}

/**
 * Extract numeric-only V/A coordinates from historical committed inner-voice.jsonl records
 * prior to the first history.jsonl entry. Never reads or exposes `innerVoice` text.
 */
function parseLegacyVoiceBackfill(file: string, fromMs: number, beforeMs: number): CfcHistoryPoint[] {
  const out: CfcHistoryPoint[] = [];
  for (const line of readJsonlLines(file)) {
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (row.stage !== 'committed') continue;
      if (typeof row.ts !== 'string' || !finite(row.valence) || !finite(row.arousal)) continue;
      const t = Date.parse(row.ts);
      if (!Number.isFinite(t) || t < fromMs || t >= beforeMs) continue;
      out.push({
        ts: row.ts,
        t,
        v: round4(clamp(row.valence, -1, 1)),
        a: round4(clamp(row.arousal, -1, 1)),
        r: null,
        e: null,
        mood: moodLabelZh(typeof row.mood === 'string' ? row.mood : 'calm'),
        ...(typeof row.kind === 'string' && row.kind ? { kind: row.kind } : {}),
      });
    } catch { /* skip malformed line */ }
  }
  return out;
}

function downsample(points: readonly CfcHistoryPoint[], maxPoints: number): CfcHistoryPoint[] {
  if (points.length <= maxPoints) return [...points];
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const span = Math.max(1, last.t - first.t);
  const buckets = Math.max(2, Math.floor((maxPoints - 2) / 2));
  const result: CfcHistoryPoint[] = [first];
  const interior = points.slice(1, -1);
  const grouped = new Map<number, CfcHistoryPoint[]>();
  for (const pt of interior) {
    const idx = Math.min(buckets - 1, Math.floor(((pt.t - first.t) / span) * buckets));
    let list = grouped.get(idx);
    if (!list) grouped.set(idx, list = []);
    list.push(pt);
  }
  for (let idx = 0; idx < buckets; idx++) {
    const bucket = grouped.get(idx);
    if (!bucket?.length) continue;
    if (bucket.length <= 2) {
      result.push(...bucket);
      continue;
    }
    // Preserve highest-deviation point (or non-tick event) and latest point in each bucket.
    let standout = bucket[0]!;
    let maxScore = -1;
    for (const pt of bucket) {
      const eventBonus = (pt.kind === 'reflection_trigger' || pt.kind === 'expression_trigger' || pt.kind === 'expression_gated') ? 4 : (pt.kind && pt.kind !== 'tick' ? 2 : 0);
      const score = eventBonus + Math.abs(pt.v) + Math.abs(pt.a) + (pt.r ?? 0) + (pt.e ?? 0);
      if (score > maxScore) { maxScore = score; standout = pt; }
    }
    const latest = bucket[bucket.length - 1]!;
    if (standout === latest) result.push(latest);
    else result.push(standout, latest);
  }
  result.push(last);
  return result;
}

/** Append-only numeric affect telemetry under `<worldDir>/cfc/history.jsonl` (strictly no private text). */
export function createCfcHistory(worldDir: string, options: { sampleIntervalMs?: number } = {}) {
  const dir = join(worldDir, 'cfc');
  const file = join(dir, 'history.jsonl');
  const legacyFile = join(dir, 'inner-voice.jsonl');
  const intervalMs = options.sampleIntervalMs ?? SAMPLE_INTERVAL_MS;
  let lastRecordedMs = 0;

  function compactIfLarge(nowMs: number): void {
    try {
      if (!existsSync(file)) return;
      if (statSync(file).size < COMPACT_BYTES) return;
      const cutoff = nowMs - RETENTION_MS;
      const kept = readJsonlLines(file).filter(line => {
        try {
          const row = JSON.parse(line) as { ts?: unknown };
          const t = typeof row.ts === 'string' ? Date.parse(row.ts) : NaN;
          return Number.isFinite(t) && t >= cutoff;
        } catch { return false; }
      });
      writePrivateFile(file, kept.length ? kept.join('\n') + '\n' : '');
    } catch { /* non-fatal */ }
  }

  function appendRow(row: StoredRow): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND;
    const fd = openSync(file, process.platform === 'win32' ? flags : flags | constants.O_NOFOLLOW, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) return;
      if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
      appendFileSync(fd, JSON.stringify(row) + '\n', 'utf8');
    } finally {
      closeSync(fd);
    }
  }

  function record(sample: CfcHistorySampleInput | undefined, kind: string, force = false): boolean {
    if (!sample) return false;
    const point = toPoint(sample, kind);
    if (!point) return false;
    if (!force && lastRecordedMs > 0 && point.t - lastRecordedMs < intervalMs) return false;
    try {
      appendRow({
        ts: point.ts,
        v: point.v,
        a: point.a,
        r: point.r,
        e: point.e,
        m: sample.mood_label,
        ...(kind ? { k: kind } : {}),
      });
      lastRecordedMs = Math.max(lastRecordedMs, point.t);
      return true;
    } catch {
      return false;
    }
  }

  function query(range: CfcHistoryRange, nowMs = Date.now(), liveSample?: CfcHistorySampleInput): CfcHistoryResponse {
    const windowMs = RANGE_MS[range];
    const fromMs = nowMs - windowMs;
    const toMs = nowMs + 60_000;
    const historyPoints = parseHistoryFile(file, fromMs, toMs);
    const earliestHistoryT = historyPoints.length ? historyPoints[0]!.t : Number.POSITIVE_INFINITY;
    const legacyPoints = parseLegacyVoiceBackfill(legacyFile, fromMs, earliestHistoryT);
    const combined = [...legacyPoints, ...historyPoints];
    if (liveSample) {
      const live = toPoint(liveSample, 'live');
      if (live && live.t >= fromMs && live.t <= toMs) {
        const prev = combined[combined.length - 1];
        if (!prev || live.t > prev.t) combined.push(live);
      }
    }
    combined.sort((a, b) => a.t - b.t);
    const deduped: CfcHistoryPoint[] = [];
    for (const pt of combined) {
      const prev = deduped[deduped.length - 1];
      if (prev && prev.t === pt.t) deduped[deduped.length - 1] = pt;
      else deduped.push(pt);
    }
    return {
      range,
      from: new Date(fromMs).toISOString(),
      to: new Date(nowMs).toISOString(),
      points: downsample(deduped, MAX_RETURNED_POINTS),
      hasLegacyBackfill: legacyPoints.length > 0,
    };
  }

  return { record, query, compactIfLarge };
}
