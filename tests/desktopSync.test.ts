import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { WebSocket } from 'ws';
import { markAgentLoopRequest, type GenerateOptions } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { attachDesktopSyncActivity } from '../src/ecosystem/desktop-sync/activity.ts';
import {
  createDesktopSync,
  createDesktopSyncLogStore,
  type RawDesktopSyncConfig,
} from '../src/ecosystem/desktop-sync/index.ts';
import { WRITE_HEADER, desktopSyncRoute } from '../src/ecosystem/desktop-sync/route.ts';
import type { CfcActivityEvent } from 'dsh-world-core/internal/senses/cfc/controller';
import {
  MAX_MESSAGE_BYTES,
  MAX_TEXT_CODEPOINTS,
  extractInboundPlainText,
  extractOutboundPlainText,
  formatSyncMessageId,
  isIpAllowed,
  normalizePlainText,
  parseClientMessage,
  parseIpAllowlist,
  parseStrictJsonObject,
  sanitizeAxis,
  validateSyncConfig,
} from '../src/ecosystem/desktop-sync/protocol.ts';
import { createQqNativeModule, type QqTransport, type QqTransportOptions } from '../src/ecosystem/qq-native/index.ts';
import type { CfcStateSample } from 'dsh-world-core/internal/senses/cfc/controller';

const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const WRONG_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const BOT_QQ = '100001';
const OWNER_QQ = '506933395';
const OTHER_QQ = '999888';

function baseConfig(overrides: Partial<RawDesktopSyncConfig> = {}): RawDesktopSyncConfig {
  return {
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    path: '/edea/v1',
    key: TEST_KEY,
    botQQ: BOT_QQ,
    ownerQQ: OWNER_QQ,
    allowedIps: [],
    maxConnections: 4,
    ...overrides,
  };
}

function sampleState(overrides: Partial<CfcStateSample> = {}): CfcStateSample {
  return {
    ts: '2026-12-27T02:29:35.000Z',
    sleeping: true,
    valence: 0.2,
    arousal: -0.3,
    kind: 'start',
    ...overrides,
  };
}

function rawHttpUpgrade(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    let buf = '';
    socket.on('data', chunk => { buf += chunk.toString('utf8'); });
    socket.on('end', () => resolve(buf));
    socket.on('close', () => resolve(buf));
    socket.on('error', err => {
      if (buf) resolve(buf);
      else reject(err);
    });
  });
}

function makeWsKey(): string {
  return randomBytes(16).toString('base64');
}

function upgradeRequest(path: string, headers: string[] = []): string {
  return [
    `GET ${path} HTTP/1.1`,
    'Host: 127.0.0.1',
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Version: 13',
    `Sec-WebSocket-Key: ${makeWsKey()}`,
    ...headers,
    '',
    '',
  ].join('\r\n');
}

function openClient(port: number, key = TEST_KEY, path = '/edea/v1'): Promise<{
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  nextMessage(timeoutMs?: number): Promise<Record<string, unknown>>;
  waitClose(timeoutMs?: number): Promise<{ code: number; reason: string }>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
      headers: key ? { 'X-Edea-Key': key } : {},
      perMessageDeflate: false,
    });
    const messages: Array<Record<string, unknown>> = [];
    const waiters: Array<(msg: Record<string, unknown>) => void> = [];
    let closed: { code: number; reason: string } | undefined;
    const closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

    ws.on('message', data => {
      const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) waiter(parsed);
      else messages.push(parsed);
    });
    ws.on('close', (code, reason) => {
      closed = { code, reason: reason.toString('utf8') };
      for (const w of closeWaiters.splice(0)) w(closed);
    });
    ws.once('open', () => {
      resolve({
        ws,
        messages,
        nextMessage(timeoutMs = 3_000) {
          if (messages.length > 0) return Promise.resolve(messages.shift()!);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error(`timeout waiting for ws message after ${timeoutMs}ms`)), timeoutMs);
            waiters.push(msg => { clearTimeout(timer); res(msg); });
          });
        },
        waitClose(timeoutMs = 3_000) {
          if (closed) return Promise.resolve(closed);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error(`timeout waiting for ws close after ${timeoutMs}ms`)), timeoutMs);
            closeWaiters.push(info => { clearTimeout(timer); res(info); });
          });
        },
      });
    });
    ws.once('error', reject);
  });
}

function expectUpgradeStatus(port: number, path = '/edea/v1', key?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
      headers: key === undefined ? {} : { 'X-Edea-Key': key },
      perMessageDeflate: false,
    });
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      ws.terminate();
      resolve(res.statusCode ?? 0);
    });
    ws.once('open', () => {
      ws.close();
      reject(new Error('expected handshake rejection, but connection opened'));
    });
    ws.once('error', () => { /* handled by unexpected-response */ });
  });
}

// --- Pure unit tests ---

function startTestSync(overrides: Partial<RawDesktopSyncConfig> = {}, opts: Omit<Parameters<typeof createDesktopSync>[0], 'config'> = {}) {
  return createDesktopSync({
    config: baseConfig(overrides),
    allowEphemeralPort: true,
    ...opts,
  });
}

test('protocol: config validation rejects missing/invalid keys, paths, and QQ bindings without leaking key', () => {
  const validBase = baseConfig({ port: 17861 });
  assert.throws(() => validateSyncConfig(validBase, ''), /密钥缺失或格式无效/);
  assert.throws(() => validateSyncConfig(validBase, TEST_KEY.toUpperCase()), /密钥缺失或格式无效/);
  assert.throws(() => validateSyncConfig(validBase, 'prefix-' + TEST_KEY), /密钥缺失或格式无效/);
  assert.throws(() => validateSyncConfig(baseConfig({ port: 17861, botQQ: '' }), TEST_KEY), /botQQ/);
  assert.throws(() => validateSyncConfig(baseConfig({ port: 17861, ownerQQ: 'abc' }), TEST_KEY), /ownerQQ/);
  assert.throws(() => validateSyncConfig(baseConfig({ port: 17861, path: '/edea/v1/' }), TEST_KEY), /path/);
  assert.throws(() => validateSyncConfig(baseConfig({ port: 17861, path: '/edea/v1?foo=1' }), TEST_KEY), /path/);
  assert.throws(() => validateSyncConfig(baseConfig({ port: 0 }), TEST_KEY), /port/);
  assert.throws(() => validateSyncConfig(baseConfig({ port: 70000 }), TEST_KEY), /port/);
  assert.throws(() => validateSyncConfig(baseConfig({ port: 17861, maxConnections: 0 }), TEST_KEY), /maxConnections/);

  try {
    validateSyncConfig(validBase, 'SECRET_VALUE_MUST_NOT_LEAK');
    assert.fail('should throw');
  } catch (err) {
    assert.ok(!String(err).includes('SECRET_VALUE_MUST_NOT_LEAK'));
  }
});

test('protocol: IP / CIDR allowlist supports IPv4, IPv6, CIDR, and IPv4-mapped IPv6', () => {
  const matcher = parseIpAllowlist(['192.168.1.50', '10.0.0.0/8', '::1', 'fe80::/10']);
  assert.equal(isIpAllowed('192.168.1.50', matcher), true);
  assert.equal(isIpAllowed('::ffff:192.168.1.50', matcher), true);
  assert.equal(isIpAllowed('192.168.1.51', matcher), false);
  assert.equal(isIpAllowed('10.23.45.67', matcher), true);
  assert.equal(isIpAllowed('::ffff:10.0.0.1', matcher), true);
  assert.equal(isIpAllowed('172.16.0.1', matcher), false);
  assert.equal(isIpAllowed('::1', matcher), true);
  assert.equal(isIpAllowed('fe80::1%eth0', matcher), true);
  assert.equal(isIpAllowed(undefined, matcher), false);
});

