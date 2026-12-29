// Pure protocol helpers for「伊蒂娅的书房」desktop sync protocol v1 (no network or file I/O).

import { randomUUID, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { QqPart } from '../qq-native/replies.ts';

export const PROTOCOL_VERSION = 1;
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 17861;
export const DEFAULT_PATH = '/edea/v1';
export const DEFAULT_MAX_CONNECTIONS = 4;

export const MAX_MESSAGE_BYTES = 65_536; // 64 KiB
export const MAX_TEXT_CODEPOINTS = 4_000;
export const MAX_QUEUE_MESSAGES = 128;
export const MAX_QUEUE_BYTES = 1024 * 1024; // 1 MiB
export const PING_TIMEOUT_MS = 90_000;
export const VA_TICK_INTERVAL_MS = 5 * 60_000;
export const MAX_SEQ = Number.MAX_SAFE_INTEGER; // 9007199254740991
export const DEDUP_CACHE_LIMIT = 2_048;

export const KEY_HEADER_NAME = 'x-edea-key';
export const KEY_PATTERN = /^[0-9a-f]{64}$/;
export const QQ_PATTERN = /^\d+$/;
export const PING_ID_PATTERN = /^[A-Za-z0-9]{1,32}$/;
export const MSG_ID_BODY_PATTERN = /^[A-Za-z0-9._:-]+$/;
export const MAX_MSG_ID_LEN = 128;

export interface RawDesktopSyncConfig {
  enabled?: boolean;
  host?: string;
  port?: number;
  path?: string;
  key?: string;
  keyFile?: string;
  botQQ?: string;
  ownerQQ?: string;
  allowedIps?: readonly string[];
  maxConnections?: number;
}

export interface ValidatedDesktopSyncConfig {
  host: string;
  port: number;
  path: string;
  keyBuffer: Buffer;
  botQQ: string;
  ownerQQ: string;
  allowedIps: readonly string[];
  ipMatcher: IpAllowlistMatcher;
  maxConnections: number;
}

export type DesktopSyncActivity = 'idle' | 'thinking' | 'working' | 'listening' | 'autonomous';
export const VALID_ACTIVITIES: readonly DesktopSyncActivity[] = ['idle', 'thinking', 'working', 'listening', 'autonomous'];

export function isDesktopSyncActivity(value: unknown): value is DesktopSyncActivity {
  return value === 'idle' || value === 'thinking' || value === 'working' || value === 'listening' || value === 'autonomous';
}

export interface SyncStateSnapshot {
  sleeping: boolean;
  v: number | null;
  a: number | null;
  activity: DesktopSyncActivity;
}

export interface SyncMessagePayload {
  id: string;
  role: 'user' | 'edea';
  text: string;
}

export type HeaderLookupResult =
  | { status: 'missing' }
  | { status: 'duplicate' }
  | { status: 'ok'; value: string };

export type ClientMessageResult =
  | { ok: true; type: 'ping'; id: string }
  | { ok: false; code: 1002 | 1007 | 1008; reason: string };

// --- IP / CIDR matching ---

interface CidrEntry {
  family: 4 | 6;
  network: bigint;
  mask: bigint;
}

export interface IpAllowlistMatcher {
  allowAll: boolean;
  entries: readonly CidrEntry[];
}

function stripZoneIndex(addr: string): string {
  const idx = addr.indexOf('%');
  return idx >= 0 ? addr.slice(0, idx) : addr;
}

function parseIpv4ToBigInt(addr: string): bigint | null {
  const parts = addr.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function expandIpv6ToBigInt(addr: string): bigint | null {
  let normalized = addr.toLowerCase();
  // Handle embedded IPv4 suffix (e.g., ::ffff:192.168.1.10)
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes('.')) {
    const ipv4Part = normalized.slice(lastColon + 1);
    const v4 = parseIpv4ToBigInt(ipv4Part);
    if (v4 === null) return null;
    const hi = ((v4 >> 16n) & 0xffffn).toString(16);
    const lo = (v4 & 0xffffn).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }
  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    value = (value << 16n) | BigInt(parseInt(g, 16));
  }
  return value;
}

