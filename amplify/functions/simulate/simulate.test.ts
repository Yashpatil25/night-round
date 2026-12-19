import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Metrics, Shelter } from '../../../shared/types';
import { cacheKey, checkEdits, FIXED_NIGHTS, SEEDS, shelterHash, type Simulator } from './contract';
import { callerOf, DAILY_LIMIT, DUSIB_ID, istDay, makeHandler, PUBLIC_RUNS_PER_DAY, summarise, type Cache, type Cached } from './handler';
import realShelters from '../../../data/shelters.json';
import { coreSimulator } from './engine';

// Handler tests use a tiny fake engine (fast, all metrics 0); the real /core engine has its own test below.
const ZERO: Metrics = { highRiskInsideBy1am: 0, highRiskReportedBy1am: 0, turnedAway: 0, avgWaitHighRiskMin: 0,
  wastedTrips: 0, stillOutside4am: 0, underCountsFixed: 0, wrongMerges: 0, escalations: 0 };
const fakeEngine: Simulator = { version: 'fake-0', run: async ({ night }) => ({ timeline: { night, frameMode: 'delta', events: [], frames: [] }, metrics: { ...ZERO } }) };

const shelter = (id: string, over: Partial<Shelter> = {}): Shelter => ({
  id, name: `Shelter ${id}`, lat: 28.66, lng: 77.23, capacity: 50, type: 'women', typeSource: 'name',
  lastNightOccupied: 40, occupancyDate: '2026-01-05', held: 0, checkedIn: 0, coordSource: 'manual', version: 0, ...over,
});

function memoryCache() {
  const store = new Map<string, Required<Cached> & { expiresAt?: number }>();
  const cache: Cache = {
    async get(keys, withTimeline) {
      const m = new Map<string, Cached>();
      for (const k of keys) {
        const v = store.get(k);
        if (v) m.set(k, withTimeline ? v : { engine: v.engine, computedAt: v.computedAt, metrics: v.metrics });
      }
      return m;
    },
    async put(key, value, expiresAt) {
      store.set(key, structuredClone({ ...value, expiresAt }));
    },
  };
  return { cache, store };
}

// AppSync identities as the Lambda receives them. API key calls carry no Cognito identity.
const DESK = { sub: 'u-desk', groups: ['desk'] };
const VAN = { sub: 'u-van', groups: ['van'] };

function setup(engine: Simulator = fakeEngine, shelters = [shelter('NS113')]) {
  const { cache, store } = memoryCache();
  let runs = 0;
  let now = new Date('2026-12-17T12:00:00Z');
  const slots = new Map<string, number>(); // same rule as the DynamoDB conditional ADD
  const takeRun = async (day: string, cap: number) => ((slots.get(day) ?? 0) < cap ? (slots.set(day, (slots.get(day) ?? 0) + 1), true) : false);
  const counted: Simulator = { version: engine.version, run: (i) => (runs++, engine.run(i)) };
  const h = makeHandler({ cache, shelters: async () => shelters, engine: counted, now: () => now, takeRun });
  return { h, store, runs: () => runs, slots, setNow: (d: string) => (now = new Date(d)) };
}

test('the fixed set is 3 nights × 20 seeds, starting with the reference night', () => {
  assert.deepEqual(FIXED_NIGHTS, ['2026-01-06', '2026-01-08', '2026-01-12']);
  assert.deepEqual(SEEDS, Array.from({ length: 20 }, (_, i) => i + 1));
});

