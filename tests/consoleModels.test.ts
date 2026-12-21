import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { LlmAdapter, type GenerateOptions, type LlmModelInfo, type LlmResolvedModelInfo, type ReasoningEffortId, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { createWorldModels } from 'dsh-world-core/internal/console/models';
import { consoleRoute, handleConsole, type ConsoleActions, type ConsoleSources } from 'dsh-world-core/internal/console/routes';
import { resolvePrivateCallControls } from 'dsh-world-core/internal/cfc/privateOutput';
import { Faults } from 'dsh-world-core/internal/faults';
import { createWorldCfcController } from 'dsh-world-core/internal/senses/cfc/controller';
import { createWorldSwitch } from 'dsh-world-core/internal/worldSwitch';
import { hostFixture, textResponse } from './hostFixture.ts';

const baseSources: ConsoleSources = {
  snapshot: async () => ({ worldId: 'edea' }),
  activity: () => [],
  diary: () => undefined,
  diaryDates: () => ({ dates: [], nextCursor: null }),
};

function stubActions(overrides: Partial<ConsoleActions> = {}): ConsoleActions {
  return {
    start: async () => {},
    stop: async () => {},
    applyHome: () => undefined,
    restoreCompactionPreset: async () => {},
    prompts: () => ({ persona: { 名字: '', 我是谁: '', 性格: '', 说话方式: '', 愿景: '', 补充: '' }, selfMaxChars: 5000, wikiCatalogMaxChars: 3000, worldPrompt: { text: '', custom: false } }),
    savePersona: () => {},
    saveWorldPrompt: () => {},
    setSelfMaxChars: n => n,
    setWikiCatalogMaxChars: n => n,
    setTurnPrompt: t => t,
    setDailyBudget: () => {},
    setMemoryTurns: () => {},
    setMemoryBlock: () => {},
    setColdHours: () => {},
    setArchiveScope: () => false,
    setWorkspacePermission: () => {},
    setCompactAfterReview: () => {},
    setSchedule: () => {},
    ...overrides,
  };
}

class MultiModelAdapter extends LlmAdapter {
  private readonly catalog: Record<string, { name: string; models: (LlmModelInfo & { efforts?: { id: string; name: string }[]; defaultEffort?: string })[] }>;

  constructor(catalog: Record<string, { name: string; models: (LlmModelInfo & { efforts?: { id: string; name: string }[]; defaultEffort?: string })[] }>) {
    super();
    this.catalog = catalog;
  }

  override providerInfo(provider: string) {
    return { id: provider, name: this.catalog[provider]?.name ?? provider };
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return (this.catalog[provider]?.models ?? []).map(({ efforts: _e, defaultEffort: _d, ...rest }) => rest);
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const entry = this.catalog[provider]?.models.find(item => item.id === model);
    if (!entry) return { provider, id: model, name: model };
    return {
      provider,
      id: model,
      name: entry.name,
      ...(entry.efforts ? {
        reasoning: {
          efforts: entry.efforts.map(e => ({ id: e.id as ReasoningEffortId, name: e.name })),
          ...(entry.defaultEffort ? { defaultEffort: entry.defaultEffort as ReasoningEffortId } : {}),
        },
      } : {}),
    };
  }

  override stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    return textResponse('ok');
  }
}

test('worldSwitch persists chatModel and 3-state sidecarModel (config default, explicit model, follow-chat null)', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dw-model-switch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const first = createWorldSwitch(dir);
  assert.equal(first.chatModel(), undefined);
  assert.equal(first.sidecarModel(), undefined);

  first.setChatModel({ provider: 'google', model: 'gemini-4-neon', reasoningEffort: 'high' });
  first.setSidecarModel({ provider: 'deepseek-official', model: 'deepseek-v4-pro' });

  const reloaded = createWorldSwitch(dir);
  assert.deepEqual(reloaded.chatModel(), { provider: 'google', model: 'gemini-4-neon', reasoningEffort: 'high' });
  assert.deepEqual(reloaded.sidecarModel(), { provider: 'deepseek-official', model: 'deepseek-v4-pro' });

  reloaded.setSidecarModel(null);
  const following = createWorldSwitch(dir);
  assert.equal(following.sidecarModel(), null);
  assert.equal(JSON.parse(readFileSync(join(dir, 'world.json'), 'utf8')).sidecarModel, null);

  following.setChatModel({ provider: 'google', model: 'gemini-4-helium' });
  following.setSidecarReasoningEffort('off');
  const clearedEffort = createWorldSwitch(dir);
  assert.deepEqual(clearedEffort.chatModel(), { provider: 'google', model: 'gemini-4-helium' });
  assert.equal(clearedEffort.sidecarModel(), null);
  assert.equal(clearedEffort.sidecarReasoningEffort(), 'off');

  clearedEffort.setSidecarReasoningEffort(undefined);
  assert.equal(createWorldSwitch(dir).sidecarReasoningEffort(), undefined);
});

