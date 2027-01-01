import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createUserMessage, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createInlineAffectScorer, previewContract } from 'dsh-world-core/internal/cfc/inlineScorer';
import { renderMood, renderThoughts } from 'dsh-world-core/internal/cfc/mood';
import { createLockedDshPrivateHost, streamCfcPrivateOutput, type CfcPrivateHost, type CfcRoleOutput } from 'dsh-world-core/internal/cfc/privateOutput';
import { buildProactiveGateContract, runProactiveGate } from 'dsh-world-core/internal/cfc/proactiveGate';
import { reflect, type ReflectionRoom } from 'dsh-world-core/internal/cfc/reflection';
import { Faults } from 'dsh-world-core/internal/faults';
import { createWorldCfcController } from 'dsh-world-core/internal/senses/cfc/controller';
import { createWorldSwitch } from 'dsh-world-core/internal/worldSwitch';
import { hostFixture, textResponse } from './hostFixture.ts';

const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] });
async function jsonl(root: string) {
  const base = join(root, 'sessions');
  const files = (await readdir(base, { recursive: true })).filter(path => path.endsWith('.jsonl'));
  return (await Promise.all(files.map(file => readFile(join(base, file), 'utf8')))).join('\n');
}

test('preserveTools keeps tools intact, rejects tool-call in memory with replayState, retries once, and leaks nothing', async t => {
  let ranTool = 0;
  let calls = 0;
  const roles: CfcRoleOutput[] = [];
  const codes: string[] = [];
  const secretVoice = '伊蒂娅其实只是想听狼说句话';
  const replayEnvelope = { response: { id: 'resp-1' }, blocks: [{ thoughtSignature: 'sig-tc-1' }] };

  const { ctx, root } = await hostFixture(t, async function* (request: GenerateOptions) {
    calls++;
    if (calls === 1) {
      assert.ok(request.tools?.some(tool => tool.name === 'check_temp'), 'tools must stay intact when preserveTools is true');
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: 0, id: ToolCallId('call-proactive-1'), name: 'check_temp', argumentsDelta: '{"room":"living"}' };
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('call-proactive-1'), name: 'check_temp', arguments: '{"room":"living"}' } };
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 15, cacheReadTokens: 800 } };
      yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState: replayEnvelope };
      return;
    }
    if (calls === 2) {
      assert.ok(request.tools?.some(tool => tool.name === 'check_temp'), 'retry must also preserve tools');
      const assistant = request.messages.at(-2);
      const toolResult = request.messages.at(-1);
      assert.equal(assistant?.role, 'assistant');
      assert.equal(assistant?.source.kind, 'model');
      assert.deepEqual(assistant?.source.replayState, replayEnvelope);
      assert.equal(toolResult?.role, 'tool');
      assert.equal(toolResult?.isError, true);
      assert.match(toolResult?.content.map(b => b.type === 'text' ? b.text : '').join('') ?? '', /禁止调用任何工具/);
      const payload = JSON.stringify({ reply: '狼，今晚降温了记得多穿一点。', innerVoice: secretVoice, expectsReply: false });
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: payload };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } };
      yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 30, cacheReadTokens: 915 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }
    yield* textResponse('ok');
  });

  ctx.tools.register(defineTool({
    name: 'check_temp',
    description: 'read room temperature',
    parameters: { room: { type: 'string' } },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    execute: async () => { ranTool++; return '22C'; },
  }));

  const host = createLockedDshPrivateHost(ctx.llm, () => true, { finalOnly: true, preserveTools: true });
  assert.ok(host);
  const world = new AbortController();
  let reserved = false;
  ctx.on('llm/stream', (request, next) => streamCfcPrivateOutput(request, next, host, () => {
    if (reserved) return;
    reserved = true;
    return { signal: world.signal, current: () => true, onRole: role => { roles.push(role); } };
  }, code => { codes.push(code); }));

  const { agent } = await ctx.agents.create({ sessionId: SessionId('preserve-tools'), agentOptions: { provider: 'test', model: 'test' } });
  agent.followup(user('主动唤醒'));
  await agent.whenIdle();
  await ctx.sessionPersistence.flush();

  assert.equal(calls, 2);
  assert.equal(ranTool, 0, 'tool must never execute during proactive expression');
  assert.deepEqual(codes, []);
  assert.equal(roles.length, 1);
  assert.equal(roles[0]!.reply, '狼，今晚降温了记得多穿一点。');
  assert.equal(roles[0]!.innerVoice, secretVoice);

  const persisted = await jsonl(root);
  assert.ok(persisted.includes('狼，今晚降温了记得多穿一点。'));
  assert.ok(!persisted.includes(secretVoice), 'innerVoice must not leak to session');
  assert.ok(!persisted.includes('禁止调用任何工具'), 'virtual tool rejection must not leak to session');
  assert.ok(!persisted.includes('call-proactive-1'), 'intercepted tool call must not leak to session');
});