test('rejects anything outside the fixed set', async () => {
  const { h, runs } = setup();
  const sim = (args: Record<string, unknown>) => h({ fieldName: 'simulateNight', arguments: args });
  for (const date of ['2026-01-05', '2026-01-07', '2026-1-6']) await assert.rejects(sim({ date, seed: 1, strategy: 'nr' }), /date must be one of/);
  for (const seed of [0, 21, 1.5, '1', null]) await assert.rejects(sim({ date: '2026-01-06', seed, strategy: 'nr' }), /seed must be/);
  await assert.rejects(sim({ date: '2026-01-06', seed: 1, strategy: 'random' }), /strategy must be/);
  await assert.rejects(h({ fieldName: 'compareNights', arguments: { date: '2026-01-06', seeds: [1, 99] } }), /seed must be/);
  await assert.rejects(h({ fieldName: 'compareNights', arguments: { date: '2026-01-06', seeds: SEEDS.concat(1) } }), /seeds must list/);
  await assert.rejects(h({ fieldName: 'dropTables' }), /unknown field/);
  assert.equal(runs(), 0, 'nothing ran for invalid input');
});

test('edits are validated and size-capped', () => {
  const ok = { kind: 'addReport', t: '2026-01-06T23:00:00+05:30', lat: 28.65, lng: 77.23, category: 'woman', count: 1 };
  assert.deepEqual(checkEdits(undefined), []);
  assert.deepEqual(checkEdits(JSON.stringify([ok])), [ok], 'AWSJSON may arrive as a string');
  assert.deepEqual(checkEdits([{ ...ok, extra: 'dropped' }]), [ok], 'unknown fields are dropped');
  assert.throws(() => checkEdits(Array(6).fill(ok)), /at most 5/);
  assert.throws(() => checkEdits('x'.repeat(5000)), /too large/);
  assert.throws(() => checkEdits('{nope'), /not valid JSON/);
  assert.throws(() => checkEdits([{ ...ok, lat: 19.07 }]), /Delhi/);
  assert.throws(() => checkEdits([{ ...ok, count: 50 }]), /count/);
  assert.throws(() => checkEdits([{ ...ok, category: 'dog' }]), /category/);
  assert.throws(() => checkEdits([{ kind: 'silenceVan', vanId: 'van B; drop', t: ok.t }]), /vanId/);
  assert.throws(() => checkEdits([{ kind: 'teleport', t: ok.t }]), /kind/);
});

test('cache key: stable, and changes with engine, shelter data, inputs and edits (not live bed counts)', () => {
  const s = [shelter('NS113'), shelter('NS099')];
  const k = (eng = 'stub-1', sh = s, seed = 1, edits: any[] = []) => cacheKey(eng, shelterHash(sh), '2026-01-06', seed, 'nr', edits);
  assert.equal(k(), k(undefined, [...s].reverse()), 'shelter order does not matter');
  assert.equal(k(), k(undefined, [shelter('NS113', { held: 7, checkedIn: 3 }), shelter('NS099')]), 'live counts do not matter');
  assert.notEqual(k(), k('core-1'));
  assert.notEqual(k(), k(undefined, [shelter('NS113', { capacity: 60 }), shelter('NS099')]));
  assert.notEqual(k(), k(undefined, s, 2));
  assert.notEqual(k(), k(undefined, s, 1, [{ kind: 'silenceVan', vanId: 'van-B', t: '2026-01-06T23:25:00+05:30' }]));
});

test('core engine (/core simulate()): deterministic, real numbers, every fixed night has its temperatures', async () => {
  const shelters = realShelters as Shelter[];
  const input = { night: 'replay-2026-01-06-s7', date: '2026-01-06', seed: 7, strategy: 'nr' as const, shelters, edits: [] };
  const a = await coreSimulator.run(input), b = await coreSimulator.run(input);
  assert.deepEqual(a, b, 'same seed, same night');
  assert.equal(a.timeline.night, 'replay-2026-01-06-s7', 'same run key as the handler');
  assert.ok(a.timeline.events.length > 0 && a.timeline.frames.length > 0);
  assert.ok(a.timeline.events.every((e) => e.synthetic && !e.text.startsWith('[stub]')));
  const base = await coreSimulator.run({ ...input, strategy: 'base' });
  assert.ok(base.metrics.turnedAway > a.metrics.turnedAway, 'real metrics, not the old all-zero stub: the baseline turns people away');
  for (const date of FIXED_NIGHTS) {
    const r = await coreSimulator.run({ ...input, date, night: `replay-${date}-s1`, seed: 1, strategy: 'base' });
    assert.equal(r.timeline.night, `replay-${date}-s1`);
  }
  await assert.rejects(coreSimulator.run({ ...input, date: '2026-01-05' }), /no archived temperatures/);
});

