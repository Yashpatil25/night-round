import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, DynamoDBDocumentClient, GetCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SendTaskSuccessCommand, SFNClient } from '@aws-sdk/client-sfn';
import { planHolds, planOutcome, type HoldGroup, type ShelterBeds } from './beds';

// Every write is a DynamoDB transaction with conditions, so concurrent callers can't break the rules:
// one acceptance wins (ALREADY_TAKEN for the rest); bed counts never pass the estimated free beds.
// Each mutation returns a Change (the rows it wrote), which the onChange subscription pushes to /desk and /van.

const sfn = new SFNClient({});
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const T = {
  spot: process.env.SPOT_TABLE!,
  van: process.env.VAN_TABLE!,
  shelter: process.env.SHELTER_TABLE!,
  event: process.env.EVENT_TABLE!,
};

type Item = Record<string, unknown>;
export type Change = { ok: boolean; code: string; spot?: Item; van?: Item; shelters?: Item[]; event?: Item };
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

function newEvent(night: string, t: string, kind: string, service: string, text: string, ids: { spotId?: string; vanId?: string }): Item {
  return { id: crypto.randomUUID(), night, t, kind, service, text, ...ids, synthetic: false, createdAt: t, updatedAt: t, __typename: 'Event' };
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
  const t = new Date().toISOString();
  const event = newEvent(spot.night as string, t, 'accepted', 'DynamoDB conditional write',
    byPhone ? `Van ${vanId} accepted by phone (marked by the operator). Only one acceptance can win.`
            : `Van ${vanId} accepted. Only one acceptance can win.`,
    { spotId, vanId });
  const r = await transact([
    {
      Update: {
        TableName: T.spot,
        Key: { id: spotId },
        ConditionExpression: '#s = :offered AND vanId = :van',
        UpdateExpression: 'SET #s = :assigned, alert = :alert, statusLine = :line, version = version + :one, updatedAt = :t',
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

export async function vanAvailable(vanId: string): Promise<Change> {
  const t = new Date().toISOString();
  const event = newEvent(nightOf(t), t, 'van_available', 'DynamoDB conditional write', `Van ${vanId}: crew tapped "I'm available". It can get new jobs again.`, { vanId });
  const r = await transact([
    {
      Update: {
        TableName: T.van,
        Key: { id: vanId },
        ConditionExpression: '#s = :blocked',
        UpdateExpression: 'SET #s = :idle, version = version + :one, updatedAt = :t',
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
export function spotOutcomeUpdate(version: number, groups: Group[], outcome: Outcome, t: string) {
  const left = groups.filter((g) => !rides(g));
  const reopen = left.length > 0 && left.length < groups.length;
  const closed = reopen ? groups.filter(rides) : groups; // no group with beds: an old or odd row, close it all as before
  const line = statusLine(outcome, closed);
  const update = reopen
    ? { UpdateExpression: 'SET #s = :open, alert = :nobed, statusLine = :line, groups = :groups, version = version + :one, updatedAt = :t REMOVE vanId, offeredAt, taskToken',
        ExpressionAttributeValues: { ':open': 'open', ':nobed': 'red_no_bed', ':line': `${line} Still finding a bed for the others here.`, ':groups': left } }
    : { UpdateExpression: 'SET #s = :status, alert = :none, statusLine = :line, groups = :groups, version = version + :one, updatedAt = :t',
        ExpressionAttributeValues: { ':status': OUTCOME_STATUS[outcome], ':none': 'none', ':line': line, ':groups': groups.map((g) => ({ ...g, heldBeds: 0 })) } };
  return { closed, left: reopen ? left : [], line, update: { ConditionExpression: 'version = :v', UpdateExpression: update.UpdateExpression,
    ExpressionAttributeNames: S, ExpressionAttributeValues: { ':v': version, ...update.ExpressionAttributeValues, ':one': 1, ':t': t } } };
}

/** Optimistic locking on every row's `version`; if any row changed since we read it, re-read and re-check. */
export async function recordOutcome(spotId: string, outcome: Outcome, attempts = 5): Promise<Change> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const spot = await get(T.spot, spotId);
    if (!spot) return fail('NOT_FOUND');
    if (spot.status !== 'assigned' && spot.status !== 'picked') return fail('ALREADY_DONE');

    const t = new Date().toISOString();
    const o = spotOutcomeUpdate(spot.version as number, spot.groups as Group[], outcome, t);
    const ids = [...new Set(o.closed.map((g) => g.holdShelterId).filter((x): x is string => !!x))];
    const rows = await getShelters(ids);
    const shelters = new Map(rows.map((r) => [r.id as string, r as ShelterBeds & { version: number }]));

    const plan = planOutcome(o.closed, shelters, outcome === 'inside');
    if (plan === 'NO_BED') return fail('NO_BED');

    const vanId = spot.vanId as string | undefined;
    const waiting = o.left.reduce((n, g) => n + g.count, 0);
    const event = newEvent(spot.night as string, t, `outcome_${outcome}`, 'DynamoDB conditional write',
      `${spot.place}: ${o.line} Bed counts updated with a conditional write.${waiting ? ` ${waiting} more here still need a bed: the case is open again (red_no_bed).` : ''}`, { spotId, vanId });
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
      await resume(spot.taskToken, waiting ? 'REOPENED' : outcome); // REOPENED: the lifecycle queues the rest again
      return changed(event, { spotId, vanId, shelterIds: plan.map((s) => s.id) });
    }
  }
  return fail('CONFLICT');
}

// ---- Case lifecycle steps, called only by the Step Functions task Lambda (IAM), so every step reaches onChange.

/** Resume a waiting Step Functions task. A token that already timed out or finished is fine: the execution has moved on. */
async function resume(token: unknown, result: string) {
  if (typeof token !== 'string') return;
  try {
    await sfn.send(new SendTaskSuccessCommand({ taskToken: token, output: JSON.stringify({ result }) }));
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
  const t = new Date().toISOString();
  const event = red ? newEvent(spot.night as string, t, 'red_no_van', SF,
    `${spot.place}: no van can come yet. Call the crew, borrow a van from another zone, or call 112 if the person is injured or not responding. The dispatcher offers the case as soon as a van is free.`, { spotId }) : undefined;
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
  const t = new Date().toISOString();
  const event = newEvent(spot.night as string, t, 'amber', SF,
    `Van ${vanId} hasn't accepted yet: louder alert sent. The case is amber on the desk.`, { spotId, vanId });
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
  const t = new Date().toISOString();
  const event = newEvent(spot.night as string, t, 'reassigned', SF,
    `Van ${vanId} didn't answer: reassigning. The case keeps its place and its held bed. Van ${vanId} gets no new jobs until its crew taps "I'm available".`,
    { spotId, vanId });
  const r = await transact([
    { Update: { TableName: T.spot, Key: { id: spotId }, ConditionExpression: '#s = :offered AND vanId = :van',
      UpdateExpression: 'SET #s = :open, alert = :none, reofferCount = reofferCount + :one, version = version + :one, updatedAt = :t REMOVE vanId, offeredAt, taskToken',
      ExpressionAttributeNames: S,
      ExpressionAttributeValues: { ':offered': 'offered', ':van': vanId, ':open': 'open', ':none': 'none', ':one': 1, ':t': t } } },
    { Update: { TableName: T.van, Key: { id: vanId }, ConditionExpression: 'spotId = :spot',
      UpdateExpression: 'SET #s = :blocked, version = version + :one, updatedAt = :t REMOVE spotId', ExpressionAttributeNames: S,
      ExpressionAttributeValues: { ':spot': spotId, ':blocked': 'blocked', ':one': 1, ':t': t } } },
    { Put: { TableName: T.event, Item: event } },
  ]);
  return r === 'ok' ? changed(event, { spotId, vanId }) : fail('NOT_OFFERED');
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
  queue: (id, tok) => park(id, tok, false), red: (id, tok) => park(id, tok, true), await_accept: awaitAccept, remind, reassign, await_outcome: awaitOutcome,
};

/** Any answer other than OK resumes the waiting task at once (OFFERED, ACCEPTED, NOT_OFFERED, ...), so an execution never hangs. */
export async function caseStep(spotId: string, step: string, token?: string): Promise<Change> {
  const run = STEPS[step];
  if (!run) return fail('BAD_STEP');
  const r = await run(spotId, token);
  if (r.code !== 'OK') await resume(token, r.code);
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
    const t = new Date().toISOString();
    const night = spot.night as string;
    const vanId = p.offer?.vanId;
    const beds = held.filter((s) => s.held > shelters.get(s.id)!.held).map((s) => shelters.get(s.id)!.name ?? s.id);
    const heldText = beds.length ? `Bed held at ${beds.join(', ')} before any van moves. ` : '';
    const stay = p.groups.filter((g) => !rides(g)).reduce((n, g) => n + g.count, 0);
    const stayText = stay ? ` ${stay} without a fitting bed stay at the spot (red_no_bed): the operator decides.` : '';
    const event = vanId
      ? newEvent(night, t, 'offered', DISPATCH, `${heldText}Job offered to van ${vanId} (about ${Math.round(p.offer!.etaMin)} min away): ${spot.place}. Waiting for the crew to accept.${stayText}`, { spotId, vanId })
      : alert === 'red_no_bed' && spot.alert !== 'red_no_bed'
        ? newEvent(night, t, 'red_no_bed', DISPATCH, `${spot.place}: no free bed of the right type in any shelter, so no van is sent. The operator decides.`, { spotId })
        : beds.length ? newEvent(night, t, 'beds_held', DISPATCH, `${heldText}${spot.place} waits for a free van.`, { spotId }) : undefined;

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
    if (vanId) await resume(token, 'OFFERED');
    return event ? changed(event, { spotId, vanId, shelterIds: held.map((s) => s.id) }) : { ...(await changed({}, { spotId })), event: undefined };
  }
  return fail('CONFLICT');
}

/** A notice on the desk's event log, from the dispatcher (e.g. the temperature is unavailable). */
export async function deskNotice(night: string, text: string): Promise<Change> {
  const event = newEvent(night, new Date().toISOString(), 'notice', DISPATCH, text, {});
  await transact([{ Put: { TableName: T.event, Item: event } }]);
  return { ok: true, code: 'OK', shelters: [], event };
}

type Args = { spotId?: string; vanId?: string; outcome?: Outcome; step?: string; taskToken?: string; plan?: unknown; night?: string; text?: string };
type Identity = { userArn?: string; cognitoIdentityPoolId?: string | null; cognitoIdentityId?: string | null; claims?: unknown } | null | undefined;
// Amplify's resolver puts fieldName at the top level (not AppSync's usual event.info.fieldName), and identity is $ctx.identity.
type AmplifyEvent = { fieldName: string; arguments: Args; identity?: Identity };

const BACKEND_ONLY = new Set(['caseStep', 'dispatchSpot', 'deskNotice']);
/**
 * Defence in depth for the IAM-only mutations: the empty step-functions-only group must never be the only guard, and
 * Amplify's IAM rule lets in any IAM caller in the account. Only the lifecycle and dispatch Lambdas' own roles pass
 * (BACKEND_ROLES, set in backend.ts); no Cognito user, identity-pool role or API key.
 */
export function fromBackend(id: Identity, roles = (process.env.BACKEND_ROLES ?? '').split(',').filter(Boolean)): boolean {
  const role = id?.userArn?.match(/:assumed-role\/([^/]+)\//)?.[1];
  return !!role && roles.includes(role) && !id!.cognitoIdentityPoolId && !id!.cognitoIdentityId && id!.claims === undefined;
}

export const handler = async (event: AmplifyEvent): Promise<Change> => {
  if (BACKEND_ONLY.has(event.fieldName) && !fromBackend(event.identity)) throw new Error(`Unauthorized: ${event.fieldName} is for the backend only`);
  const a = event.arguments;
  switch (event.fieldName) {
    case 'acceptOffer': return acceptOffer(a.spotId!, a.vanId!, false);
    case 'operatorAcceptByPhone': return acceptOffer(a.spotId!, a.vanId!, true);
    case 'vanAvailable': return vanAvailable(a.vanId!);
    case 'recordOutcome': return recordOutcome(a.spotId!, a.outcome!);
    case 'caseStep': return caseStep(a.spotId!, a.step!, a.taskToken ?? undefined);
    case 'deskNotice': return deskNotice(a.night!, a.text!);
    case 'dispatchSpot': return dispatchSpot(a.spotId!, (typeof a.plan === 'string' ? JSON.parse(a.plan) : a.plan) as DispatchPlan); // AWSJSON: string or parsed
    default: throw new Error(`Unknown field ${event.fieldName}`);
  }
};