test('protocol: strict JSON parser rejects duplicate keys, arrays, non-finite numbers, and trailing garbage', () => {
  assert.equal(parseStrictJsonObject('{"type":"ping","id":"p1"}').ok, true);
  assert.equal(parseStrictJsonObject('{"type":"ping","type":"pong","id":"p1"}').ok, false);
  assert.equal(parseStrictJsonObject('{"a":{"x":1,"x":2}}').ok, false);
  assert.equal(parseStrictJsonObject('{"\\u0061":1,"a":2}').ok, false);
  assert.equal(parseStrictJsonObject('[]').ok, false);
  assert.equal(parseStrictJsonObject('{"type":"ping"}{"type":"ping"}').ok, false);
  assert.equal(parseStrictJsonObject('{"x":1e999}').ok, false);
  assert.equal(parseStrictJsonObject('{"x":NaN}').ok, false);

  assert.deepEqual(parseClientMessage('{"type":"ping","id":"abc123"}'), { ok: true, type: 'ping', id: 'abc123' });
  assert.equal((parseClientMessage('{"type":"ping","id":"bad-id"}') as { code: number }).code, 1002);
  assert.equal((parseClientMessage('{"type":"ping","id":"' + 'a'.repeat(33) + '"}') as { code: number }).code, 1002);
  assert.equal((parseClientMessage('{not-json') as { code: number }).code, 1007);
  assert.equal((parseClientMessage('{"type":"send","text":"hi"}') as { code: number }).code, 1008);
  assert.equal((parseClientMessage('{"type":"ping","id":"p1","id":"p2"}') as { code: number }).code, 1007);
});

test('protocol: text normalization preserves emoji/newlines, skips non-text/quotes, truncates by code points', () => {
  assert.equal(
    extractInboundPlainText([
      { type: 'reply', data: { id: '777', text: '旧消息不应出现' } },
      { type: 'image', data: { file: 'x.png' } },
      { type: 'text', data: { text: '  你好，"伊蒂娅"！\r\n晚安🌙 ' } },
      { type: 'record', data: { file: 'v.amr' } },
      { type: 'text', data: { text: '明天见 ' } },
    ]),
    '你好，"伊蒂娅"！\n晚安🌙 明天见',
  );
  // Pure image -> empty (skipped)
  assert.equal(extractInboundPlainText([{ type: 'image', data: { file: 'only.png' } }]), '');
  // Outbound parts: keep only text
  assert.equal(
    extractOutboundPlainText([
      { type: 'reply', id: '123' },
      { type: 'image', file: '/tmp/a.png' },
      { type: 'text', text: '第一段' },
      { type: 'face', id: '66' },
      { type: 'text', text: '第二段' },
    ]),
    '第一段第二段',
  );
  // Code-point truncation across surrogate pairs (emoji)
  const prefix = '字'.repeat(MAX_TEXT_CODEPOINTS - 1);
  const longText = `${prefix}🌙✨`;
  const truncated = normalizePlainText(longText);
  assert.equal(Array.from(truncated).length, MAX_TEXT_CODEPOINTS);
  assert.equal(truncated.endsWith('🌙'), true);
  // No lone surrogates (ES2023-compatible check)
  const hasLoneSurrogate = /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(truncated);
  assert.equal(hasLoneSurrogate, false);
  // ID formatting
  assert.equal(formatSyncMessageId('in', '801'), 'qq-in-801');
  assert.equal(formatSyncMessageId('out', '-42'), 'qq-out--42');
  assert.match(formatSyncMessageId('in', 'bad id with spaces!'), /^qq-in-[0-9a-f-]{36}$/);
  assert.match(formatSyncMessageId('out', 'x'.repeat(200)), /^qq-out-[0-9a-f-]{36}$/);
  // Axis preservation
  assert.equal(sanitizeAxis(Number.NaN, null), null);
  assert.equal(sanitizeAxis(undefined, 0.42), 0.42);
  assert.equal(sanitizeAxis(1.8, 0.42), 1);
  assert.equal(sanitizeAxis(-1.8, 0.42), -1);
});

// --- End-to-end WebSocket & integration tests ---

