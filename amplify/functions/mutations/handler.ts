import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { randomBytes } from 'node:crypto';
import { BatchGetCommand, DynamoDBDocumentClient, GetCommand, QueryCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SendTaskSuccessCommand, SFNClient } from '@aws-sdk/client-sfn';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { CalculateRouteCommand, LocationClient } from '@aws-sdk/client-location';
import { distanceM } from '../../../core/src/geo';
import { DETOUR_FACTOR, straightLineMinutes } from '../../../core/src/travel';
import { crewCount } from '../../../core/src/holds';
import { END_MIN, RECHECK_MIN } from '../../../core/src/simulate';
import { addReport, FIRST_STATUS_LINE, splitGroup as coreSplitGroup, type MergeResult } from '../../../core/src/merge';
import type { NightState } from '../../../core/src/state';
import type { Category, Report, Shelter, Spot } from '../../../shared/types';
import { isDemo } from '../demo';
import { appsync, CHANGE, humanWaits } from '../lifecycle/handler';
import { currentRun, isReplayNight, nowFor, running, type ReplayRun } from '../replay/run';
import { planHolds, planOutcome, type HoldGroup, type ShelterBeds } from './beds';

// Every write is a DynamoDB transaction with conditions, so concurrent callers can't break the rules:
// one acceptance wins (ALREADY_TAKEN for the rest); bed counts never pass the estimated free beds.
// Each mutation returns a Change (the rows it wrote), which the onChange subscription pushes to /desk and /van.

const sfn = new SFNClient({});
const geo = new LocationClient({});
const lambda = new LambdaClient({});
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const T = {
  spot: process.env.SPOT_TABLE!,
  van: process.env.VAN_TABLE!,
  shelter: process.env.SHELTER_TABLE!,
  event: process.env.EVENT_TABLE!,
  report: process.env.REPORT_TABLE!,
  counter: process.env.COUNTER_TABLE!, // the SimCache table: one counter item per IST day, removed by its TTL
};

type Item = Record<string, unknown>;
export type Change = { ok: boolean; code: string; spot?: Item; van?: Item; shelters?: Item[]; event?: Item };
/** submitReport's whole answer, public or desk: never the spot, its place, groups or risk. */
export type ReportReceipt = { ok: boolean; code: string; statusToken?: string; statusLine?: string };
export const receipt = (statusToken: string, statusLine: string): ReportReceipt => ({ ok: true, code: 'OK', statusToken, statusLine });
const fail = (code: string): Change => ({ ok: false, code });

type Outcome = 'inside' | 'refused' | 'hospital' | 'not_found';
type Group = HoldGroup & { category: string; elderly: boolean };
type TransactItems = NonNullable<ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems']>;

const S = { '#s': 'status' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The night a moment belongs to (IST; times before noon belong to the previous evening).
 * Only for events with no spot (vanAvailable); every spot event takes the spot's own night,
 * so a replayed or demo night never lands under the wall-clock date. */
export const nightOf = (iso: string) => new Date(Date.parse(iso) + (5.5 - 12) * 3600e3).toISOString().slice(0, 10);

/** The time to write for a night: the replay clock on the running replay's night, the wall clock otherwise. */
const clockNow = (night: string) => nowFor(db, T.counter, night);

/** An Event row. `synthetic`: the spot's own flag where there is a spot, else whether the night is a Live replay's. */
export function newEvent(night: string, t: string, kind: string, service: string, text: string, ids: { spotId?: string; vanId?: string; synthetic?: unknown }): Item {
  return { id: crypto.randomUUID(), night, t, kind, service, text, ...ids, synthetic: ids.synthetic === true || isReplayNight(night), createdAt: t, updatedAt: t, __typename: 'Event' };
}

/**
 * 'ok', or 'condition' if a condition failed (someone else won / changed the row).
 * Simultaneous transactions on the same row are rejected with TransactionConflict, which says
 * nothing about who wins: retry with jitter until DynamoDB gives a definite answer.
 */
async function transact(items: TransactItems): Promise<'ok' | 'condition'> {
  for (let attempt = 0; ; attempt++) {
    try {
      await db.send(new TransactWriteCommand({ TransactItems: items }));
      return 'ok';
    } catch (e) {
      const err = e as { name?: string; CancellationReasons?: { Code?: string }[] };
      if (err.name !== 'TransactionCanceledException') throw e;
      const codes = (err.CancellationReasons ?? []).map((r) => r.Code);
      if (codes.includes('ConditionalCheckFailed')) return 'condition';
      if (!codes.includes('TransactionConflict') || attempt >= 10) throw e;
      await sleep(10 + Math.random() * Math.min(400, 15 * 2 ** attempt));
    }
  }
}

const get = async (table: string, id: string) =>
  (await db.send(new GetCommand({ TableName: table, Key: { id }, ConsistentRead: true }))).Item;

async function getShelters(ids: string[]): Promise<Item[]> {
  if (!ids.length) return [];
  const r = await db.send(new BatchGetCommand({ RequestItems: { [T.shelter]: { Keys: ids.map((id) => ({ id })), ConsistentRead: true } } }));
  return r.Responses?.[T.shelter] ?? [];
}

/** The rows a successful mutation wrote, read back for the subscription. */
async function changed(event: Item, ids: { spotId?: string; vanId?: string; shelterIds?: string[] }): Promise<Change> {
  const [spot, van, shelters] = await Promise.all([
    ids.spotId ? get(T.spot, ids.spotId) : undefined,
    ids.vanId ? get(T.van, ids.vanId) : undefined,
    getShelters(ids.shelterIds ?? []),
  ]);
  return { ok: true, code: 'OK', spot, van, shelters, event };
}

/**
 * The groups a van takes: /core offers a van only for groups with all their beds held; the rest stay at the spot with
 * red_no_bed until a bed frees up (never sent to a shelter that can't take them).
 * shortcut: assumes counts don't change after the offer; recordPickup (crew count) must keep this rule when it lands.
 */
const rides = (g: Group) => g.heldBeds >= g.count;
const noBedLeft = (groups: Group[]) => groups.some((g) => !rides(g));

// shortcut: any signed-in `van` user may act for any van; map Cognito users to van ids before production.
export async function acceptOffer(spotId: string, vanId: string, byPhone: boolean): Promise<Change> {
  const spot = await get(T.spot, spotId);
  if (!spot) return fail('ALREADY_TAKEN'); // same answer the condition would give
  const t = await clockNow(spot.night as string);
  const event = newEvent(spot.night as string, t, 'accepted', 'DynamoDB conditional write',
    byPhone ? `Van ${vanId} accepted by phone (marked by the operator). Only one acceptance can win.`
            : `Van ${vanId} accepted. Only one acceptance can win.`,
    { spotId, vanId, synthetic: spot.synthetic });
  const r = await transact([
    {
      Update: {
        TableName: T.spot,
        Key: { id: spotId },
        ConditionExpression: '#s = :offered AND vanId = :van',
        UpdateExpression: 'SET #s = :assigned, alert = :alert, statusLine = :line, acceptedAt = :t, version = version + :one, updatedAt = :t',
        ExpressionAttributeNames: S,
        // Groups can't change while offered (holds change only on open spots), so the ones read above are current.
        ExpressionAttributeValues: { ':offered': 'offered', ':van': vanId, ':assigned': 'assigned', ':alert': noBedLeft(spot.groups as Group[]) ? 'red_no_bed' : 'none',
          ':line': `Van ${vanId} is on the way.`, ':one': 1, ':t': t },
      },
    },
    {
      Update: {
        TableName: T.van,
        Key: { id: vanId },
        ConditionExpression: 'spotId = :spot',
        UpdateExpression: 'SET #s = :toSpot, version = version + :one, updatedAt = :t',
        ExpressionAttributeNames: S,
        ExpressionAttributeValues: { ':spot': spotId, ':toSpot': 'toSpot', ':one': 1, ':t': t },
      },
    },
    { Put: { TableName: T.event, Item: event } },
  ]);
  if (r !== 'ok') return fail('ALREADY_TAKEN');
  // The token is read after the win, not before: Remind may have parked a new one in between, and none can be parked
  // once the spot is assigned (Remind needs `offered`), so this is the task that is waiting now.
  await resume((await get(T.spot, spotId))?.taskToken, 'accepted');
  return changed(event, { spotId, vanId });
}

/** Who pressed "I'm available", for the desk log: the van's crew, the operator at the desk, or a Live replay's stand-in crew. */
export function availableBy(id: Identity): string {
  const i = id as { groups?: unknown; claims?: Record<string, unknown> } | null | undefined;
  const g = (i?.groups ?? i?.claims?.['cognito:groups']) as unknown;
  const groups = Array.isArray(g) ? g : [];
  if (groups.includes('desk')) return 'the operator marked it available from the desk';
  if (groups.includes('van')) return 'crew tapped "I\'m available"';
  if (fromBackend(id)) return 'the Live replay\'s stand-in crew tapped "I\'m available"';
  return 'marked available';
}

/**
 * The write that frees a Live replay's van when the run stops or ends: idle, nobody on board, no job, so no phone or desk
 * shows a dead job. A van holding another night's spot (a real case) is left alone. Pure, for the test.
 */
/**
 * Whether a stopped run may free this van: its job is on the run's night, or its block came from the run's night
 * (reassign records blockedNight). A van blocked by a real case's escalation, or blocked before blockedNight existed,
 * stays blocked until its crew or the desk taps "I'm available". An idle van with no job is the run's to reset.
 */
export function runOwnsVan(van: { status?: unknown; spotId?: unknown; blockedNight?: unknown }, night: string): boolean {
  if (typeof van.spotId === 'string') return van.spotId.startsWith(`${night}:`);
  return van.status === 'blocked' ? van.blockedNight === night : true;
}

/** The write for freeVan, conditional on the version runOwnsVan was checked against. */
export function freeVanUpdate(vanId: string, version: number, t: string) {
  return {
    TableName: T.van,
    Key: { id: vanId },
    ConditionExpression: 'version = :v',
    UpdateExpression: 'SET #s = :idle, onboard = :zero, version = version + :one, updatedAt = :t REMOVE spotId, blockedNight',
    ExpressionAttributeNames: S,
    ExpressionAttributeValues: { ':v': version, ':idle': 'idle', ':zero': 0, ':one': 1, ':t': t },
  };
}

/** Backend only (replay Lambda): free one of a stopped run's vans, through AppSync so onChange pushes it to /van and /desk. */
export async function freeVan(vanId: string, night: string, attempts = 3): Promise<Change> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const van = await get(T.van, vanId);
    if (!van) return fail('NOT_FOUND');
    if (van.status === 'idle' && !van.onboard && van.spotId == null) return fail('ALREADY_DONE'); // nothing to free, nothing to push
    if (!runOwnsVan(van, night)) return fail('CONFLICT'); // a real case's job or escalation block: never the run's to end
    const t = await clockNow(night);
    const event = newEvent(night, t, 'van_freed', 'DynamoDB conditional write', `Van ${vanId} freed: the Live replay stopped, so its job ended with it.`, { vanId });
    const r = await transact([{ Update: freeVanUpdate(vanId, van.version as number, t) }, { Put: { TableName: T.event, Item: event } }]);
    if (r === 'ok') return changed(event, { vanId });
  }
  return fail('CONFLICT'); // the van kept changing: leave it as it is
}