test('preserveTools fails safely without infinite loop if model calls tools again on retry', async t => {
  let ranTool = 0;
  let calls = 0;
  const codes: string[] = [];

  const { ctx } = await hostFixture(t, async function* () {
    calls++;
    yield { type: 'block-start', index: 0, blockType: 'tool-call' };
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('call-' + calls), name: 'noop', arguments: '{}' } };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  });

  ctx.tools.register(defineTool({
    name: 'noop',
    description: 'noop',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    execute: async () => { ranTool++; return 'ok'; },
  }));

  const host = createLockedDshPrivateHost(ctx.llm, () => true, { finalOnly: true, preserveTools: true })!;
  const world = new AbortController();
  ctx.on('llm/stream', (request, next) => streamCfcPrivateOutput(request, next, host, () => ({
    signal: world.signal, current: () => true, onRole: () => assert.fail('must not commit after repeated tool calls'),
  }), code => { codes.push(code); }));

  const { agent } = await ctx.agents.create({ sessionId: SessionId('preserve-tools-cap'), agentOptions: { provider: 'test', model: 'test' } });
  agent.followup(user('主动唤醒'));
  await agent.whenIdle();

  assert.equal(calls, 2, 'must retry at most once');
  assert.equal(ranTool, 0);
  assert.deepEqual(codes, ['dispatch']);
});

