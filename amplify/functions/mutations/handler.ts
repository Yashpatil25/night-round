import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, DynamoDBDocumentClient, GetCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SendTaskSuccessCommand, SFNClient } from '@aws-sdk/client-sfn';
import { distanceM } from '../../../core/src/geo';
import { planOutcome, type HoldGroup, type ShelterBeds } from './beds';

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
        UpdateExpression: 'SET #s = :assigned, alert = :none, statusLine = :line, version = version + :one, updatedAt = :t REMOVE taskToken',
        ExpressionAttributeNames: S,
        ExpressionAttributeValues: { ':offered': 'offered', ':van': vanId, ':assigned': 'assigned', ':none': 'none', ':line': `Van ${vanId} is on the way.`, ':one': 1, ':t': t },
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
  await resume(spot.taskToken, 'accepted');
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

/** Optimistic locking on every row's `version`; if any row changed since we read it, re-read and re-check. */
export async function recordOutcome(spotId: string, outcome: Outcome, attempts = 5): Promise<Change> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const spot = await get(T.spot, spotId);
    if (!spot) return fail('NOT_FOUND');
    if (spot.status !== 'assigned' && spot.status !== 'picked') return fail('ALREADY_DONE');

    const groups = spot.groups as Group[];
    const ids = [...new Set(groups.map((g) => g.holdShelterId).filter((x): x is string => !!x))];
    const rows = await getShelters(ids);
    const shelters = new Map(rows.map((r) => [r.id as string, r as ShelterBeds & { version: number }]));

    const plan = planOutcome(groups, shelters, outcome === 'inside');
    if (plan === 'NO_BED') return fail('NO_BED');

    const t = new Date().toISOString();
    const vanId = spot.vanId as string | undefined;
    const event = newEvent(spot.night as string, t, `outcome_${outcome}`, 'DynamoDB conditional write',
      `${spot.place}: ${statusLine(outcome, groups)} Bed counts updated with a conditional write.`, { spotId, vanId });
    const r = await transact([
      {
        Update: {
          TableName: T.spot,
          Key: { id: spotId },
          ConditionExpression: 'version = :v',
          UpdateExpression: 'SET #s = :status, alert = :none, statusLine = :line, groups = :groups, version = version + :one, updatedAt = :t',
          ExpressionAttributeNames: S,
          ExpressionAttributeValues: {
            ':v': spot.version, ':status': OUTCOME_STATUS[outcome], ':none': 'none', ':line': statusLine(outcome, groups),
            ':groups': groups.map((g) => ({ ...g, heldBeds: 0 })), ':one': 1, ':t': t,
          },
        },
      },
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
      await resume(spot.taskToken, outcome);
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

// shortcut: nearest idle van by straight line (enough free seats first), swap for /core dispatch() once #17 lands.
export function pickVan(spot: Item, vans: Item[]): Item | undefined {
  const people = (spot.groups as Group[]).reduce((n, g) => n + g.count, 0);
  const here = { lat: spot.lat as number, lng: spot.lng as number };
  const idle = vans
    .filter((v) => v.status === 'idle')
    .sort((a, b) => distanceM(here, { lat: a.lat as number, lng: a.lng as number }) - distanceM(here, { lat: b.lat as number, lng: b.lng as number }));
  return idle.find((v) => (v.seats as number) - (v.onboard as number) >= people) ?? idle[0];
}

const SF = 'Step Functions: escalation';

async function offer(spotId: string, token?: string): Promise<Change> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const spot = await get(T.spot, spotId);
    if (!spot || spot.status !== 'open') return fail('NOT_OPEN');
    const van = pickVan(spot, (await db.send(new ScanCommand({ TableName: T.van, ConsistentRead: true }))).Items ?? []);
    const t = new Date().toISOString();
    if (!van) {
      const event = newEvent(spot.night as string, t, 'red_no_van', SF,
        `${spot.place}: no van can come. Call the crew, borrow a van from another zone, or call 112 if the person is injured or not responding.`, { spotId });
      const r = await transact([
        { Update: { TableName: T.spot, Key: { id: spotId }, ConditionExpression: '#s = :open AND version = :v',
          UpdateExpression: 'SET alert = :red, updatedAt = :t', ExpressionAttributeNames: S,
          ExpressionAttributeValues: { ':open': 'open', ':v': spot.version, ':red': 'red_no_van', ':t': t } } },
        { Put: { TableName: T.event, Item: event } },
      ]);
      if (r === 'ok') return { ...(await changed(event, { spotId })), code: 'NO_VAN' };
      continue;
    }
    const vanId = van.id as string;
    const event = newEvent(spot.night as string, t, 'offered', 'Step Functions: offer',
      `Job offered to van ${vanId}: ${spot.place}. Waiting for the crew to accept.`, { spotId, vanId });
    const r = await transact([
      { Update: { TableName: T.spot, Key: { id: spotId }, ConditionExpression: '#s = :open AND version = :v',
        UpdateExpression: 'SET #s = :offered, vanId = :van, offeredAt = :t, alert = :none, taskToken = :tok, version = version + :one, updatedAt = :t',
        ExpressionAttributeNames: S,
        ExpressionAttributeValues: { ':open': 'open', ':v': spot.version, ':offered': 'offered', ':van': vanId, ':t': t, ':none': 'none', ':tok': token ?? null, ':one': 1 } } },
      { Update: { TableName: T.van, Key: { id: vanId }, ConditionExpression: '#s = :idle AND version = :v',
        UpdateExpression: 'SET #s = :offered, spotId = :spot, version = version + :one, updatedAt = :t',
        ExpressionAttributeNames: S,
        ExpressionAttributeValues: { ':idle': 'idle', ':v': van.version, ':offered': 'offered', ':spot': spotId, ':one': 1, ':t': t } } },
      { Put: { TableName: T.event, Item: event } },
    ]);
    if (r === 'ok') return changed(event, { spotId, vanId });
  }
  return fail('CONFLICT');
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
    return fail('ALREADY_DONE');
  }
}

const STEPS: Record<string, (spotId: string, token?: string) => Promise<Change>> = { offer, remind, reassign, await_outcome: awaitOutcome };

/** Any answer other than OK resumes the waiting task at once (NO_VAN, NOT_OFFERED, ...), so an execution never hangs. */
export async function caseStep(spotId: string, step: string, token?: string): Promise<Change> {
  const run = STEPS[step];
  if (!run) return fail('BAD_STEP');
  const r = await run(spotId, token);
  if (r.code !== 'OK') await resume(token, r.code);
  return r;
}

type Args = { spotId?: string; vanId?: string; outcome?: Outcome; step?: string; taskToken?: string };
// Amplify's resolver puts fieldName at the top level (not AppSync's usual event.info.fieldName).
type AmplifyEvent = { fieldName: string; arguments: Args };

export const handler = async (event: AmplifyEvent): Promise<Change> => {
  const a = event.arguments;
  switch (event.fieldName) {
    case 'acceptOffer': return acceptOffer(a.spotId!, a.vanId!, false);
    case 'operatorAcceptByPhone': return acceptOffer(a.spotId!, a.vanId!, true);
    case 'vanAvailable': return vanAvailable(a.vanId!);
    case 'recordOutcome': return recordOutcome(a.spotId!, a.outcome!);
    case 'caseStep': return caseStep(a.spotId!, a.step!, a.taskToken ?? undefined);
    default: throw new Error(`Unknown field ${event.fieldName}`);
  }
};
