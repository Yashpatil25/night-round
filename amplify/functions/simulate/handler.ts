import { gunzipSync, gzipSync } from 'node:zlib';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, DynamoDBDocumentClient, PutCommand, ScanCommand, type BatchGetCommandOutput } from '@aws-sdk/lib-dynamodb';
import type { Metrics, Shelter } from '../../../shared/types';
import {
  cacheKey, checkEdits, checkNight, checkSeed, checkStrategy, FIXED_NIGHTS, replayNight, SEEDS, shelterHash, STRATEGIES,
  type Edit, type Simulator, type Strategy, type Timeline,
} from './contract';
import { stubSimulator } from './stub';

export type Cached = { engine: string; computedAt: string; metrics: Metrics; timeline?: Timeline };
export type Cache = {
  get(keys: string[], withTimeline: boolean): Promise<Map<string, Cached>>;
  put(key: string, value: Required<Cached>, expiresAt?: number): Promise<void>;
};
export type Deps = { cache: Cache; shelters(): Promise<Shelter[]>; engine: Simulator; now(): Date };

export type SimResult = Required<Cached> & { date: string; seed: number; strategy: Strategy; night: string; cached: boolean };
export type CompareRow = { seed: number; nr: Metrics; base: Metrics };
export type MetricSummary = { metric: keyof Metrics; nrMean: number; nrMin: number; nrMax: number; baseMean: number; baseMin: number; baseMax: number };
export type CompareResult = { date: string; engine: string; rows: CompareRow[]; summary: MetricSummary[] };

/**
 * Who is asking (§6.4 cost cap, no WAF). Public = the API key: it may only READ the precomputed
 * fixed set, so it can never start a Lambda run. Signed-in users (Cognito) may fill a fixed-set cache
 * miss; edits (fresh runs) need the desk group. Fails closed: no Cognito identity means public.
 */
export type Caller = { kind: 'public' } | { kind: 'cognito'; groups: string[] } | { kind: 'system' };
export type AppSyncIdentity = { sub?: string; groups?: string[] | null; claims?: Record<string, unknown> } | null;
export function callerOf(identity: AppSyncIdentity | undefined): Caller {
  if (!identity?.sub) return { kind: 'public' };
  const groups = identity.groups ?? (identity.claims?.['cognito:groups'] as string[] | undefined) ?? [];
  return { kind: 'cognito', groups: Array.isArray(groups) ? groups : [] };
}
export const NOT_PRECOMPUTED = 'NOT_PRECOMPUTED: this result is not in the cache yet; ask the team to run the precompute';

const EDITED_TTL_S = 24 * 3600; // results for interactive edits expire after a day; the fixed set never does
const MAX_TIMELINE_BYTES = 350_000; // gzip; DynamoDB items max out at 400 KB

export function makeHandler(deps: Deps) {
  async function run(date: string, seed: number, strategy: Strategy, edits: Edit[], shelters: Shelter[], key: string): Promise<Required<Cached>> {
    const out = deps.engine.run({ night: replayNight(date, seed), date, seed, strategy, shelters, edits });
    const value = { engine: deps.engine.version, computedAt: deps.now().toISOString(), metrics: out.metrics, timeline: out.timeline };
    const expiresAt = edits.length ? Math.floor(deps.now().getTime() / 1000) + EDITED_TTL_S : undefined;
    await deps.cache.put(key, value, expiresAt);
    return value;
  }

  async function simulateNight(args: Record<string, unknown>, caller: Caller): Promise<SimResult> {
    const date = checkNight(args.date), seed = checkSeed(args.seed), strategy = checkStrategy(args.strategy);
    const edits = checkEdits(args.edits);
    if (edits.length && !(caller.kind === 'cognito' && caller.groups.includes('desk')))
      throw new Error('UNAUTHORIZED: edits need a desk sign-in (the public replay serves precomputed results only)');
    const shelters = await deps.shelters();
    const key = cacheKey(deps.engine.version, shelterHash(shelters), date, seed, strategy, edits);
    const hit = (await deps.cache.get([key], true)).get(key);
    const value = hit?.timeline
      ? { engine: hit.engine, computedAt: hit.computedAt, metrics: hit.metrics, timeline: hit.timeline } // only these, never stored internals
      : caller.kind === 'public'
        ? fail(NOT_PRECOMPUTED)
        : await run(date, seed, strategy, edits, shelters, key);
    return { date, seed, strategy, night: replayNight(date, seed), cached: !!hit?.timeline, ...value };
  }

  async function compareNights(args: Record<string, unknown>, caller: Caller): Promise<CompareResult & { computed: number }> {
    const date = checkNight(args.date);
    const raw = args.seeds ?? [...SEEDS];
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > SEEDS.length) throw new Error(`seeds must list 1 to ${SEEDS.length} seeds`);
    const seeds = [...new Set(raw.map(checkSeed))].sort((a, b) => a - b);
    const shelters = await deps.shelters();
    const sh = shelterHash(shelters);
    const keyOf = (seed: number, s: Strategy) => cacheKey(deps.engine.version, sh, date, seed, s, []);
    const hits = await deps.cache.get(seeds.flatMap((seed) => STRATEGIES.map((s) => keyOf(seed, s))), false);
    let computed = 0;
    const metricsFor = async (seed: number, s: Strategy) => {
      const hit = hits.get(keyOf(seed, s));
      if (hit) return hit.metrics;
      if (caller.kind === 'public') fail(NOT_PRECOMPUTED);
      computed++;
      return (await run(date, seed, s, [], shelters, keyOf(seed, s))).metrics;
    };
    const rows: CompareRow[] = [];
    for (const seed of seeds) rows.push({ seed, nr: await metricsFor(seed, 'nr'), base: await metricsFor(seed, 'base') });
    return { date, engine: deps.engine.version, rows, summary: summarise(rows), computed };
  }

  return async (event: { fieldName?: string; arguments?: Record<string, unknown>; identity?: AppSyncIdentity; precompute?: boolean; date?: string }) => {
    // Direct `aws lambda invoke` only (IAM; AppSync never sends this): fill the cache for the fixed set.
    if (event.precompute) {
      const dates = event.date ? [checkNight(event.date)] : [...FIXED_NIGHTS];
      const out = [];
      for (const date of dates) out.push({ date, computed: (await compareNights({ date }, { kind: 'system' })).computed });
      return { engine: deps.engine.version, nights: out };
    }
    const caller = callerOf(event.identity);
    if (event.fieldName === 'simulateNight') return simulateNight(event.arguments ?? {}, caller);
    if (event.fieldName === 'compareNights') {
      const { computed: _, ...result } = await compareNights(event.arguments ?? {}, caller);
      return result;
    }
    throw new Error(`unknown field ${event.fieldName}`);
  };
}