test('/console/models route validates payload, enforces write protection, and dispatches normalized patches', async () => {
  const received: unknown[] = [];
  const actions = stubActions({
    setModels: async patch => {
      received.push(patch);
      return {
        homeSwitched: true,
        homeSessionId: 'session-home',
        chat: patch.chat ?? null,
        sidecar: patch.sidecar ?? null,
      };
    },
  });
  const prefix = '/dsh-world/worlds/edea';
  const post = (body: Record<string, unknown>, write = true) => handleConsole(prefix, baseSources, actions, {
    method: 'POST', url: `${prefix}/console/models`, write, body,
  });

  assert.equal((await post({ chat: { provider: 'google', model: 'gemini-4-helium' } }, false)).status, 403);
  assert.equal((await post({})).status, 400);
  assert.equal((await post({ chat: { provider: '', model: 'gemini-4-helium' } })).status, 400);
  assert.equal((await post({ chat: { provider: 'google', model: 'gemini-4-helium', reasoningEffort: 123 } })).status, 400);
  assert.equal((await post({ sidecar: { provider: 'deepseek-official', model: '' } })).status, 400);
  assert.equal((await post({ sidecar: 'deepseek-v4-pro' })).status, 400);
  assert.equal((await post({ chat: { provider: 'google', model: 'gemini-4-helium' }, auditCfcRoute: 'yes' })).status, 400);

  const res1 = await post({
    chat: { provider: ' google ', model: ' gemini-4-neon ', reasoningEffort: ' high ' },
    sidecar: { provider: ' deepseek-official ', model: ' deepseek-v4-pro ' },
    auditCfcRoute: true,
  });
  assert.equal(res1.status, 200);
  assert.deepEqual(res1.body, {
    ok: true,
    homeSwitched: true,
    homeSessionId: 'session-home',
    chat: { provider: 'google', model: 'gemini-4-neon', reasoningEffort: 'high' },
    sidecar: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
  });

  const res2 = await post({ sidecar: null, sidecarReasoningEffort: 'off' });
  assert.equal(res2.status, 200);
  assert.equal((await post({ sidecarReasoningEffort: '' })).status, 400);
  assert.deepEqual(received, [
    {
      chat: { provider: 'google', model: 'gemini-4-neon', reasoningEffort: 'high' },
      sidecar: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
      auditCfcRoute: true,
    },
    { sidecar: null, sidecarReasoningEffort: 'off' },
  ]);

  // Verify consoleRoute rejects cross-site / missing header
  const route = consoleRoute(prefix, baseSources, actions);
  let status = 0;
  await route.handler({
    method: 'POST',
    url: `${prefix}/console/models`,
    headers: { host: 'localhost', 'sec-fetch-site': 'cross-site', 'x-dsh-world': '1', 'content-type': 'application/json' },
  } as never, { writeHead(code: number) { status = code; }, end() {} } as never);
  assert.equal(status, 403);
});