const IPV4_MAPPED_PREFIX = 0xffffn << 32n;
const IPV4_MAPPED_MASK = ~0xffffffffn & ((1n << 128n) - 1n);

function normalizeAddress(raw: string): { family: 4 | 6; value: bigint } | null {
  const cleaned = stripZoneIndex(raw.trim());
  const ver = isIP(cleaned);
  if (ver === 4) {
    const value = parseIpv4ToBigInt(cleaned);
    return value === null ? null : { family: 4, value };
  }
  if (ver === 6) {
    const value = expandIpv6ToBigInt(cleaned);
    if (value === null) return null;
    // Normalize IPv4-mapped IPv6 (::ffff:a.b.c.d) to IPv4 so IPv4 rules match transparently.
    if ((value & IPV4_MAPPED_MASK) === IPV4_MAPPED_PREFIX) {
      return { family: 4, value: value & 0xffffffffn };
    }
    return { family: 6, value };
  }
  return null;
}

function makeMask(bits: number, prefix: number): bigint {
  if (prefix === 0) return 0n;
  const full = (1n << BigInt(bits)) - 1n;
  return (full << BigInt(bits - prefix)) & full;
}

export function parseIpAllowlist(entries: readonly string[]): IpAllowlistMatcher {
  const trimmed = entries.map(s => s.trim()).filter(Boolean);
  if (trimmed.length === 0) return { allowAll: true, entries: [] };
  const parsed: CidrEntry[] = [];
  for (const item of trimmed) {
    const slash = item.indexOf('/');
    if (slash < 0) {
      const addr = normalizeAddress(item);
      if (!addr) throw new Error(`desktopSync.allowedIps 含无效 IP 地址：${item}`);
      const bits = addr.family === 4 ? 32 : 128;
      parsed.push({ family: addr.family, network: addr.value, mask: makeMask(bits, bits) });
      continue;
    }
    if (item.indexOf('/', slash + 1) >= 0) {
      throw new Error(`desktopSync.allowedIps 含无效 CIDR：${item}`);
    }
    const ipPart = item.slice(0, slash);
    const prefixPart = item.slice(slash + 1);
    if (!/^\d{1,3}$/.test(prefixPart)) {
      throw new Error(`desktopSync.allowedIps 含无效 CIDR 前缀：${item}`);
    }
    const prefix = Number(prefixPart);
    const rawVer = isIP(stripZoneIndex(ipPart.trim()));
    if (rawVer !== 4 && rawVer !== 6) {
      throw new Error(`desktopSync.allowedIps 含无效 CIDR 地址：${item}`);
    }
    const rawBits = rawVer === 4 ? 32 : 128;
    if (prefix < 0 || prefix > rawBits) {
      throw new Error(`desktopSync.allowedIps CIDR 前缀越界：${item}`);
    }
    if (rawVer === 4) {
      const v4 = parseIpv4ToBigInt(ipPart.trim());
      if (v4 === null) throw new Error(`desktopSync.allowedIps 含无效 IPv4 地址：${item}`);
      const mask = makeMask(32, prefix);
      parsed.push({ family: 4, network: v4 & mask, mask });
    } else {
      const v6 = expandIpv6ToBigInt(stripZoneIndex(ipPart.trim()));
      if (v6 === null) throw new Error(`desktopSync.allowedIps 含无效 IPv6 地址：${item}`);
      // Map ::ffff:a.b.c.d/96..128 to IPv4 CIDR as well.
      if (prefix >= 96 && (v6 & IPV4_MAPPED_MASK) === IPV4_MAPPED_PREFIX) {
        const mask = makeMask(32, prefix - 96);
        parsed.push({ family: 4, network: (v6 & 0xffffffffn) & mask, mask });
      } else {
        const mask = makeMask(128, prefix);
        parsed.push({ family: 6, network: v6 & mask, mask });
      }
    }
  }
  return { allowAll: false, entries: parsed };
}

export function isIpAllowed(remoteAddress: string | undefined, matcher: IpAllowlistMatcher): boolean {
  if (matcher.allowAll) return true;
  if (!remoteAddress) return false;
  const normalized = normalizeAddress(remoteAddress);
  if (!normalized) return false;
  return matcher.entries.some(
    entry => entry.family === normalized.family && (normalized.value & entry.mask) === entry.network,
  );
}