export async function vanAvailable(vanId: string, by = 'crew tapped "I\'m available"'): Promise<Change> {
  // A van of the running Live replay reports on the replay's night and clock; any other on the wall-clock night.
  const run = await currentRun(db, T.counter);
  const night = running(run) && run.vans.includes(vanId) ? run.night : nightOf(new Date().toISOString());
  const t = await clockNow(night);
  const event = newEvent(night, t, 'van_available', 'DynamoDB conditional write', `Van ${vanId}: ${by}. It can get new jobs again.`, { vanId });
  const r = await transact([
    {
      Update: {
        TableName: T.van,
        Key: { id: vanId },
        ConditionExpression: '#s = :blocked',
        UpdateExpression: 'SET #s = :idle, version = version + :one, updatedAt = :t REMOVE blockedNight',
        ExpressionAttributeNames: S,
        ExpressionAttributeValues: { ':blocked': 'blocked', ':idle': 'idle', ':one': 1, ':t': t },
      },
    },
    { Put: { TableName: T.event, Item: event } },
  ]);
  return r === 'ok' ? changed(event, { vanId }) : fail('NOT_BLOCKED');
}

const OUTCOME_STATUS: Record<Outcome, string> = { inside: 'inside', refused: 'declined', hospital: 'empty', not_found: 'empty' };

function statusLine(outcome: Outcome, groups: Group[]): string {
  if (outcome === 'refused') return 'Chose to stay; blanket given.';
  if (outcome === 'hospital') return 'Taken to hospital.';
  if (outcome === 'not_found') return "The van couldn't find them. The desk has been told.";
  const people = groups.reduce((n, g) => n + g.count, 0);
  const only = groups[0];
  if (people === 1 && only?.category === 'woman') return "She's inside.";
  if (people === 1 && only?.category === 'man') return "He's inside.";
  return "They're inside.";
}

/**
 * The spot's update for an outcome. Only the groups the van took are closed. If others at the spot are still waiting for
 * a bed (a partial offer), the spot opens again for them (red_no_bed, no van) instead of closing: a case is never dropped.
 * Pure, for the unit test.
 */
// ---- Refusals (§4.5): blanket now, one re-check, a second refusal is final.

/** Minutes since 22:00 on the night's clock (IST): 00:30 is 150, 04:00 is 360; an evening time before 22:00 is negative. */
export function nightMinute(t: string): number {
  const d = new Date(Date.parse(t) + 5.5 * 3600e3);
  const h = d.getUTCHours();
  return (h >= 12 ? h - 22 : h + 2) * 60 + d.getUTCMinutes();
}

/**
 * #45's rule, the simulator's own (core/src/simulate.ts, its constants): a first refusal is re-checked at 02:00, or
 * 60 min later if it's already past 02:00, unless that is after the rescue teams' 04:00 shift end. The re-check's night
 * minute, or null when the refusal is final (a second refusal, or no re-check before 04:00).
 */
export function recheckMinute(nowMin: number, refusalsBefore: number): number | null {
  if (refusalsBefore > 0) return null;
  const m = nowMin >= RECHECK_MIN ? nowMin + 60 : RECHECK_MIN;
  return m <= END_MIN ? m : null;
}

export type Refusal = { count: number; line: string; recheckAt?: string; waitS?: number };
/** What a refusal at night time `t` writes: the count, the reporter's line, and for a re-check its time and the real wait. */
export function refusalPlan(t: string, refusalsBefore: number, timeScale: number): Refusal {
  const now = nightMinute(t);
  const m = recheckMinute(now, refusalsBefore);
  const blanket = 'Chose to stay; blanket given.';
  if (m === null) return { count: refusalsBefore + 1, line: refusalsBefore ? blanket : `${blanket} No re-check tonight: the rescue teams' shift ends at 04:00.` };
  const at = new Date(Date.parse(t) + (m - now) * 60e3);
  const hhmm = new Date(at.getTime() + 5.5 * 3600e3).toISOString().slice(11, 16);
  return { count: 1, line: `${blanket} A van checks again at ${hhmm}.`, recheckAt: at.toISOString(), waitS: Math.max(1, Math.round((m - now) * 60 * timeScale)) };
}

export function spotOutcomeUpdate(version: number, groups: Group[], outcome: Outcome, t: string, refusal?: Refusal) {
  const left = groups.filter((g) => !rides(g));
  const reopen = left.length > 0 && left.length < groups.length;
  const closed = reopen ? groups.filter(rides) : groups; // no group with beds: an old or odd row, close it all as before
  const line = (!reopen && refusal?.line) || statusLine(outcome, closed);
  // A whole-spot refusal counts toward the final one; recheckAt is set only while a re-check is due (getStatus: not done).
  const ref = !reopen && refusal ? { set: `, refusals = :ref${refusal.recheckAt ? ', recheckAt = :at' : ''}`, remove: refusal.recheckAt ? '' : ' REMOVE recheckAt',
    values: { ':ref': refusal.count, ...(refusal.recheckAt ? { ':at': refusal.recheckAt } : {}) } } : { set: '', remove: '', values: {} };
  const update = reopen
    ? { UpdateExpression: 'SET #s = :open, alert = :nobed, statusLine = :line, groups = :groups, version = version + :one, updatedAt = :t REMOVE vanId, offeredAt, taskToken',
        ExpressionAttributeValues: { ':open': 'open', ':nobed': 'red_no_bed', ':line': `${line} Still finding a bed for the others here.`, ':groups': left } }
    : { UpdateExpression: `SET #s = :status, alert = :none, statusLine = :line, groups = :groups, version = version + :one, updatedAt = :t${ref.set}${ref.remove}`,
        ExpressionAttributeValues: { ':status': OUTCOME_STATUS[outcome], ':none': 'none', ':line': line, ':groups': groups.map((g) => ({ ...g, heldBeds: 0 })), ...ref.values } };
  return { closed, left: reopen ? left : [], line, update: { ConditionExpression: 'version = :v', UpdateExpression: update.UpdateExpression,
    ExpressionAttributeNames: S, ExpressionAttributeValues: { ':v': version, ...update.ExpressionAttributeValues, ':one': 1, ':t': t } } };
}