test('createWorldModels switches live home session immediately, updates VA-CfC sidecar/audit, and rejects unknown models', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dw-models-live-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { ctx } = await hostFixture(t, () => textResponse('ok'));

  ctx.llm.registerAdapter(['google', 'deepseek-official'], new MultiModelAdapter({
    google: {
      name: 'Google Gemini',
      models: [
        {
          provider: 'google',
          id: 'gemini-4-helium',
          name: 'Gemini 4 Helium',
          efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
          defaultEffort: 'medium',
        },
        {
          provider: 'google',
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
          defaultEffort: 'high',
        },
        {
          provider: 'google',
          id: 'gemini-3.5-flash-lite',
          name: 'Gemini 3.5 Flash Lite',
        },
      ],
    },
    'deepseek-official': {
      name: 'DeepSeek',
      models: [
        {
          provider: 'deepseek-official',
          id: 'deepseek-v4-pro',
          name: 'DeepSeek V4 Pro',
          efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
          defaultEffort: 'high',
        },
        { provider: 'deepseek-official', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
      ],
    },
  }));

  const homeId = SessionId('edea-home');
  const { agent: home } = await ctx.agents.create({
    sessionId: homeId,
    agentOptions: { provider: 'google', model: 'gemini-4-helium' },
  });

  const controllerCalls: unknown[] = [];
  const savedDefaults: unknown[] = [];
  ctx.provide('sessionController', {
    async selectModel(req: { sessionId: SessionId; provider: string; model: string; reasoningEffort?: string }) {
      controllerCalls.push(req);
      const target = ctx.agents.get(req.sessionId);
      assert.ok(target);
      target.model.select({
        provider: req.provider,
        model: req.model,
        ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort as ReasoningEffortId } : {}),
      });
      return { selected: req };
    },
  });
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'google', model: 'gemini-4-helium' }),
    async saveSelection(sel: unknown) { savedDefaults.push(sel); },
  });

  const power = createWorldSwitch(dir);
  power.setCfcSettings({ enabled: true, audited: true, auditedRoute: 'google/gemini-4-helium' });

  const faults = new Faults();
  const fakeInstaller = {
    snapshot: () => ({ status: 'ready' as const, mode: 'weights-only' as const, weightsReady: true, fullReady: false, sharedDir: dir, weightsDir: dir }),
    subscribe: () => () => {},
    recheck: async () => ({ status: 'ready' as const, mode: 'weights-only' as const, weightsReady: true, fullReady: false, sharedDir: dir, weightsDir: dir }),
    install: async () => ({ status: 'ready' as const, mode: 'weights-only' as const, weightsReady: true, fullReady: false, sharedDir: dir, weightsDir: dir }),
    cancel: () => ({ status: 'ready' as const, mode: 'weights-only' as const, weightsReady: true, fullReady: false, sharedDir: dir, weightsDir: dir }),
    uninstall: async () => ({ status: 'missing' as const, mode: 'weights-only' as const, weightsReady: false, fullReady: false, sharedDir: dir }),
    dispose: () => {},
  };
  const resolveAgentRoute = (agent?: typeof home) => {
    const sel = agent?.model.current();
    return sel ? { provider: sel.provider, model: sel.model, ...(sel.reasoningEffort ? { reasoningEffort: String(sel.reasoningEffort) } : {}) } : undefined;
  };
  const cfcController = createWorldCfcController({
    worldId: 'edea',
    worldDir: dir,
    timeZone: 'Asia/Shanghai',
    hasLifeStore: true,
    legacyConfig: {
      llm: { sidecarRoute: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } },
      scorer: { type: 'llm-inline' },
    },
    llm: ctx.llm,
    power,
    installer: fakeInstaller as never,
    faults,
    homeRoute: () => resolveAgentRoute(ctx.agents.get(homeId)),
    alarm: () => ({ running: false }),
  });
  t.after(() => cfcController.dispose());
  cfcController.reconcile(true);

  let changedCount = 0;
  const models = createWorldModels({
    ctx,
    power,
    configSidecarRoute: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
    sidecarSupported: true,
    homeSessionId: () => homeId,
    isArchived: () => false,
    resolveHomeAgent: async id => ctx.agents.get(SessionId(id)),
    resolveAgentRoute,
    onChanged: () => {
      changedCount++;
      cfcController.reconcile(true);
    },
  });

  const initial = await models.snapshot();
  assert.deepEqual(initial.chat, { provider: 'google', model: 'gemini-4-helium', source: 'home' });
  assert.deepEqual(initial.sidecar, { provider: 'deepseek-official', model: 'deepseek-v4-pro', source: 'config' });
  assert.equal(initial.sidecarSupported, true);
  assert.equal(initial.homeSessionId, homeId);
  assert.ok(initial.options.some(o => o.provider === 'google' && o.model === 'gemini-4-helium' && o.efforts?.length === 3));
  assert.ok(initial.options.some(o => o.provider === 'deepseek-official' && o.model === 'deepseek-v4-pro'));
  assert.deepEqual(cfcController.snapshot(true).sidecarRoute, { provider: 'deepseek-official', model: 'deepseek-v4-pro' });

  // Confirm switching BOTH dialogue model (with reasoningEffort) and background thinking model
  const applied = await models.apply({
    chat: { provider: 'google', model: 'gemini-4-neon', reasoningEffort: 'high' },
    sidecar: { provider: 'google', model: 'gemini-3.5-flash-lite' },
    auditCfcRoute: true,
  });
  assert.equal(applied.homeSwitched, true);
  assert.deepEqual(applied.chat, { provider: 'google', model: 'gemini-4-neon', reasoningEffort: 'high' });
  assert.deepEqual(applied.sidecar, { provider: 'google', model: 'gemini-3.5-flash-lite' });
  assert.equal(controllerCalls.length, 1);
  assert.deepEqual(home.model.current(), { provider: 'google', model: 'gemini-4-neon', reasoningEffort: 'high' });
  assert.equal(changedCount, 1);

  // VA-CfC route audit and sidecar route should both update seamlessly
  assert.ok(power.isCfcRouteAudited('google', 'gemini-4-neon'));
  assert.deepEqual(cfcController.snapshot(true).sidecarRoute, { provider: 'google', model: 'gemini-3.5-flash-lite' });
  assert.equal(cfcController.snapshot(true).routeAudited, true);

  // Setting sidecar reasoning effort updates world.json, snapshot, and VA-CfC backend reasoning
  const effortRes = await models.apply({
    sidecar: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
    sidecarReasoningEffort: 'off',
  });
  assert.equal(effortRes.sidecarReasoningEffort, 'off');
  assert.equal(cfcController.snapshot(true).backend?.reasoning?.observe, 'off');
  assert.equal(cfcController.snapshot(true).backend?.reasoning?.reflect, 'off');

  // resolvePrivateCallControls prefers exact adapter effort id over heuristic index
  const dsHigh = await resolvePrivateCallControls({
    resolveModelInfo: (p, m) => ctx.llm.resolveModelInfo(p, m),
  }, 'deepseek-official', 'deepseek-v4-pro', { preset: 'high' });
  assert.equal(dsHigh.reasoningEffort, 'high');
  const gemLow = await resolvePrivateCallControls({
    resolveModelInfo: (p, m) => ctx.llm.resolveModelInfo(p, m),
  }, 'google', 'gemini-4-helium', { preset: 'low' });
  assert.equal(gemLow.reasoningEffort, 'low');

  // Switching sidecar to null explicitly follows the chat model (overriding configSidecarRoute)
  const followResult = await models.apply({ sidecar: null, sidecarReasoningEffort: null });
  assert.equal(followResult.homeSwitched, false, 'sidecar-only update must not needlessly re-select home session');
  assert.equal(followResult.sidecar, null);
  assert.equal(followResult.sidecarReasoningEffort, undefined);
  assert.equal(cfcController.snapshot(true).sidecarRoute, undefined);
  assert.equal(controllerCalls.length, 1);

  // Rejects unavailable model without changing saved state
  await assert.rejects(
    models.apply({ chat: { provider: 'google', model: 'non-existent-model' } }),
    /模型不可用/,
  );
  assert.deepEqual(home.model.current(), { provider: 'google', model: 'gemini-4-neon', reasoningEffort: 'high' });
  assert.deepEqual(savedDefaults, []);
});

