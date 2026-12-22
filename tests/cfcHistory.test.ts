import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createCfcHistory } from 'dsh-world-core/internal/cfc/history';
import { handleConsole, type ConsoleActions, type ConsoleSources } from 'dsh-world-core/internal/console/routes';

const stubActions: ConsoleActions = {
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
};

test('createCfcHistory throttles ticks, records forced events, backfills legacy inner-voice without leaking text, and downsamples', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dw-cfc-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfcDir = join(dir, 'cfc');
  mkdirSync(cfcDir, { recursive: true });

  const secretText = 'SUPER-PRIVATE-INNER-VOICE-MUST-NOT-LEAK';
  const base = Date.parse('2026-12-21T10:00:00+08:00');
  const iso = (offsetMin: number) => new Date(base + offsetMin * 60_000).toISOString();

  // Seed legacy inner-voice.jsonl with one preview (ignored) and one committed record (backfilled)
  writeFileSync(join(cfcDir, 'inner-voice.jsonl'), [
    JSON.stringify({ stage: 'preview', kind: 'preview', ts: iso(-90), innerVoice: secretText, valence: 0.9, arousal: 0.9, mood: 'excited' }),
    JSON.stringify({ stage: 'committed', kind: 'chat', ts: iso(-60), innerVoice: secretText, valence: 0.35, arousal: 0.2, mood: 'warm_engaged' }),
    JSON.stringify({ stage: 'committed', kind: 'chat', ts: iso(10), innerVoice: secretText, valence: -0.5, arousal: -0.5, mood: 'calm' }),
  ].join('\n') + '\n');

  const history = createCfcHistory(dir, { sampleIntervalMs: 5 * 60_000 });
  assert.equal(history.record({ ts: iso(0), valence: 0.1, arousal: -0.1, reflection_urge: 0.12, expression_urge: 0.05, mood_label: 'calm' }, 'tick', false), true);
  // Within 5 min interval -> throttled
  assert.equal(history.record({ ts: iso(2), valence: 0.11, arousal: -0.09, reflection_urge: 0.15, expression_urge: 0.06, mood_label: 'calm' }, 'tick', false), false);
  // Forced event -> recorded immediately
  assert.equal(history.record({ ts: iso(3), valence: 0.42, arousal: 0.31, reflection_urge: 0.02, expression_urge: 0.25, mood_label: 'warm_content' }, 'chat', true), true);
  // After 5 min -> tick recorded
  assert.equal(history.record({ ts: iso(9), valence: 0.3, arousal: 0.1, reflection_urge: 0.2, expression_urge: 0.18, mood_label: 'calm' }, 'tick', false), true);

  const queried = history.query('4h', base + 15 * 60_000, {
    ts: iso(15), valence: 0.22, arousal: 0.04, reflection_urge: 0.31, expression_urge: 0.21, mood_label: 'calm',
  });
  assert.equal(queried.range, '4h');
  assert.equal(queried.hasLegacyBackfill, true);
  assert.ok(!JSON.stringify(queried).includes(secretText), 'private innerVoice text must never appear in history response');
  // Legacy record at +10 min must be ignored because history.jsonl already starts at 0 min
  assert.equal(queried.points.length, 5);
  assert.equal(queried.points[0]!.r, null);
  assert.equal(queried.points[0]!.e, null);
  assert.equal(queried.points[0]!.v, 0.35);
  assert.equal(queried.points[1]!.v, 0.1);
  assert.equal(queried.points[1]!.r, 0.12);
  assert.equal(queried.points[4]!.kind, 'live');

  // Verify history.jsonl contains zero private text
  assert.ok(!readFileSync(join(cfcDir, 'history.jsonl'), 'utf8').includes(secretText));

  // Verify downsampling caps very dense data cleanly
  const denseDir = mkdtempSync(join(tmpdir(), 'dw-cfc-dense-'));
  t.after(() => rmSync(denseDir, { recursive: true, force: true }));
  const dense = createCfcHistory(denseDir, { sampleIntervalMs: 1 });
  for (let i = 0; i < 400; i++) {
    dense.record({
      ts: new Date(base + i * 60_000).toISOString(),
      valence: Math.sin(i / 20) * 0.6,
      arousal: Math.cos(i / 20) * 0.4,
      reflection_urge: (i % 50) / 50,
      expression_urge: (i % 80) / 80,
      mood_label: 'calm',
    }, i % 60 === 0 ? 'chat' : 'tick', true);
  }
  const res = dense.query('24h', base + 400 * 60_000);
  assert.ok(res.points.length <= 240 && res.points.length > 100);
});