function fail(message: string): never {
  throw new Error(message);
}

/** Mean and range per metric over the seeds (§9: report mean and range, never one lucky night; no rounding). */
export function summarise(rows: CompareRow[]): MetricSummary[] {
  if (!rows.length) return [];
  const stats = (xs: number[]) => ({ mean: xs.reduce((a, b) => a + b, 0) / xs.length, min: Math.min(...xs), max: Math.max(...xs) });
  return (Object.keys(rows[0].nr) as (keyof Metrics)[]).map((metric) => {
    const nr = stats(rows.map((r) => r.nr[metric])), base = stats(rows.map((r) => r.base[metric]));
    return { metric, nrMean: nr.mean, nrMin: nr.min, nrMax: nr.max, baseMean: base.mean, baseMin: base.min, baseMax: base.max };
  });
}

// ---- AWS wiring (DynamoDB); everything above is testable without it.
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });

const dynamoCache = (table: string): Cache => ({
  async get(keys, withTimeline) {
    const found = new Map<string, Cached>();
    for (let i = 0; i < keys.length; i += 100) {
      let req: Record<string, any> | undefined = {
        [table]: {
          Keys: keys.slice(i, i + 100).map((key) => ({ key })),
          // Skip the timeline when only metrics are needed. Every name aliased: 'key' and 'metrics' are DynamoDB reserved words.
          ...(withTimeline
            ? {}
            : { ProjectionExpression: '#k, #e, #c, #m', ExpressionAttributeNames: { '#k': 'key', '#e': 'engine', '#c': 'computedAt', '#m': 'metrics' } }),
        },
      };
      while (req && Object.keys(req).length) {
        const res: BatchGetCommandOutput = await db.send(new BatchGetCommand({ RequestItems: req }));
        for (const it of res.Responses?.[table] ?? [])
          found.set(it.key, { engine: it.engine, computedAt: it.computedAt, metrics: it.metrics,
            timeline: it.timeline ? JSON.parse(gunzipSync(it.timeline).toString('utf8')) : undefined });
        req = res.UnprocessedKeys;
      }
    }
    return found;
  },
  async put(key, { timeline, ...rest }, expiresAt) {
    const gz = gzipSync(JSON.stringify(timeline));
    if (gz.length > MAX_TIMELINE_BYTES) {
      console.warn(`not caching ${key}: timeline is ${gz.length} bytes gzipped`);
      return;
    }
    await db.send(new PutCommand({ TableName: table, Item: { key, ...rest, timeline: gz, expiresAt } }));
  },
});

async function loadShelters(table: string): Promise<Shelter[]> {
  const items: Record<string, any>[] = [];
  let start: Record<string, any> | undefined;
  do {
    const res = await db.send(new ScanCommand({ TableName: table, ExclusiveStartKey: start }));
    items.push(...(res.Items ?? []));
    start = res.LastEvaluatedKey;
  } while (start);
  return items.map((s) => ({
    id: s.id, name: s.name, lat: s.lat, lng: s.lng, capacity: s.capacity, type: s.type, typeSource: s.typeSource,
    lastNightOccupied: s.lastNightOccupied, occupancyDate: s.occupancyDate, held: s.held, checkedIn: s.checkedIn,
    coordSource: s.coordSource, version: s.version,
  }));
}

export const handler = makeHandler({
  cache: dynamoCache(process.env.SIMCACHE_TABLE!),
  shelters: () => loadShelters(process.env.SHELTER_TABLE!),
  engine: stubSimulator, // swap for @core's simulate() when it lands; the version change invalidates the cache
  now: () => new Date(),
});