/** Nobody rides: every group was found empty or has no bed (e.g. the crew found more people than any shelter has room for). */
export const nobodyOnBoard = (groups: Group[]) => !groups.some((g) => g.count > 0 && rides(g));

/** Optimistic locking on every row's `version`; if any row changed since we read it, re-read and re-check. */
export async function recordOutcome(spotId: string, outcome: Outcome, attempts = 5): Promise<Change> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const spot = await get(T.spot, spotId);
    if (!spot) return fail('NOT_FOUND');
    if (spot.status !== 'assigned' && spot.status !== 'picked') return fail('ALREADY_DONE');
    // "inside" with nobody on board would close the spot and check in no one: the people still at the spot would be dropped.
    if (outcome === 'inside' && nobodyOnBoard(spot.groups as Group[])) return fail('NOBODY_ON_BOARD');

    const t = await clockNow(spot.night as string);
    const refusal = outcome === 'refused' ? refusalPlan(t, (spot.refusals as number | undefined) ?? 0,
      isReplayNight(spot.night as string) ? (await currentRun(db, T.counter))?.timeScale ?? 1 : 1) : undefined;
    const o = spotOutcomeUpdate(spot.version as number, spot.groups as Group[], outcome, t, refusal);
    const ids = [...new Set(o.closed.map((g) => g.holdShelterId).filter((x): x is string => !!x))];
    const rows = await getShelters(ids);
    const shelters = new Map(rows.map((r) => [r.id as string, r as ShelterBeds & { version: number }]));

    const plan = planOutcome(o.closed, shelters, outcome === 'inside');
    if (plan === 'NO_BED') return fail('NO_BED');

    const vanId = spot.vanId as string | undefined;
    const waiting = o.left.reduce((n, g) => n + g.count, 0);
    const event = newEvent(spot.night as string, t, `outcome_${outcome}`, 'DynamoDB conditional write',
      `${spot.place}: ${o.line} Bed counts updated with a conditional write.${waiting ? ` ${waiting} more here still need a bed: the case is open again (red_no_bed).` : ''}`, { spotId, vanId, synthetic: spot.synthetic });
    const r = await transact([
      { Update: { TableName: T.spot, Key: { id: spotId }, ...o.update } },
      ...plan.map((s) => ({
        Update: {
          TableName: T.shelter,
          Key: { id: s.id },
          ConditionExpression: 'version = :v',
          UpdateExpression: 'SET held = :held, checkedIn = :in, version = version + :one, updatedAt = :t',
          ExpressionAttributeValues: { ':v': shelters.get(s.id)!.version, ':held': s.held, ':in': s.checkedIn, ':one': 1, ':t': t },
        },
      })),
      ...(vanId
        ? [{
            Update: {
              TableName: T.van,
              Key: { id: vanId },
              ConditionExpression: 'spotId = :spot',
              UpdateExpression: 'SET #s = :idle, onboard = :zero, version = version + :one, updatedAt = :t REMOVE spotId',
              ExpressionAttributeNames: S,
              ExpressionAttributeValues: { ':spot': spotId, ':idle': 'idle', ':zero': 0, ':one': 1, ':t': t },
            },
          }]
        : []),
      { Put: { TableName: T.event, Item: event } },
    ]);
    if (r === 'ok') {
      // REOPENED: the lifecycle queues the rest again. RECHECK: it waits waitS real seconds, then runs the re-check step.
      if (!waiting && refusal?.recheckAt) await resume(spot.taskToken, 'RECHECK', { waitS: refusal.waitS });
      else await resume(spot.taskToken, waiting ? 'REOPENED' : outcome);
      return changed(event, { spotId, vanId, shelterIds: plan.map((s) => s.id) });
    }
  }
  return fail('CONFLICT');
}

// ---- The crew's count (recordPickup) and the operator's "These are different people" (splitGroup).

export const MAX_COUNT = 20;
/** BAD_COUNTS unless there is one whole number 0–MAX_COUNT per group, in spot.groups order, and at least one person:
 * nobody there is the not_found outcome (recordOutcome), not a pickup. */
export const badCounts = (counts: unknown, groups: unknown[]) =>
  !Array.isArray(counts) || counts.length !== groups.length || counts.some((n) => !Number.isInteger(n) || n < 0 || n > MAX_COUNT)
  || !counts.some((n) => n > 0);

/**
 * The pickup, pure (/core crewCount on this spot and every shelter): fewer people release beds, more people get extra
 * beds or move to the nearest fitting shelter with room, else they stay at the spot (red_no_bed). A group rides only
 * with all its beds held. `held` is the new held count per shelter whose count changes ('NO_BED' if a shelter ran out).
 */
export function pickupPlan(spot: Item, shelters: Item[], counts: number[]) {
  const before = spot.groups as Group[];
  const state = { night: spot.night as string, reports: [], spots: [spot as unknown as Spot], shelters: shelters as unknown as Shelter[], vans: [] };
  const r = crewCount(state, spot.id as string, counts);
  const after = r.state.spots[0]!;
  const groups = after.groups as unknown as Group[];
  const held = planHolds(before, groups, new Map(shelters.map((s) => [s.id as string, s as unknown as ShelterBeds])));
  const riding = groups.filter(rides).reduce((n, g) => n + g.count, 0);
  const stay = groups.filter((g) => !rides(g)).reduce((n, g) => n + g.count, 0);
  const found = before.flatMap((g, i) => (counts[i] !== g.count ? [`${counts[i]}, not ${g.count}`] : []));
  const text = [`${spot.place}: picked up ${riding} ${riding === 1 ? 'person' : 'people'}.`,
    found.length ? `Crew found ${found.join('; ')}.` : '',
    r.released ? `${r.released} bed${r.released === 1 ? '' : 's'} released.` : '',
    r.extraBooked ? `${r.extraBooked} more bed${r.extraBooked === 1 ? '' : 's'} booked.` : '',
    stay ? `${stay} without a bed stay at the spot (red_no_bed): the operator decides.` : ''].filter(Boolean).join(' ');
  return { groups, alert: after.alert as string, held, riding, text };
}

/**
 * The spot, van and event writes for a pickup, pure. Someone rides: the spot is picked and the van drives to the shelter.
 * Nobody rides (no group got all its beds): the case reopens instead. The spot goes back to open with red_no_bed and only
 * the groups with people (the lifecycle queues it again, so the dispatcher offers it when a bed frees up), the van is free
 * for new offers, and the desk gets a notice to call round by hand.
 */
export function pickupWrites(spot: Item, vanId: string, p: Pick<ReturnType<typeof pickupPlan>, 'groups' | 'alert' | 'riding' | 'text'>, t: string) {
  const night = spot.night as string;
  const spotId = spot.id as string;
  const reopen = p.riding === 0;
  const pickup = newEvent(night, t, 'pickup', 'DynamoDB conditional write', p.text, { spotId, vanId, synthetic: spot.synthetic });
  const notice = reopen ? newEvent(night, t, 'notice', 'DynamoDB conditional write', `No bed for group at ${spot.place} — needs a manual call`, { spotId, vanId, synthetic: spot.synthetic }) : undefined;
  const was = { ':v': spot.version, ':assigned': 'assigned', ':van': vanId, ':one': 1, ':t': t };
  const spotUpdate = { TableName: T.spot, Key: { id: spotId }, ConditionExpression: 'version = :v AND #s = :assigned AND vanId = :van', ExpressionAttributeNames: S,
    ...(reopen
      ? { UpdateExpression: 'SET #s = :open, groups = :groups, alert = :nobed, statusLine = :line, version = version + :one, updatedAt = :t REMOVE vanId, offeredAt, taskToken',
          ExpressionAttributeValues: { ...was, ':open': 'open', ':groups': p.groups.filter((g) => g.count > 0), ':nobed': 'red_no_bed', ':line': FIRST_STATUS_LINE } }
      : { UpdateExpression: 'SET #s = :picked, groups = :groups, alert = :alert, statusLine = :line, pickedAt = :t, version = version + :one, updatedAt = :t',
          ExpressionAttributeValues: { ...was, ':picked': 'picked', ':groups': p.groups, ':alert': p.alert, ':line': 'Picked up.' } }) };
  const vanUpdate = { TableName: T.van, Key: { id: vanId }, ConditionExpression: 'spotId = :spot', ExpressionAttributeNames: S,
    ...(reopen
      ? { UpdateExpression: 'SET #s = :idle, onboard = :zero, version = version + :one, updatedAt = :t REMOVE spotId',
          ExpressionAttributeValues: { ':spot': spotId, ':idle': 'idle', ':zero': 0, ':one': 1, ':t': t } }
      : { UpdateExpression: 'SET #s = :toShelter, onboard = :n, version = version + :one, updatedAt = :t',
          ExpressionAttributeValues: { ':spot': spotId, ':toShelter': 'toShelter', ':n': p.riding, ':one': 1, ':t': t } }) };
  // shortcut: a Change carries one event, so a reopen returns the notice (the operator must act) and the pickup row reaches
  // the desk on its next listEvents; push both if the desk needs the counts live.
  return { reopen, spotUpdate, vanUpdate, events: notice ? [pickup, notice] : [pickup], shown: notice ?? pickup };
}