// --- Configuration validation ---

export function validateSyncConfig(
  cfg: RawDesktopSyncConfig,
  resolvedKey: string,
  options?: { allowEphemeralPort?: boolean },
): ValidatedDesktopSyncConfig {
  const host = (cfg.host ?? DEFAULT_HOST).trim();
  if (!host) throw new Error('desktopSync.host 不能为空');

  const port = cfg.port ?? DEFAULT_PORT;
  const minPort = options?.allowEphemeralPort ? 0 : 1;
  if (!Number.isInteger(port) || port < minPort || port > 65_535) {
    throw new Error('desktopSync.port 必须是 1–65535 的整数');
  }

  const path = cfg.path ?? DEFAULT_PATH;
  if (
    !path.startsWith('/') ||
    path.includes('?') ||
    path.includes('#') ||
    (path.length > 1 && path.endsWith('/'))
  ) {
    throw new Error('desktopSync.path 必须以 / 开头，且不能含查询参数、片段或尾斜杠');
  }

  if (!KEY_PATTERN.test(resolvedKey)) {
    throw new Error('desktopSync 共享密钥缺失或格式无效（必须为 64 位小写十六进制字符，无前缀）');
  }

  const botQQ = (cfg.botQQ ?? '').trim();
  if (!QQ_PATTERN.test(botQQ)) {
    throw new Error('desktopSync.botQQ 缺失或格式无效（必须为纯数字 QQ 号）');
  }

  const ownerQQ = (cfg.ownerQQ ?? '').trim();
  if (!QQ_PATTERN.test(ownerQQ)) {
    throw new Error('desktopSync.ownerQQ 缺失或格式无效（必须为纯数字 QQ 号）');
  }

  const maxConnections = cfg.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  if (!Number.isInteger(maxConnections) || maxConnections < 1) {
    throw new Error('desktopSync.maxConnections 必须是正整数');
  }

  const allowedIps = (cfg.allowedIps ?? []).map(s => s.trim()).filter(Boolean);
  const ipMatcher = parseIpAllowlist(allowedIps);

  return {
    host,
    port,
    path,
    keyBuffer: Buffer.from(resolvedKey, 'utf8'),
    botQQ,
    ownerQQ,
    allowedIps,
    ipMatcher,
    maxConnections,
  };
}

// --- Header & constant-time key verification ---

export function extractSingleRawHeader(rawHeaders: readonly string[], name: string): HeaderLookupResult {
  const target = name.toLowerCase();
  let found: string | undefined;
  let count = 0;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i]!.toLowerCase() === target) {
      count += 1;
      if (count > 1) return { status: 'duplicate' };
      found = rawHeaders[i + 1]!;
    }
  }
  if (count === 0 || found === undefined) return { status: 'missing' };
  return { status: 'ok', value: found };
}

