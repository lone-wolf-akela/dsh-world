// Read-only WebSocket sync server for「伊蒂娅的书房」(protocol v1).
// RFC 6455 HTTP/1.1 Upgrade via `ws` noServer mode; never modifies QQ, LLM, or world state.

import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { dirname } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { CfcStateSample } from 'dsh-world-core/internal/senses/cfc/controller';
import type { QqPrivateBatchEvent, QqPrivateSyncInbound, QqPrivateSyncOutbound } from '../qq-native/index.ts';
import {
  DEDUP_CACHE_LIMIT,
  KEY_HEADER_NAME,
  MAX_MESSAGE_BYTES,
  MAX_QUEUE_BYTES,
  MAX_QUEUE_MESSAGES,
  MAX_SEQ,
  PING_TIMEOUT_MS,
  VA_TICK_INTERVAL_MS,
  extractInboundPlainText,
  extractOutboundPlainText,
  extractSingleRawHeader,
  formatSyncMessageId,
  isDesktopSyncActivity,
  isIpAllowed,
  normalizePlainText,
  parseClientMessage,
  sanitizeAxis,
  serializeMessage,
  serializePong,
  serializeState,
  validateSyncConfig,
  verifySharedKey,
  type DesktopSyncActivity,
  type RawDesktopSyncConfig,
  type SyncStateSnapshot,
  type ValidatedDesktopSyncConfig,
} from './protocol.ts';

export type { DesktopSyncActivity, RawDesktopSyncConfig, SyncStateSnapshot } from './protocol.ts';
export type DesktopSyncActiveKind = 'working' | 'thinking' | 'listening' | 'autonomous';

export interface DesktopSyncClientInfo {
  id: string;
  remoteAddress: string;
  connectedAt: string;
  lastPingAt: string;
  seq: number;
  queueDepth: number;
  queuedBytes: number;
  sentStates: number;
  sentMessages: number;
  pongs: number;
}

export type DesktopSyncLogKind =
  | 'lifecycle'
  | 'handshake'
  | 'connect'
  | 'disconnect'
  | 'state'
  | 'message'
  | 'simulate'
  | 'error';

export interface DesktopSyncLogEntry {
  id: number;
  at: string;
  level: 'info' | 'warn' | 'error';
  kind: DesktopSyncLogKind;
  summary: string;
}

export interface DesktopSyncSimulateResult {
  id: string;
  role: 'user' | 'edea';
  at: string;
  text: string;
  deliveredTo: number;
}

export interface DesktopSyncSimulateStateResult {
  at: string;
  state: SyncStateSnapshot;
  deliveredTo: number;
}

export interface DesktopSyncStatus {
  serving: boolean;
  ready: boolean;
  host: string;
  port: number;
  path: string;
  url: string;
  allowedIps: readonly string[];
  connections: number;
  maxConnections: number;
  handshakeRejects: number;
  sentStates: number;
  sentMessages: number;
  simulatedMessages: number;
  lastError: string | null;
  currentState: (SyncStateSnapshot & { updatedAt: string | null }) | null;
  activeCounts: { working: number; thinking: number; listening: number; autonomous: number };
  debugActivity: DesktopSyncActivity | null;
  clients: DesktopSyncClientInfo[];
}

export interface DesktopSyncLogStoreOptions {
  filePath?: string;
  maxEntries?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
}

export interface DesktopSyncLogStore {
  append(level: 'info' | 'warn' | 'error', kind: DesktopSyncLogKind, summary: string): DesktopSyncLogEntry;
  list(): DesktopSyncLogEntry[];
  clear(): void;
}

export interface DesktopSyncDeps {
  config: RawDesktopSyncConfig;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** Optional shared or file-backed sanitized event log store. */
  logStore?: DesktopSyncLogStore;
  logFile?: string;
  maxLogEntries?: number;
  /** Optional overrides for deterministic unit tests. */
  allowEphemeralPort?: boolean;
  pingTimeoutMs?: number;
  vaTickIntervalMs?: number;
  maxQueueMessages?: number;
  maxQueueBytes?: number;
  now?: () => number;
}

interface QueuedFrame {
  payload: string;
  bytes: number;
}

export const DEFAULT_MAX_LOG_ENTRIES = 500;