// shortcut: any signed-in `van` user may act for any van (as acceptOffer); map Cognito users to van ids before production.
export async function recordPickup(spotId: string, vanId: string, counts: unknown, attempts = 5): Promise<Change> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const spot = await get(T.spot, spotId);
    if (!spot) return fail('NOT_FOUND');
    if (spot.status !== 'assigned' || spot.vanId !== vanId) return fail('NOT_ASSIGNED');
    if (badCounts(counts, spot.groups as Group[])) return fail('BAD_COUNTS');
    // shortcut: reads every shelter (15 in the district), as the dispatcher does; needed for "nearest fitting shelter with room".
    const shelters = await allShelters();
    const p = pickupPlan(spot, shelters, counts as number[]);
    if (p.held === 'NO_BED') return fail('NO_BED');
    const versions = new Map(shelters.map((s) => [s.id as string, s.version as number]));
    const t = await clockNow(spot.night as string);
    const w = pickupWrites(spot, vanId, p, t);
    const r = await transact([
      { Update: w.spotUpdate },
      ...p.held.map((s) => ({ Update: { TableName: T.shelter, Key: { id: s.id }, ConditionExpression: 'version = :v',
        UpdateExpression: 'SET held = :held, version = version + :one, updatedAt = :t',
        ExpressionAttributeValues: { ':v': versions.get(s.id)!, ':held': s.held, ':one': 1, ':t': t } } })),
      { Update: w.vanUpdate },
      ...w.events.map((Item) => ({ Put: { TableName: T.event, Item } })),
    ]);
    if (r === 'ok') {
      if (w.reopen) await resume(spot.taskToken, 'REOPENED'); // the lifecycle queues the case again (else it waits for recordOutcome)
      return changed(w.shown, { spotId, vanId, shelterIds: p.held.map((s) => s.id) });
    }
  }
  return fail('CONFLICT');
}

/** The split, pure: the new groups, or the contract's code. Only open spots (a van must never carry the wrong people). */
export function splitPlan(spot: Item, reports: Item[], groupIndex?: number | null): Group[] | string {
  if (spot.status !== 'open') return 'NOT_OPEN';
  const groups = spot.groups as (Group & { reportIds?: string[] })[];
  if (groupIndex != null && (!Number.isInteger(groupIndex) || !groups[groupIndex])) return 'BAD_GROUP';
  const targets = groupIndex == null ? groups : [groups[groupIndex]!];
  if (!targets.some((g) => (g.reportIds ?? []).length > 1)) return 'NOTHING_TO_SPLIT';
  const state = { night: spot.night as string, reports: reports as unknown as Report[], spots: [spot as unknown as Spot], shelters: [], vans: [] };
  return coreSplitGroup(state, spot.id as string, groupIndex ?? undefined).spots[0]!.groups as unknown as Group[];
}

/** "These are different people" (desk). The first new group keeps the hold; the dispatcher then finds beds for the rest. */
export async function splitGroup(spotId: string, groupIndex?: number | null): Promise<Change> {
  const spot = await get(T.spot, spotId);
  if (!spot) return fail('NOT_FOUND');
  const ids = [...new Set((spot.groups as { reportIds?: string[] }[]).flatMap((g) => g.reportIds ?? []))];
  const reports = ids.length ? (await db.send(new BatchGetCommand({ RequestItems: { [T.report]: { Keys: ids.map((id) => ({ id })), ConsistentRead: true } } }))).Responses?.[T.report] ?? [] : [];
  const groups = splitPlan(spot, reports, groupIndex);
  if (typeof groups === 'string') return fail(groups);
  const t = await clockNow(spot.night as string);
  const event = newEvent(spot.night as string, t, 'split', 'DynamoDB conditional write',
    `${spot.place}: the operator marked these as different people, so ${groups.length} groups now. The dispatcher finds beds for the new ones.`, { spotId, synthetic: spot.synthetic });
  const r = await transact([
    { Update: { TableName: T.spot, Key: { id: spotId }, ConditionExpression: 'version = :v AND #s = :open',
      UpdateExpression: 'SET groups = :groups, version = version + :one, updatedAt = :t', ExpressionAttributeNames: S,
      ExpressionAttributeValues: { ':v': spot.version, ':open': 'open', ':groups': groups, ':one': 1, ':t': t } } },
    { Put: { TableName: T.event, Item: event } },
  ]);
  if (r !== 'ok') return fail('CONFLICT');
  // The spot stays open, so the stream filter (a spot *becomes* open) doesn't fire: run the dispatcher directly.
  await lambda.send(new InvokeCommand({ FunctionName: process.env.DISPATCH_FUNCTION, InvocationType: 'Event', Payload: '{}' }))
    .catch((e) => console.warn('dispatcher not started after split', spotId, (e as Error).name)); // the next trigger dispatches anyway
  return changed(event, { spotId });
}

// ---- Case lifecycle steps, called only by the Step Functions task Lambda (IAM), so every step reaches onChange.

/**
 * What an offer tells the waiting case. An offer to the running Live replay's human van carries that van's own waits
 * (OFFERED_HUMAN, at least 20 real seconds each); every other offer is plain OFFERED, exactly as before.
 */
export function offerResult(vanId: string, night: string, riskTotal: number, run: ReplayRun | undefined): { result: string; wait?: { offer: number; remind: number } } {
  return running(run) && run.humanVan === vanId && run.night === night ? { result: 'OFFERED_HUMAN', wait: humanWaits(riskTotal, run.timeScale) } : { result: 'OFFERED' };
}

/** Resume a waiting Step Functions task. A token that already timed out or finished is fine: the execution has moved on. */
/** The answer for an offer to vanId, whichever path resumes the case (dispatchSpot, or a step that finds the case already
 * offered). Only replay nights can have a human van; live nights skip the run read. */
async function offerFor(vanId: unknown, night: string, riskTotal: number) {
  return typeof vanId === 'string' ? offerResult(vanId, night, riskTotal, isReplayNight(night) ? await currentRun(db, T.counter) : undefined) : { result: 'OFFERED' };
}

async function resume(token: unknown, result: string, extra: Record<string, unknown> = {}) {
  if (typeof token !== 'string') return;
  try {
    await sfn.send(new SendTaskSuccessCommand({ taskToken: token, output: JSON.stringify({ result, ...extra }) }));
  } catch (e) {
    console.warn('resume skipped:', (e as Error).name); // the write already happened; the execution self-corrects on its next timeout
  }
}

const SF = 'Step Functions: escalation';

/** Where a case stands once it has left the queue: the waiting task resumes with this at once. */
const movedOn = (spot?: Item) =>
  spot?.status === 'offered' ? 'OFFERED' : spot?.status === 'assigned' || spot?.status === 'picked' ? 'ACCEPTED' : 'NOT_OPEN';

/**
 * Queue (and red): the case waits for the dispatcher, which runs when a spot opens or a van becomes free and
 * resumes this token with OFFERED. Nothing polls. If the case already moved on, answer at once.
 * Red only adds the alert and its event; the token wait is the same.
 */
async function park(spotId: string, token: string | undefined, wantRed: boolean): Promise<Change> {
  const spot = await get(T.spot, spotId);
  if (spot?.status !== 'open') return fail(movedOn(spot));
  const red = wantRed && spot.alert !== 'red_no_bed'; // no bed is the real reason: keep that alert, the wait is the same
  const t = await clockNow(spot.night as string);
  const event = red ? newEvent(spot.night as string, t, 'red_no_van', SF,
    `${spot.place}: no van can come yet. Call the crew, borrow a van from another zone, or call 112 if the person is injured or not responding. The dispatcher offers the case as soon as a van is free.`, { spotId, synthetic: spot.synthetic }) : undefined;
  const r = await transact([
    { Update: { TableName: T.spot, Key: { id: spotId }, ConditionExpression: '#s = :open',
      UpdateExpression: `SET taskToken = :tok${red ? ', alert = :red, updatedAt = :t' : ''}`, ExpressionAttributeNames: S,
      ExpressionAttributeValues: { ':open': 'open', ':tok': token ?? null, ...(red ? { ':red': 'red_no_van', ':t': t } : {}) } } },
    ...(event ? [{ Put: { TableName: T.event, Item: event } }] : []),
  ]);
  if (r !== 'ok') return fail(movedOn(await get(T.spot, spotId)));
  return event ? changed(event, { spotId }) : { ok: true, code: 'OK' };
}

