// Concurrency tests against the REAL DynamoDB tables of a deployed sandbox (CLAUDE.md §9, B).
// Sandbox only: refuses unless every table is tagged amplify:deployment-type=sandbox.
// Opt-in: INTEGRATION=1 npx tsx --test amplify/functions/mutations/concurrency.test.ts
// Needs amplify_outputs.json from `npx ampx sandbox` (or SPOT_TABLE/VAN_TABLE/SHELTER_TABLE/EVENT_TABLE)
// and AWS credentials for that account.
// Seeds rows with a unique TEST-<run> prefix and deletes them (and their events) afterwards.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { DescribeTableCommand, DynamoDBClient, ListTagsOfResourceCommand } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

const outputs = existsSync('amplify_outputs.json') ? JSON.parse(readFileSync('amplify_outputs.json', 'utf8')) : {};
const fromEnv = process.env.SPOT_TABLE
  ? { Spot: process.env.SPOT_TABLE, Van: process.env.VAN_TABLE!, Shelter: process.env.SHELTER_TABLE!, Event: process.env.EVENT_TABLE! }
  : undefined;
const tables: Record<string, string> | undefined = outputs.custom?.tables ?? fromEnv;
const skip = process.env.INTEGRATION !== '1' || !tables ? 'set INTEGRATION=1 and deploy a sandbox first' : false;

const raw = new DynamoDBClient({});
const db = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
const run = `TEST-${Date.now()}`;
const seeded: [string, string][] = [];
let m: typeof import('./handler');

async function seed(model: string, item: Record<string, unknown>) {
  await db.send(new PutCommand({ TableName: tables![model], Item: item }));
  seeded.push([model, item.id as string]);
}
const get = async (model: string, id: string) =>
  (await db.send(new GetCommand({ TableName: tables![model], Key: { id }, ConsistentRead: true }))).Item!;

const t0 = new Date().toISOString();
// A replay night far from the wall clock: events must take the spot's night, not today's date.
const NIGHT = '2026-01-06';
const spot = (id: string, over: Record<string, unknown>) => ({
  id, night: NIGHT, lat: 28.6507, lng: 77.2334, place: 'Jama Masjid gate 1 (test)', groups: [], status: 'open', alert: 'none',
  reofferCount: 0, statusLine: 'Reported. Finding a van and a bed.', createdAt: t0, updatedAt: t0, lastReportAt: t0,
  version: 0, synthetic: true, risk: { total: 0, who: 0, cold: 0, wait: 0, extra: 0, injured: 0 }, ...over,
});
const van = (id: string, over: Record<string, unknown>) => ({
  id, lat: 28.65, lng: 77.23, seats: 6, onboard: 0, status: 'idle', version: 0, createdAt: t0, updatedAt: t0, ...over,
});

before(async () => {
  if (skip) return;
  // CLAUDE.md §7 B: integration tests run ONLY against a sandbox (yashdev), never production.
  // Production is a branch deploy, so its tables are not tagged amplify:deployment-type=sandbox.
  for (const name of Object.values(tables!)) {
    const arn = (await raw.send(new DescribeTableCommand({ TableName: name }))).Table!.TableArn!;
    const tags = (await raw.send(new ListTagsOfResourceCommand({ ResourceArn: arn }))).Tags ?? [];
    if (!tags.some((t) => t.Key === 'amplify:deployment-type' && t.Value === 'sandbox')) {
      throw new Error(`Refusing to run: ${name} is not a sandbox table (production?).`);
    }
  }
  for (const [k, v] of Object.entries(tables!)) process.env[`${k.toUpperCase()}_TABLE`] = v;
  m = await import('./handler');
});

after(async () => {
  if (skip) return;
  for (const [model, id] of seeded) await db.send(new DeleteCommand({ TableName: tables![model], Key: { id } }));
  const events = await db.send(new ScanCommand({
    TableName: tables!.Event,
    FilterExpression: 'begins_with(spotId, :p) OR begins_with(vanId, :p) OR begins_with(night, :p)',
    ExpressionAttributeValues: { ':p': run },
  }));
  for (const e of events.Items ?? []) await db.send(new DeleteCommand({ TableName: tables!.Event, Key: { id: e.id } }));
});

test('10 simultaneous acceptOffer calls: exactly one wins, the rest get ALREADY_TAKEN', { skip }, async () => {
  const s = `${run}-P1`, v = `${run}-VA`;
  await seed('Spot', spot(s, { status: 'offered', vanId: v }));
  await seed('Van', van(v, { status: 'offered', spotId: s }));

  const results = await Promise.all(Array.from({ length: 10 }, () => m.acceptOffer(s, v, false)));
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.filter((r) => r.code === 'ALREADY_TAKEN').length, 9);
  const after = await get('Spot', s);
  assert.equal(after.status, 'assigned');
  assert.equal(after.version, 1); // written exactly once
  assert.equal((await get('Van', v)).status, 'toSpot');
});

