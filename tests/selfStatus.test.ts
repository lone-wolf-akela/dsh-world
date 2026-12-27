import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SessionId } from '@deepseek-ai/dsh-session';
import { WebSocket } from 'ws';
import { createSelfStatus, formatSelfStatus, isStatusCommand, probeProvider, resolveProbeTarget, SELF_STATUS_TOOL_NAME } from 'dsh-world-core/internal/selfStatus';
import { createQqNativeModule, type QqNativeConfig, type QqTransport, type QqTransportOptions } from '../src/ecosystem/qq-native/index.ts';
import { createWechatModule } from '../src/ecosystem/wechat/index.ts';
import { createBalcony } from '../src/ecosystem/bridge/balcony.ts';
import { hostFixture, textResponse } from './hostFixture.ts';

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

test('isStatusCommand matches only exact /status (trimmed)', () => {
  assert.equal(isStatusCommand('/status'), true);
  assert.equal(isStatusCommand('  /status \n'), true);
  assert.equal(isStatusCommand('/status now'), false);
  assert.equal(isStatusCommand('你好 /status'), false);
  assert.equal(isStatusCommand(''), false);
});

test('resolveProbeTarget maps google and deepseek endpoints with env keys', () => {
  const google = resolveProbeTarget('google', undefined, { GEMINI_API_KEY: 'gm-secret' });
  assert.ok('url' in google);
  assert.equal(google.url, 'https://generativelanguage.googleapis.com/v1beta/models');
  assert.equal(google.headers['x-goog-api-key'], 'gm-secret');
  assert.equal(google.hasKey, true);

  const argon = resolveProbeTarget('google-vertex-argon', undefined, { GEMINI_API_KEY: 'gm-argon' });
  assert.ok('url' in argon);
  assert.equal(argon.url, 'https://generativelanguage.googleapis.com/v1beta/models');
  assert.equal(argon.headers['x-goog-api-key'], 'gm-argon');
  assert.equal(argon.hasKey, true);

  const deepseek = resolveProbeTarget('deepseek-official', undefined, { DEEPSEEK_API_KEY: 'ds-secret' });
  assert.ok('url' in deepseek);
  assert.equal(deepseek.url, 'https://api.deepseek.com/models');
  assert.equal(deepseek.headers.Authorization, 'Bearer ds-secret');
  assert.equal(deepseek.hasKey, true);

  const custom = resolveProbeTarget('custom-openai', {
    provider: 'custom-openai',
    displayName: 'Custom',
    settingsNs: 'llm',
    settingsPath: [],
    defaultBaseURL: 'https://example.com/v1/',
    nativeAuth: { env: ['CUSTOM_KEY'], oauth: false },
  }, { CUSTOM_KEY: 'ck-1' });
  assert.ok('url' in custom);
  assert.equal(custom.url, 'https://example.com/v1/models');
  assert.equal(custom.headers.Authorization, 'Bearer ck-1');

  const unknown = resolveProbeTarget('mystery-provider', undefined, {});
  assert.ok('reason' in unknown);
});