/** The offer is out: park the token until the crew accepts (acceptOffer resumes it) or the offer times out (amber). */
async function awaitAccept(spotId: string, token?: string): Promise<Change> {
  try {
    await db.send(new UpdateCommand({ TableName: T.spot, Key: { id: spotId }, ConditionExpression: '#s = :offered',
      UpdateExpression: 'SET taskToken = :tok', ExpressionAttributeNames: S, ExpressionAttributeValues: { ':offered': 'offered', ':tok': token ?? null } }));
    return { ok: true, code: 'OK' };
  } catch (e) {
    if ((e as Error).name !== 'ConditionalCheckFailedException') throw e;
    return fail(movedOn(await get(T.spot, spotId)));
  }
}

/** Amber: a louder alert, the case stays with the same van. Alerts are derived state, so no version bump. */
async function remind(spotId: string, token?: string): Promise<Change> {
  const spot = await get(T.spot, spotId);
  const vanId = spot?.vanId as string | undefined;
  if (!spot || spot.status !== 'offered' || !vanId) return fail('NOT_OFFERED');
  const t = await clockNow(spot.night as string);
  const event = newEvent(spot.night as string, t, 'amber', SF,
    `Van ${vanId} hasn't accepted yet: louder alert sent. The case is amber on the desk.`, { spotId, vanId, synthetic: spot.synthetic });
  const r = await transact([
    { Update: { TableName: T.spot, Key: { id: spotId }, ConditionExpression: '#s = :offered AND vanId = :van',
      UpdateExpression: 'SET alert = :amber, taskToken = :tok, updatedAt = :t', ExpressionAttributeNames: S,
      ExpressionAttributeValues: { ':offered': 'offered', ':van': vanId, ':amber': 'amber', ':tok': token ?? null, ':t': t } } },
    { Put: { TableName: T.event, Item: event } },
  ]);
  return r === 'ok' ? changed(event, { spotId, vanId }) : fail('NOT_OFFERED');
}

/** The silent van is blocked; the case goes back to open, keeping its queue place (createdAt) and its held beds (groups untouched). */
async function reassign(spotId: string): Promise<Change> {
  const spot = await get(T.spot, spotId);
  const vanId = spot?.vanId as string | undefined;
  if (!spot || spot.status !== 'offered' || !vanId) return fail('NOT_OFFERED');
  const t = await clockNow(spot.night as string);
  const event = newEvent(spot.night as string, t, 'reassigned', SF,
    `Van ${vanId} didn't answer: reassigning. The case keeps its place and its held bed. Van ${vanId} gets no new jobs until its crew taps "I'm available".`,
    { spotId, vanId, synthetic: spot.synthetic });
  const r = await transact([
    { Update: { TableName: T.spot, Key: { id: spotId }, ConditionExpression: '#s = :offered AND vanId = :van',
      UpdateExpression: 'SET #s = :open, alert = :none, reofferCount = reofferCount + :one, version = version + :one, updatedAt = :t REMOVE vanId, offeredAt, taskToken',
      ExpressionAttributeNames: S,
      ExpressionAttributeValues: { ':offered': 'offered', ':van': vanId, ':open': 'open', ':none': 'none', ':one': 1, ':t': t } } },
    { Update: { TableName: T.van, Key: { id: vanId }, ConditionExpression: 'spotId = :spot',
      // blockedNight: which night's escalation blocked it, so stopping a Live replay never frees a van a real case blocked.
      UpdateExpression: 'SET #s = :blocked, blockedNight = :night, version = version + :one, updatedAt = :t REMOVE spotId', ExpressionAttributeNames: S,
      ExpressionAttributeValues: { ':spot': spotId, ':blocked': 'blocked', ':night': spot.night, ':one': 1, ':t': t } } },
    { Put: { TableName: T.event, Item: event } },
  ]);
  return r === 'ok' ? changed(event, { spotId, vanId }) : fail('NOT_OFFERED');
}

/**
 * The re-check (§4.5): the declined spot opens again with no van and no held bed, so the dispatcher holds a bed and
 * offers it like a new case. NOT_OPEN if it is no longer waiting for one (the lifecycle then ends).
 */
async function recheck(spotId: string): Promise<Change> {
  const spot = await get(T.spot, spotId);
  if (!spot || spot.status !== 'declined' || !spot.recheckAt) return fail('NOT_OPEN');
  const t = await clockNow(spot.night as string);
  const event = newEvent(spot.night as string, t, 'recheck', SF, `Re-check at ${spot.place}: a van goes back to ask again. A second refusal is final for the night.`,
    { spotId, synthetic: spot.synthetic });
  const groups = (spot.groups as Group[]).map((g) => ({ ...g, heldBeds: 0, holdShelterId: undefined })); // undefined is dropped on write
  const r = await transact([
    { Update: { TableName: T.spot, Key: { id: spotId }, ConditionExpression: 'version = :v AND #s = :declined',
      UpdateExpression: 'SET #s = :open, alert = :none, statusLine = :line, groups = :groups, version = version + :one, updatedAt = :t REMOVE recheckAt, vanId, offeredAt, acceptedAt, pickedAt, taskToken',
      ExpressionAttributeNames: S,
      ExpressionAttributeValues: { ':v': spot.version, ':declined': 'declined', ':open': 'open', ':none': 'none', ':line': 'Re-check: a van is coming back to ask again.',
        ':groups': groups, ':one': 1, ':t': t } } },
    { Put: { TableName: T.event, Item: event } },
  ]);
  return r === 'ok' ? changed(event, { spotId }) : fail('NOT_OPEN');
}

/** Park the token on the spot; recordOutcome resumes it. */
async function awaitOutcome(spotId: string, token?: string): Promise<Change> {
  try {
    await db.send(new UpdateCommand({ TableName: T.spot, Key: { id: spotId }, ConditionExpression: '#s IN (:assigned, :picked)',
      UpdateExpression: 'SET taskToken = :tok', ExpressionAttributeNames: S,
      ExpressionAttributeValues: { ':assigned': 'assigned', ':picked': 'picked', ':tok': token ?? null } }));
    return { ok: true, code: 'OK' };
  } catch (e) {
    if ((e as Error).name !== 'ConditionalCheckFailedException') throw e;
    // The outcome came before this task parked: if it reopened the spot for people still waiting, queue them again.
    return fail((await get(T.spot, spotId))?.status === 'open' ? 'REOPENED' : 'ALREADY_DONE');
  }
}

const STEPS: Record<string, (spotId: string, token?: string) => Promise<Change>> = {
  queue: (id, tok) => park(id, tok, false), red: (id, tok) => park(id, tok, true), await_accept: awaitAccept, remind, reassign, await_outcome: awaitOutcome, recheck,
};

/** Any answer other than OK resumes the waiting task at once (OFFERED, ACCEPTED, NOT_OFFERED, ...), so an execution never hangs. */
export async function caseStep(spotId: string, step: string, token?: string): Promise<Change> {
  const run = STEPS[step];
  if (!run) return fail('BAD_STEP');
  const r = await run(spotId, token);
  if (r.code === 'OFFERED') {
    // The dispatcher offered before this task parked its token (common at 1/60): same answer as dispatchSpot's resume.
    const spot = await get(T.spot, spotId);
    const o = await offerFor(spot?.vanId, (spot?.night as string) ?? '', ((spot?.risk as { total?: number } | undefined)?.total) ?? 0);
    await resume(token, o.result, o.wait ? { wait: o.wait } : {});
  } else if (r.code !== 'OK') await resume(token, r.code);
  return r;
}

// ---- The dispatcher's writes (/core dispatch() runs in the dispatch Lambda, which calls this through AppSync, IAM only).

export type DispatchPlan = {
  version: number; // the spot's version the dispatcher saw
  risk: Item;
  groups: Group[];
  alert: string;
  offer?: { vanId: string; vanVersion: number; etaMin: number };
};
const DISPATCH = 'Lambda: dispatcher (/core)';

/**
 * The spot's update for one dispatch plan. Pure, so a unit test can hold it to DynamoDB's rule that every name and
 * value passed is used (a risk-only refresh once sent an unused #s, which DynamoDB rejects outright).
 */