test('GET /console/cfc/history validates range parameter and returns history payload', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dw-cfc-route-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const history = createCfcHistory(dir);
  const sources: ConsoleSources = {
    snapshot: async () => ({ worldId: 'edea' }),
    activity: () => [],
    diary: () => undefined,
    diaryDates: () => ({ dates: [], nextCursor: null }),
    cfcHistory: range => history.query(range),
  };
  const get = (url: string) => handleConsole('/dsh-world/worlds/edea', sources, stubActions, { method: 'GET', url, write: false });
  assert.equal((await get('/dsh-world/worlds/edea/console/cfc/history?range=invalid')).status, 400);
  for (const r of ['4h', '24h', '7d', '30d']) {
    const res = await get(`/dsh-world/worlds/edea/console/cfc/history?range=${r}`);
    assert.equal(res.status, 200);
    assert.equal((res.body as { range: string }).range, r);
  }
});

test('CfcHistoryChart fetches history, switches time range, and renders dual-panel SVG curves', async () => {
  type El = { type: unknown; props: Record<string, unknown> | null; children: unknown[] };
  const slots: unknown[] = [];
  const effects: (() => void)[] = [];
  const fetched: string[] = [];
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
  let loaded: { factory: (require: () => unknown) => { __test(id: string): { CfcHistoryChart(props: Record<string, unknown>): unknown } } } | undefined;
  const now = Date.parse('2026-12-21T23:00:00+08:00');
  runInNewContext(await readFile('client/index.js', 'utf8'), {
    window: { __ModuleLoader__: { load: (entry: typeof loaded) => { loaded = entry; } } },
    fetch: async (url: string) => {
      fetched.push(url);
      return {
        ok: true,
        json: async () => ({
          range: url.includes('7d') ? '7d' : '24h',
          from: new Date(now - 86400_000).toISOString(),
          to: new Date(now).toISOString(),
          hasLegacyBackfill: false,
          points: [
            { ts: new Date(now - 3600_000).toISOString(), t: now - 3600_000, v: 0.2, a: -0.1, r: 0.15, e: 0.08, mood: '平静', kind: 'tick' },
            { ts: new Date(now).toISOString(), t: now, v: 0.35, a: 0.12, r: 0.42, e: 0.22, mood: '温暖满足', kind: 'chat' },
          ],
        }),
      };
    },
  });
  const { CfcHistoryChart } = loaded!.factory(() => react).__test('edea');
  const nodes = (node: unknown): El[] => {
    if (Array.isArray(node)) return node.flatMap(nodes);
    if (!node || typeof node !== 'object') return [];
    const el = node as El;
    if (typeof el.type === 'function') return nodes((el.type as (p: unknown) => unknown)({ ...el.props, children: el.children }));
    return [el, ...el.children.flatMap(nodes)];
  };
  const render = () => { at = 0; return nodes(CfcHistoryChart({ cfc: { recallThreshold: 0.55, expressionThreshold: 0.45 }, zone: 'Asia/Shanghai', tick: 1 })); };
  const flush = async () => { for (const fn of effects.splice(0)) fn(); await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };

  render();
  await flush();
  const rendered = render();
  const svgs = rendered.filter(el => el.type === 'svg');
  assert.equal(svgs.length, 2, 'renders separate V/A and reflection/expression SVG panels');
  const paths = rendered.filter(el => el.type === 'path');
  assert.equal(paths.filter(p => p.props?.fill === 'none').length, 4, 'renders all 4 series line paths');
  assert.equal(paths.filter(p => p.props?.fill !== 'none').length, 2, 'renders area fills for urge curves');

  // Switch range to 7 天
  const btn7d = rendered.find(el => el.type === 'button' && el.children[0] === '7 天');
  assert.ok(btn7d);
  (btn7d.props!.onClick as () => void)();
  render();
  await flush();
  assert.deepEqual(fetched, [
    '/dsh-world/worlds/edea/console/cfc/history?range=24h',
    '/dsh-world/worlds/edea/console/cfc/history?range=7d',
  ]);
});