test('ModelSettings console UI lets the user pick dialogue & background models and confirm to apply', async () => {
  type El = { type: unknown; props: Record<string, unknown> | null; children: unknown[] };
  const slots: unknown[] = [];
  const effects: (() => void)[] = [];
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  let at = 0;
  const react = {
    createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
    useState(init: unknown) {
      const index = at++;
      if (!(index in slots)) slots[index] = typeof init === 'function' ? (init as () => unknown)() : init;
      return [slots[index], (value: unknown) => { slots[index] = typeof value === 'function' ? (value as (c: unknown) => unknown)(slots[index]) : value; }];
    },
    useRef(current: unknown) { const index = at++; return slots[index] ??= { current }; },
    useEffect(effect: () => void, deps: unknown[]) {
      const index = at++, prev = slots[index] as unknown[] | undefined;
      if (!prev || deps.some((v, i) => !Object.is(v, prev[i]))) effects.push(effect);
      slots[index] = deps;
    },
  };
  let loaded: { factory: (require: () => unknown) => { __test(id: string): { ModelSettings(props: Record<string, unknown>): unknown } } } | undefined;
  runInNewContext(await readFile('client/index.js', 'utf8'), {
    window: { __ModuleLoader__: { load: (entry: typeof loaded) => { loaded = entry; } } },
    fetch: async (url: string, init?: { body?: string }) => {
      requests.push({ url, body: JSON.parse(init?.body ?? '{}') });
      return { ok: true, json: async () => ({ ok: true, homeSwitched: true, homeSessionId: 'session-1' }) };
    },
  });
  const { ModelSettings } = loaded!.factory(() => react).__test('edea');
  const nodes = (node: unknown): El[] => {
    if (Array.isArray(node)) return node.flatMap(nodes);
    if (!node || typeof node !== 'object') return [];
    const el = node as El;
    if (typeof el.type === 'function') return nodes((el.type as (p: unknown) => unknown)({ ...el.props, children: el.children }));
    return [el, ...el.children.flatMap(nodes)];
  };
  const props = {
    models: {
      chat: { provider: 'google', model: 'gemini-4-helium', reasoningEffort: 'medium', source: 'home' },
      sidecar: { provider: 'deepseek-official', model: 'deepseek-v4-pro', source: 'config' },
      sidecarDefaultReasoning: 'low',
      sidecarSupported: true,
      homeSessionId: 'session-1',
      options: [
        { provider: 'google', providerName: 'Google Gemini', model: 'gemini-4-helium', name: 'Gemini 4 Helium', efforts: [{ id: 'low', name: 'low' }, { id: 'medium', name: 'medium' }, { id: 'high', name: 'high' }], defaultEffort: 'medium' },
        { provider: 'google', providerName: 'Google Gemini', model: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], defaultEffort: 'high' },
        { provider: 'deepseek-official', providerName: 'DeepSeek', model: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', efforts: [{ id: 'off', name: 'off' }, { id: 'low', name: 'low' }, { id: 'high', name: 'high' }, { id: 'max', name: 'max' }], defaultEffort: 'high' },
      ],
    },
    cfc: { enabled: true },
    onSaved: () => {},
  };
  const render = () => { at = 0; return nodes(ModelSettings(props)); };
  const findSelect = (label: string) => render().find(el => el.type === 'select' && el.props?.['aria-label'] === label);
  const findButton = (label: string) => render().find(el => el.type === 'button' && el.children[0] === label);

  // Initially clean -> Confirm button is disabled, and 后台思考强度 dropdown is visible for DeepSeek V4 Pro
  assert.equal(findButton('确认生效')?.props?.disabled, true);
  assert.ok(findSelect('后台思考强度'));

  // Switch dialogue model to Gemini 4 Neon, background thinking model to "跟随对话模型" (''), and background effort to 'low'
  (findSelect('对话模型')!.props!.onChange as (e: { target: { value: string } }) => void)({ target: { value: JSON.stringify(['google', 'gemini-4-neon']) } });
  (findSelect('对话思考强度')!.props!.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'high' } });
  (findSelect('后台思考模型')!.props!.onChange as (e: { target: { value: string } }) => void)({ target: { value: '' } });
  (findSelect('后台思考强度')!.props!.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'low' } });

  assert.equal(findButton('确认生效')?.props?.disabled, false);
  (findButton('确认生效')!.props!.onClick as () => void)();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.url, '/dsh-world/worlds/edea/console/models');
  assert.deepEqual(requests[0]!.body, {
    chat: { provider: 'google', model: 'gemini-4-neon', reasoningEffort: 'high' },
    sidecar: null,
    sidecarReasoningEffort: 'low',
    auditCfcRoute: true,
  });
});