export function spotDispatchUpdate(a: { p: DispatchPlan; alert: string; t: string; holdsChange: boolean; bump: boolean; token?: string }) {
  const { p, alert, t, holdsChange, bump, token } = a;
  const vanId = p.offer?.vanId;
  const mustBeOpen = !!p.offer || holdsChange;
  const sets = ['risk = :risk', 'alert = :alert', 'updatedAt = :t', ...(holdsChange ? ['groups = :groups'] : []), ...(bump ? ['version = version + :one'] : []),
    ...(vanId ? ['#s = :offered', 'vanId = :van', 'offeredAt = :t'] : [])];
  return {
    ConditionExpression: `version = :v${mustBeOpen ? ' AND #s = :open' : ''}${vanId ? (token ? ' AND taskToken = :tok' : ' AND NOT attribute_type(taskToken, :str)') : ''}`,
    UpdateExpression: `SET ${sets.join(', ')}${vanId ? ' REMOVE taskToken' : ''}`,
    ...(mustBeOpen ? { ExpressionAttributeNames: S } : {}), // an offer implies mustBeOpen, so #s is always used when passed
    ExpressionAttributeValues: { ':v': p.version, ':risk': p.risk, ':alert': alert, ':t': t,
      ...(holdsChange ? { ':groups': p.groups } : {}), ...(bump ? { ':one': 1 } : {}), ...(mustBeOpen ? { ':open': 'open' } : {}),
      ...(vanId ? { ':offered': 'offered', ':van': vanId, ...(token ? { ':tok': token } : { ':str': 'S' }) } : {}) },
  };
}

/**
 * Only the no-bed bit of the alert is the dispatcher's; amber and red_no_van belong to the lifecycle, and an offer clears
 * them. A partial offer (#23: the van takes the groups with beds) keeps red_no_bed for the groups left at the spot.
 */
export const dispatchAlert = (p: DispatchPlan, was: string) =>
  p.alert === 'red_no_bed' ? 'red_no_bed' : p.offer || was === 'red_no_bed' ? 'none' : was;

/**
 * One spot's dispatch result in one transaction: fresh risk, bed holds (shelter counts), the no-bed alert, the van offer.
 * Every row is checked against what the dispatcher saw, so a stale plan changes nothing (CONFLICT) and the next
 * trigger dispatches again. An offer resumes the case's queued Step Functions task with OFFERED.
 */
export async function dispatchSpot(spotId: string, p: DispatchPlan): Promise<Change> {
  for (let attempt = 0; attempt < 3; attempt++) { // only the token can change under us (queue/red park it without a version bump)
    const spot = await get(T.spot, spotId);
    if (!spot || spot.version !== p.version) return fail('CONFLICT');
    const before = spot.groups as Group[];
    const holdsChange = JSON.stringify(before) !== JSON.stringify(p.groups);
    if ((p.offer || holdsChange) && spot.status !== 'open') return fail('NOT_OPEN');
    const ids = holdsChange ? [...new Set([...before, ...p.groups].map((g) => g.holdShelterId).filter((x): x is string => !!x))] : [];
    const shelters = new Map((await getShelters(ids)).map((r) => [r.id as string, r as ShelterBeds & { version: number; name?: string }]));
    const held = holdsChange ? planHolds(before, p.groups, shelters) : [];
    if (held === 'NO_BED') return fail('NO_BED');

    const alert = dispatchAlert(p, spot.alert as string);
    const bump = !!p.offer || holdsChange || alert !== spot.alert;
    const t = await clockNow(spot.night as string);
    const night = spot.night as string;
    const vanId = p.offer?.vanId;
    const beds = held.filter((s) => s.held > shelters.get(s.id)!.held).map((s) => shelters.get(s.id)!.name ?? s.id);
    const heldText = beds.length ? `Bed held at ${beds.join(', ')} before any van moves. ` : '';
    const stay = p.groups.filter((g) => !rides(g)).reduce((n, g) => n + g.count, 0);
    const stayText = stay ? ` ${stay} without a fitting bed stay at the spot (red_no_bed): the operator decides.` : '';
    const event = vanId
      ? newEvent(night, t, 'offered', DISPATCH, `${heldText}Job offered to van ${vanId} (about ${Math.round(p.offer!.etaMin)} min away): ${spot.place}. Waiting for the crew to accept.${stayText}`, { spotId, vanId, synthetic: spot.synthetic })
      : alert === 'red_no_bed' && spot.alert !== 'red_no_bed'
        ? newEvent(night, t, 'red_no_bed', DISPATCH, `${spot.place}: no free bed of the right type in any shelter, so no van is sent. The operator decides.`, { spotId, synthetic: spot.synthetic })
        : beds.length ? newEvent(night, t, 'beds_held', DISPATCH, `${heldText}${spot.place} waits for a free van.`, { spotId, synthetic: spot.synthetic }) : undefined;

    const token = typeof spot.taskToken === 'string' ? spot.taskToken : undefined;
    const r = await transact([
      { Update: { TableName: T.spot, Key: { id: spotId }, ...spotDispatchUpdate({ p, alert, t, holdsChange, bump, token }) } },
      ...held.map((s) => ({ Update: { TableName: T.shelter, Key: { id: s.id }, ConditionExpression: 'version = :v',
        UpdateExpression: 'SET held = :held, version = version + :one, updatedAt = :t',
        ExpressionAttributeValues: { ':v': shelters.get(s.id)!.version, ':held': s.held, ':one': 1, ':t': t } } })),
      ...(vanId ? [{ Update: { TableName: T.van, Key: { id: vanId }, ConditionExpression: '#s = :idle AND version = :v',
        UpdateExpression: 'SET #s = :offered, spotId = :spot, version = version + :one, updatedAt = :t', ExpressionAttributeNames: S,
        ExpressionAttributeValues: { ':idle': 'idle', ':v': p.offer!.vanVersion, ':offered': 'offered', ':spot': spotId, ':one': 1, ':t': t } } }] : []),
      ...(event ? [{ Put: { TableName: T.event, Item: event } }] : []),
    ]);
    if (r !== 'ok') {
      if (vanId && (await get(T.spot, spotId))?.taskToken !== spot.taskToken) continue; // a task parked its token: retry with it
      return fail('CONFLICT');
    }
    if (vanId) {
      const o = await offerFor(vanId, spot.night as string, (p.risk as { total: number }).total);
      await resume(token, o.result, o.wait ? { wait: o.wait } : {});
    }
    return event ? changed(event, { spotId, vanId, shelterIds: held.map((s) => s.id) }) : { ...(await changed({}, { spotId })), event: undefined };
  }
  return fail('CONFLICT');
}

/** A notice on the desk's event log, from the dispatcher (e.g. the temperature is unavailable). */
export async function deskNotice(night: string, text: string): Promise<Change> {
  const event = newEvent(night, await clockNow(night), 'notice', DISPATCH, text, {});
  await transact([{ Put: { TableName: T.event, Item: event } }]);
  return { ok: true, code: 'OK', shelters: [], event };
}

// ---- Reports (§4.1): /report (public, API key) and the desk (phone calls to 14461). /core addReport() merges them.

/** Every report can start a case (~8 Step Functions transitions), so the public gets this many per IST day (≤ 240 transitions). */
export const PUBLIC_REPORTS_PER_DAY = 30;
const CATEGORIES: readonly Category[] = ['man', 'woman', 'child', 'family'];
const FLAGS = ['elderly', 'injured', 'intoxicated', 'noBlanket'] as const;
const SUBMIT = 'Lambda: submitReport (/core addReport)';
export class BadReport extends Error {}

/**
 * The reporter's input as a /core Report. The server sets the id, night, time and status token, and a report from
 * here is never synthetic. Anything odd is rejected with a clear message before it can use a slot or merge.
 */