test('selfName relaxes reflection ^我 constraint and renders custom self-reference in mood & inline contracts', async () => {
  const scorer = createInlineAffectScorer({ selfName: '伊蒂娅' });
  assert.match(scorer.roleContract.instruction, /伊蒂娅/);
  assert.match(scorer.observeContract('chat').instruction, /伊蒂娅/);
  assert.match(previewContract(scorer, '伊蒂娅').instruction, /伊蒂娅/);

  const thoughts = renderThoughts([{
    createdAt: '2026-12-20T18:00:00+08:00',
    summary: '伊蒂娅有点惦记狼狼今天加班顺不顺利。',
    memoryRefs: [],
    valence: 0.2,
    arousal: 0.1,
  }], () => true, undefined, '伊蒂娅');
  assert.ok(thoughts?.includes('这些是伊蒂娅当时的感受。伊蒂娅只把它们当作背景'));

  const alarmMood = renderMood({
    valence: 0.3, arousal: 0.1, mood_label: 'warm_content',
    expression_urge: 0.2, reflection_urge: 0.1, followup_urge: 0.2, recall_urge: 0.1,
    action: 'none', blocked_by: null, clue_id: null,
  }, { now: Date.now(), moment: { kind: 'alarm' }, selfName: '伊蒂娅' });
  assert.equal(alarmMood, '');

  const mood = renderMood({
    valence: 0.3, arousal: 0.1, mood_label: 'warm_content',
    expression_urge: 0.8, reflection_urge: 0.1, followup_urge: 0.2, recall_urge: 0.1,
    action: 'expression', blocked_by: null, clue_id: null,
  }, { now: Date.now(), moment: { kind: 'expression' }, selfName: '伊蒂娅' });
  assert.ok(mood.includes('【主动唤醒参考】'));
  assert.ok(mood.includes('伊蒂娅刚独自想了一会儿'));
  assert.ok(mood.includes('伊蒂娅自己决定聊什么'));
  assert.ok(!mood.includes('我'));

  const makeHost = (payload: object): CfcPrivateHost => ({
    protocol: 'dsh-world-cfc-private-v1',
    supports: () => true,
    async *dispatch(): AsyncIterable<StreamChunk> {
      const text = JSON.stringify(payload);
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });

  const baseRoom = (payload: object): ReflectionRoom => ({
    host: makeHost(payload),
    provider: 'deepseek-official',
    model: 'deepseek-v4-pro',
    selfName: '伊蒂娅',
    identity: () => '你是伊蒂娅',
    memory: {
      find: async () => ({ items: [], total: 0, remaining: 0, coverage: [], search: { mode: 'literal', terms: [] } } as never),
      read: async () => ({ ref: '', content: '', truncated: false } as never),
    },
    excerpt: () => undefined,
    allowed: () => true,
    spent() {},
  });

  const point = {
    ts: '2026-12-20T18:00:00+08:00',
    valence: 0.2, arousal: 0.1, mood_label: 'warm_content',
    expression_urge: 0.2, reflection_urge: 0.6, followup_urge: 0.2, recall_urge: 0.6,
    action: 'reflection' as const, blocked_by: null, clue_id: null,
  };

  const ok = await reflect(
    baseRoom({ innerVoice: '好想早点见到狼狼。', summary: '伊蒂娅刚才想起了狼狼说今晚会早点回来。', vLevel: 1, aLevel: 1, clueVLevel: null, shareLevel: null }),
    point, new AbortController().signal, () => true, new Set(), undefined, scorer,
  );
  assert.equal(ok.summary, '伊蒂娅刚才想起了狼狼说今晚会早点回来。');

  await assert.rejects(
    reflect(
      baseRoom({ innerVoice: '好想早点见到狼狼。', summary: '伊蒂娅', vLevel: 1, aLevel: 1, clueVLevel: null, shareLevel: null }),
      point, new AbortController().signal, () => true, new Set(), undefined, scorer,
    ),
    /Invalid reflection summary/,
  );

  await assert.rejects(
    reflect(
      baseRoom({ innerVoice: '好想早点见到狼狼。', summary: '她正在安静等待。', vLevel: 1, aLevel: 1, clueVLevel: null, shareLevel: null }),
      point, new AbortController().signal, () => true, new Set(), undefined, scorer,
    ),
    /Invalid reflection summary/,
  );
});

test('controller wires preserveTools and gates sidecarRoute before activation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cfc-sidecar-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const power = createWorldSwitch(dir);
  const faults = new Faults();
  class FakeLlm {
    async *adapterStream() {}
    async *stream() {}
    async resolveModelInfo() { return undefined; }
  }
  const fakeLlm = new FakeLlm();
  const fakeInstaller = {
    snapshot: () => ({ status: 'ready' as const, mode: 'weights-only' as const, weightsReady: true, fullReady: false, sharedDir: dir, weightsDir: dir }),
    subscribe: () => () => {},
    recheck: async () => ({ status: 'ready' as const, mode: 'weights-only' as const, weightsReady: true, fullReady: false, sharedDir: dir, weightsDir: dir }),
    install: async () => ({ status: 'ready' as const, mode: 'weights-only' as const, weightsReady: true, fullReady: false, sharedDir: dir, weightsDir: dir }),
    cancel: () => ({ status: 'ready' as const, mode: 'weights-only' as const, weightsReady: true, fullReady: false, sharedDir: dir, weightsDir: dir }),
    uninstall: async () => ({ status: 'missing' as const, mode: 'weights-only' as const, weightsReady: false, fullReady: false, sharedDir: dir }),
    dispose: () => {},
  };

  const ctrl = createWorldCfcController({
    worldId: 'edea-test',
    worldDir: dir,
    timeZone: 'Asia/Shanghai',
    hasLifeStore: true,
    legacyConfig: {
      llm: {
        sidecarRoute: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
        preserveProactiveTools: true,
      },
      scorer: { type: 'llm-inline' },
    },
    llm: fakeLlm,
    power,
    installer: fakeInstaller as never,
    faults,
    homeRoute: () => ({ provider: 'google', model: 'gemini-4-helium' }),
    alarm: () => ({ running: false }),
  });
  t.after(() => ctrl.dispose());
  assert.equal(ctrl.host?.preserveTools, true);
  assert.equal(ctrl.host?.supports('google', 'gemini-4-helium'), false);
  assert.equal(ctrl.host?.supports('deepseek-official', 'deepseek-v4-pro'), false);
  assert.equal(ctrl.host?.supports('other', 'rogue-model'), false);
});

