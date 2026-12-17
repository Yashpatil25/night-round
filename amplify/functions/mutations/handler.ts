import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { planOutcome, type HoldGroup, type ShelterBeds } from './beds';

// Every write is a DynamoDB transaction with conditions, so concurrent callers can't break the rules:
// one acceptance wins (ALREADY_TAKEN for the rest); bed counts never pass the estimated free beds.
// Each mutation returns a Change (the rows it wrote), which the onChange subscription pushes to /desk and /van.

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
        UpdateExpression: 'SET #s = :assigned, alert = :none, statusLine = :line, version = version + :one, updatedAt = :t',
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
  return r === 'ok' ? changed(event, { spotId, vanId }) : fail('ALREADY_TAKEN');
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
    if (r === 'ok') return changed(event, { spotId, vanId, shelterIds: plan.map((s) => s.id) });
  }
  return fail('CONFLICT');
}

type Args = { spotId?: string; vanId?: string; outcome?: Outcome };
// Amplify's resolver puts fieldName at the top level (not AppSync's usual event.info.fieldName).
type AmplifyEvent = { fieldName: string; arguments: Args };

export const handler = async (event: AmplifyEvent): Promise<Change> => {
  const a = event.arguments;
  switch (event.fieldName) {
    case 'acceptOffer': return acceptOffer(a.spotId!, a.vanId!, false);
    case 'operatorAcceptByPhone': return acceptOffer(a.spotId!, a.vanId!, true);
    case 'vanAvailable': return vanAvailable(a.vanId!);
    case 'recordOutcome': return recordOutcome(a.spotId!, a.outcome!);
    default: throw new Error(`Unknown field ${event.fieldName}`);
  }
};