export function toReport(a: Record<string, unknown>, now: Date, id: string, statusToken: string): Report {
  const bad = (why: string): never => { throw new BadReport(`BAD_REPORT: ${why}`); };
  const { lat, lng, place, category, count, note } = a;
  // Rough Delhi NCT box, same as the replay edits: outside it is a typo or abuse.
  if (typeof lat !== 'number' || typeof lng !== 'number' || !(lat >= 28.4 && lat <= 28.9 && lng >= 76.8 && lng <= 77.4)) bad('lat/lng must be in Delhi');
  if (typeof place !== 'string' || !place.trim() || place.length > 120) bad('place must be 1 to 120 characters');
  if (!CATEGORIES.includes(category as Category)) bad(`category must be one of ${CATEGORIES.join(', ')}`);
  if (!Number.isInteger(count) || (count as number) < 1 || (count as number) > 20) bad('count must be a whole number from 1 to 20');
  const f = (a.flags && typeof a.flags === 'object' ? a.flags : {}) as Record<string, unknown>;
  for (const k of FLAGS) if (typeof f[k] !== 'boolean') bad(`flags.${k} must be true or false`);
  if (note != null && (typeof note !== 'string' || note.length > 500)) bad('note must be at most 500 characters');
  const t = now.toISOString();
  return { id, night: nightOf(t), t, lat: lat as number, lng: lng as number, place: (place as string).trim(), category: category as Category,
    count: count as number, flags: Object.fromEntries(FLAGS.map((k) => [k, f[k]])) as Report['flags'],
    ...(typeof note === 'string' && note.trim() ? { note: note.trim() } : {}), statusToken, synthetic: false };
}

/** The writes for one merged report: a new spot (only if its id is still free) or the merged spot (only if unchanged), the report, its event. */
export function reportWrites(a: { before?: Item; spot: Item; report: Report; event: Item; t: string }): TransactItems {
  const { before, spot, report, event, t } = a;
  return [
    before
      ? { Update: { TableName: T.spot, Key: { id: spot.id }, ConditionExpression: 'version = :v',
          UpdateExpression: 'SET groups = :groups, lastReportAt = :last, version = :next, updatedAt = :t',
          ExpressionAttributeValues: { ':v': before.version, ':groups': spot.groups, ':last': spot.lastReportAt, ':next': spot.version, ':t': t } } }
      : { Put: { TableName: T.spot, Item: { ...spot, createdAt: t, updatedAt: t, __typename: 'Spot' }, ConditionExpression: 'attribute_not_exists(id)' } },
    { Put: { TableName: T.report, Item: { ...report, spotId: spot.id, createdAt: t, updatedAt: t, __typename: 'Report' } } },
    { Put: { TableName: T.event, Item: event } },
  ];
}

const REPORT_TEXT: Record<MergeResult, (place: string, people: number) => string> = {
  new: (p) => `New report at ${p}: a new spot. Finding a bed, then a van.`,
  same: (p) => `Repeat report at ${p}: the same person, counted once.`,
  different: (p, n) => `Report at ${p}: a different person, added to the spot (${n} people now).`,
};

// shortcut: scans the night's spots and reports (tens of rows in one district); query by night once tables grow.
/** Every shelter row (15 in the district). */
async function allShelters(): Promise<Item[]> {
  const out: Item[] = [];
  let start: Item | undefined;
  do {
    const r = await db.send(new ScanCommand({ TableName: T.shelter, ConsistentRead: true, ExclusiveStartKey: start }));
    out.push(...(r.Items ?? []));
    start = r.LastEvaluatedKey;
  } while (start);
  return out;
}

async function nightRows(table: string, night: string): Promise<Item[]> {
  const out: Item[] = [];
  let start: Item | undefined;
  do {
    const r = await db.send(new ScanCommand({ TableName: table, FilterExpression: 'night = :n', ExpressionAttributeValues: { ':n': night }, ConsistentRead: true, ExclusiveStartKey: start }));
    out.push(...(r.Items ?? []));
    start = r.LastEvaluatedKey;
  } while (start);
  return out;
}

/** One public slot for this IST day (atomic); false once the cap is reached. Taken before writing, so a failed write still uses it. */
async function takeReportSlot(now: Date): Promise<boolean> {
  return takeDailySlot('report', PUBLIC_REPORTS_PER_DAY, now);
}