test('simulateNight: first call computes and caches, repeat calls are served from the cache', async () => {
  const { h, store, runs } = setup();
  const args = { date: '2026-01-06', seed: 3, strategy: 'nr' };
  const first: any = await h({ fieldName: 'simulateNight', arguments: args, identity: VAN });
  const second: any = await h({ fieldName: 'simulateNight', arguments: args, identity: VAN });
  assert.equal(runs(), 1);
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.deepEqual({ ...second, cached: false }, first);
  assert.equal(first.night, 'replay-2026-01-06-s3');
  assert.equal(first.engine, 'fake-0');
  assert.equal([...store.values()][0].expiresAt, undefined, 'fixed-set results never expire');
});

test('simulateNight with edits: computed once, cached with a 1-day expiry', async () => {
  const { h, store, runs } = setup();
  const edits = JSON.stringify([{ kind: 'silenceVan', vanId: 'van-B', t: '2026-01-06T23:25:00+05:30' }]);
  await h({ fieldName: 'simulateNight', arguments: { date: '2026-01-06', seed: 1, strategy: 'nr', edits }, identity: DESK });
  await h({ fieldName: 'simulateNight', arguments: { date: '2026-01-06', seed: 1, strategy: 'nr', edits }, identity: DESK });
  assert.equal(runs(), 1);
  assert.equal([...store.values()][0].expiresAt, Date.parse('2026-12-18T12:00:00Z') / 1000);
});

test('compareNights: all 20 seeds × both strategies, mean and range, served from the cache', async () => {
  // A fake engine with seed-dependent numbers, to check the summary maths.
  const fake: Simulator = {
    version: 'fake-1',
    run: async ({ seed, strategy, night }) => ({
      timeline: { night, frameMode: 'delta', events: [], frames: [] },
      metrics: { ...ZERO, highRiskInsideBy1am: strategy === 'nr' ? seed : 1, turnedAway: strategy === 'nr' ? 0 : seed % 3 },
    }),
  };
  const { h, runs } = setup(fake);
  const r: any = await h({ fieldName: 'compareNights', arguments: { date: '2026-01-06' }, identity: DESK });
  assert.equal(r.rows.length, 20);
  assert.equal(runs(), 40);
  const inside = r.summary.find((s: any) => s.metric === 'highRiskInsideBy1am');
  assert.deepEqual(inside, { metric: 'highRiskInsideBy1am', nrMean: 10.5, nrMin: 1, nrMax: 20, baseMean: 1, baseMin: 1, baseMax: 1 });
  assert.equal(r.computed, undefined, 'internal counter not exposed');
  await h({ fieldName: 'compareNights', arguments: { date: '2026-01-06', seeds: [5, 1, 5] }, identity: DESK });
  assert.equal(runs(), 40, 'second compare is all cache hits');
  const again: any = await h({ fieldName: 'compareNights', arguments: { date: '2026-01-06', seeds: [5, 1, 5] }, identity: DESK });
  assert.deepEqual(again.rows.map((x: any) => x.seed), [1, 5], 'seeds deduplicated and sorted');
});

test('precompute (direct invoke only) fills the whole fixed set once', async () => {
  const { h, runs } = setup();
  const first: any = await h({ precompute: true });
  assert.deepEqual(first.nights.map((n: any) => n.computed), [40, 40, 40]);
  const second: any = await h({ precompute: true, date: '2026-01-08' });
  assert.deepEqual(second.nights, [{ date: '2026-01-08', computed: 0 }]);
  assert.equal(runs(), 120);
});