test('a van the spot was NOT offered to (e.g. after reassignment) gets ALREADY_TAKEN', { skip }, async () => {
  const s = `${run}-P2`, vA = `${run}-VA2`, vB = `${run}-VB2`;
  await seed('Spot', spot(s, { status: 'offered', vanId: vB }));
  await seed('Van', van(vA, { status: 'blocked' }));
  await seed('Van', van(vB, { status: 'offered', spotId: s }));

  const [late, winner] = await Promise.all([m.acceptOffer(s, vA, false), m.acceptOffer(s, vB, true)]);
  assert.deepEqual(late, { ok: false, code: 'ALREADY_TAKEN' });
  assert.equal(winner.code, 'OK');
  // the payload onChange pushes to /desk and /van: the rows as written
  assert.equal(winner.spot?.status, 'assigned');
  assert.equal(winner.spot?.statusLine, `Van ${vB} is on the way.`);
  assert.equal(winner.van?.status, 'toSpot');
  assert.equal(winner.event?.service, 'DynamoDB conditional write');
  assert.equal(winner.event?.night, NIGHT); // from the spot, not the wall clock
});

test('two check-ins competing for the last bed: exactly one succeeds, beds never overbook', { skip }, async () => {
  const sh = `${run}-S`;
  // estimated free = 10 − 9 − 0 − 0 = 1
  await seed('Shelter', { id: sh, name: 'Test shelter', lat: 28.66, lng: 77.23, capacity: 10, type: 'men', typeSource: 'name',
    lastNightOccupied: 9, occupancyDate: '2026-01-05', held: 0, checkedIn: 0, coordSource: 'manual', version: 0, createdAt: t0, updatedAt: t0 });
  const group = { category: 'man', count: 1, elderly: false, reportIds: [], holdShelterId: sh, heldBeds: 0 };
  await seed('Spot', spot(`${run}-Q1`, { status: 'assigned', groups: [group] }));
  await seed('Spot', spot(`${run}-Q2`, { status: 'assigned', groups: [group] }));

  const results = await Promise.all([m.recordOutcome(`${run}-Q1`, 'inside'), m.recordOutcome(`${run}-Q2`, 'inside')]);
  assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
  assert.equal(results.filter((r) => r.code === 'NO_BED').length, 1, JSON.stringify(results));
  const s = await get('Shelter', sh);
  assert.equal(s.checkedIn, 1);
  assert.equal(s.held, 0);
});

test('outcome after pickup: holds convert to check-ins, van freed, second call is ALREADY_DONE', { skip }, async () => {
  const sh = `${run}-S2`, v = `${run}-VC`, s = `${run}-P3`;
  await seed('Shelter', { id: sh, name: 'Test family shelter', lat: 28.66, lng: 77.23, capacity: 50, type: 'family', typeSource: 'name',
    lastNightOccupied: 40, occupancyDate: '2026-01-05', held: 3, checkedIn: 0, coordSource: 'manual', version: 0, createdAt: t0, updatedAt: t0 });
  // reported as a family of 3, the crew found 2 (worked example, §16)
  await seed('Spot', spot(s, { status: 'picked', vanId: v,
    groups: [{ category: 'family', count: 2, elderly: false, reportIds: [], holdShelterId: sh, heldBeds: 3 }] }));
  await seed('Van', van(v, { status: 'toShelter', onboard: 2, spotId: s }));

  const [first, second] = await Promise.all([m.recordOutcome(s, 'inside'), m.recordOutcome(s, 'inside')]);
  assert.deepEqual([first, second].map((r) => r.code).sort(), ['ALREADY_DONE', 'OK']);
  assert.equal((first.ok ? first : second).event?.night, NIGHT); // from the spot, not the wall clock
  const shelter = await get('Shelter', sh);
  assert.deepEqual([shelter.held, shelter.checkedIn], [0, 2]); // 1 unused hold released
  const spotAfter = await get('Spot', s);
  assert.equal(spotAfter.status, 'inside');
  assert.equal(spotAfter.statusLine, "They're inside.");
  const vanAfter = await get('Van', v);
  assert.deepEqual([vanAfter.status, vanAfter.onboard, vanAfter.spotId], ['idle', 0, undefined]);
});

test('"I\'m available": 5 simultaneous taps unblock the van once; an unblocked van gets NOT_BLOCKED', { skip }, async () => {
  const v = `${run}-VD`;
  await seed('Van', van(v, { status: 'blocked' }));
  // through handler() with Amplify's real event shape (fieldName at the top level)
  const results = await Promise.all(Array.from({ length: 5 }, () => m.handler({ fieldName: 'vanAvailable', arguments: { vanId: v } })));
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal((await get('Van', v)).status, 'idle');
  assert.deepEqual(await m.vanAvailable(v), { ok: false, code: 'NOT_BLOCKED' });
});

