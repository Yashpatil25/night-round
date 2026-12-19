import { randomBytes } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { ListExecutionsCommand, SFNClient, StopExecutionCommand } from '@aws-sdk/client-sfn';
import { generateNight, type ScriptEvent, type TrueGroup } from '../../../core/src/generate';
import type { Report } from '../../../shared/types';
import { isDemo } from '../demo';
import { appsync, CHANGE } from '../lifecycle/handler';
import { ingest } from '../mutations/handler';
import { FIXED_NIGHTS } from '../simulate/contract';
import { clockMs, isReplayNight, NIGHT_MIN, nightStartOf, RUN_KEY, running, type ReplayRun } from './run';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const lambda = new LambdaClient({});
const sfn = new SFNClient({});
const T = { run: process.env.COUNTER_TABLE!, spot: process.env.SPOT_TABLE!, van: process.env.VAN_TABLE!, shelter: process.env.SHELTER_TABLE! };
type Item = Record<string, unknown>;
export type RunResult = Partial<ReplayRun> & { ok: boolean; code: string; stoppedAt?: string };

/** startReplay / stopReplay from a demo (judge) account: refused (a replay resets every shelter's counts, and a judge must not end the team's run). Judges use /replay. */
export const DEMO_NOT_ALLOWED = 'DEMO_NOT_ALLOWED';
// Real time between feeder ticks, as a loop in the running feeder (no extra invocations or transitions). At 1/120 the
// ladder's amber comes 2 s after an offer (reassignment 1 s later), so the crews must look at least every 0.5 s.
export const TICK_MS = 500;
export const ACCEPT_AFTER_MIN = 1; // replay minutes before a crew accepts an offer
// shortcut: fixed drive and handover times, no route.
export const ARRIVE_AFTER_MIN = 10; // replay minutes from accepting to the pickup (drive to the spot)
export const INSIDE_AFTER_MIN = 5; // replay minutes from the pickup to `inside` (drive to the shelter + handover)
const MIN_SCALE = 1 / 120, MAX_SCALE = 1;

/** startReplay while a real case is live: refused, because the start resets the vans and every shelter's counts that case uses. */
export const REAL_CASES_ACTIVE = 'REAL_CASES_ACTIVE';
/** A spot on a real (non-replay) night that a van or a held bed may still serve: open, offered, assigned, or picked (people on board). */
export const liveRealCase = (s: { night?: unknown; status?: unknown }) =>
  typeof s.night === 'string' && !isReplayNight(s.night) && ['open', 'offered', 'assigned', 'picked'].includes(s.status as string);

/** Input check for startReplay; the error code, or null. */
export function badStart(date: unknown, seed: unknown, timeScale: unknown): string | null {
  if (typeof date !== 'string' || !FIXED_NIGHTS.includes(date)) return 'BAD_NIGHT';
  if (!Number.isInteger(seed) || (seed as number) < 1 || (seed as number) > 20) return 'BAD_NIGHT';
  if (typeof timeScale !== 'number' || !(timeScale >= MIN_SCALE && timeScale <= MAX_SCALE)) return 'BAD_NIGHT';
  return null;
}

/** startReplay's humanVan: absent, or one of the night's vans. The error code, or null. */
export function badHumanVan(humanVan: unknown, vans: readonly string[]): string | null {
  return humanVan == null || (typeof humanVan === 'string' && vans.includes(humanVan)) ? null : 'BAD_VAN';
}

/** The human van gets no stand-in crew: its moves and its scripted silence are left to the person playing it. */
export const standIns = <T extends { id?: unknown }>(vans: readonly T[], humanVan?: string) => vans.filter((v) => v.id !== humanVan);
export const scriptFor = (script: readonly ScriptEvent[], humanVan?: string) => script.filter((e) => e.vanId !== humanVan);

/** A generated report as the replay night's report: unique ids per run, a status token, always synthetic. */
export function replayReport(r: Report, night: string): Report {
  return { ...r, id: `${night}:${r.id.split(':').pop()}`, night, statusToken: randomBytes(16).toString('base64url'), synthetic: true };
}