test('public API key: cache hits are free, so the precomputed fixed set never uses a slot', async () => {
  const { h, runs, slots } = setup();
  await h({ precompute: true });
  assert.equal(runs(), 120);
  for (const date of FIXED_NIGHTS) for (const seed of SEEDS) for (const strategy of ['nr', 'base']) {
    const r: any = await h({ fieldName: 'simulateNight', arguments: { date, seed, strategy } });
    assert.equal(r.cached, true);
  }
  const c: any = await h({ fieldName: 'compareNights', arguments: { date: '2026-01-12' } });
  assert.equal(c.rows.length, 20);
  assert.equal(runs(), 120, 'all 120 public reads + a public compare served from the cache');
  assert.equal(slots.size, 0, 'no slot taken');
});

test('public API key: a fresh run (a miss, or edits) takes one slot; the same request again is a free cache hit', async () => {
  const { h, runs, slots } = setup();
  const day = '2026-12-17';
  const plain = { date: '2026-01-06', seed: 4, strategy: 'base' };
  const r: any = await h({ fieldName: 'simulateNight', arguments: plain }); // e.g. after a reseed, before the precompute
  assert.equal(r.cached, false);
  await h({ fieldName: 'simulateNight', arguments: plain, identity: null });
  assert.equal(slots.get(day), 1);
  const edits = JSON.stringify([{ kind: 'silenceVan', vanId: 'van-B', t: '2026-01-06T23:25:00+05:30' }]);
  await h({ fieldName: 'simulateNight', arguments: { ...plain, edits } });
  await h({ fieldName: 'simulateNight', arguments: { ...plain, edits } });
  assert.equal(slots.get(day), 2, 'a repeated identical edit is free');
  await h({ fieldName: 'compareNights', arguments: { date: '2026-01-06', seeds: [4, 5] } }); // seed 4 base cached; 3 misses
  assert.equal(slots.get(day), 5);
  assert.equal(runs(), 5);
});

test('public API key: after the daily cap, fresh runs get DAILY_LIMIT; cache hits and signed-in users still work; resets at midnight IST', async () => {
  const { h, runs, slots, setNow } = setup();
  const arg = (seed: number, vanId = 'van-B') =>
    ({ date: '2026-01-06', seed, strategy: 'nr', edits: [{ kind: 'silenceVan', vanId, t: '2026-01-06T23:25:00+05:30' }] });
  for (let i = 0; i < PUBLIC_RUNS_PER_DAY; i++) await h({ fieldName: 'simulateNight', arguments: arg(1 + (i % 20), `van-${i}`) });
  assert.equal(runs(), PUBLIC_RUNS_PER_DAY);
  await assert.rejects(h({ fieldName: 'simulateNight', arguments: arg(1, 'van-new') }), (e: Error) => e.message === DAILY_LIMIT);
  await assert.rejects(h({ fieldName: 'compareNights', arguments: { date: '2026-01-12' } }), /DAILY_LIMIT/);
  assert.equal(runs(), PUBLIC_RUNS_PER_DAY, 'nothing ran past the cap');
  const hit: any = await h({ fieldName: 'simulateNight', arguments: arg(1, 'van-0') });
  assert.equal(hit.cached, true, 'cached results still served');
  for (const identity of [DESK, VAN]) await h({ fieldName: 'simulateNight', arguments: arg(2, `new-${identity.sub}`), identity });
  assert.equal(runs(), PUBLIC_RUNS_PER_DAY + 2, 'signed-in users are not capped');
  setNow('2026-12-17T18:30:00Z'); // 00:00 IST on the 18th
  await h({ fieldName: 'simulateNight', arguments: arg(1, 'van-new') });
  assert.deepEqual([slots.get('2026-12-17'), slots.get('2026-12-18')], [PUBLIC_RUNS_PER_DAY, 1]);
});

test('public API key: the slot is taken before running, so a failed run still uses it', async () => {
  const broken: Simulator = { version: 'broken-1', run: async () => { throw new Error('engine crashed'); } };
  const { h, slots } = setup(broken);
  await assert.rejects(h({ fieldName: 'simulateNight', arguments: { date: '2026-01-06', seed: 1, strategy: 'nr' } }), /engine crashed/);
  assert.equal(slots.get('2026-12-17'), 1);
});