test('withContext preserves finish.replayState so Gemini tool-call thought_signature survives into step 2', async t => {
  const sig = { response: { id: 'r1' }, blocks: [{ thoughtSignature: 'sig-cancel-alarm' }] };
  const { ctx } = await hostFixture(t, async function* () {
    yield { type: 'block-start', index: 0, blockType: 'tool-call' };
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('tc-1'), name: 'cancel_alarm', arguments: '{}' } };
    yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState: sig };
  });
  const host = createLockedDshPrivateHost(ctx.llm, () => true, { finalOnly: true })!;
  const chunks: StreamChunk[] = [];
  for await (const chunk of host.withContext!({
    provider: 'test',
    model: 'test',
    messages: [user('hi')],
  }, '【背景，仅供参考】{"valence":0.2,"arousal":0.1,"focus":"hi"}')) {
    chunks.push(chunk);
  }
  const finish = chunks.find(c => c.type === 'finish');
  assert.ok(finish && finish.type === 'finish');
  assert.deepEqual(finish.replayState, sig);
});

test('withContext forwards upstream finish error chunks intact for dsh-llm-retry and logging', async t => {
  const failure = { code: 'SERVER', message: '503 Service Unavailable', status: 503 };
  const { ctx } = await hostFixture(t, async function* () {
    yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
    yield { type: 'finish', reason: { kind: 'error', failure } };
  });
  const host = createLockedDshPrivateHost(ctx.llm, () => true, { finalOnly: true })!;
  const chunks: StreamChunk[] = [];
  for await (const chunk of host.withContext!({
    provider: 'test',
    model: 'test',
    messages: [user('hi')],
  }, '【背景，仅供参考】{"valence":0.2,"arousal":0.1,"focus":"hi"}')) {
    chunks.push(chunk);
  }
  const finish = chunks.find(c => c.type === 'finish');
  assert.ok(finish && finish.type === 'finish');
  assert.equal(finish.reason.kind, 'error');
  assert.deepEqual(finish.reason.failure, failure);
});