const VALID_LOG_LEVELS: ReadonlySet<string> = new Set(['info', 'warn', 'error']);
const VALID_LOG_KINDS: ReadonlySet<DesktopSyncLogKind> = new Set<DesktopSyncLogKind>([
  'lifecycle',
  'handshake',
  'connect',
  'disconnect',
  'state',
  'message',
  'simulate',
  'error',
]);

function isErrnoCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === code);
}

export function createDesktopSyncLogStore(options: DesktopSyncLogStoreOptions = {}): DesktopSyncLogStore {
  const filePath = options.filePath?.trim() || undefined;
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_LOG_ENTRIES));
  const compactBuffer = Math.min(100, Math.max(1, Math.floor(maxEntries / 2)));
  const now = options.now ?? Date.now;
  const onError = options.onError ?? (() => {});

  const entries: DesktopSyncLogEntry[] = [];
  let nextId = 1;
  let diskLineCount = 0;
  let dirReady = false;

  function ensureDir(): void {
    if (!filePath || dirReady) return;
    mkdirSync(dirname(filePath), { recursive: true });
    dirReady = true;
  }

  function serializeLine(entry: DesktopSyncLogEntry): string {
    return `${JSON.stringify({
      at: entry.at,
      level: entry.level,
      kind: entry.kind,
      summary: entry.summary,
    })}\n`;
  }

  function writeAtomic(): void {
    if (!filePath) return;
    const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      dirReady = true;
      const body = entries.map(serializeLine).join('');
      writeFileSync(tmp, body, { mode: 0o600 });
      renameSync(tmp, filePath);
      diskLineCount = entries.length;
    } catch (error) {
      try { unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
      onError(error);
    }
  }

  if (filePath) {
    try {
      const raw = readFileSync(filePath, 'utf8');
      const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0);
      diskLineCount = lines.length;
      const parsed: Array<Omit<DesktopSyncLogEntry, 'id'>> = [];
      for (const line of lines) {
        try {
          const obj = JSON.parse(line) as unknown;
          if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
          const rec = obj as Record<string, unknown>;
          if (
            typeof rec.at !== 'string' ||
            rec.at.length === 0 ||
            typeof rec.level !== 'string' ||
            !VALID_LOG_LEVELS.has(rec.level) ||
            typeof rec.kind !== 'string' ||
            !VALID_LOG_KINDS.has(rec.kind as DesktopSyncLogKind) ||
            typeof rec.summary !== 'string'
          ) {
            continue;
          }
          parsed.push({
            at: rec.at,
            level: rec.level as 'info' | 'warn' | 'error',
            kind: rec.kind as DesktopSyncLogKind,
            summary: rec.summary,
          });
        } catch {
          // Skip corrupt or truncated JSONL lines.
        }
      }
      const tail = parsed.length > maxEntries ? parsed.slice(parsed.length - maxEntries) : parsed;
      for (const item of tail) {
        entries.push({ id: nextId++, ...item });
      }
      dirReady = true;
      if (diskLineCount > maxEntries + compactBuffer) {
        writeAtomic();
      }
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) {
        onError(error);
      }
    }
  }

  return {
    append(level, kind, summary) {
      const entry: DesktopSyncLogEntry = {
        id: nextId++,
        at: new Date(now()).toISOString(),
        level,
        kind,
        summary,
      };
      entries.push(entry);
      if (entries.length > maxEntries) {
        entries.splice(0, entries.length - maxEntries);
      }
      if (filePath) {
        if (diskLineCount + 1 >= maxEntries + compactBuffer) {
          writeAtomic();
        } else {
          const line = serializeLine(entry);
          try {
            ensureDir();
            appendFileSync(filePath, line, { mode: 0o600 });
            diskLineCount += 1;
          } catch (error) {
            if (isErrnoCode(error, 'ENOENT')) {
              dirReady = false;
              try {
                ensureDir();
                appendFileSync(filePath, line, { mode: 0o600 });
                diskLineCount += 1;
              } catch (retryError) {
                onError(retryError);
              }
            } else {
              onError(error);
            }
          }
        }
      }
      return entry;
    },

    list() {
      return [...entries].reverse();
    },

    clear() {
      entries.length = 0;
      diskLineCount = 0;
      writeAtomic();
    },
  };
}