test('replays ignore tonight\'s live bed counts: the engine sees held 0 and checkedIn 0 (they are not in the cache key)', async () => {
  const seen: Shelter[][] = [];
  const spy: Simulator = { version: 'spy-1', run: (i) => (seen.push(i.shelters), fakeEngine.run(i)) };
  const live = [shelter('NS113', { held: 7, checkedIn: 3 }), shelter('NS099', { held: 2 })];
  const { h } = setup(spy, live);
  await h({ fieldName: 'simulateNight', arguments: { date: '2026-01-06', seed: 1, strategy: 'nr' }, identity: DESK });
  await h({ fieldName: 'compareNights', arguments: { date: '2026-01-06', seeds: [2] }, identity: DESK });
  assert.equal(seen.length, 3);
  for (const shelters of seen) assert.ok(shelters.every((s) => s.held === 0 && s.checkedIn === 0));
  assert.equal(live[0].held, 7, 'the loaded rows themselves are not changed');
});

test('istDay: the cap resets at midnight IST, not UTC', () => {
  assert.equal(istDay(new Date('2026-12-17T18:29:59Z')), '2026-12-17');
  assert.equal(istDay(new Date('2026-12-17T18:30:00Z')), '2026-12-18');
  assert.equal(istDay(new Date('2026-12-17T00:00:00Z')), '2026-12-17');
});

test('callerOf: Cognito needs a sub; groups from the identity or the token claims', () => {
  assert.deepEqual(callerOf(undefined), { kind: 'public' });
  assert.deepEqual(callerOf(null), { kind: 'public' });
  assert.deepEqual(callerOf({ groups: ['desk'] }), { kind: 'public' });
  assert.deepEqual(callerOf({ sub: 'u', groups: null }), { kind: 'cognito', groups: [] });
  assert.deepEqual(callerOf({ sub: 'u', claims: { 'cognito:groups': ['desk'] } }), { kind: 'cognito', groups: ['desk'] });
});

test('summarise: no rounding', () => {
  const m = (x: number): Metrics => ({ highRiskInsideBy1am: x, highRiskReportedBy1am: 0, turnedAway: 0, avgWaitHighRiskMin: x / 3,
    wastedTrips: 0, stillOutside4am: 0, underCountsFixed: 0, wrongMerges: 0, escalations: 0 });
  const s = summarise([{ seed: 1, nr: m(1), base: m(0) }, { seed: 2, nr: m(2), base: m(0) }]);
  assert.equal(s.find((x) => x.metric === 'avgWaitHighRiskMin')!.nrMean, (1 / 3 + 2 / 3) / 2);
});

test('replays use only DUSIB shelters (NS codes): a test row never changes the cache key or reaches the engine', async () => {
  const real = realShelters as Shelter[]; // the real engine on the real shelters, so 'same replay' compares a real night
  const withTest = [...real, shelter('SF-1797593922026-S', { name: 'Ladder test shelter (synthetic)' }), shelter('TEST-1-DH')];
  const { h, store } = setup(coreSimulator, withTest);
  const r: any = await h({ fieldName: 'simulateNight', arguments: { date: '2026-01-06', seed: 1, strategy: 'nr' }, identity: DESK });
  assert.deepEqual([...store.keys()], [cacheKey(r.engine, shelterHash(real), '2026-01-06', 1, 'nr', [])], 'same key as with the real shelters alone');
  const again: any = await setup(coreSimulator, real).h({ fieldName: 'simulateNight', arguments: { date: '2026-01-06', seed: 1, strategy: 'nr' }, identity: DESK });
  assert.ok(r.timeline.events.length > 0, 'a real night, not an empty fake one');
  assert.deepEqual(again.timeline, r.timeline, 'same replay');
  for (const id of ['NS1', 'NS0113']) assert.ok(DUSIB_ID.test(id), id);
  for (const id of ['SF-1-S', 'TEST-1-DH', 'ns113', 'NS', 'NS113x', 'xNS113']) assert.ok(!DUSIB_ID.test(id), id);
});