test('runProactiveGate uses sidecar route, respects selfName, and returns structured speak/reason decision', async () => {
  const contract = buildProactiveGateContract('伊蒂娅');
  assert.match(contract.instruction, /伊蒂娅此刻触发了一次主动唤醒/);
  assert.ok(!contract.instruction.includes('我'));

  const seen: { provider: string; model: string; userText: string }[] = [];
  const makeRoom = (payload: object): ReflectionRoom => ({
    host: {
      protocol: 'dsh-world-cfc-private-v1',
      supports: () => true,
      async *dispatch(req): AsyncIterable<StreamChunk> {
        seen.push({
          provider: req.provider,
          model: req.model,
          userText: JSON.stringify(req.messages),
        });
        const text = JSON.stringify(payload);
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
    provider: 'google-vertex-argon',
    model: 'gemini-helium-google',
    sidecar: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
    selfName: '伊蒂娅',
    identity: () => '你是伊蒂娅',
    lifeContext: () => '今日安排：无',
    memory: {
      find: async () => ({ items: [], total: 0, remaining: 0, coverage: [], search: { mode: 'literal', terms: [] } } as never),
      read: async () => ({ ref: '', content: '', truncated: false } as never),
    },
    excerpt: () => undefined,
    allowed: () => true,
    spent() {},
  });

  const silentDecision = await runProactiveGate(
    makeRoom({ speak: false, reason: '只是淡淡的念头，不必打扰狼' }),
    '【主动唤醒参考】伊蒂娅刚独自想了一会儿。',
    new AbortController().signal,
    () => true,
    '伊蒂娅',
  );
  assert.deepEqual(silentDecision, { speak: false, reason: '只是淡淡的念头，不必打扰狼' });
  assert.equal(seen[0]?.provider, 'deepseek-official');
  assert.equal(seen[0]?.model, 'deepseek-v4-pro');
  assert.match(seen[0]!.userText, /今日生活背景/);

  const speakDecision = await runProactiveGate(
    makeRoom({ speak: true, reason: '刚看到一部新番消息很想告诉狼' }),
    '【主动唤醒参考】伊蒂娅刚独自想了一会儿。',
    new AbortController().signal,
    () => true,
    '伊蒂娅',
  );
  assert.deepEqual(speakDecision, { speak: true, reason: '刚看到一部新番消息很想告诉狼' });

  await assert.rejects(
    runProactiveGate(
      makeRoom({ speak: 'yes', reason: 'invalid' }),
      '【主动唤醒参考】',
      new AbortController().signal,
      () => true,
      '伊蒂娅',
    ),
    /Invalid proactive gate/,
  );
});

test('runProactiveGate prepends stable projected home history before dynamic wake suffix', async () => {
  const captured: Array<readonly unknown[]> = [];
  const homeHistory = [
    { role: 'user', content: [{ type: 'text', text: '中午炸鸡排' }, { type: 'image', mediaType: 'image/png', data: 'abc' }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: '看起来很香' },
        { type: 'tool-call', id: 'c1', name: 'keep_photo', arguments: '{}' },
      ],
    },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'saved' }] },
    { role: 'assistant', content: [{ type: 'text', text: '伊蒂娅收进相册了。' }] },
  ] as never[];

  const room: ReflectionRoom = {
    host: {
      protocol: 'dsh-world-cfc-private-v1',
      supports: () => true,
      async *dispatch(req): AsyncIterable<StreamChunk> {
        captured.push(req.messages);
        const text = JSON.stringify({ speak: false, reason: '刚聊过午饭，先安静待着' });
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
    provider: 'google-vertex-argon',
    model: 'gemini-helium-google',
    sidecar: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
    selfName: '伊蒂娅',
    identity: () => '你是伊蒂娅',
    lifeContext: () => '15:30 逛新番',
    homeMessages: () => homeHistory as never,
    memory: {
      find: async () => ({ items: [], total: 0, remaining: 0, coverage: [], search: { mode: 'literal', terms: [] } } as never),
      read: async () => ({ ref: '', content: '', truncated: false } as never),
    },
    excerpt: () => undefined,
    allowed: () => true,
    spent() {},
  };

  await runProactiveGate(room, '【主动唤醒参考】\n第一次唤醒', new AbortController().signal, () => true, '伊蒂娅');
  await runProactiveGate(room, '【主动唤醒参考】\n第二次唤醒', new AbortController().signal, () => true, '伊蒂娅');

  assert.equal(captured.length, 2);
  const first = captured[0] as Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
  const second = captured[1] as Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
  // Stable prefix: all history messages before the final dynamic wake user message match identically.
  assert.equal(first.length, 5);
  assert.deepEqual(first.slice(0, 4), second.slice(0, 4));
  // Non-text image block projected to plain text placeholder; tool calls folded.
  assert.deepEqual(first[0], { role: 'user', content: [{ type: 'text', text: '中午炸鸡排' }, { type: 'text', text: '[图片]' }] });
  assert.match(JSON.stringify(first[1]), /曾调用工具：keep_photo/);
  assert.equal(first[3]?.role, 'assistant');
  // Dynamic life context + wake prompt appended strictly at the tail.
  assert.equal(first[4]?.role, 'user');
  assert.match(first[4]!.content[0]!.text ?? '', /【今日生活背景】[\s\S]*15:30 逛新番[\s\S]*第一次唤醒/);
  assert.match(second[4]!.content[0]!.text ?? '', /第二次唤醒/);
});