interface ClientConn {
  id: string;
  remoteAddress: string;
  connectedAt: number;
  ws: WebSocket;
  seq: number;
  lastPingAt: number;
  queue: QueuedFrame[];
  queuedBytes: number;
  sentStates: number;
  sentMessages: number;
  pongs: number;
  sending: boolean;
  closed: boolean;
  terminateTimer?: ReturnType<typeof setTimeout>;
}

function formatRemoteAddress(addr: string | undefined): string {
  if (!addr) return 'unknown';
  const cleaned = addr.replace(/^::ffff:/i, '');
  return cleaned;
}

const HTTP_STATUS_TEXT: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  503: 'Service Unavailable',
};

function rejectUpgrade(socket: Duplex, status: number): void {
  const reason = HTTP_STATUS_TEXT[status] ?? 'Error';
  const body = `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`;
  try {
    socket.write(body);
  } catch { /* ignore write errors on dead socket */ }
  try {
    socket.destroy();
  } catch { /* ignore */ }
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function resolveKeyMaterial(config: RawDesktopSyncConfig): string {
  const inline = config.key?.trim();
  if (inline) return inline;
  const keyFile = config.keyFile?.trim();
  if (keyFile) {
    try {
      return readFileSync(keyFile, 'utf8').trim();
    } catch (error) {
      throw new Error(`desktopSync 无法读取密钥文件：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return '';
}

function isValidUpgradeRequest(req: IncomingMessage): boolean {
  if (req.method !== 'GET') return false;
  const upgrade = extractSingleRawHeader(req.rawHeaders, 'upgrade');
  if (upgrade.status !== 'ok' || upgrade.value.toLowerCase() !== 'websocket') return false;
  const version = extractSingleRawHeader(req.rawHeaders, 'sec-websocket-version');
  if (version.status !== 'ok' || version.value.trim() !== '13') return false;
  const wsKey = extractSingleRawHeader(req.rawHeaders, 'sec-websocket-key');
  if (wsKey.status !== 'ok' || !wsKey.value.trim()) return false;
  return true;
}

export function createDesktopSync(deps: DesktopSyncDeps) {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const pingTimeoutMs = deps.pingTimeoutMs ?? PING_TIMEOUT_MS;
  const vaTickIntervalMs = deps.vaTickIntervalMs ?? VA_TICK_INTERVAL_MS;
  const maxQueueMessages = deps.maxQueueMessages ?? MAX_QUEUE_MESSAGES;
  const maxQueueBytes = deps.maxQueueBytes ?? MAX_QUEUE_BYTES;

  let cfg: ValidatedDesktopSyncConfig | undefined;
  let httpServer: Server | undefined;
  let wss: WebSocketServer | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;

  const logStore = deps.logStore ?? createDesktopSyncLogStore({
    filePath: deps.logFile,
    maxEntries: deps.maxLogEntries,
    now,
    onError: error => {
      log('warn', `desktop-sync: 事件日志持久化失败：${error instanceof Error ? error.message : String(error)}`);
    },
  });

  const clients = new Set<ClientConn>();
  const seenIds = new Set<string>();
  const activeWorking = new Set<string>();
  const activeThinking = new Set<string>();
  const activeListening = new Set<string>();
  const activeAutonomous = new Set<string>();
  let debugActivity: DesktopSyncActivity | null = null;
  let nextClientSeq = 1;

  function activitySet(kind: DesktopSyncActiveKind): Set<string> {
    if (kind === 'working') return activeWorking;
    if (kind === 'thinking') return activeThinking;
    if (kind === 'listening') return activeListening;
    return activeAutonomous;
  }

  function computeActivity(): DesktopSyncActivity {
    if (debugActivity !== null) return debugActivity;
    if (activeWorking.size > 0) return 'working';
    if (activeThinking.size > 0) return 'thinking';
    if (activeListening.size > 0) return 'listening';
    if (activeAutonomous.size > 0) return 'autonomous';
    return 'idle';
  }

  let lastValidV: number | null = null;
  let lastValidA: number | null = null;
  let readyState: SyncStateSnapshot | undefined;
  let readyStateUpdatedAt: string | null = null;
  let lastBroadcast: SyncStateSnapshot | undefined;
  let lastVaBroadcastAt = 0;

  let handshakeRejects = 0;
  let sentStates = 0;
  let sentMessages = 0;
  let simulatedMessages = 0;
  let lastError: string | null = null;
  let boundPort = 0;

  function appendLog(
    level: 'info' | 'warn' | 'error',
    kind: DesktopSyncLogKind,
    summary: string,
  ): void {
    logStore.append(level, kind, summary);
    log(level, `desktop-sync: [${kind}] ${summary}`);
  }

  function recordSeenId(id: string): boolean {
    if (seenIds.has(id)) return false;
    seenIds.add(id);
    if (seenIds.size > DEDUP_CACHE_LIMIT) {
      const oldest = seenIds.values().next().value;
      if (oldest !== undefined) seenIds.delete(oldest);
    }
    return true;
  }

  function closeClient(client: ClientConn, code: number, reason: string): void {
    if (client.closed) return;
    client.closed = true;
    clients.delete(client);
    client.queue.length = 0;
    client.queuedBytes = 0;
    if (client.ws.readyState === WebSocket.OPEN || client.ws.readyState === WebSocket.CONNECTING) {
      try {
        client.ws.close(code, reason);
      } catch {
        try { client.ws.terminate(); } catch { /* ignore */ }
      }
      client.terminateTimer = setTimeout(() => {
        if (client.ws.readyState !== WebSocket.CLOSED) {
          try { client.ws.terminate(); } catch { /* ignore */ }
        }
      }, 2_000);
      client.terminateTimer.unref?.();
    }
  }

  function pump(client: ClientConn): void {
    if (client.closed || client.sending) return;
    const next = client.queue.shift();
    if (!next) return;
    if (client.ws.readyState !== WebSocket.OPEN) {
      closeClient(client, 1001, 'connection closed');
      return;
    }
    client.queuedBytes -= next.bytes;
    client.sending = true;
    try {
      client.ws.send(next.payload, { binary: false }, error => {
        client.sending = false;
        if (error) {
          closeClient(client, 1001, 'send failed');
          return;
        }
        if (!client.closed && client.queue.length > 0) {
          pump(client);
        }
      });
    } catch {
      client.sending = false;
      closeClient(client, 1001, 'send failed');
    }
  }

  function enqueue(client: ClientConn, payload: string): boolean {
    if (client.closed) return false;
    const bytes = Buffer.byteLength(payload, 'utf8');
    const pendingCount = client.queue.length + (client.sending ? 1 : 0);
    const pendingBytes = client.queuedBytes + client.ws.bufferedAmount;
    if (pendingCount + 1 > maxQueueMessages || pendingBytes + bytes > maxQueueBytes) {
      appendLog('warn', 'error', `慢消费者队列超限（client=${client.id}, ip=${client.remoteAddress}, msgs=${pendingCount}, bytes=${pendingBytes}），关闭 1013`);
      closeClient(client, 1013, 'send queue overflow');
      return false;
    }
    client.queue.push({ payload, bytes });
    client.queuedBytes += bytes;
    pump(client);
    return true;
  }

  function nextSeq(client: ClientConn): number | null {
    if (client.seq >= MAX_SEQ) {
      closeClient(client, 1001, 'seq limit reached');
      return null;
    }
    client.seq += 1;
    return client.seq;
  }

  function broadcastState(
    state: SyncStateSnapshot,
    atIso: string,
    options: { updateVaAt?: boolean } = {},
  ): number {
    lastBroadcast = { sleeping: state.sleeping, v: state.v, a: state.a, activity: state.activity };
    if (options.updateVaAt !== false) lastVaBroadcastAt = now();
    let delivered = 0;
    for (const client of [...clients]) {
      const seq = nextSeq(client);
      if (seq === null) continue;
      if (enqueue(client, serializeState(seq, atIso, state))) {
        client.sentStates += 1;
        sentStates += 1;
        delivered += 1;
      }
    }
    appendLog(
      'info',
      'state',
      `状态更新 sleeping=${state.sleeping} v=${state.v === null ? 'null' : state.v} a=${state.a === null ? 'null' : state.a} activity=${state.activity}（送达 ${delivered} 个客户端）`,
    );
    return delivered;
  }

  function syncActivityIfChanged(): void {
    if (!readyState) return;
    const nextActivity = computeActivity();
    if (readyState.activity === nextActivity) return;
    const atIso = new Date(now()).toISOString();
    readyState = { ...readyState, activity: nextActivity };
    readyStateUpdatedAt = atIso;
    broadcastState(readyState, atIso, { updateVaAt: false });
  }

  function broadcastMessage(id: string, role: 'user' | 'edea', text: string, atIso: string): number {
    if (!clients.size) return 0;
    let delivered = 0;
    for (const client of [...clients]) {
      const seq = nextSeq(client);
      if (seq === null) continue;
      if (enqueue(client, serializeMessage(seq, atIso, { id, role, text }))) {
        client.sentMessages += 1;
        sentMessages += 1;
        delivered += 1;
      }
    }
    return delivered;
  }

  function handleClientMessage(client: ClientConn, data: RawData, isBinary: boolean): void {
    if (client.closed) return;
    if (isBinary) {
      appendLog('warn', 'error', `收到二进制帧（client=${client.id}, ip=${client.remoteAddress}），关闭 1003`);
      closeClient(client, 1003, 'binary not supported');
      return;
    }
    const buf = rawDataToBuffer(data);
    if (buf.byteLength > MAX_MESSAGE_BYTES) {
      appendLog('warn', 'error', `客户端消息超限（client=${client.id}, bytes=${buf.byteLength}），关闭 1009`);
      closeClient(client, 1009, 'message too large');
      return;
    }
    const text = buf.toString('utf8');
    const parsed = parseClientMessage(text);
    if (!parsed.ok) {
      appendLog('warn', 'error', `非法客户端帧（client=${client.id}, code=${parsed.code}, reason=${parsed.reason}）`);
      closeClient(client, parsed.code, parsed.reason);
      return;
    }
    client.lastPingAt = now();
    if (enqueue(client, serializePong(parsed.id))) {
      client.pongs += 1;
    }
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => { /* ignore half-open socket errors */ });
    const remoteAddress = formatRemoteAddress(req.socket.remoteAddress);
    const activeCfg = cfg;
    const activeWss = wss;
    if (stopped || !activeCfg || !activeWss) {
      handshakeRejects += 1;
      appendLog('warn', 'handshake', `拒绝握手 503（service unavailable, ip=${remoteAddress}）`);
      rejectUpgrade(socket, 503);
      return;
    }
    // 1. Validate HTTP/1.1 WebSocket v13 Upgrade framing
    if (!isValidUpgradeRequest(req)) {
      handshakeRejects += 1;
      appendLog('warn', 'handshake', `拒绝握手 400（bad upgrade, ip=${remoteAddress}）`);
      rejectUpgrade(socket, 400);
      return;
    }
    // 2. Exact case-sensitive path match (no trailing slash, no query string)
    if (req.url !== activeCfg.path) {
      handshakeRejects += 1;
      appendLog('warn', 'handshake', `拒绝握手 404（path mismatch, ip=${remoteAddress}）`);
      rejectUpgrade(socket, 404);
      return;
    }
    // 3. Optional source IP / CIDR allowlist
    if (!isIpAllowed(req.socket.remoteAddress, activeCfg.ipMatcher)) {
      handshakeRejects += 1;
      appendLog('warn', 'handshake', `拒绝握手 403（ip not allowed, ip=${remoteAddress}）`);
      rejectUpgrade(socket, 403);
      return;
    }
    // 4. Single X-Edea-Key header, constant-time compare
    const keyHeader = extractSingleRawHeader(req.rawHeaders, KEY_HEADER_NAME);
    if (keyHeader.status !== 'ok' || !verifySharedKey(keyHeader.value, activeCfg.keyBuffer)) {
      handshakeRejects += 1;
      appendLog('warn', 'handshake', `拒绝握手 401（key ${keyHeader.status === 'ok' ? 'mismatch' : keyHeader.status}, ip=${remoteAddress}）`);
      rejectUpgrade(socket, 401);
      return;
    }
    // 5. Readiness (sleeping state known) & connection limit
    if (!readyState || clients.size >= activeCfg.maxConnections) {
      handshakeRejects += 1;
      const reason = !readyState ? 'state not ready' : 'max connections';
      appendLog('warn', 'handshake', `拒绝握手 503（${reason}, ip=${remoteAddress}）`);
      rejectUpgrade(socket, 503);
      return;
    }

    activeWss.handleUpgrade(req, socket, head, ws => {
      // Synchronously establish subscription boundary, capture snapshot, and enqueue seq=1
      // in the same event loop turn so no event can slip into a gap or reorder.
      if (stopped || !readyState || clients.size >= activeCfg.maxConnections) {
        try { ws.close(1013, 'server unavailable'); } catch { /* ignore */ }
        return;
      }
      const connectedAt = now();
      const client: ClientConn = {
        id: `c${nextClientSeq++}`,
        remoteAddress,
        connectedAt,
        ws,
        seq: 0,
        lastPingAt: connectedAt,
        queue: [],
        queuedBytes: 0,
        sentStates: 0,
        sentMessages: 0,
        pongs: 0,
        sending: false,
        closed: false,
      };
      clients.add(client);

      ws.on('message', (data, isBinary) => {
        try {
          handleClientMessage(client, data, isBinary);
        } catch {
          appendLog('error', 'error', `处理客户端帧时内部异常（client=${client.id}），关闭 1011`);
          closeClient(client, 1011, 'internal error');
        }
      });
      ws.on('close', (code) => {
        if (client.terminateTimer) {
          clearTimeout(client.terminateTimer);
          client.terminateTimer = undefined;
        }
        client.closed = true;
        client.queue.length = 0;
        client.queuedBytes = 0;
        clients.delete(client);
        appendLog('info', 'disconnect', `客户端断开 client=${client.id} ip=${client.remoteAddress} code=${code}（剩余 ${clients.size}）`);
      });
      ws.on('error', () => {
        closeClient(client, 1001, 'socket error');
      });

      const snapshot = readyState;
      const seq = nextSeq(client);
      if (seq !== null && enqueue(client, serializeState(seq, new Date(now()).toISOString(), snapshot))) {
        client.sentStates += 1;
        sentStates += 1;
      }
      appendLog('info', 'connect', `客户端已连接 client=${client.id} ip=${client.remoteAddress}（在线 ${clients.size}/${activeCfg.maxConnections}）`);
    });
  }

  function sweepStaleClients(): void {
    const cutoff = now() - pingTimeoutMs;
    for (const client of [...clients]) {
      if (client.lastPingAt < cutoff) {
        appendLog('warn', 'error', `应用层保活超时（client=${client.id}, ip=${client.remoteAddress}），回收连接 1001`);
        closeClient(client, 1001, 'ping timeout');
      }
    }
  }

  function beginActivity(kind: DesktopSyncActiveKind, token: string): void {
    if (stopped || !token) return;
    const clearedDebug = debugActivity !== null;
    if (clearedDebug) debugActivity = null;
    const set = activitySet(kind);
    const added = !set.has(token);
    set.add(token);
    if (added || clearedDebug) syncActivityIfChanged();
  }

  function endActivity(kind: DesktopSyncActiveKind, token: string): void {
    if (stopped || !token) return;
    const removed = activitySet(kind).delete(token);
    if (removed) syncActivityIfChanged();
  }

  return {
    async start(): Promise<{ port: number }> {
      if (httpServer) return { port: boundPort };
      stopped = false;
      const resolvedKey = resolveKeyMaterial(deps.config);
      const validated = validateSyncConfig(deps.config, resolvedKey, {
        allowEphemeralPort: deps.allowEphemeralPort,
      });
      cfg = validated;

      const server = createServer((req, res) => {
        const status = req.url === validated.path ? 400 : 404;
        res.writeHead(status, { Connection: 'close', 'Content-Length': '0' });
        res.end();
      });
      const wsServer = new WebSocketServer({
        noServer: true,
        perMessageDeflate: false,
        maxPayload: MAX_MESSAGE_BYTES,
      });
      server.on('upgrade', handleUpgrade);
      server.on('clientError', (_err, socket) => {
        try {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        } catch { /* ignore */ }
      });

      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error) => {
            server.off('listening', onListening);
            reject(error);
          };
          const onListening = () => {
            server.off('error', onError);
            resolve();
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(validated.port, validated.host);
        });
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        appendLog('error', 'lifecycle', `监听启动失败：${lastError}`);
        try { wsServer.close(); } catch { /* ignore */ }
        try { server.close(); } catch { /* ignore */ }
        cfg = undefined;
        throw error;
      }

      const addr = server.address();
      boundPort = addr && typeof addr === 'object' ? addr.port : validated.port;
      httpServer = server;
      wss = wsServer;
      lastError = null;
      const sweepMs = Math.max(100, Math.min(5_000, Math.floor(pingTimeoutMs / 3)));
      pingTimer = setInterval(sweepStaleClients, sweepMs);
      pingTimer.unref?.();
      appendLog('info', 'lifecycle', `已启动监听 ws://${validated.host}:${boundPort}${validated.path}`);
      return { port: boundPort };
    },

    async stop(): Promise<void> {
      const wasServing = httpServer !== undefined;
      stopped = true;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = undefined;
      }
      for (const client of [...clients]) {
        closeClient(client, 1001, 'server shutting down');
      }
      const activeWss = wss;
      const activeServer = httpServer;
      wss = undefined;
      httpServer = undefined;
      boundPort = 0;
      cfg = undefined;
      seenIds.clear();
      activeWorking.clear();
      activeThinking.clear();
      activeListening.clear();
      activeAutonomous.clear();
      debugActivity = null;
      if (wasServing) appendLog('info', 'lifecycle', '服务已停止监听');
      if (activeWss) {
        await new Promise<void>(resolve => activeWss.close(() => resolve()));
      }
      if (activeServer) {
        await new Promise<void>(resolve => activeServer.close(() => resolve()));
      }
    },

    updateState(sample: CfcStateSample | undefined): void {
      if (stopped) return;
      if (!sample) {
        readyState = undefined;
        readyStateUpdatedAt = null;
        return;
      }
      const v = sanitizeAxis(sample.valence, lastValidV);
      const a = sanitizeAxis(sample.arousal, lastValidA);
      lastValidV = v;
      lastValidA = a;
      const activity = computeActivity();
      const next: SyncStateSnapshot = { sleeping: Boolean(sample.sleeping), v, a, activity };
      const hadReady = readyState !== undefined;
      readyState = next;
      readyStateUpdatedAt = new Date(now()).toISOString();

      const prev = lastBroadcast;
      const sleepingChanged = !prev || next.sleeping !== prev.sleeping;
      const vaChanged = !prev || next.v !== prev.v || next.a !== prev.a;
      const activityChanged = !prev || next.activity !== prev.activity;
      const isDiscrete = sample.kind !== 'tick';
      const tickDue = !isDiscrete && now() - lastVaBroadcastAt >= vaTickIntervalMs;

      if (!hadReady || sleepingChanged || activityChanged || (isDiscrete && vaChanged) || (tickDue && vaChanged)) {
        broadcastState(next, readyStateUpdatedAt, { updateVaAt: !hadReady || vaChanged });
      }
    },

    beginActivity,

    endActivity,

    handlePrivateBatch(event: QqPrivateBatchEvent): void {
      if (stopped || !cfg) return;
      if (event.accountId !== cfg.botQQ || event.peerId !== cfg.ownerQQ) return;
      const token = `qq-batch:${event.batchId}`;
      if (event.phase === 'begin') {
        appendLog('info', 'state', `合批等待开始 batch=${event.batchId} waitMs=${event.waitMs ?? 0}`);
        beginActivity('listening', token);
      } else if (event.phase === 'renew') {
        appendLog('info', 'state', `合批等待续期 batch=${event.batchId} waitMs=${event.waitMs ?? 0}`);
        beginActivity('listening', token);
      } else if (event.phase === 'end') {
        appendLog('info', 'state', `合批等待结束 batch=${event.batchId} reason=${event.reason ?? 'flush'}`);
        endActivity('listening', token);
      }
    },

    publishInbound(event: QqPrivateSyncInbound): void {
      if (stopped || !cfg) return;
      if (event.accountId !== cfg.botQQ || event.peerId !== cfg.ownerQQ) return;
      const text = extractInboundPlainText(event.segments, event.fallbackText);
      if (!text) return;
      const id = formatSyncMessageId('in', event.messageId);
      if (!recordSeenId(id)) return;
      const atMs = Number.isFinite(event.timeSec) && event.timeSec > 0
        ? event.timeSec * 1_000
        : now();
      const delivered = broadcastMessage(id, 'user', text, new Date(atMs).toISOString());
      appendLog('info', 'message', `转发 user 消息 id=${id}（${Array.from(text).length} 码点，送达 ${delivered} 个客户端）`);
    },

    publishOutbound(event: QqPrivateSyncOutbound): void {
      if (stopped || !cfg) return;
      if (event.accountId !== cfg.botQQ || event.peerId !== cfg.ownerQQ) return;
      const text = extractOutboundPlainText(event.parts);
      if (!text) return;
      const id = formatSyncMessageId('out', event.messageId);
      if (!recordSeenId(id)) return;
      const atMs = Number.isFinite(event.atMs) && event.atMs > 0 ? event.atMs : now();
      const delivered = broadcastMessage(id, 'edea', text, new Date(atMs).toISOString());
      appendLog('info', 'message', `转发 edea 消息 id=${id}（${Array.from(text).length} 码点，送达 ${delivered} 个客户端）`);
    },

    simulateMessage(role: 'user' | 'edea', rawText: string): DesktopSyncSimulateResult {
      if (stopped || !httpServer || !cfg) {
        throw new Error('桌面同步服务未运行');
      }
      if (role !== 'user' && role !== 'edea') {
        throw new Error('role 必须是 user 或 edea');
      }
      const text = normalizePlainText(rawText);
      if (!text) {
        throw new Error('消息内容不能为空');
      }
      const id = formatSyncMessageId(role === 'user' ? 'in' : 'out', `sim-${randomUUID()}`);
      const at = new Date(now()).toISOString();
      const deliveredTo = broadcastMessage(id, role, text, at);
      simulatedMessages += 1;
      appendLog('info', 'simulate', `手动模拟 ${role} 消息 id=${id}（${Array.from(text).length} 码点，送达 ${deliveredTo} 个客户端）`);
      return { id, role, at, text, deliveredTo };
    },

    simulateActivity(activity: DesktopSyncActivity): DesktopSyncSimulateStateResult {
      if (stopped || !httpServer || !cfg) {
        throw new Error('桌面同步服务未运行');
      }
      if (!readyState) {
        throw new Error('作息状态尚未就绪，暂不能推送 state');
      }
      if (!isDesktopSyncActivity(activity)) {
        throw new Error('activity 必须是 idle、thinking、working、listening 或 autonomous');
      }
      debugActivity = activity === 'idle' ? null : activity;
      const effective = computeActivity();
      const at = new Date(now()).toISOString();
      readyState = { ...readyState, activity: effective };
      readyStateUpdatedAt = at;
      const deliveredTo = broadcastState(readyState, at, { updateVaAt: false });
      appendLog('info', 'simulate', `手动模拟活动状态 activity=${effective}（请求=${activity}，送达 ${deliveredTo} 个客户端）`);
      return { at, state: { ...readyState }, deliveredTo };
    },

    logs(): DesktopSyncLogEntry[] {
      return logStore.list();
    },

    clearLogs(): void {
      logStore.clear();
    },

    status(): DesktopSyncStatus {
      const host = cfg?.host ?? (deps.config.host ?? '127.0.0.1');
      const path = cfg?.path ?? (deps.config.path ?? '/edea/v1');
      return {
        serving: httpServer !== undefined,
        ready: readyState !== undefined,
        host,
        port: boundPort,
        path,
        url: httpServer !== undefined ? `ws://${host}:${boundPort}${path}` : '',
        allowedIps: cfg ? [...cfg.allowedIps] : (deps.config.allowedIps ?? []),
        connections: clients.size,
        maxConnections: cfg?.maxConnections ?? (deps.config.maxConnections ?? 4),
        handshakeRejects,
        sentStates,
        sentMessages,
        simulatedMessages,
        lastError,
        currentState: readyState ? { ...readyState, updatedAt: readyStateUpdatedAt } : null,
        activeCounts: {
          working: activeWorking.size,
          thinking: activeThinking.size,
          listening: activeListening.size,
          autonomous: activeAutonomous.size,
        },
        debugActivity,
        clients: [...clients].map(client => ({
          id: client.id,
          remoteAddress: client.remoteAddress,
          connectedAt: new Date(client.connectedAt).toISOString(),
          lastPingAt: new Date(client.lastPingAt).toISOString(),
          seq: client.seq,
          queueDepth: client.queue.length + (client.sending ? 1 : 0),
          queuedBytes: client.queuedBytes,
          sentStates: client.sentStates,
          sentMessages: client.sentMessages,
          pongs: client.pongs,
        })),
      };
    },
  };
}

export type DesktopSyncModule = ReturnType<typeof createDesktopSync>;