export function verifySharedKey(given: string, expectedBuf: Buffer): boolean {
  if (!KEY_PATTERN.test(given)) return false;
  const givenBuf = Buffer.from(given, 'utf8');
  if (givenBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(givenBuf, expectedBuf);
}

// --- Strict JSON parser (rejects duplicate keys, non-objects, non-finite numbers) ---

function isJsonWhitespace(ch: number): boolean {
  return ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d;
}

/**
 * Parses a UTF-8 JSON string and rejects duplicate object keys at every nesting level.
 * Also requires the top-level value to be a plain JSON object (not array/null/primitive).
 */
export function parseStrictJsonObject(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  const len = raw.length;
  let pos = 0;
  let duplicateKey = false;

  const skipWs = () => {
    while (pos < len && isJsonWhitespace(raw.charCodeAt(pos))) pos += 1;
  };

  const scanString = (): string | null => {
    if (raw.charCodeAt(pos) !== 0x22 /* " */) return null;
    const start = pos;
    pos += 1;
    while (pos < len) {
      const code = raw.charCodeAt(pos);
      if (code === 0x5c /* \ */) {
        pos += 2;
        continue;
      }
      if (code === 0x22 /* " */) {
        pos += 1;
        try {
          return JSON.parse(raw.slice(start, pos)) as string;
        } catch {
          return null;
        }
      }
      if (code < 0x20) return null;
      pos += 1;
    }
    return null;
  };

  const scanValue = (depth: number): boolean => {
    if (depth > 32) return false;
    skipWs();
    if (pos >= len) return false;
    const ch = raw.charCodeAt(pos);
    if (ch === 0x7b /* { */) return scanObject(depth + 1);
    if (ch === 0x5b /* [ */) return scanArray(depth + 1);
    if (ch === 0x22 /* " */) return scanString() !== null;
    if (ch === 0x74 /* t */) {
      if (raw.startsWith('true', pos)) { pos += 4; return true; }
      return false;
    }
    if (ch === 0x66 /* f */) {
      if (raw.startsWith('false', pos)) { pos += 5; return true; }
      return false;
    }
    if (ch === 0x6e /* n */) {
      if (raw.startsWith('null', pos)) { pos += 4; return true; }
      return false;
    }
    // Number
    const start = pos;
    while (pos < len) {
      const c = raw.charCodeAt(pos);
      if ((c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x2b || c === 0x2e || c === 0x65 || c === 0x45) {
        pos += 1;
      } else {
        break;
      }
    }
    if (pos === start) return false;
    try {
      const n = JSON.parse(raw.slice(start, pos));
      return typeof n === 'number' && Number.isFinite(n);
    } catch {
      return false;
    }
  };

  const scanArray = (depth: number): boolean => {
    pos += 1; // '['
    skipWs();
    if (pos < len && raw.charCodeAt(pos) === 0x5d /* ] */) { pos += 1; return true; }
    while (pos < len) {
      if (!scanValue(depth)) return false;
      skipWs();
      if (pos >= len) return false;
      const ch = raw.charCodeAt(pos);
      if (ch === 0x5d /* ] */) { pos += 1; return true; }
      if (ch !== 0x2c /* , */) return false;
      pos += 1;
    }
    return false;
  };

  const scanObject = (depth: number): boolean => {
    pos += 1; // '{'
    skipWs();
    if (pos < len && raw.charCodeAt(pos) === 0x7d /* } */) { pos += 1; return true; }
    const keys = new Set<string>();
    while (pos < len) {
      skipWs();
      const key = scanString();
      if (key === null) return false;
      if (keys.has(key)) {
        duplicateKey = true;
        return false;
      }
      keys.add(key);
      skipWs();
      if (pos >= len || raw.charCodeAt(pos) !== 0x3a /* : */) return false;
      pos += 1;
      if (!scanValue(depth)) return false;
      skipWs();
      if (pos >= len) return false;
      const ch = raw.charCodeAt(pos);
      if (ch === 0x7d /* } */) { pos += 1; return true; }
      if (ch !== 0x2c /* , */) return false;
      pos += 1;
    }
    return false;
  };

  skipWs();
  if (pos >= len || raw.charCodeAt(pos) !== 0x7b /* { */) {
    return { ok: false, reason: 'invalid json object' };
  }
  if (!scanObject(0)) {
    return { ok: false, reason: duplicateKey ? 'duplicate json key' : 'invalid json' };
  }
  skipWs();
  if (pos !== len) {
    return { ok: false, reason: 'trailing data after json object' };
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'invalid json object' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, reason: 'invalid json' };
  }
}

export function parseClientMessage(raw: string): ClientMessageResult {
  const parsed = parseStrictJsonObject(raw);
  if (!parsed.ok) {
    return { ok: false, code: 1007, reason: parsed.reason };
  }
  const obj = parsed.value;
  if (typeof obj.type !== 'string') {
    return { ok: false, code: 1002, reason: 'invalid message type' };
  }
  if (obj.type !== 'ping') {
    return { ok: false, code: 1008, reason: 'unsupported client operation' };
  }
  if (typeof obj.id !== 'string' || !PING_ID_PATTERN.test(obj.id)) {
    return { ok: false, code: 1002, reason: 'invalid ping id' };
  }
  return { ok: true, type: 'ping', id: obj.id };
}

// --- Text normalization & code-point truncation ---

const ADAPTER_FALLBACK_MARKERS = /\[引用消息(?:\s+id=-?\d+)?\]|\[图片\]|\[语音(?:\s+file=[^\]]*)?\]|\[视频\]|\[文件[^\]]*\]|\[表情[^\]]*\]|\[转发消息(?:\s+id=[^\]]*)?\]|\[卡片消息\]/g;