/** Is the van silent (the script's vanSilent … vanAvailable) at replay time `ms`? */
export function silentAt(script: readonly ScriptEvent[], vanId: string, ms: number): boolean {
  let silent = false;
  for (const e of [...script].sort((a, b) => a.t.localeCompare(b.t))) {
    if (e.vanId !== vanId || Date.parse(e.t) > ms) continue;
    silent = e.kind === 'vanSilent';
  }
  return silent;
}

export type CrewMove = { kind: 'accept' | 'inside' | 'refuse'; spotId: string; vanId: string } | { kind: 'pickup'; spotId: string; vanId: string; counts: number[] }
  | { kind: 'recover'; vanId: string };

/**
 * What the crew really finds, one count per group: the generator's truth (actualCount) for the people behind the
 * group's reports, each person found once (a person in two groups, a missed merge, is found in the first). So the
 * scripted "family of 3 is 2" plays. A group with no known person keeps its reported count.
 * shortcut: per spot only, so a person also reported at another spot (a missed merge across spots) is found twice.
 */
export function crewCounts(groups: { count: number; reportIds?: string[] }[], ownerOf: Map<string, TrueGroup>): number[] {
  const found = new Set<string>();
  const out = groups.map((g) => {
    const owners = (g.reportIds ?? []).map((id) => ownerOf.get(id.split(':').pop()!)).filter((p): p is TrueGroup => !!p);
    if (!owners.length) return g.count;
    let n = 0;
    for (const p of owners) if (!found.has(p.id)) { found.add(p.id); n += p.actualCount; }
    return n;
  });
  return out.some((n) => n > 0) ? out : groups.map((g) => g.count); // nobody at all can't happen within one spot; never send all-zero
}
/**
 * Does the crew meet a refusal? Everyone the generator put behind the spot's reports refuses (a whole-spot "no", which is
 * what recordOutcome records). shortcut: a spot where only some refuse is picked up whole; /core lets the others ride.
 */
export function crewRefuses(groups: { reportIds?: string[] }[], ownerOf: Map<string, TrueGroup>): boolean {
  const owners = groups.flatMap((g) => (g.reportIds ?? []).map((id) => ownerOf.get(id.split(':').pop()!))).filter((p): p is TrueGroup => !!p);
  return owners.length > 0 && owners.every((p) => p.refuses);
}
const reported = (spot: Item) => (spot.groups as { count: number }[]).map((g) => g.count);
/**
 * The crews of a Live replay: accept an offer after ACCEPT_AFTER_MIN; on arrival (ARRIVE_AFTER_MIN after accepting)
 * record the pickup with the counts they really find (`counts`: crewCounts in the feeder); report `inside`
 * INSIDE_AFTER_MIN after the pickup. Where the people refuse (`refuses`), the crew records `refused` on arrival instead,
 * once: at the re-check (the spot has `refusals`) they accept, as in /core. A silent van accepts no new offer (as in /core) but finishes the job it has, so the real escalation
 * ladder (amber, reassign, blocked) plays out on its next offer. 'recover': a van blocked while the script did NOT
 * silence it (a false escalation) gets "I'm available" from its stand-in crew; the feeder logs each one.
 */
/** A stand-in's recordPickup answer: NOT_ASSIGNED means someone else already handled the spot (a signed-in crew, the desk,
 * a reassignment), so the pickup is dropped quietly and never retried; any other refusal is worth a log line. */
export const pickupAnswer = (code: string | undefined): 'ok' | 'drop' | 'warn' => (code === 'OK' ? 'ok' : code === 'NOT_ASSIGNED' ? 'drop' : 'warn');
/** The moves left once dropped pickups are taken out (a stale scan can still show the spot as assigned to that van). */
export const skipDropped = (moves: CrewMove[], dropped: Set<string>) => moves.filter((m) => !(m.kind === 'pickup' && dropped.has(m.spotId)));