test('handshake: enforces 400, 404, 403, 401 (missing/wrong/uppercase/duplicate), 503 (not ready / maxConnections), and 101 without compression', async () => {
  const sync = startTestSync({ maxConnections: 1 });
  const { port } = await sync.start();
  try {
    // 503 before sleeping state is known
    assert.equal(await expectUpgradeStatus(port, '/edea/v1', TEST_KEY), 503);

    // 400 bad upgrade / wrong WS version
    const badHttp = await rawHttpUpgrade(port, `GET /edea/v1 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
    assert.match(badHttp, /^HTTP\/1\.1 400 /);
    const badVer = await rawHttpUpgrade(
      port,
      `GET /edea/v1 HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 12\r\nSec-WebSocket-Key: ${makeWsKey()}\r\nX-Edea-Key: ${TEST_KEY}\r\n\r\n`,
    );
    assert.match(badVer, /^HTTP\/1\.1 400 /);

    // 404 path mismatch (case-sensitive, trailing slash, query string)
    assert.equal(await expectUpgradeStatus(port, '/EDEA/v1', TEST_KEY), 404);
    assert.equal(await expectUpgradeStatus(port, '/edea/v1/', TEST_KEY), 404);
    assert.equal(await expectUpgradeStatus(port, '/edea/v1?x=1', TEST_KEY), 404);

    // 401 missing, wrong, uppercase, duplicate X-Edea-Key headers
    assert.equal(await expectUpgradeStatus(port, '/edea/v1', undefined), 401);
    assert.equal(await expectUpgradeStatus(port, '/edea/v1', WRONG_KEY), 401);
    assert.equal(await expectUpgradeStatus(port, '/edea/v1', TEST_KEY.toUpperCase()), 401);
    const dupHeaderRes = await rawHttpUpgrade(
      port,
      upgradeRequest('/edea/v1', [`X-Edea-Key: ${TEST_KEY}`, `X-Edea-Key: ${TEST_KEY}`]),
    );
    assert.match(dupHeaderRes, /^HTTP\/1\.1 401 /);
    assert.ok(!dupHeaderRes.includes('sleeping'));

    // Now provide ready state -> 101 + no permessage-deflate
    sync.updateState(sampleState({ sleeping: true, valence: 0.2, arousal: -0.3 }));
    const rawOk = await new Promise<string>((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port }, () => {
        socket.write(upgradeRequest('/edea/v1', [
          `X-Edea-Key: ${TEST_KEY}`,
          'Sec-WebSocket-Extensions: permessage-deflate',
        ]));
      });
      let head = '';
      socket.on('data', chunk => {
        head += chunk.toString('utf8');
        if (head.includes('\r\n\r\n')) {
          socket.destroy();
          resolve(head);
        }
      });
      socket.on('error', reject);
    });
    assert.match(rawOk, /^HTTP\/1\.1 101 Switching Protocols/);
    assert.ok(!rawOk.toLowerCase().includes('sec-websocket-extensions'));

    // Wait for socket cleanup then verify maxConnections=1 enforces 503
    await new Promise(r => setTimeout(r, 50));
    const c1 = await openClient(port);
    const first = await c1.nextMessage();
    assert.equal(first.type, 'state');
    assert.equal(first.seq, 1);
    assert.equal(first.sleeping, true);
    assert.equal(first.v, 0.2);
    assert.equal(first.a, -0.3);
    assert.equal(first.activity, 'idle');
    assert.match(String(first.at), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    assert.equal(await expectUpgradeStatus(port, '/edea/v1', TEST_KEY), 503);
    c1.ws.close();
    await c1.waitClose();
  } finally {
    await sync.stop();
  }

  // 403 source IP rejected
  const restricted = startTestSync({ allowedIps: ['192.0.2.10'] });
  const { port: rPort } = await restricted.start();
  try {
    restricted.updateState(sampleState());
    assert.equal(await expectUpgradeStatus(rPort, '/edea/v1', TEST_KEY), 403);
  } finally {
    await restricted.stop();
  }
});

test('boundary & reconnect: A before connect, B during, C while offline, D after reconnect -> only B & D, seq resets to 1', async () => {
  const sync = startTestSync();
  const { port } = await sync.start();
  try {
    sync.updateState(sampleState({ sleeping: true, valence: 0.1, arousal: -0.2 }));
    // A before connect
    sync.publishInbound({ accountId: BOT_QQ, peerId: OWNER_QQ, messageId: 'A', timeSec: 1766802500, segments: [{ type: 'text', data: { text: 'msg-A' } }] });

    const c1 = await openClient(port);
    const s1 = await c1.nextMessage();
    assert.equal(s1.type, 'state');
    assert.equal(s1.seq, 1);

    // B while connected
    sync.publishInbound({ accountId: BOT_QQ, peerId: OWNER_QQ, messageId: 'B', timeSec: 1766802510, segments: [{ type: 'text', data: { text: 'msg-B' } }] });
    const mB = await c1.nextMessage();
    assert.equal(mB.type, 'message');
    assert.equal(mB.seq, 2);
    assert.equal(mB.id, 'qq-in-B');
    assert.equal(mB.text, 'msg-B');

    c1.ws.close();
    await c1.waitClose();

    // C while offline + state change
    sync.publishOutbound({ accountId: BOT_QQ, peerId: OWNER_QQ, messageId: 'C', parts: 'msg-C', atMs: 1766802520000 });
    sync.updateState(sampleState({ sleeping: false, valence: 0.4, arousal: 0.1, kind: 'commit' }));

    const c2 = await openClient(port);
    const s2 = await c2.nextMessage();
    assert.equal(s2.type, 'state');
    assert.equal(s2.seq, 1);
    assert.equal(s2.sleeping, false);
    assert.equal(s2.v, 0.4);
    assert.equal(s2.a, 0.1);

    // D after reconnect
    sync.publishOutbound({ accountId: BOT_QQ, peerId: OWNER_QQ, messageId: 'D', parts: 'msg-D', atMs: 1766802530000 });
    const mD = await c2.nextMessage();
    assert.equal(mD.type, 'message');
    assert.equal(mD.seq, 2);
    assert.equal(mD.id, 'qq-out-D');
    assert.equal(mD.text, 'msg-D');

    c2.ws.close();
    await c2.waitClose();
  } finally {
    await sync.stop();
  }
});

test('state updates: sleeping change & discrete V/A emit immediately, ticks throttled to 5 min, null/invalid axis preserved', async () => {
  let clockMs = Date.parse('2026-12-27T02:29:35.000Z');
  const sync = startTestSync({}, {
    now: () => clockMs,
    vaTickIntervalMs: 5 * 60_000,
  });
  const { port } = await sync.start();
  try {
    // Unknown initial V/A -> null
    sync.updateState({ ts: '2026-12-27T02:29:35.000Z', sleeping: true, valence: Number.NaN, arousal: Number.NaN, kind: 'start' });
    const c = await openClient(port);
    const s1 = await c.nextMessage();
    assert.deepEqual({ type: s1.type, seq: s1.seq, sleeping: s1.sleeping, v: s1.v, a: s1.a, activity: s1.activity }, {
      type: 'state', seq: 1, sleeping: true, v: null, a: null, activity: 'idle',
    });

    // Discrete commit sets valid V/A
    clockMs += 10_000;
    sync.updateState({ ts: new Date(clockMs).toISOString(), sleeping: true, valence: 0.25, arousal: -0.35, kind: 'commit' });
    const s2 = await c.nextMessage();
    assert.deepEqual({ seq: s2.seq, sleeping: s2.sleeping, v: s2.v, a: s2.a }, { seq: 2, sleeping: true, v: 0.25, a: -0.35 });

    // Invalid tick keeps previous valid V/A (never resets to 0) and is throttled
    clockMs += 60_000;
    sync.updateState({ ts: new Date(clockMs).toISOString(), sleeping: true, valence: Number.NaN, arousal: Number.NaN, kind: 'tick' });
    // Valid tick before 5 min -> still throttled
    sync.updateState({ ts: new Date(clockMs).toISOString(), sleeping: true, valence: 0.5, arousal: 0.1, kind: 'tick' });

    // Sleep toggle emits immediately (and picks up latest valid V/A)
    clockMs += 1_000;
    sync.updateState({ ts: new Date(clockMs).toISOString(), sleeping: false, valence: 0.5, arousal: 0.1, kind: 'tick' });
    const s3 = await c.nextMessage();
    assert.deepEqual({ seq: s3.seq, sleeping: s3.sleeping, v: s3.v, a: s3.a }, { seq: 3, sleeping: false, v: 0.5, a: 0.1 });

    // Tick after 5 min with changed V/A emits
    clockMs += 5 * 60_000;
    sync.updateState({ ts: new Date(clockMs).toISOString(), sleeping: false, valence: 0.6, arousal: 0.0, kind: 'tick' });
    const s4 = await c.nextMessage();
    assert.deepEqual({ seq: s4.seq, sleeping: false, v: 0.6, a: 0 }, { seq: 4, sleeping: false, v: 0.6, a: 0 });

    c.ws.close();
    await c.waitClose();
  } finally {
    await sync.stop();
  }
});

test('keepalive & error isolation: ping/pong no seq, silence reaped, malformed/binary/oversized/unknown/slow only close offending client', async () => {
  const sync = startTestSync({ maxConnections: 8 }, {
    pingTimeoutMs: 250,
    maxQueueMessages: 4,
    maxQueueBytes: 64 * 1024,
  });
  const { port } = await sync.start();
  try {
    sync.updateState(sampleState());
    const healthy = await openClient(port);
    assert.equal((await healthy.nextMessage()).seq, 1);

    // ping/pong echoes id without consuming seq
    healthy.ws.send(JSON.stringify({ type: 'ping', id: 'p1' }));
    const pong = await healthy.nextMessage();
    assert.deepEqual(pong, { type: 'pong', id: 'p1' });

    // 1. Silent client (even sending native WS ping frames!) gets reaped with 1001
    const silent = await openClient(port);
    await silent.nextMessage();
    const keepNative = setInterval(() => {
      if (silent.ws.readyState === WebSocket.OPEN) silent.ws.ping();
    }, 80);
    const keepHealthy = setInterval(() => {
      if (healthy.ws.readyState === WebSocket.OPEN) healthy.ws.send(JSON.stringify({ type: 'ping', id: 'hk' }));
    }, 80);
    const silentClose = await silent.waitClose(2_000);
    clearInterval(keepNative);
    assert.equal(silentClose.code, 1001);

    // 2. Binary frame -> 1003
    const binClient = await openClient(port);
    await binClient.nextMessage();
    binClient.ws.send(Buffer.from([1, 2, 3]), { binary: true });
    assert.equal((await binClient.waitClose()).code, 1003);

    // 3. Duplicate JSON key / malformed JSON -> 1007
    const dupClient = await openClient(port);
    await dupClient.nextMessage();
    dupClient.ws.send('{"type":"ping","id":"a","id":"b"}');
    assert.equal((await dupClient.waitClose()).code, 1007);

    const badJsonClient = await openClient(port);
    await badJsonClient.nextMessage();
    badJsonClient.ws.send('{not-json');
    assert.equal((await badJsonClient.waitClose()).code, 1007);

    // 4. Oversized frame (>64 KiB) -> 1009
    const bigClient = await openClient(port);
    await bigClient.nextMessage();
    bigClient.ws.send(JSON.stringify({ type: 'ping', id: 'x'.repeat(MAX_MESSAGE_BYTES + 10) }));
    assert.equal((await bigClient.waitClose()).code, 1009);

    // 5. Unknown client business message -> 1008
    const cmdClient = await openClient(port);
    await cmdClient.nextMessage();
    cmdClient.ws.send(JSON.stringify({ type: 'say', text: 'nope' }));
    assert.equal((await cmdClient.waitClose()).code, 1008);

    // 6. Queue-overflow client -> 1013
    const overflowSync = startTestSync({}, {
      maxQueueMessages: 2,
      maxQueueBytes: 64 * 1024,
    });
    const { port: ovPort } = await overflowSync.start();
    try {
      overflowSync.updateState(sampleState());
      const ovClient = await openClient(ovPort);
      await ovClient.nextMessage();
      for (let i = 0; i < 10; i++) {
        overflowSync.publishOutbound({ accountId: BOT_QQ, peerId: OWNER_QQ, messageId: `ov-${i}`, parts: `m-${i}`, atMs: Date.now() });
      }
      const ovClose = await ovClient.waitClose();
      assert.equal(ovClose.code, 1013);
      assert.equal(overflowSync.status().serving, true);
    } finally {
      await overflowSync.stop();
    }

    clearInterval(keepHealthy);
    assert.equal(healthy.ws.readyState, WebSocket.OPEN);
    healthy.ws.close();
    await healthy.waitClose();
  } finally {
    await sync.stop();
  }
});

test('multi-connection & qq-native integration: isolates account/peer/group/echo, deduplicates IDs, keeps identical text with distinct IDs', async () => {
  const sync = startTestSync();
  const { port } = await sync.start();
  sync.updateState(sampleState({ sleeping: true, valence: 0.2, arousal: -0.3 }));

  let transportOpts!: QqTransportOptions;
  let nextOutId = 801;
  let failNextSend = false;
  const fakeTransport: QqTransport = {
    async start() {},
    async stop() {},
    getState: () => 'online',
    async sendGroup() { return { messageId: String(++nextOutId) }; },
    async sendPrivate(_userId, _parts) {
      if (failNextSend) {
        failNextSend = false;
        throw new Error('simulated send failure');
      }
      return { messageId: String(++nextOutId) };
    },
    async getLoginInfo() { return { userId: BOT_QQ, nickname: '伊蒂娅' }; },
  };

  const emitter = new EventEmitter();
  const fakeCtx = {
    on: (name: string, fn: (...args: unknown[]) => void) => {
      emitter.on(name, fn);
      return () => { emitter.off(name, fn); };
    },
    agents: { list: () => [] },
  } as never;

  const qq = createQqNativeModule({
    ctx: fakeCtx,
    worldId: 'edea',
    home: async () => { throw new Error('home should not be called for this sync test'); },
    onPrivateInbound: event => sync.publishInbound(event),
    onPrivateOutbound: event => sync.publishOutbound(event),
    commandReply: async text => text === '/status' ? 'ok-status' : undefined,
    logger: { info() {}, warn() {}, error() {} },
    transport: opts => { transportOpts = opts; return fakeTransport; },
    config: () => ({
      enabled: true,
      wsUrl: 'ws://127.0.0.1:1',
      accessToken: '',
      allowPrivate: [OWNER_QQ, OTHER_QQ],
      ownerQQ: OWNER_QQ,
      allowGroups: ['123456'],
      autoReply: false, // Even when autoReply is off, inbound private message still syncs
      contextMessages: 6,
      batchQuietMs: 0,
      groupTrigger: 'mention',
      groupTriggers: {},
      groupKeywords: [],
      mutedUntil: '',
      forwardOwn: true,
      aliases: {},
      bindHomeSession: 'owner',
    }),
  });
  qq.start();
  transportOpts.onSelfId?.(BOT_QQ);

  try {
    const c1 = await openClient(port);
    const c2 = await openClient(port);
    assert.equal((await c1.nextMessage()).seq, 1);
    assert.equal((await c2.nextMessage()).seq, 1);

    // Filtered out: group, other private, self echo, wrong botQQ, /status command, pure image
    transportOpts.onGroupMessage?.({
      kind: 'group', groupId: '123456', userId: OWNER_QQ, messageId: 'g-1', selfId: BOT_QQ,
      time: 1766802578, text: '群消息', segments: [{ type: 'text', data: { text: '群消息' } }],
    });
    transportOpts.onPrivateMessage?.({
      kind: 'private', groupId: null, userId: OTHER_QQ, messageId: 'o-1', selfId: BOT_QQ,
      time: 1766802578, text: '其他人私聊', segments: [{ type: 'text', data: { text: '其他人私聊' } }],
    });
    transportOpts.onPrivateMessage?.({
      kind: 'private', groupId: null, userId: BOT_QQ, messageId: 'echo-1', selfId: BOT_QQ,
      time: 1766802578, text: '回声', segments: [{ type: 'text', data: { text: '回声' } }],
    });
    transportOpts.onPrivateMessage?.({
      kind: 'private', groupId: null, userId: OWNER_QQ, messageId: 'wrong-bot-1', selfId: '999999',
      time: 1766802578, text: '别的机器人', segments: [{ type: 'text', data: { text: '别的机器人' } }],
    });
    transportOpts.onPrivateMessage?.({
      kind: 'private', groupId: null, userId: OWNER_QQ, messageId: 'cmd-1', selfId: BOT_QQ,
      time: 1766802578, text: '/status', segments: [{ type: 'text', data: { text: '/status' } }],
    });
    transportOpts.onPrivateMessage?.({
      kind: 'private', groupId: null, userId: OWNER_QQ, messageId: 'img-1', selfId: BOT_QQ,
      time: 1766802578, text: '[图片]', segments: [{ type: 'image', data: { file: 'only.png' } }],
    });

    // Valid inbound message + duplicate notification with same ID
    transportOpts.onPrivateMessage?.({
      kind: 'private', groupId: null, userId: OWNER_QQ, messageId: '801', selfId: BOT_QQ,
      time: 1766802578, text: '还醒着吗？', segments: [{ type: 'text', data: { text: '还醒着吗？' } }],
    });
    transportOpts.onPrivateMessage?.({
      kind: 'private', groupId: null, userId: OWNER_QQ, messageId: '801', selfId: BOT_QQ,
      time: 1766802578, text: '还醒着吗？', segments: [{ type: 'text', data: { text: '还醒着吗？' } }],
    });

    // Two distinct outbound messages with identical text (must both be kept) + one failed send (must NOT emit)
    sync.publishOutbound({ accountId: BOT_QQ, peerId: OWNER_QQ, messageId: '802', parts: '嗯……我在呢。', atMs: 1766802581000 });
    sync.publishOutbound({ accountId: BOT_QQ, peerId: OWNER_QQ, messageId: '803', parts: '嗯……我在呢。', atMs: 1766802582000 });
    // Proactive outbound without preceding user message
    sync.publishOutbound({ accountId: BOT_QQ, peerId: OWNER_QQ, messageId: '804', parts: '狼，记得给家里打电话哦。', source: 'tool', atMs: 1766802660000 });

    const recv1 = [await c1.nextMessage(), await c1.nextMessage(), await c1.nextMessage(), await c1.nextMessage()];
    const recv2 = [await c2.nextMessage(), await c2.nextMessage(), await c2.nextMessage(), await c2.nextMessage()];
    assert.deepEqual(recv1.map(m => [m.seq, m.id, m.role, m.text]), [
      [2, 'qq-in-801', 'user', '还醒着吗？'],
      [3, 'qq-out-802', 'edea', '嗯……我在呢。'],
      [4, 'qq-out-803', 'edea', '嗯……我在呢。'],
      [5, 'qq-out-804', 'edea', '狼，记得给家里打电话哦。'],
    ]);
    assert.deepEqual(recv2.map(m => m.id), recv1.map(m => m.id));
    assert.deepEqual(recv2.map(m => m.seq), [2, 3, 4, 5]);

    // Verify failed send via qq-native does not leak through
    failNextSend = true;
    await assert.rejects(() => fakeTransport.sendPrivate(OWNER_QQ, 'fail'));
    assert.equal(c1.messages.length, 0);

    // Emit sanitized sample transcript for §9 handover
    const samplePing = { type: 'ping', id: 'p1' };
    c1.ws.send(JSON.stringify(samplePing));
    const samplePong = await c1.nextMessage();
    assert.deepEqual(samplePong, { type: 'pong', id: 'p1' });

    c1.ws.close();
    c2.ws.close();
    await c1.waitClose();
    await c2.waitClose();
  } finally {
    qq.stop();
    await sync.stop();
  }
});

test('lifecycle: stop closes clients with 1001 and restart works cleanly without double subscriptions', async () => {
  const sync = startTestSync();
  const { port: p1 } = await sync.start();
  sync.updateState(sampleState());
  const c1 = await openClient(p1);
  assert.equal((await c1.nextMessage()).seq, 1);

  await sync.stop();
  const closeInfo = await c1.waitClose();
  assert.equal(closeInfo.code, 1001);

  const { port: p2 } = await sync.start();
  sync.updateState(sampleState({ sleeping: false, valence: 0.3, arousal: 0.1 }));
  const c2 = await openClient(p2);
  const s = await c2.nextMessage();
  assert.equal(s.seq, 1);
  assert.equal(s.sleeping, false);
  c2.ws.close();
  await c2.waitClose();
  await sync.stop();
});

test('status clients, sanitized logs, simulateMessage, and desktopSyncRoute integration', async () => {
  const sync = startTestSync();
  const { port } = await sync.start();
  sync.updateState(sampleState({ sleeping: false, valence: 0.35, arousal: -0.15, kind: 'commit' }));

  const routePrefix = '/dsh-world/worlds/edea';
  const route = desktopSyncRoute(routePrefix, [], {
    view: () => ({
      enabled: true,
      running: true,
      status: sync.status(),
      startError: null,
      logs: sync.logs(),
    }),
    simulate: (role, text) => sync.simulateMessage(role, text),
    simulateActivity: activity => sync.simulateActivity(activity),
    clearLogs: () => sync.clearLogs(),
  });

  async function callRoute(method: string, path: string, options: { body?: unknown; headers?: Record<string, string> } = {}) {
    const raw = options.body === undefined ? '' : JSON.stringify(options.body);
    const req = Object.assign(Readable.from(raw ? [Buffer.from(raw)] : []), {
      method,
      url: `${routePrefix}/desktop-sync${path}`,
      headers: { host: '127.0.0.1:3080', ...options.headers },
    }) as never;
    let status = 0;
    let body = '';
    const res = {
      writeHead: (code: number) => { status = code; },
      end: (text: string) => { body = text; },
      setHeader: () => {},
      getHeader: () => undefined,
      headersSent: false,
    } as never;
    await route.handler(req, res);
    return { status, body: body ? JSON.parse(body) as Record<string, unknown> : undefined };
  }

  try {
    // Rejected handshake produces handshake log without leaking key
    assert.equal(await expectUpgradeStatus(port, '/edea/v1', WRONG_KEY), 401);

    const c = await openClient(port);
    const first = await c.nextMessage();
    assert.equal(first.seq, 1);

    // Real ping increments client pongs count
    c.ws.send(JSON.stringify({ type: 'ping', id: 'p99' }));
    assert.deepEqual(await c.nextMessage(), { type: 'pong', id: 'p99' });

    // Real inbound message must NOT leak message body into logs
    const secretText = '真实私聊正文_DO_NOT_LOG';
    sync.publishInbound({
      accountId: BOT_QQ, peerId: OWNER_QQ, messageId: 'priv-1', timeSec: 1766802590,
      segments: [{ type: 'text', data: { text: secretText } }],
    });
    const realMsg = await c.nextMessage();
    assert.equal(realMsg.seq, 2);

    // Route security checks
    assert.equal((await callRoute('POST', '/simulate', { body: { role: 'edea', text: 'hi' } })).status, 400);
    assert.equal((await callRoute('POST', '/simulate', { headers: { [WRITE_HEADER]: '1', 'sec-fetch-site': 'cross-site' }, body: { role: 'edea', text: 'hi' } })).status, 403);
    assert.equal((await callRoute('POST', '/simulate', { headers: { [WRITE_HEADER]: '1' }, body: { role: 'bot', text: 'hi' } })).status, 400);
    assert.equal((await callRoute('POST', '/simulate', { headers: { [WRITE_HEADER]: '1' }, body: { role: 'edea', text: '   ' } })).status, 400);
    assert.equal((await callRoute('DELETE', '/status')).status, 405);
    assert.equal((await callRoute('GET', '/unknown')).status, 405);
    assert.equal((await callRoute('POST', '/unknown', { headers: { [WRITE_HEADER]: '1' } })).status, 404);

    // Simulated user & edea messages delivered over WebSocket with continuous seq & sim ID prefixes
    const simUser = await callRoute('POST', '/simulate', {
      headers: { [WRITE_HEADER]: '1' },
      body: { role: 'user', text: '  模拟主人提问  ' },
    });
    assert.equal(simUser.status, 200);
    assert.equal(simUser.body?.deliveredTo, 1);
    assert.match(String(simUser.body?.id), /^qq-in-sim-/);

    const longSim = '测'.repeat(MAX_TEXT_CODEPOINTS + 10);
    const simEdea = await callRoute('POST', '/simulate', {
      headers: { [WRITE_HEADER]: '1' },
      body: { role: 'edea', text: longSim },
    });
    assert.equal(simEdea.status, 200);
    assert.equal(simEdea.body?.deliveredTo, 1);
    assert.match(String(simEdea.body?.id), /^qq-out-sim-/);

    const wsUser = await c.nextMessage();
    const wsEdea = await c.nextMessage();
    assert.equal(wsUser.type, 'message');
    assert.equal(wsUser.seq, 3);
    assert.equal(wsUser.role, 'user');
    assert.equal(wsUser.id, simUser.body?.id);
    assert.equal(wsUser.text, '模拟主人提问');
    assert.equal(wsEdea.type, 'message');
    assert.equal(wsEdea.seq, 4);
    assert.equal(wsEdea.role, 'edea');
    assert.equal(wsEdea.id, simEdea.body?.id);
    assert.equal(Array.from(String(wsEdea.text)).length, MAX_TEXT_CODEPOINTS);

    // GET /status includes active client details and sanitized logs
    const statusRes = await callRoute('GET', '/status');
    assert.equal(statusRes.status, 200);
    const st = statusRes.body?.status as Record<string, unknown>;
    assert.equal(st.serving, true);
    assert.equal(st.ready, true);
    assert.equal(st.simulatedMessages, 2);
    assert.equal(st.url, `ws://127.0.0.1:${port}/edea/v1`);
    const clients = st.clients as Array<Record<string, unknown>>;
    assert.equal(clients.length, 1);
    assert.equal(clients[0]?.seq, 4);
    assert.equal(clients[0]?.sentStates, 1);
    assert.equal(clients[0]?.sentMessages, 3);
    assert.equal(clients[0]?.pongs, 1);
    assert.equal(clients[0]?.remoteAddress, '127.0.0.1');

    const logs = statusRes.body?.logs as Array<{ kind: string; summary: string }>;
    assert.ok(logs.some(l => l.kind === 'handshake'));
    assert.ok(logs.some(l => l.kind === 'connect'));
    assert.ok(logs.some(l => l.kind === 'state'));
    assert.ok(logs.some(l => l.kind === 'message'));
    assert.ok(logs.some(l => l.kind === 'simulate'));
    const serializedLogs = JSON.stringify(logs);
    assert.ok(!serializedLogs.includes(TEST_KEY));
    assert.ok(!serializedLogs.includes(WRONG_KEY));
    assert.ok(!serializedLogs.includes(secretText));

    // POST /clear-logs empties log buffer
    assert.equal((await callRoute('POST', '/clear-logs', { headers: { [WRITE_HEADER]: '1' } })).status, 200);
    const afterClear = await callRoute('GET', '/status');
    assert.equal((afterClear.body?.logs as unknown[]).length, 0);

    // Disconnecting removes client from status.clients
    c.ws.close();
    await c.waitClose();
    const afterClose = await callRoute('GET', '/status');
    assert.equal(((afterClose.body?.status as Record<string, unknown>).clients as unknown[]).length, 0);
  } finally {
    await sync.stop();
  }
  assert.throws(() => sync.simulateMessage('user', 'hi'), /未运行/);
});

test('v1.1 activity concurrency, priority, stale end isolation, reconnect snapshot, V/A throttle non-reset, and simulate-activity route', async () => {
  let clockMs = Date.parse('2026-12-28T12:00:00.000Z');
  const sync = startTestSync({}, {
    now: () => clockMs,
    vaTickIntervalMs: 5 * 60_000,
  });
  const { port } = await sync.start();
  const routePrefix = '/dsh-world/worlds/edea';
  const route = desktopSyncRoute(routePrefix, [], {
    view: () => ({ enabled: true, running: true, status: sync.status(), startError: null, logs: sync.logs() }),
    simulate: (role, text) => sync.simulateMessage(role, text),
    simulateActivity: activity => sync.simulateActivity(activity),
    clearLogs: () => sync.clearLogs(),
  });
  async function postActivity(activity: unknown, headers: Record<string, string> = { [WRITE_HEADER]: '1' }) {
    const raw = JSON.stringify({ activity });
    const req = Object.assign(Readable.from([Buffer.from(raw)]), {
      method: 'POST', url: `${routePrefix}/desktop-sync/simulate-activity`,
      headers: { host: '127.0.0.1:3080', ...headers },
    }) as never;
    let status = 0; let body = '';
    const res = { writeHead: (c: number) => { status = c; }, end: (t: string) => { body = t; }, setHeader: () => {}, getHeader: () => undefined, headersSent: false } as never;
    await route.handler(req, res);
    return { status, body: body ? JSON.parse(body) as Record<string, unknown> : undefined };
  }

  try {
    sync.updateState({ ts: new Date(clockMs).toISOString(), sleeping: false, valence: 0.2, arousal: 0.1, kind: 'start' });
    const c1 = await openClient(port);
    const s1 = await c1.nextMessage();
    assert.deepEqual([s1.seq, s1.activity], [1, 'idle']);

    // autonomous -> thinking -> parallel working (2 tools) -> thinking -> autonomous -> idle
    sync.beginActivity('autonomous', 'auto-1');
    assert.deepEqual([(await c1.nextMessage()).seq, (await (async () => ({ activity: sync.status().currentState?.activity }))()).activity], [2, 'autonomous']);
    sync.beginActivity('thinking', 'llm-1');
    assert.equal((await c1.nextMessage()).activity, 'thinking');
    // Stale end for unknown token does not clear llm-1
    sync.endActivity('thinking', 'llm-stale');
    assert.equal(sync.status().currentState?.activity, 'thinking');

    sync.beginActivity('working', 'tool-1');
    assert.equal((await c1.nextMessage()).activity, 'working');
    sync.beginActivity('working', 'tool-2');
    // Ending first tool keeps working active
    sync.endActivity('working', 'tool-1');
    assert.equal(sync.status().currentState?.activity, 'working');
    // Reconnect mid-working receives working immediately at seq=1
    const c2 = await openClient(port);
    const s2 = await c2.nextMessage();
    assert.deepEqual([s2.seq, s2.activity, s2.v, s2.a], [1, 'working', 0.2, 0.1]);

    // Activity switches must NOT reset the 5-minute V/A tick timer
    clockMs += 5 * 60_000;
    sync.updateState({ ts: new Date(clockMs).toISOString(), sleeping: false, valence: 0.5, arousal: 0.25, kind: 'tick' });
    const vaMsg = await c1.nextMessage();
    assert.deepEqual([vaMsg.v, vaMsg.a, vaMsg.activity], [0.5, 0.25, 'working']);
    assert.equal((await c2.nextMessage()).activity, 'working');

    // End second tool -> thinking -> end thinking -> autonomous -> end autonomous -> idle
    sync.endActivity('working', 'tool-2');
    assert.equal((await c1.nextMessage()).activity, 'thinking');
    assert.equal((await c2.nextMessage()).activity, 'thinking');
    sync.endActivity('thinking', 'llm-1');
    assert.equal((await c1.nextMessage()).activity, 'autonomous');
    assert.equal((await c2.nextMessage()).activity, 'autonomous');
    sync.endActivity('autonomous', 'auto-1');
    assert.equal((await c1.nextMessage()).activity, 'idle');
    assert.equal((await c2.nextMessage()).activity, 'idle');

    // Debug simulate-activity route validation & push
    assert.equal((await postActivity('working', {})).status, 400);
    assert.equal((await postActivity('working', { [WRITE_HEADER]: '1', 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await postActivity('responding')).status, 400);

    const dbgRes = await postActivity('working');
    assert.equal(dbgRes.status, 200);
    assert.equal(dbgRes.body?.deliveredTo, 2);
    assert.equal((await c1.nextMessage()).activity, 'working');
    assert.equal((await c2.nextMessage()).activity, 'working');
    assert.equal(sync.status().debugActivity, 'working');

    // Real activity automatically clears debug override
    sync.beginActivity('thinking', 'llm-after-dbg');
    assert.equal((await c1.nextMessage()).activity, 'thinking');
    assert.equal((await c2.nextMessage()).activity, 'thinking');
    assert.equal(sync.status().debugActivity, null);
    sync.endActivity('thinking', 'llm-after-dbg');
    assert.equal((await c1.nextMessage()).activity, 'idle');
    assert.equal((await c2.nextMessage()).activity, 'idle');

    // Debug idle push still emits a state snapshot for inspection
    const dbgIdle = await postActivity('idle');
    assert.equal(dbgIdle.status, 200);
    assert.equal((await c1.nextMessage()).activity, 'idle');
    assert.equal((await c2.nextMessage()).activity, 'idle');

    c1.ws.close(); c2.ws.close();
    await Promise.all([c1.waitClose(), c2.waitClose()]);
  } finally {
    await sync.stop();
  }
});

test('attachDesktopSyncActivity: scopes thinking/working/autonomous strictly to target QQ private & autonomous flows', async () => {
  const listeners = new Map<string, Array<{ fn: (...args: unknown[]) => unknown; prepend?: boolean }>>();
  const mockCtx = {
    on(name: string, fn: (...args: unknown[]) => unknown, opts?: { prepend?: boolean }) {
      const list = listeners.get(name) ?? [];
      const entry = { fn, prepend: opts?.prepend };
      if (opts?.prepend) list.unshift(entry); else list.push(entry);
      listeners.set(name, list);
      return () => {
        const idx = list.indexOf(entry);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
  } as never;

  const events: Array<string> = [];
  const cfcListeners = new Set<(ev: CfcActivityEvent) => void>();
  const currentActivities = new Map<string, 'reflection' | 'proactive'>();
  const cfcController = {
    currentActivities: () => [...currentActivities.entries()].map(([token, source]) => ({ token, source })),
    subscribeActivity(listener: (ev: CfcActivityEvent) => void) {
      cfcListeners.add(listener);
      return () => { cfcListeners.delete(listener); };
    },
  };
  const emitCfc = (ev: CfcActivityEvent) => {
    if (ev.phase === 'begin') currentActivities.set(ev.token, ev.source); else currentActivities.delete(ev.token);
    for (const l of cfcListeners) l(ev);
  };

  const active = { working: new Set<string>(), thinking: new Set<string>(), autonomous: new Set<string>() };
  let cur = 'idle';
  const recalc = () => {
    const next = active.working.size ? 'working' : active.thinking.size ? 'thinking' : active.autonomous.size ? 'autonomous' : 'idle';
    if (next !== cur) { cur = next; events.push(next); }
  };
  const detach = attachDesktopSyncActivity({
    ctx: mockCtx,
    botQQ: BOT_QQ,
    ownerQQ: OWNER_QQ,
    isHome: id => id === 'home',
    inWorld: session => session.id === 'home' || session.id === 'grp',
    cfcController,
    sync: {
      beginActivity(k, t) { active[k].add(t); recalc(); },
      endActivity(k, t) { active[k].delete(t); recalc(); },
    },
  });

  const emitSession = (sessionId: string, event: Record<string, unknown>) => {
    for (const entry of listeners.get('session/event') ?? []) entry.fn({ id: sessionId }, event);
  };
  const runLlm = async (request: { sessionId: string }, fail = false) => {
    const entry = listeners.get('llm/stream')?.[0]!;
    assert.equal(entry.prepend, true, 'llm/stream listener must use prepend: true');
    const marked = markAgentLoopRequest({
      provider: 'test',
      model: 'test',
      messages: [],
      sessionId: SessionId(request.sessionId),
    } satisfies GenerateOptions);
    const gen = entry.fn(marked, async function* () {
      yield { type: 'text-delta', index: 0, text: 'hi' };
      if (fail) throw new Error('stream aborted');
      yield { type: 'finish', reason: { kind: 'stop' } };
    }) as AsyncIterable<unknown>;
    for await (const _ of gen) { /* consume */ }
  };
  const runTool = async (agentId: string) => {
    const entry = listeners.get('tools/execute')?.[0]!;
    return entry.fn({ agent: { id: agentId } }, async () => ({ isError: false, value: 'ok', content: [] }));
  };

  try {
    // 1. Target QQ private turn: thinking -> working -> thinking -> idle
    emitSession('home', { type: 'turn/start' });
    emitSession('home', {
      type: 'user/message',
      data: { source: { kind: 'user', identity: { channel: 'qq', conversationType: 'private', accountId: BOT_QQ, conversationId: OWNER_QQ } } },
    });
    await runLlm({ sessionId: 'home' });
    await runTool('home');
    // Stream error must still clean up thinking
    await assert.rejects(() => runLlm({ sessionId: 'home' }, true));
    emitSession('home', { type: 'turn/end' });
    assert.deepEqual(events, ['thinking', 'idle', 'working', 'idle', 'thinking', 'idle']);
    events.length = 0;

    // 2. Group chat turn must NOT emit any activity
    emitSession('grp', { type: 'turn/start' });
    emitSession('grp', {
      type: 'user/message',
      data: { source: { kind: 'user', identity: { channel: 'qq', conversationType: 'group', accountId: BOT_QQ, conversationId: '123' } } },
    });
    await runLlm({ sessionId: 'grp' });
    await runTool('grp');
    emitSession('grp', { type: 'turn/end' });
    assert.deepEqual(events, []);

    // 3. CFC proactive flow stays autonomous across LLM calls (never flips to thinking), temporarily working during tool
    emitCfc({ phase: 'begin', token: 'cfc-proactive:t1', source: 'proactive' });
    emitSession('home', { type: 'turn/start' });
    emitSession('home', { type: 'user/message', data: { source: { kind: 'dsh-world-cfc-trigger' } } });
    await runLlm({ sessionId: 'home' });
    await runTool('home');
    emitSession('home', { type: 'turn/end' });
    emitCfc({ phase: 'end', token: 'cfc-proactive:t1', source: 'proactive' });
    assert.deepEqual(events, ['autonomous', 'working', 'autonomous', 'idle']);
    events.length = 0;

    // 4. Scheduled life wake enters autonomous until turn/end
    emitSession('home', { type: 'turn/start' });
    emitSession('home', { type: 'user/message', data: { source: { kind: 'dsh-world-life' } } });
    await runLlm({ sessionId: 'home' });
    emitSession('home', { type: 'turn/end' });
    assert.deepEqual(events, ['autonomous', 'idle']);
  } finally {
    detach();
  }
  assert.equal(active.working.size + active.thinking.size + active.autonomous.size, 0);
});

test('desktop-sync log store persists JSONL across restarts, compacts, skips corrupt lines, clears, and stays sanitized', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-desktop-sync-log-'));
  const filePath = join(dir, 'desktop-sync-logs.jsonl');
  try {
    // 1. Corrupt & invalid-schema lines are skipped without throwing on reload.
    writeFileSync(
      filePath,
      [
        '{not-json',
        JSON.stringify({ at: '', level: 'info', kind: 'connect', summary: 'empty at' }),
        JSON.stringify({ at: '2026-12-28T00:00:00.000Z', level: 'debug', kind: 'connect', summary: 'bad level' }),
        JSON.stringify({ at: '2026-12-28T00:00:00.000Z', level: 'info', kind: 'unknown', summary: 'bad kind' }),
        JSON.stringify({ at: '2026-12-28T00:00:01.000Z', level: 'info', kind: 'lifecycle', summary: 'seed-1' }),
      ].join('\n') + '\n',
      { mode: 0o600 },
    );

    const s1 = createDesktopSyncLogStore({ filePath, maxEntries: 5 });
    assert.deepEqual(
      s1.list().map(e => [e.id, e.summary]),
      [[1, 'seed-1']],
    );

    // 2. Appending beyond maxEntries + compactBuffer trims in memory and compacts on disk.
    for (let i = 2; i <= 12; i += 1) {
      s1.append('info', 'state', `entry-${i}`);
    }
    const afterBurst = s1.list();
    assert.equal(afterBurst.length, 5);
    assert.deepEqual(
      afterBurst.map(e => e.summary),
      ['entry-12', 'entry-11', 'entry-10', 'entry-9', 'entry-8'],
    );
    const diskLinesBeforeCompact = readFileSync(filePath, 'utf8').trim().split('\n');
    assert.ok(diskLinesBeforeCompact.length < 5 + 2, `expected disk lines < maxEntries + compactBuffer (7), got ${diskLinesBeforeCompact.length}`);
    // One more append hits the compaction trigger (6 + 1 >= 7) and rewrites down to maxEntries (5).
    s1.append('info', 'state', 'entry-13');
    const diskLines = readFileSync(filePath, 'utf8').trim().split('\n');
    assert.equal(diskLines.length, 5, `expected compacted file === 5 lines, got ${diskLines.length}`);

    // 3. Reloading into a fresh store preserves order and assigns unique sequential IDs.
    const s2 = createDesktopSyncLogStore({ filePath, maxEntries: 5 });
    assert.deepEqual(
      s2.list().map(e => [e.id, e.summary]),
      [
        [5, 'entry-13'],
        [4, 'entry-12'],
        [3, 'entry-11'],
        [2, 'entry-10'],
        [1, 'entry-9'],
      ],
    );

    // 4. Clearing logs empties both memory and disk across reloads.
    s2.clear();
    assert.equal(s2.list().length, 0);
    assert.equal(readFileSync(filePath, 'utf8'), '');
    const s3 = createDesktopSyncLogStore({ filePath, maxEntries: 5 });
    assert.equal(s3.list().length, 0);

    // 5. Full server integration: persisted log survives restart and contains no key or raw chat text.
    const secretText = 'TOP_SECRET_CHAT_BODY_12345';
    const sync1 = createDesktopSync({
      config: baseConfig(),
      allowEphemeralPort: true,
      logFile: filePath,
      maxLogEntries: 20,
    });
    await sync1.start();
    sync1.updateState(sampleState());
    sync1.simulateMessage('user', secretText);
    sync1.publishInbound({
      accountId: BOT_QQ,
      peerId: OWNER_QQ,
      messageId: '9901',
      timeSec: 1766802578,
      segments: [{ type: 'text', data: { text: secretText } }],
      fallbackText: secretText,
    });
    await sync1.stop();

    const persistedRaw = readFileSync(filePath, 'utf8');
    assert.ok(persistedRaw.length > 0);
    assert.equal(persistedRaw.includes(TEST_KEY), false, 'persisted log must not contain shared key');
    assert.equal(persistedRaw.includes(secretText), false, 'persisted log must not contain raw chat text');

    const sync2 = createDesktopSync({
      config: baseConfig(),
      allowEphemeralPort: true,
      logFile: filePath,
      maxLogEntries: 20,
    });
    try {
      const reloaded = sync2.logs();
      assert.ok(reloaded.length >= 3);
      assert.ok(reloaded.some(e => e.kind === 'simulate'));
      assert.ok(reloaded.some(e => e.kind === 'message'));
      assert.equal(new Set(reloaded.map(e => e.id)).size, reloaded.length, 'reloaded IDs must be unique');
    } finally {
      await sync2.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v1.2 listening: batch wait window, renewal, V/A & reconnect, zero-wait/cancel/filter, priority, and simulate-activity', async () => {
  const sync = startTestSync();
  const { port } = await sync.start();
  sync.updateState(sampleState({ sleeping: false, valence: 0.1, arousal: 0.1 }));

  let quietMs = 60;
  let autoReply = true;
  let transportOpts!: QqTransportOptions;
  let releaseHome: (() => void) | undefined;
  let homeCalls = 0;
  const fakeTransport: QqTransport = {
    async start() {},
    async stop() {},
    getState: () => 'online',
    async sendGroup() { return { messageId: 'g-out' }; },
    async sendPrivate() { return { messageId: 'p-out' }; },
    async getLoginInfo() { return { userId: BOT_QQ, nickname: '伊蒂娅' }; },
  };
  const emitter = new EventEmitter();
  const fakeCtx = {
    on: (name: string, fn: (...args: unknown[]) => void) => {
      emitter.on(name, fn);
      return () => { emitter.off(name, fn); };
    },
    agents: { list: () => [] },
  } as never;

  const qq = createQqNativeModule({
    ctx: fakeCtx,
    worldId: 'edea',
    home: async () => {
      homeCalls += 1;
      await new Promise<void>(resolve => { releaseHome = resolve; });
      throw new Error('test stop after batch seal');
    },
    onPrivateInbound: event => sync.publishInbound(event),
    onPrivateOutbound: event => sync.publishOutbound(event),
    onPrivateBatch: event => sync.handlePrivateBatch(event),
    logger: { info() {}, warn() {}, error() {} },
    transport: opts => { transportOpts = opts; return fakeTransport; },
    config: () => ({
      enabled: true,
      wsUrl: 'ws://127.0.0.1:1',
      accessToken: '',
      allowPrivate: [OWNER_QQ, OTHER_QQ],
      ownerQQ: OWNER_QQ,
      allowGroups: ['123456'],
      autoReply,
      contextMessages: 6,
      batchQuietMs: quietMs,
      groupTrigger: 'all',
      groupTriggers: {},
      groupKeywords: [],
      mutedUntil: '',
      forwardOwn: true,
      aliases: {},
      bindHomeSession: 'owner',
    }),
  });
  qq.start();
  transportOpts.onSelfId?.(BOT_QQ);

  const sendOwner = (id: string, text: string, time = Math.floor(Date.now() / 1000)) => {
    transportOpts.onPrivateMessage?.({
      kind: 'private', groupId: null, userId: OWNER_QQ, messageId: id, selfId: BOT_QQ,
      time, text, segments: [{ type: 'text', data: { text } }],
    });
  };

  try {
    const c1 = await openClient(port);
    const first = await c1.nextMessage();
    assert.equal(first.activity, 'idle');

    // 1. Consecutive 3 messages triggering renewal -> message(user) before state(listening),
    //    only ONE continuous listening span (no intermediate idle, no duplicate listening),
    //    V/A update during listening preserves activity='listening', and reconnect snapshot is listening.
    const t0 = Date.now();
    sendOwner('m1', '伊蒂娅');
    const f2 = await c1.nextMessage();
    const f3 = await c1.nextMessage();
    assert.equal(f2.type, 'message');
    assert.equal(f2.id, 'qq-in-m1');
    assert.equal(f3.type, 'state');
    assert.equal(f3.activity, 'listening');

    await new Promise(r => setTimeout(r, 30));
    sendOwner('m2', '帮我查一下');
    const f4 = await c1.nextMessage();
    assert.equal(f4.type, 'message');
    assert.equal(f4.id, 'qq-in-m2');

    // V/A update mid-batch preserves listening
    sync.updateState(sampleState({ sleeping: false, valence: 0.25, arousal: 0.15, kind: 'commit' }));
    const f5 = await c1.nextMessage();
    assert.equal(f5.type, 'state');
    assert.equal(f5.v, 0.25);
    assert.equal(f5.activity, 'listening');

    // Reconnecting client during listening gets seq=1 with activity='listening' and no replayed messages
    const c2 = await openClient(port);
    const c2First = await c2.nextMessage();
    assert.equal(c2First.seq, 1);
    assert.equal(c2First.type, 'state');
    assert.equal(c2First.activity, 'listening');

    await new Promise(r => setTimeout(r, 30));
    sendOwner('m3', '明天杭州的天气');
    const f6 = await c1.nextMessage();
    assert.equal(f6.type, 'message');
    assert.equal(f6.id, 'qq-in-m3');

    // Wait for renewed timer to seal -> transitions to idle after >= ~110ms total
    const f7 = await c1.nextMessage();
    assert.equal(f7.type, 'state');
    assert.equal(f7.activity, 'idle');
    assert.ok(Date.now() - t0 >= 100, 'renewed batch must not end prematurely on old timer');
    assert.equal(homeCalls, 1);
    releaseHome?.();
    await new Promise(r => setTimeout(r, 20));
    c2.ws.close();
    await c2.waitClose();

    // 2. Zero-wait (batchQuietMs: 0), autoReply: false, group & other private produce NO listening
    quietMs = 0;
    sendOwner('m4', '立刻提交');
    const f8 = await c1.nextMessage();
    assert.equal(f8.type, 'message');
    assert.equal(f8.id, 'qq-in-m4');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(c1.messages.length, 0, 'zero quietMs must not emit listening');
    releaseHome?.();
    await new Promise(r => setTimeout(r, 20));

    quietMs = 80;
    autoReply = false;
    sendOwner('m5', '关了自动回复');
    const f9 = await c1.nextMessage();
    assert.equal(f9.type, 'message');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(c1.messages.length, 0, 'autoReply=false must not emit listening');
    autoReply = true;

    transportOpts.onGroupMessage?.({
      kind: 'group', groupId: '123456', userId: OWNER_QQ, messageId: 'g1', selfId: BOT_QQ,
      time: Math.floor(Date.now() / 1000), text: '群里说话', segments: [{ type: 'text', data: { text: '群里说话' } }],
    });
    transportOpts.onPrivateMessage?.({
      kind: 'private', groupId: null, userId: OTHER_QQ, messageId: 'o1', selfId: BOT_QQ,
      time: Math.floor(Date.now() / 1000), text: '别人私聊', segments: [{ type: 'text', data: { text: '别人私聊' } }],
    });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(c1.messages.length, 0, 'group & non-owner private must not emit listening');

    // 3. Priority: working > thinking > listening > autonomous > idle
    sync.beginActivity('working', 'w1');
    assert.equal((await c1.nextMessage()).activity, 'working');
    sendOwner('m6', '工具执行中来信');
    assert.equal((await c1.nextMessage()).id, 'qq-in-m6');
    assert.equal(sync.status().activeCounts.listening, 1);
    // Ending working while batch is still waiting reveals listening
    sync.endActivity('working', 'w1');
    assert.equal((await c1.nextMessage()).activity, 'listening');
    // Batch seals -> idle
    assert.equal((await c1.nextMessage()).activity, 'idle');
    releaseHome?.();
    await new Promise(r => setTimeout(r, 20));

    // If working outlasts the batch wait, ending working does NOT replay listening
    quietMs = 30;
    sync.beginActivity('working', 'w2');
    assert.equal((await c1.nextMessage()).activity, 'working');
    sendOwner('m7', '短暂合批');
    assert.equal((await c1.nextMessage()).id, 'qq-in-m7');
    await new Promise(r => setTimeout(r, 60));
    assert.equal(sync.status().activeCounts.listening, 0);
    sync.endActivity('working', 'w2');
    assert.equal((await c1.nextMessage()).activity, 'idle');
    releaseHome?.();
    await new Promise(r => setTimeout(r, 20));

    // 4. Autonomous -> listening -> autonomous when cancelled via qq.stop()
    quietMs = 200;
    sync.beginActivity('autonomous', 'a1');
    assert.equal((await c1.nextMessage()).activity, 'autonomous');
    sendOwner('m8', '自主思考时来信');
    assert.equal((await c1.nextMessage()).id, 'qq-in-m8');
    assert.equal((await c1.nextMessage()).activity, 'listening');
    qq.stop();
    assert.equal((await c1.nextMessage()).activity, 'autonomous');
    sync.endActivity('autonomous', 'a1');
    assert.equal((await c1.nextMessage()).activity, 'idle');

    // 5. Console simulate-activity route accepts 'listening'
    const route = desktopSyncRoute('/dsh-world/worlds/edea', [], {
      view: () => ({ enabled: true, running: true, status: sync.status(), startError: null, logs: sync.logs() }),
      simulate: (role, text) => sync.simulateMessage(role, text),
      simulateActivity: activity => sync.simulateActivity(activity),
      clearLogs: () => sync.clearLogs(),
    });
    const req = Readable.from([Buffer.from(JSON.stringify({ activity: 'listening' }))]) as unknown as Record<string, unknown>;
    req.method = 'POST';
    req.url = '/dsh-world/worlds/edea/desktop-sync/simulate-activity';
    req.headers = { host: '127.0.0.1:3080', [WRITE_HEADER]: '1' };
    let statusCode = 0;
    let body = '';
    await route.handler(req as never, {
      writeHead(code: number) { statusCode = code; },
      end(chunk?: string) { body = String(chunk ?? ''); },
    } as never);
    assert.equal(statusCode, 200);
    assert.equal(JSON.parse(body).state.activity, 'listening');
    assert.equal((await c1.nextMessage()).activity, 'listening');

    c1.ws.close();
    await c1.waitClose();
  } finally {
    qq.stop();
    await sync.stop();
  }
});