test('dispatch passes racing on the same night: one van offered once, the last bed held once, the shelter never overbooked', { skip, timeout: 90_000 }, async () => {
  const { dispatch } = await import('../../../core/src/dispatch');
  const { straightLineTravel } = await import('../../../core/src/travel');
  const { plans } = await import('../dispatch/handler');
  const { UpdateCommand } = await import('@aws-sdk/lib-dynamodb');
  type NightState = import('../../../core/src/state').NightState;
  const others = await db.send(new ScanCommand({ TableName: tables!.Van, FilterExpression: '#s = :idle', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':idle': 'idle' } }));
  assert.equal(others.Count, 0, 'another idle van in the sandbox would join the race');
  // Its own night, ~15 km from the real shelters; one van, and a shelter with exactly one free bed for two people.
  const at = { lat: 28.73, lng: 77.11 }, t = new Date().toISOString();
  const S1 = `${run}-D1`, S2 = `${run}-D2`, V = `${run}-DV`, H = `${run}-DH`;
  const spotRow = (id: string, elderly: boolean) => spot(id, { night: run, ...at, place: `Dispatch race ${id} (test)`, createdAt: t, lastReportAt: t,
    groups: [{ category: 'woman', count: 1, elderly, reportIds: [], heldBeds: 0 }] });
  const rows = {
    shelter: { id: H, name: 'Dispatch race shelter (test)', ...at, capacity: 3, type: 'women', typeSource: 'name', lastNightOccupied: 2,
      occupancyDate: '2026-01-05', held: 0, checkedIn: 0, coordSource: 'manual', version: 0, createdAt: t, updatedAt: t },
    van: van(V, { ...at, status: 'blocked' }), // freed at the start of the race
    s1: spotRow(S1, true), // elderly: higher risk, first in the queue
    s2: spotRow(S2, false),
  };
  const pass = async (state: NightState) => {
    const r = await dispatch(state, new Date().toISOString(), straightLineTravel, 5);
    const codes: string[] = [];
    for (const [id, p] of plans(state, r.state, r.offers)) codes.push(`${id}:${(await m.dispatchSpot(id, p)).code}`);
    return codes;
  };
  await seed('Shelter', rows.shelter);
  await seed('Van', rows.van);
  await seed('Spot', rows.s1); // the deployed dispatcher runs on these inserts: no van yet, so it only holds the bed (S1)
  await seed('Spot', rows.s2);
  await new Promise((r) => setTimeout(r, 6000));
  // Fresh state, as a dispatch run would read it; then free the van and race: two passes on this same state, plus
  // the deployed dispatcher, which the van becoming idle triggers at the same moment.
  const fresh = await Promise.all([get('Spot', S1), get('Spot', S2), get('Van', V), get('Shelter', H)]);
  const freed = { ...fresh[2], status: 'idle', version: (fresh[2].version as number) + 1 };
  const state = { night: run, reports: [], spots: [fresh[0], fresh[1]], vans: [freed], shelters: [fresh[3]] } as unknown as NightState;
  await db.send(new UpdateCommand({ TableName: tables!.Van, Key: { id: V }, UpdateExpression: 'SET #s = :idle, version = :v',
    ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':idle': 'idle', ':v': freed.version } }));
  const results = await Promise.all([pass(state), pass(state)]);
  await new Promise((r) => setTimeout(r, 6000)); // let the deployed dispatcher finish too

  const [s1, s2, v, h] = await Promise.all([get('Spot', S1), get('Spot', S2), get('Van', V), get('Shelter', H)]);
  const holds = [s1, s2].reduce((n, s) => n + (s.groups as { holdShelterId?: string; heldBeds: number }[])
    .filter((g) => g.holdShelterId === H).reduce((k, g) => k + g.heldBeds, 0), 0);
  assert.equal(h.held, holds, `shelter held ${h.held} must equal the beds the spots hold (${holds}): no double or leaked holds (${results.flat().join(', ')})`);
  assert.ok(h.held + h.checkedIn <= h.capacity - h.lastNightOccupied, 'never past the estimated free beds');
  assert.equal(h.held, 1, 'the one free bed is held exactly once');
  const withVan = [s1, s2].filter((s) => s.vanId === V);
  assert.equal(withVan.length, 1, 'the van is offered to exactly one spot');
  assert.equal(v.status, 'offered');
  assert.equal(v.spotId, withVan[0]!.id, 'van and spot agree on the offer');
  const offersWon = results.flat().filter((c) => c.endsWith(':OK') && c.startsWith(withVan[0]!.id as string)).length;
  assert.ok(offersWon <= 1, `two racing passes both won the offer: ${results.flat().join(', ')}`);
});