export function crewMoves(vans: Item[], spots: Map<string, Item>, ms: number, silent: (vanId: string) => boolean,
  counts: (spot: Item) => number[] = reported, refuses: (spot: Item) => boolean = () => false): CrewMove[] {
  const out: CrewMove[] = [];
  for (const v of vans) {
    const vanId = v.id as string;
    if (v.status === 'blocked') { if (!silent(vanId)) out.push({ kind: 'recover', vanId }); continue; }
    const spot = typeof v.spotId === 'string' ? spots.get(v.spotId) : undefined;
    if (!spot) continue;
    const since = (iso: unknown) => (typeof iso === 'string' ? (ms - Date.parse(iso)) / 60e3 : -Infinity);
    if (v.status === 'offered' && spot.status === 'offered' && spot.vanId === vanId && !silent(vanId) && since(spot.offeredAt) >= ACCEPT_AFTER_MIN) {
      out.push({ kind: 'accept', spotId: spot.id as string, vanId });
    } else if (v.status === 'toSpot' && spot.status === 'assigned' && spot.vanId === vanId && since(spot.acceptedAt) >= ARRIVE_AFTER_MIN) {
      out.push(refuses(spot) && !spot.refusals ? { kind: 'refuse', spotId: spot.id as string, vanId } : { kind: 'pickup', spotId: spot.id as string, vanId, counts: counts(spot) });
    } else if (v.status === 'toShelter' && spot.status === 'picked' && spot.vanId === vanId && since(spot.pickedAt) >= INSIDE_AFTER_MIN) {
      out.push({ kind: 'inside', spotId: spot.id as string, vanId });
    }
  }
  return out;
}

/**
 * Which recovered vans get a desk notice on this tick: once per block, not on every tick while "I'm available" keeps
 * failing. A van seen unblocked again is forgotten, so a later block gets its own notice. Updates `noticed`.
 */
export function newRecoveries(vans: Item[], recovering: string[], noticed: Set<string>): string[] {
  for (const v of vans) if (v.status !== 'blocked') noticed.delete(v.id as string);
  const fresh = recovering.filter((id) => !noticed.has(id));
  for (const id of fresh) noticed.add(id);
  return fresh;
}

/**
 * What the feeder does on this tick. 'exit': the run was replaced or stopReplay ended it (stopReplay stops the cases).
 * 'end': the hard stop, independent of stopReplay: at endsAt (04:00 on the replay clock) the run is over and the
 * feeder stops its cases. So a run always ends within 6 h × timeScale, and the self-invoke chain with it.
 */
export function feedStep(run: ReplayRun | undefined, night: string, realMs: number): 'exit' | 'end' | 'go' {
  if (!run || run.night !== night || run.stoppedAt) return 'exit';
  const end = Date.parse(run.nightStart) + NIGHT_MIN * 60e3;
  return !running(run, realMs) || clockMs(run, realMs) >= end ? 'end' : 'go';
}

const executionPrefix = (night: string) => night.replace(/[^A-Za-z0-9_-]/g, '_'); // case-start's execution names start with the spot id