test('probeProvider reports ok, auth failure, missing key, and redacted network errors', async () => {
  const okRes = await probeProvider('google', undefined, {
    env: { GEMINI_API_KEY: 'k1' },
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models');
      assert.equal((init?.headers as Record<string, string>)['x-goog-api-key'], 'k1');
      assert.equal(init?.method, 'GET');
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(okRes.ok, true);
  assert.match(okRes.detail, /正常（HTTP 200/);

  const badAuth = await probeProvider('deepseek-official', undefined, {
    env: { DEEPSEEK_API_KEY: 'bad-key' },
    fetchImpl: async () => new Response('unauthorized', { status: 401 }),
  });
  assert.equal(badAuth.ok, false);
  assert.match(badAuth.detail, /鉴权失败（HTTP 401/);

  const noKey = await probeProvider('google', undefined, {
    env: {},
    fetchImpl: async (_url, init) => {
      assert.equal((init?.headers as Record<string, string>)['x-goog-api-key'], undefined);
      return new Response('forbidden', { status: 403 });
    },
  });
  assert.equal(noKey.ok, false);
  assert.equal(noKey.hasKey, false);
  assert.match(noKey.detail, /可达但未检测到 API Key/);

  const netErr = await probeProvider('google', undefined, {
    env: { GEMINI_API_KEY: 'super-secret-token' },
    fetchImpl: async () => { throw new Error('boom with super-secret-token inside'); },
  });
  assert.equal(netErr.ok, false);
  assert.ok(!netErr.detail.includes('super-secret-token'));
  assert.match(netErr.detail, /无法连接/);
  assert.match(netErr.detail, /\*\*\*/);
});

test('createSelfStatus deduplicates provider probes, resolves default effort, and returns plain text tool result', async t => {
  const { ctx } = await hostFixture(t, () => textResponse('unused'));
  const probedUrls: string[] = [];
  const fakeLlm = {
    listConfigurableProviders: () => [
      { provider: 'google', displayName: 'Google', settingsNs: 'llm', settingsPath: [], defaultBaseURL: 'https://generativelanguage.googleapis.com/v1beta', nativeAuth: { env: ['GEMINI_API_KEY'], oauth: false } },
      { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm', settingsPath: [], defaultBaseURL: 'https://api.deepseek.com', nativeAuth: { env: ['DEEPSEEK_API_KEY'], oauth: false } },
    ],
    resolveModelInfo: async (provider: string, model: string) => (
      provider === 'google' && model === 'gemini-4-helium'
        ? { reasoning: { defaultEffort: 'medium', efforts: [] } }
        : {}
    ),
  };
  const service = createSelfStatus({
    ctx: { ...ctx, get: (name: string) => (name === 'llm' ? fakeLlm : ctx.get(name as never)) } as typeof ctx,
    channels: () => [
      { id: 'qq', label: 'QQ', state: 'connected' },
      { id: 'wechat', label: '微信', state: 'offline', detail: '微信账号离线' },
      { id: 'balcony', label: '阳台', state: 'unconfigured' },
    ],
    chat: () => ({ provider: 'google', model: 'gemini-4-helium', source: 'home' }),
    sidecar: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-pro', source: 'config' }),
    sidecarReasoning: () => ({ observe: 'low', reflect: 'low', proactive: 'inherit' }),
    cfcEnabled: () => true,
    env: { GEMINI_API_KEY: 'gk', DEEPSEEK_API_KEY: 'dk' },
    fetchImpl: async url => {
      probedUrls.push(String(url));
      return new Response('{}', { status: 200 });
    },
  });

  const text = await service.text();
  assert.deepEqual(probedUrls.sort(), [
    'https://api.deepseek.com/models',
    'https://generativelanguage.googleapis.com/v1beta/models',
  ]);
  assert.ok(text.includes('QQ：已连上'));
  assert.ok(text.includes('微信：掉线（微信账号离线）'));
  assert.ok(text.includes('阳台：未配置'));
  assert.ok(text.includes('对话模型：google / gemini-4-helium（强度：medium（默认））'));
  assert.ok(text.includes('后台思考模型：deepseek-official / deepseek-v4-pro（强度：observe/reflect=low，proactive=inherit）'));
  assert.ok(text.includes('google：正常（HTTP 200'));
  assert.ok(text.includes('deepseek-official：正常（HTTP 200'));
  assert.ok(!text.includes('**'), 'plain text without markdown');

  const tool = service.tool();
  assert.equal(tool.name, SELF_STATUS_TOOL_NAME);
  const toolResult = await tool.execute({}, { signal: new AbortController().signal } as never);
  assert.equal(typeof toolResult, 'string');
  assert.ok(String(toolResult).includes('QQ：已连上'));

  const followText = formatSelfStatus({
    channels: [],
    chat: { role: 'chat', provider: 'google', model: 'gemini-4-helium', reasoningEffort: 'high' },
    sidecar: { role: 'sidecar', provider: 'google', model: 'gemini-4-helium', followsChat: true, enabled: false },
    providers: [],
  });
  assert.ok(followText.includes('跟随对话模型（google / gemini-4-helium）'));
  assert.ok(followText.includes('VA-CfC 未启用'));
});

test('QQ /status replies directly without entering session, context, partnerMessage, or presence; ignores non-allowlisted and media', async t => {
  let homeCalls = 0;
  let partnerCalls = 0;
  let partnerSentCalls = 0;
  const sent: { kind: string; to: string; text: string }[] = [];
  let options: QqTransportOptions | undefined;
  let state = 'closed';
  const transport = (next: QqTransportOptions): QqTransport => {
    options = next;
    return {
      async start() { state = 'online'; },
      async stop() { state = 'closed'; },
      getState: () => state,
      async sendGroup(groupId, parts) { sent.push({ kind: 'group', to: groupId, text: String(parts) }); return { messageId: 'g1' }; },
      async sendPrivate(userId, parts) { sent.push({ kind: 'private', to: userId, text: String(parts) }); return { messageId: 'p1' }; },
    };
  };
  const { ctx, cleanup } = await hostFixture(t, () => { homeCalls++; return textResponse('should not run'); });
  const agent = (await ctx.agents.create({ sessionId: SessionId('qq-status-home'), agentOptions: { provider: 'test', model: 'test' } })).agent;
  const cfg: QqNativeConfig = {
    enabled: true,
    wsUrl: 'ws://127.0.0.1:9',
    accessToken: '',
    allowPrivate: ['111'],
    ownerQQ: '111',
    allowGroups: ['222'],
    autoReply: false,
    contextMessages: 6,
    batchQuietMs: 0,
    groupTrigger: 'mention',
    groupTriggers: {},
    groupKeywords: [],
    mutedUntil: new Date(Date.now() + 60_000).toISOString(),
    forwardOwn: false,
    aliases: {},
    bindHomeSession: 'owner',
  };
  const mod = createQqNativeModule({
    ctx,
    home: async () => { homeCalls++; return agent; },
    partnerMessage: () => { partnerCalls++; },
    partnerSent: () => { partnerSentCalls++; },
    commandReply: async text => (text.trim() === '/status' ? 'STATUS_OK' : undefined),
    config: () => cfg,
    logger: quiet,
    transport,
  });
  mod.start();
  cleanup.push(() => mod.stop());
  await new Promise(resolve => setTimeout(resolve, 20));

  // Private allowlisted /status works even with autoReply=false and mutedUntil active.
  options!.onPrivateMessage!({ kind: 'private', groupId: null, userId: '111', messageId: 'm1', selfId: '999', text: '/status' });
  // Duplicate message id must be ignored.
  options!.onPrivateMessage!({ kind: 'private', groupId: null, userId: '111', messageId: 'm1', selfId: '999', text: '/status' });
  // Group allowlisted /status replies to group even with groupTrigger=mention.
  options!.onGroupMessage!({ kind: 'group', groupId: '222', userId: '333', messageId: 'm2', selfId: '999', text: '/status' });
  // Non-allowlisted stranger must be ignored.
  options!.onPrivateMessage!({ kind: 'private', groupId: null, userId: '888', messageId: 'm3', selfId: '999', text: '/status' });
  // Quoted /status must NOT be treated as a command.
  options!.onPrivateMessage!({ kind: 'private', groupId: null, userId: '111', messageId: 'm4', selfId: '999', text: '/status', segments: [{ type: 'reply', data: { id: '1' } }, { type: 'text', data: { text: '/status' } }] });

  await new Promise(resolve => setTimeout(resolve, 40));

  assert.deepEqual(sent, [
    { kind: 'private', to: '111', text: 'STATUS_OK' },
    { kind: 'group', to: '222', text: 'STATUS_OK' },
  ]);
  assert.equal(homeCalls, 0);
  assert.equal(partnerSentCalls, 0);
  // Only the quoted message m4 (not m1/m2/m3) should enter normal handling (muted -> partnerMessage once).
  assert.equal(partnerCalls, 1);
  assert.equal(agent.session.snapshotEvents().some(e => e.type === 'user/message'), false);
  const st = mod.status();
  assert.equal(st.sent, 0);
  assert.equal(st.unanswered, 1);
});

test('WeChat /status enqueues ephemeral reply idempotently without entering session or receipts', async t => {
  let homeCalls = 0;
  let partnerCalls = 0;
  let recordCalls = 0;
  let receiptCalls = 0;
  let commandCalls = 0;
  const { ctx, root, cleanup } = await hostFixture(t, () => { homeCalls++; return textResponse('should not run'); });
  const agent = (await ctx.agents.create({ sessionId: SessionId('wx-status-home'), agentOptions: { provider: 'test', model: 'test' } })).agent;
  const file = join(root, 'wechat.json');
  const channel = createWechatModule({
    ctx,
    file,
    home: async () => { homeCalls++; return agent; },
    origin: () => 'http://127.0.0.1:1',
    allowedHosts: [],
    partnerMessage: () => { partnerCalls++; },
    record: async () => { recordCalls++; return 'r'; },
    receipt: async () => { receiptCalls++; },
    commandReply: async text => {
      if (text.trim() !== '/status') return undefined;
      commandCalls++;
      return 'WX_STATUS_OK';
    },
  });
  channel.start();
  cleanup.push(channel.stop);
  const { token, path } = JSON.parse(await readFile(file, 'utf8'));
  const server = createServer((req, res) => { void channel.route.handler(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}${path}`;
  const post = async (body: Record<string, unknown>) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-world-token': token },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as Record<string, unknown> };
  };

  const adapterId = 'a'.repeat(32);
  // First poll registers bound account & chat.
  const poll0 = await post({ outbox: { accountId: 'wxid_bot', adapterId, chats: [{ id: 'wxid_wolf', name: '狼' }] } });
  assert.equal(poll0.status, 200);
  assert.equal(poll0.json.job, undefined);

  const deliveryId = 'b'.repeat(32);
  const askBody = {
    text: '/status',
    deliveryId,
    identity: { channel: 'wechat', accountId: 'wxid_bot', conversationType: 'private', conversationId: 'wxid_wolf', speakerId: 'wechat:wxid_wolf', speakerName: '狼' },
  };
  const r1 = await post(askBody);
  const r2 = await post(askBody);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.json.accepted, true);
  assert.equal(r1.json.text, '');
  assert.equal(r1.json.id, r2.json.id);

  // Next poll delivers exactly one ephemeral job.
  const poll1 = await post({ outbox: { accountId: 'wxid_bot', adapterId, chats: [{ id: 'wxid_wolf', name: '狼' }] } });
  assert.equal(poll1.status, 200);
  const job = poll1.json.job as { id: string; chatId: string; messages: Array<{ type: string; text: string }> };
  assert.ok(job);
  assert.equal(job.chatId, 'wxid_wolf');
  assert.deepEqual(job.messages, [{ type: 'text', text: 'WX_STATUS_OK' }]);

  // Posting the receipt settles the job without invoking the archive receipt callback.
  const rc = await post({ receipt: { adapterId, id: job.id, confirmed: 1, status: 'sent' } });
  assert.equal(rc.status, 200);

  // Subsequent poll must be empty (duplicate deliveryId did not enqueue a second job).
  const poll2 = await post({ outbox: { accountId: 'wxid_bot', adapterId, chats: [{ id: 'wxid_wolf', name: '狼' }] } });
  assert.equal(poll2.json.job, undefined);

  assert.equal(commandCalls, 2);
  assert.equal(homeCalls, 0);
  assert.equal(partnerCalls, 0);
  assert.equal(recordCalls, 0);
  assert.equal(receiptCalls, 0);
  assert.equal(agent.session.snapshotEvents().some(e => e.type === 'user/message'), false);
});

test('Balcony /status replies directly without opening session or storing context', async t => {
  let sessionCalls = 0;
  const { ctx, root, cleanup } = await hostFixture(t, () => textResponse('should not run'));
  const balcony = createBalcony({
    ctx,
    session: async () => { sessionCalls++; throw new Error('must not open session'); },
    config: () => ({ port: 0, token: 'test-token-1234567890', title: '阳台', contextMessages: 6 }),
    worldDir: root,
    script: 'qq-line.js',
    commandReply: async text => (text.trim() === '/status' ? 'BAL_STATUS_OK' : undefined),
    log: () => {},
  });
  await balcony.switchTo(38000 + Math.floor(Math.random() * 10000));
  cleanup.push(() => balcony.stop());
  const status = balcony.status();
  assert.equal(status.serving, true);

  const ws = new WebSocket(`${status.url}?token=test-token-1234567890`);
  cleanup.push(() => ws.close());
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  const reply = await new Promise<Record<string, unknown>>(resolve => {
    ws.once('message', data => resolve(JSON.parse(String(data)) as Record<string, unknown>));
    ws.send(JSON.stringify({ kind: 'message', threadId: 't1', text: '/status' }));
  });
  assert.deepEqual(reply, { kind: 'reply', threadId: 't1', text: 'BAL_STATUS_OK' });
  assert.equal(sessionCalls, 0);
  assert.equal(balcony.status().threads.length, 0);
});