export function normalizePlainText(raw: string, maxCodePoints = MAX_TEXT_CODEPOINTS): string {
  const unified = raw.replace(/\r\n?/g, '\n').trim();
  if (!unified) return '';
  const codePoints = Array.from(unified);
  if (codePoints.length <= maxCodePoints) return unified;
  return codePoints.slice(0, maxCodePoints).join('');
}

/**
 * Extracts only actual `text` segments from an inbound OneBot message in original order.
 * Skips reply markers, quoted old text, images, voice, video, files, faces, forwards, etc.
 */
export function extractInboundPlainText(
  segments: ReadonlyArray<{ type?: string; data?: Record<string, unknown> }> | undefined,
  fallbackText?: string,
): string {
  if (Array.isArray(segments)) {
    const pieces: string[] = [];
    for (const seg of segments) {
      if (seg?.type === 'text') {
        pieces.push(String(seg.data?.text ?? ''));
      }
    }
    return normalizePlainText(pieces.join(''));
  }
  if (typeof fallbackText === 'string') {
    return normalizePlainText(fallbackText.replace(ADAPTER_FALLBACK_MARKERS, ''));
  }
  return '';
}

/**
 * Extracts only actual `text` parts from an outbound `qq-native` payload in original order.
 * Skips reply, image, face, record, video, file, and at parts.
 */
export function extractOutboundPlainText(parts: string | readonly QqPart[]): string {
  if (typeof parts === 'string') return normalizePlainText(parts);
  if (!Array.isArray(parts)) return '';
  const pieces: string[] = [];
  for (const part of parts) {
    if (part && typeof part === 'object' && part.type === 'text') {
      pieces.push(String(part.text ?? ''));
    }
  }
  return normalizePlainText(pieces.join(''));
}

/**
 * Guarantees the final JSON UTF-8 representation fits within `maxBytes` by binary-searching
 * on Unicode code points if necessary (never splitting UTF-16 surrogate pairs).
 */
export function fitJsonByteLimit(
  buildPayload: (text: string) => string,
  text: string,
  maxBytes = MAX_MESSAGE_BYTES,
): string {
  const full = buildPayload(text);
  if (Buffer.byteLength(full, 'utf8') <= maxBytes) return full;
  const chars = Array.from(text);
  let lo = 1;
  let hi = chars.length;
  let best = '';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = buildPayload(chars.slice(0, mid).join(''));
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

// --- ID & V/A helpers ---

export function formatSyncMessageId(direction: 'in' | 'out', rawId: string): string {
  const prefix = direction === 'in' ? 'qq-in-' : 'qq-out-';
  const cleaned = rawId.trim();
  if (
    cleaned &&
    MSG_ID_BODY_PATTERN.test(cleaned) &&
    prefix.length + cleaned.length <= MAX_MSG_ID_LEN
  ) {
    return `${prefix}${cleaned}`;
  }
  return `${prefix}${randomUUID()}`;
}

export function sanitizeAxis(value: unknown, previous: number | null): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const clamped = Math.max(-1, Math.min(1, value));
    return Math.round(clamped * 10_000) / 10_000;
  }
  return previous;
}

// --- Serializers ---

export function serializeState(seq: number, atIso: string, state: SyncStateSnapshot): string {
  return JSON.stringify({
    type: 'state',
    seq,
    at: atIso,
    sleeping: state.sleeping,
    v: state.v,
    a: state.a,
    activity: state.activity,
  });
}

export function serializeMessage(seq: number, atIso: string, msg: SyncMessagePayload): string {
  return fitJsonByteLimit(
    text => JSON.stringify({
      type: 'message',
      seq,
      at: atIso,
      id: msg.id,
      role: msg.role,
      text,
    }),
    msg.text,
    MAX_MESSAGE_BYTES,
  );
}

export function serializePong(id: string): string {
  return JSON.stringify({ type: 'pong', id });
}