const getRun = async () => (await db.send(new GetCommand({ TableName: T.run, Key: { key: RUN_KEY }, ConsistentRead: true }))).Item as ReplayRun | undefined;
async function scan(table: string, filter?: { expr: string; values: Item }): Promise<Item[]> {
  const out: Item[] = [];
  let ExclusiveStartKey: Item | undefined;
  do {
    const r = await db.send(new ScanCommand({ TableName: table, ConsistentRead: true, ExclusiveStartKey,
      ...(filter ? { FilterExpression: filter.expr, ExpressionAttributeValues: filter.values } : {}) }));
    out.push(...(r.Items ?? []));
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return out;
}

const FREE_VAN = `mutation F($vanId: ID!, $night: String!) { freeVan(vanId: $vanId, night: $night) { ${CHANGE} } }`;
/** Free the run's vans (idle, 0 on board, no spotId) through AppSync, so no phone or desk shows a dead job after a stop. */
async function freeVans(run: ReplayRun): Promise<void> {
  const gql = await appsync();
  await Promise.all(run.vans.map((vanId) => gql.graphql({ query: FREE_VAN, variables: { vanId, night: run.night } })
    // An answer isn't thrown, so log the ones worth a look (CONFLICT: a real case holds or blocked the van). ALREADY_DONE is the normal idle van.
    .then((r) => { const code = (r as { data?: { freeVan?: { code?: string } } }).data?.freeVan?.code; if (code !== 'OK' && code !== 'ALREADY_DONE') console.warn('freeVan', vanId, code); })
    .catch((x) => console.warn('freeVan', vanId, JSON.stringify(x).slice(0, 300)))));
}

/** Stop the run's open case executions (its spots' lifecycles). */
async function stopExecutions(night: string): Promise<number> {
  let stopped = 0, nextToken: string | undefined;
  do {
    const r = await sfn.send(new ListExecutionsCommand({ stateMachineArn: process.env.CASE_LIFECYCLE_ARN, statusFilter: 'RUNNING', nextToken }));
    for (const e of r.executions ?? []) {
      if (!e.name?.startsWith(executionPrefix(night))) continue;
      await sfn.send(new StopExecutionCommand({ executionArn: e.executionArn, cause: `Live replay ${night} ended` })).catch(() => {});
      stopped++;
    }
    nextToken = r.nextToken;
  } while (nextToken);
  return stopped;
}

export async function startReplay(a: { date?: unknown; seed?: unknown; timeScale?: unknown; humanVan?: unknown }): Promise<RunResult> {
  const timeScale = a.timeScale ?? 1 / 60;
  const bad = badStart(a.date, a.seed, timeScale);
  if (bad) return { ok: false, code: bad };
  const date = a.date as string, seed = a.seed as number;
  const gen = generateNight(seed, { date });
  const badVan = badHumanVan(a.humanVan, gen.vans.map((v) => v.id));
  if (badVan) return { ok: false, code: badVan };
  const humanVan = typeof a.humanVan === 'string' ? a.humanVan : undefined;
  // Checked before the night counter, so a refused start doesn't use up a night number. The conditional Put below is
  // still the real guard (two starts at the same moment: one gets ALREADY_RUNNING there, after taking a number).
  if (running(await getRun())) return { ok: false, code: 'ALREADY_RUNNING' };
  // shortcut: a full Spot scan (a few hundred rows), and a report landing between this check and the reset below is not
  // caught; a status index and a conditional reset if real use grows.
  if ((await scan(T.spot)).some(liveRealCase)) return { ok: false, code: REAL_CASES_ACTIVE };
  const n = (await db.send(new UpdateCommand({ TableName: T.run, Key: { key: 'replay#count' }, UpdateExpression: 'ADD n :one',
    ExpressionAttributeValues: { ':one': 1 }, ReturnValues: 'UPDATED_NEW' }))).Attributes!.n as number;
  const night = `replay-${date}-s${seed}-${n}`;
  const now = Date.now();
  const run: ReplayRun = { night, date, seed, timeScale: timeScale as number, reports: gen.reports.length, vans: gen.vans.map((v) => v.id),
    startedAt: new Date(now).toISOString(), nightStart: nightStartOf(date), endsAt: new Date(now + NIGHT_MIN * 60e3 * (timeScale as number)).toISOString(), sent: 0, scriptSent: 0, ...(humanVan ? { humanVan } : {}) };
  try { // one replay at a time
    await db.send(new PutCommand({ TableName: T.run, Item: { key: RUN_KEY, ...run },
      ConditionExpression: 'attribute_not_exists(#k) OR attribute_exists(stoppedAt) OR endsAt < :now',
      ExpressionAttributeNames: { '#k': 'key' }, ExpressionAttributeValues: { ':now': run.startedAt } }));
  } catch (e) {
    if ((e as Error).name === 'ConditionalCheckFailedException') return { ok: false, code: 'ALREADY_RUNNING' };
    throw e;
  }
  // The night starts clean: the replay's vans idle at their start points, every shelter's held and checked-in at 0.
  // DEMO DATA ONLY: this reset zeroes held/checkedIn on EVERY shelter row. It is for Live replays on demo data and must
  // never run against production shelter data with real cases (it would wipe their bed holds and check-ins). Team desk
  // accounts only (demo accounts get DEMO_NOT_ALLOWED in the handler).
  // shortcut: shelter counts are shared by every night; per-night counts would remove the reset.
  const t = run.startedAt;
  for (const v of gen.vans) {
    const old = (await db.send(new GetCommand({ TableName: T.van, Key: { id: v.id } }))).Item;
    await db.send(new PutCommand({ TableName: T.van, Item: { ...v, version: ((old?.version as number) ?? 0) + 1, createdAt: old?.createdAt ?? t, updatedAt: t, __typename: 'Van' } }));
  }
  for (const s of await scan(T.shelter)) {
    await db.send(new UpdateCommand({ TableName: T.shelter, Key: { id: s.id }, UpdateExpression: 'SET held = :z, checkedIn = :z, version = version + :one, updatedAt = :t',
      ExpressionAttributeValues: { ':z': 0, ':one': 1, ':t': t } }));
  }
  await lambda.send(new InvokeCommand({ FunctionName: process.env.AWS_LAMBDA_FUNCTION_NAME, InvocationType: 'Event', Payload: JSON.stringify({ feed: night }) }));
  return { ok: true, code: 'OK', ...run };
}

export async function stopReplay(): Promise<RunResult> {
  const run = await getRun();
  if (!running(run)) return { ok: false, code: 'NOT_RUNNING' };
  const stoppedAt = new Date().toISOString();
  await db.send(new UpdateCommand({ TableName: T.run, Key: { key: RUN_KEY }, UpdateExpression: 'SET stoppedAt = :t',
    ConditionExpression: 'night = :n', ExpressionAttributeValues: { ':t': stoppedAt, ':n': run.night } }));
  await stopExecutions(run.night);
  await freeVans(run); // after the cases stop, so no lifecycle step re-offers a freed van
  return { ok: true, code: 'OK', ...run, stoppedAt };
}

export async function getReplay(): Promise<RunResult | null> {
  const run = await getRun();
  return running(run) ? { ok: true, code: 'OK', ...run } : null;
}

const ACCEPT = `mutation A($spotId: ID!, $vanId: ID!) { acceptOffer(spotId: $spotId, vanId: $vanId) { ${CHANGE} } }`;
const INSIDE = `mutation O($spotId: ID!) { recordOutcome(spotId: $spotId, outcome: inside) { ${CHANGE} } }`;
const REFUSED = `mutation R($spotId: ID!) { recordOutcome(spotId: $spotId, outcome: refused) { ${CHANGE} } }`;
const PICKUP = `mutation P($spotId: ID!, $vanId: ID!, $counts: [Int!]!) { recordPickup(spotId: $spotId, vanId: $vanId, actualCounts: $counts) { ${CHANGE} } }`;
const VAN_AVAILABLE = `mutation V($vanId: ID!) { vanAvailable(vanId: $vanId) { ${CHANGE} } }`;
const DESK_NOTICE = `mutation N($night: String!, $text: String!) { deskNotice(night: $night, text: $text) { ${CHANGE} } }`;

/** The feeder: until the night ends or the run stops, send due reports, play the script and the crews. */
export async function feed(night: string): Promise<void> {
  const began = Date.now();
  let run = await getRun();
  if (!run || run.night !== night) return;
  const gen = generateNight(run.seed, { date: run.date }); // seeded: the same night every time, so nothing to store
  const reports = [...gen.reports].sort((a, b) => a.t.localeCompare(b.t));
  const script = scriptFor(gen.script, run.humanVan).sort((a, b) => a.t.localeCompare(b.t));
  const ownerOf = new Map(gen.truth.flatMap((p) => p.reportIds.map((id) => [id.split(':').pop()!, p] as const))); // report-N → the real person
  const gql = await appsync();
  let sent = run.sent ?? 0, scriptSent = run.scriptSent ?? 0;
  // shortcut: kept per invocation, so a van still blocked across the 14-min handover gets one more notice; fine for one demo night.
  const noticed = new Set<string>();
  const dropped = new Set<string>(); // spots whose pickup came back NOT_ASSIGNED: never sent again

  while (true) {
    const tickStart = Date.now();
    run = await getRun();
    const step = feedStep(run, night, Date.now());
    if (step === 'exit') return;
    if (step === 'end') { await stopExecutions(night); await freeVans(run!); return; }
    const ms = clockMs(run!, Date.now());

    const from = [sent, scriptSent];
    for (; sent < reports.length && Date.parse(reports[sent]!.t) <= ms; sent++) {
      const r = replayReport(reports[sent]!, night);
      if (!(await ingest(r, r.t))) console.warn('replay report not merged after retries', r.id);
    }
    for (; scriptSent < script.length && Date.parse(script[scriptSent]!.t) <= ms; scriptSent++) {
      const e = script[scriptSent]!;
      if (e.kind === 'vanAvailable') await gql.graphql({ query: VAN_AVAILABLE, variables: { vanId: e.vanId } }).catch((x) => console.warn('vanAvailable', JSON.stringify(x).slice(0, 300)));
    }
    if (sent !== from[0] || scriptSent !== from[1]) {
      await db.send(new UpdateCommand({ TableName: T.run, Key: { key: RUN_KEY }, UpdateExpression: 'SET sent = :s, scriptSent = :c',
        ConditionExpression: 'night = :n', ExpressionAttributeValues: { ':s': sent, ':c': scriptSent, ':n': night } }));
    }

    const [vans, spots] = await Promise.all([
      scan(T.van).then((vs) => vs.filter((v) => run!.vans.includes(v.id as string))),
      scan(T.spot, { expr: 'night = :n', values: { ':n': night } }),
    ]);
    const moves = skipDropped(crewMoves(standIns(vans, run!.humanVan), new Map(spots.map((s) => [s.id as string, s])), ms, (id) => silentAt(script, id, ms),
      (spot) => crewCounts(spot.groups as { count: number; reportIds?: string[] }[], ownerOf),
      (spot) => crewRefuses(spot.groups as { reportIds?: string[] }[], ownerOf)), dropped);
    const fresh = new Set(newRecoveries(vans, moves.filter((m) => m.kind === 'recover').map((m) => m.vanId), noticed));
    await Promise.all(moves.map(async (m) => {
      const fail = (x: unknown) => console.warn(m.kind, m.vanId, JSON.stringify(x).slice(0, 300));
      if (m.kind === 'recover') { // visible on the desk and in the logs (once per block): a working van was escalated (should not happen)
        if (fresh.has(m.vanId)) {
          console.warn('stand-in recovery', m.vanId);
          await gql.graphql({ query: DESK_NOTICE, variables: { night, text: `Stand-in recovery: ${m.vanId} was blocked though the script didn't silence it; its stand-in crew tapped "I'm available".` } }).catch(fail);
        }
        await gql.graphql({ query: VAN_AVAILABLE, variables: { vanId: m.vanId } }).catch(fail); // retried every tick until it works
      } else if (m.kind === 'pickup') {
        const r = (await gql.graphql({ query: PICKUP, variables: { spotId: m.spotId, vanId: m.vanId, counts: m.counts } }).catch(fail)) as
          { data?: { recordPickup?: { code?: string } } } | undefined;
        if (!r) return; // already logged by fail
        const answer = pickupAnswer(r.data?.recordPickup?.code);
        if (answer === 'drop') dropped.add(m.spotId);
        else if (answer === 'warn') fail(r.data?.recordPickup);
      } else {
        await gql.graphql(m.kind === 'accept' ? { query: ACCEPT, variables: { spotId: m.spotId, vanId: m.vanId } }
          : { query: m.kind === 'refuse' ? REFUSED : INSIDE, variables: { spotId: m.spotId } }).catch(fail);
      }
    }));

    if (Date.now() - began > 840e3) { // close to the 15-min limit: hand over to a fresh invocation
      await lambda.send(new InvokeCommand({ FunctionName: process.env.AWS_LAMBDA_FUNCTION_NAME, InvocationType: 'Event', Payload: JSON.stringify({ feed: night }) }));
      return;
    }
    await new Promise((r) => setTimeout(r, Math.max(0, TICK_MS - (Date.now() - tickStart))));
  }
}

type Event = { feed?: string; fieldName?: string; arguments?: Record<string, unknown>; identity?: unknown };
export const handler = async (e: Event): Promise<RunResult | null | void> => {
  if (e.feed) return feed(e.feed);
  switch (e.fieldName) {
    case 'startReplay': // team (non-demo) desk accounts only: it resets shelter counts (see startReplay)
      return isDemo(e.identity) ? { ok: false, code: DEMO_NOT_ALLOWED } : startReplay(e.arguments ?? {});
    case 'stopReplay': return isDemo(e.identity) ? { ok: false, code: DEMO_NOT_ALLOWED } : stopReplay(); // team desk accounts only
    case 'getReplay': return getReplay();
    default: throw new Error(`Unknown field ${e.fieldName}`);
  }
};