/** One of `cap` slots for `kind` in this IST day (an atomic counter in the counter table, removed by its TTL). */
async function takeDailySlot(kind: string, cap: number, now: Date): Promise<boolean> {
  const day = new Date(now.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
  try {
    await db.send(new UpdateCommand({ TableName: T.counter, Key: { key: `cap#${kind}#${day}` },
      UpdateExpression: 'ADD #n :one SET expiresAt = if_not_exists(expiresAt, :exp)', ConditionExpression: 'attribute_not_exists(#n) OR #n < :cap',
      ExpressionAttributeNames: { '#n': 'n' },
      ExpressionAttributeValues: { ':one': 1, ':cap': cap, ':exp': Math.floor(Date.parse(`${day}T00:00:00+05:30`) / 1000) + 2 * 86400 } }));
    return true;
  } catch (e) {
    if ((e as Error).name === 'ConditionalCheckFailedException') return false;
    throw e;
  }
}

// ---- getRoute (desk): one real drive for the video, van → spot → shelter (Amazon Location, HERE, Car; CLAUDE.md §6.6).

/** Real Location routes per IST day ($0.50 per 1,000); past it, /desk gets the straight-line sketch. */
export const ROUTES_PER_DAY = 200;
// path: [[lat, lng], ...] as a value: AppSync encodes the AWSJSON field itself (a string here would arrive encoded twice).
export type RouteReply = { ok: boolean; code: string; source?: 'location' | 'straight-line'; path?: number[][]; distanceKm?: number;
  durationMin?: number; vanId?: string; shelterId?: string; cached?: boolean };
type LatLng = { lat: number; lng: number };

// shortcut: a per-container cache (lost on a cold start); enough for repeat clicks during a demo. Use the counter table if it must survive.
const routeCache = new globalThis.Map<string, RouteReply>();
/** Same van position (to ~100 m), spot and shelter: the same route. */
export const routeKey = (van: LatLng, spotId: string, shelterId: string) => `${van.lat.toFixed(3)},${van.lng.toFixed(3)}|${spotId}|${shelterId}`;

/** Straight lines van → spot → shelter, with /core's fallback travel time (the simulator's own assumption). */
export function straightRoute(stops: LatLng[], code: string): RouteReply {
  const legs = stops.slice(1).map((p, i) => [stops[i], p] as const);
  const km = legs.reduce((n, [a, b]) => n + (distanceM(a, b) / 1000) * DETOUR_FACTOR, 0);
  const min = legs.reduce((n, [a, b]) => n + straightLineMinutes([a.lat, a.lng], [b.lat, b.lng]), 0);
  return { ok: true, code, source: 'straight-line', path: stops.map((p) => [p.lat, p.lng]), distanceKm: Math.round(km * 10) / 10, durationMin: Math.round(min) };
}

export async function getRoute(spotId: string, now = new Date()): Promise<RouteReply> {
  const spot = await get(T.spot, spotId);
  if (!spot) return { ok: false, code: 'NOT_FOUND' };
  const vanId = spot.vanId as string | undefined;
  const shelterId = (spot.groups as Group[]).find((g) => g.holdShelterId)?.holdShelterId;
  if (!vanId || !shelterId) return { ok: false, code: 'NO_ROUTE' }; // the route needs the case's van and a held bed
  const [van, shelter] = await Promise.all([get(T.van, vanId), get(T.shelter, shelterId)]);
  if (!van || !shelter) return { ok: false, code: 'NOT_FOUND' };
  const stops = [van, spot, shelter].map((p) => ({ lat: p.lat as number, lng: p.lng as number }));
  const key = routeKey(stops[0], spotId, shelterId);
  const hit = routeCache.get(key);
  if (hit) return { ...hit, cached: true };
  const ids = { vanId, shelterId, cached: false };
  if (!(await takeDailySlot('route', ROUTES_PER_DAY, now))) return { ...straightRoute(stops, 'DAILY_LIMIT'), ...ids };
  try {
    const lngLat = (p: LatLng) => [p.lng, p.lat];
    const r = await geo.send(new CalculateRouteCommand({ CalculatorName: process.env.ROUTE_CALCULATOR!, TravelMode: 'Car', DistanceUnit: 'Kilometers',
      DeparturePosition: lngLat(stops[0]), WaypointPositions: [lngLat(stops[1])], DestinationPosition: lngLat(stops[2]), IncludeLegGeometry: true }));
    const path = (r.Legs ?? []).flatMap((l) => (l.Geometry?.LineString ?? []).map(([lng, lat]) => [lat, lng]));
    const reply: RouteReply = { ok: true, code: 'OK', source: 'location', path, distanceKm: Math.round((r.Summary?.Distance ?? 0) * 10) / 10,
      durationMin: Math.round((r.Summary?.DurationSeconds ?? 0) / 60), ...ids };
    routeCache.set(key, reply);
    return reply;
  } catch (e) {
    console.warn('getRoute fell back to straight lines:', (e as Error).name); // the desk still sees a route, marked as a sketch
    return { ...straightRoute(stops, 'ROUTE_FAILED'), ...ids };
  }
}

const REPORT_CHANGE = `mutation ReportChange($spotId: ID!, $eventId: ID!) { reportChange(spotId: $spotId, eventId: $eventId) { ${CHANGE} } }`;

/** Pushes the report's Change to onChange as this Lambda's IAM role. A failed push only delays /desk (the dispatcher's
 *  dispatchSpot pushes the spot again, and a reload reads it), so it never fails the reporter's write. */
async function publishReport(spotId: string, eventId: string): Promise<void> {
  try {
    await (await appsync()).graphql({ query: REPORT_CHANGE, variables: { spotId, eventId } });
  } catch (e) {
    console.error('reportChange push failed', spotId, eventId, e);
  }
}

/** Backend only: the Change for a report already written (the spot, its shelters and the report event). */
export async function reportChange(spotId: string, eventId: string): Promise<Change> {
  const event = await get(T.event, eventId);
  return event && event.spotId === spotId ? changed(event, { spotId }) : fail('NOT_FOUND');
}

export async function submitReport(args: Record<string, unknown>, isPublic: boolean): Promise<ReportReceipt> {
  const now = new Date();
  const report = toReport(args, now, crypto.randomUUID(), randomBytes(16).toString('base64url'));
  if (isPublic && !(await takeReportSlot(now))) return fail('DAILY_LIMIT');
  const r = await ingest(report, now.toISOString());
  return r ? receipt(report.statusToken, r.statusLine) : fail('CONFLICT');
}

/**
 * Merge one validated report into its night (/core addReport) in one conditional transaction, then push the Change to
 * onChange. Used by submitReport and by the Live replay feeder (synthetic reports, replay clock). The spot id, or
 * undefined after 5 conflicting tries. Returns the spot id and its status line (the reporter's first line).
 */
export async function ingest(report: Report, t: string): Promise<{ spotId: string; statusLine: string } | undefined> {
  for (let attempt = 0; attempt < 5; attempt++) { // another report or the dispatcher changed the spot: re-read and merge again
    const [spots, reports] = await Promise.all([nightRows(T.spot, report.night), nightRows(T.report, report.night)]);
    const r = addReport({ night: report.night, spots, reports, shelters: [], vans: [] } as unknown as NightState, report);
    const spot = r.state.spots.find((x) => x.id === r.spotId)! as unknown as Item;
    const people = (spot.groups as Group[]).reduce((n, g) => n + g.count, 0);
    const event = newEvent(report.night, t, 'report', SUBMIT, REPORT_TEXT[r.merged](report.place, people), { spotId: r.spotId, synthetic: report.synthetic });
    const before = spots.find((x) => x.id === r.spotId);
    if ((await transact(reportWrites({ before, spot, report, event, t }))) === 'ok') {
      await publishReport(r.spotId, event.id as string);
      return { spotId: r.spotId, statusLine: spot.statusLine as string };
    }
  }
  return undefined;
}

export type ReporterStatus = { statusLine: string; done: boolean; updatedAt: string };
const CLOSED = new Set(['inside', 'empty', 'declined']);
/** Only what the reporter may see: never the place, other people, van or shelter. A refusal with a re-check due isn't done. */
export const reporterStatus = (spot: Item): ReporterStatus =>
  ({ statusLine: spot.statusLine as string, done: CLOSED.has(spot.status as string) && !spot.recheckAt, updatedAt: (spot.updatedAt ?? spot.createdAt) as string });

/**
 * The reporter's status (§4.6, shared/api.md getStatus); null for an unknown token.
 * shortcut: the line is the spot's, so two reporters of different people at one spot see the same line.
 */
export async function getStatus(token: string): Promise<ReporterStatus | null> {
  if (typeof token !== 'string' || !token || token.length > 64) return null;
  const r = await db.send(new QueryCommand({ TableName: T.report, IndexName: 'reportsByStatusToken', KeyConditionExpression: 'statusToken = :k',
    ExpressionAttributeValues: { ':k': token }, ProjectionExpression: 'spotId', Limit: 1 }));
  const spotId = r.Items?.[0]?.spotId as string | undefined;
  const spot = spotId ? await get(T.spot, spotId) : undefined;
  return spot ? reporterStatus(spot) : null;
}

/** API-key calls carry no identity; Cognito users have a sub. Anything else (IAM) counts as public: fails closed. */
export const isPublicCaller = (id: Identity) => !(id && typeof (id as { sub?: unknown }).sub === 'string');

type Args = { spotId?: string; vanId?: string; outcome?: Outcome; actualCounts?: unknown; groupIndex?: number | null; step?: string; taskToken?: string; plan?: unknown; night?: string; text?: string };
type Identity = { userArn?: string; cognitoIdentityPoolId?: string | null; cognitoIdentityId?: string | null; claims?: unknown } | null | undefined;
// Amplify's resolver puts fieldName at the top level (not AppSync's usual event.info.fieldName), and identity is $ctx.identity.
type AmplifyEvent = { fieldName: string; arguments: Args; identity?: Identity };

const BACKEND_ONLY = new Set(['caseStep', 'dispatchSpot', 'deskNotice', 'reportChange', 'freeVan']);

// Spot actions a demo account may take only on synthetic spots. Every new spot mutation (recordPickup, splitGroup) goes here.
const DEMO_SPOT_ACTIONS = new Set(['acceptOffer', 'operatorAcceptByPhone', 'recordOutcome', 'recordPickup', 'splitGroup']);
export const DEMO_SYNTHETIC_ONLY = 'DEMO_SYNTHETIC_ONLY';
/** null if the demo account may go ahead, else the refusal. Real users are never checked. */
export async function demoRefusal(fieldName: string, a: Args): Promise<Change | null> {
  if (DEMO_SPOT_ACTIONS.has(fieldName)) return (await get(T.spot, a.spotId!))?.synthetic === true ? null : fail(DEMO_SYNTHETIC_ONLY);
  if (fieldName === 'vanAvailable') { // only the running Live replay's vans
    const run = await currentRun(db, T.counter, 0);
    return running(run) && run.vans.includes(a.vanId!) ? null : fail(DEMO_SYNTHETIC_ONLY);
  }
  return null;
}
/**
 * Defence in depth for the IAM-only mutations: the empty step-functions-only group must never be the only guard, and
 * Amplify's IAM rule lets in any IAM caller in the account. Only the lifecycle and dispatch Lambdas' own roles pass
 * (BACKEND_ROLES, set in backend.ts); no Cognito user, identity-pool role or API key.
 */
export function fromBackend(id: Identity, roles = (process.env.BACKEND_ROLES ?? '').split(',').filter(Boolean)): boolean {
  const role = id?.userArn?.match(/:assumed-role\/([^/]+)\//)?.[1];
  return !!role && roles.includes(role) && !id!.cognitoIdentityPoolId && !id!.cognitoIdentityId && id!.claims === undefined;
}

export const handler = async (event: AmplifyEvent): Promise<Change | ReportReceipt | ReporterStatus | RouteReply | null> => {
  if (BACKEND_ONLY.has(event.fieldName) && !fromBackend(event.identity)) throw new Error(`Unauthorized: ${event.fieldName} is for the backend only`);
  const a = event.arguments;
  if (isDemo(event.identity)) {
    const no = await demoRefusal(event.fieldName, a);
    if (no) return no;
  }
  switch (event.fieldName) {
    case 'acceptOffer': return acceptOffer(a.spotId!, a.vanId!, false);
    case 'operatorAcceptByPhone': return acceptOffer(a.spotId!, a.vanId!, true);
    case 'vanAvailable': return vanAvailable(a.vanId!, availableBy(event.identity));
    case 'recordOutcome': return recordOutcome(a.spotId!, a.outcome!);
    case 'recordPickup': return recordPickup(a.spotId!, a.vanId!, a.actualCounts);
    case 'splitGroup': return splitGroup(a.spotId!, a.groupIndex);
    case 'caseStep': return caseStep(a.spotId!, a.step!, a.taskToken ?? undefined);
    case 'deskNotice': return deskNotice(a.night!, a.text!);
    case 'freeVan': return freeVan(a.vanId!, a.night!);
    case 'submitReport': return submitReport(a as Record<string, unknown>, isPublicCaller(event.identity) || isDemo(event.identity)); // demo reports are capped like public ones
    case 'reportChange': return reportChange(a.spotId!, (a as { eventId?: string }).eventId!);
    case 'getStatus': return getStatus((a as { token?: string }).token!);
    case 'getRoute': return getRoute(a.spotId!);
    case 'dispatchSpot': return dispatchSpot(a.spotId!, (typeof a.plan === 'string' ? JSON.parse(a.plan) : a.plan) as DispatchPlan); // AWSJSON: string or parsed
    default: throw new Error(`Unknown field ${event.fieldName}`);
  }
};
