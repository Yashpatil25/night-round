import assert from 'node:assert/strict';
import { test } from 'node:test';
import { schema } from '../../data/resource';
import { badCounts, nobodyOnBoard, pickupPlan, pickupWrites, splitPlan } from './handler';

// Jama Masjid area; F = family shelter, W = women's, M1/M2 = men's. Free beds = capacity − lastNightOccupied − held − checkedIn.
const shelter = (id: string, type: string, free: number, held: number, lat = 28.6507, lng = 77.2334) =>
  ({ id, name: id, type, lat, lng, capacity: 50, lastNightOccupied: 50 - free - held, held, checkedIn: 0, version: 4 });
const group = (category: string, count: number, holdShelterId?: string, reportIds = ['r1']) =>
  ({ category, count, elderly: false, reportIds, ...(holdShelterId ? { holdShelterId, heldBeds: count } : { heldBeds: 0 }) });
const spot = (groups: unknown[], status = 'assigned') =>
  ({ id: 'n:spot-1', night: 'n', lat: 28.6507, lng: 77.2334, place: 'Jama Masjid gate 1', status, vanId: 'van-A', alert: 'none', version: 7, groups });
const heldAt = (plan: ReturnType<typeof pickupPlan>, id: string) => (plan.held as { id: string; held: number }[]).find((s) => s.id === id)?.held;

test('recordPickup counts: one whole number 0–20 per group, in order (BAD_COUNTS otherwise)', () => {
  const gs = [group('woman', 1, 'W'), group('family', 3, 'F')];
  assert.equal(badCounts([1, 2], gs), false);
  assert.equal(badCounts([0, 20], gs), false);
  assert.equal(badCounts([0, 2], gs), false, 'one group not there is fine');
  for (const bad of [[1], [1, 2, 3], [1, 21], [1, -1], [1, 1.5], [1, '2'], null, 'x']) assert.equal(badCounts(bad, gs), true, JSON.stringify(bad));
  assert.equal(badCounts([0, 0], gs), true, 'nobody at all: the crew records not_found instead');
  assert.equal(badCounts([], []), true, 'no groups, no people');
});

test('pickup, fewer people: the family of 3 is 2 → 1 family bed released, 2 ride', () => {
  const p = pickupPlan(spot([group('family', 3, 'F')]), [shelter('F', 'family', 5, 3)], [2]);
  assert.equal(heldAt(p, 'F'), 2);
  assert.deepEqual([p.riding, p.alert, p.groups[0]!.heldBeds], [2, 'none', 2]);
  assert.equal(p.text, 'Jama Masjid gate 1: picked up 2 people. Crew found 2, not 3. 1 bed released.');
});

test('pickup, nobody in one group: its whole hold is released', () => {
  const p = pickupPlan(spot([group('woman', 1, 'W'), group('man', 1, 'M1')]), [shelter('W', 'women', 5, 1), shelter('M1', 'men', 5, 1)], [1, 0]);
  assert.equal(heldAt(p, 'M1'), 0);
  assert.equal(p.groups[1]!.holdShelterId, undefined);
  assert.equal(p.riding, 1);
});

test('pickup, more people: extra beds in the same shelter when it has room', () => {
  const p = pickupPlan(spot([group('woman', 1, 'W')]), [shelter('W', 'women', 3, 1)], [2]);
  assert.equal(heldAt(p, 'W'), 2);
  assert.deepEqual([p.riding, p.alert], [2, 'none']);
  assert.match(p.text, /Crew found 2, not 1\. 1 more bed booked\./);
});

test('pickup, more people and no shelter has room: the hold is kept, red_no_bed, the group does not ride', () => {
  const p = pickupPlan(spot([group('woman', 1, 'W'), group('man', 1, 'M1')]), [shelter('W', 'women', 3, 1), shelter('M1', 'men', 0, 1), shelter('M2', 'men', 1, 0)], [1, 3]);
  assert.deepEqual(p.held, [], 'no shelter count changes');
  assert.deepEqual([p.groups[1]!.holdShelterId, p.groups[1]!.heldBeds, p.groups[1]!.count], ['M1', 1, 3]);
  assert.deepEqual([p.riding, p.alert], [1, 'red_no_bed'], 'only the woman rides: a group rides only with all its beds held');
  assert.match(p.text, /3 without a bed stay at the spot \(red_no_bed\)/);
});

test('pickup, more people: the whole group moves to the nearest fitting shelter with room', () => {
  const p = pickupPlan(spot([group('man', 1, 'M1')]), [shelter('M1', 'men', 0, 1), shelter('M2', 'men', 4, 0, 28.652, 77.234)], [3]);
  assert.deepEqual([heldAt(p, 'M1'), heldAt(p, 'M2')], [0, 3]);
  assert.deepEqual([p.groups[0]!.holdShelterId, p.riding], ['M2', 3]);
});

test('splitGroup plan: one group per report, the first keeps the hold; codes for the contract cases', () => {
  const reports = [
    { id: 'r1', t: '2026-01-06T18:00:00Z', lat: 28.6507, lng: 77.2334, place: 'p', category: 'woman', count: 1, flags: { elderly: false, injured: false, intoxicated: false, noBlanket: false }, statusToken: 'a', synthetic: true, night: 'n' },
    { id: 'r2', t: '2026-01-06T18:08:00Z', lat: 28.6508, lng: 77.2335, place: 'p', category: 'woman', count: 1, flags: { elderly: false, injured: false, intoxicated: false, noBlanket: false }, statusToken: 'b', synthetic: true, night: 'n' },
  ];
  const s = spot([group('woman', 1, 'W', ['r1', 'r2']), group('man', 1, undefined, ['r3'])], 'open');
  const out = splitPlan(s, reports);
  assert.ok(Array.isArray(out));
  assert.deepEqual(out.map((g) => [g.category, g.count, g.holdShelterId ?? null, g.heldBeds]), [['woman', 1, 'W', 1], ['woman', 1, null, 0], ['man', 1, null, 0]]);
  assert.deepEqual(splitPlan(s, reports, 0), out, 'the same with groupIndex 0');
  assert.equal(splitPlan(s, reports, 1), 'NOTHING_TO_SPLIT', 'one report in that group');
  assert.equal(splitPlan(s, reports, 5), 'BAD_GROUP');
  assert.equal(splitPlan(s, reports, -1), 'BAD_GROUP');
  assert.equal(splitPlan({ ...s, status: 'assigned' }, reports), 'NOT_OPEN');
  assert.equal(splitPlan(spot([group('man', 1, undefined, ['r3'])], 'open'), []), 'NOTHING_TO_SPLIT');
});

test('schema: the #28 signatures; recordPickup for van + desk, splitGroup for desk only; both pushed by onChange', () => {
  const sdl = schema.transform().schema;
  const line = (op: string) => sdl.split('\n').find((l) => l.trim().startsWith(op + '('))!.trim();
  assert.equal(line('recordPickup'), 'recordPickup(spotId: ID!, vanId: ID!, actualCounts: [Int!]!): Change @function(name: \"FnRecordPickup\") @auth(rules: [{allow: groups, groups: [\"van\", \"desk\"]}])');
  assert.equal(line('splitGroup'), 'splitGroup(spotId: ID!, groupIndex: Int): Change @function(name: \"FnSplitGroup\") @auth(rules: [{allow: groups, groups: [\"desk\"]}])');
  const subscribe = /onChange[\s\S]*?mutations: \[([^\]]*)\]/.exec(sdl)?.[1] ?? '';
  assert.ok(subscribe.includes('recordPickup') && subscribe.includes('splitGroup'), subscribe);
});

test('outcome inside with nobody on board (NOBODY_ON_BOARD): the only group found more people than any shelter has room for', () => {
  const plan = pickupPlan(spot([group('family', 3, 'F')]), [shelter('F', 'family', 0, 3)], [4]);
  assert.equal(plan.riding, 0);
  assert.equal(plan.alert, 'red_no_bed');
  assert.equal(nobodyOnBoard(plan.groups), true, 'the family stays at the spot: "inside" must not close it');
  assert.equal(nobodyOnBoard([group('family', 3, 'F')]), false, 'assigned, all beds held: rides');
  assert.equal(nobodyOnBoard([{ ...group('woman', 0), heldBeds: 0 }, group('man', 2)]), true, 'one group found empty, the other has no bed');
  assert.equal(nobodyOnBoard([{ ...group('woman', 0), heldBeds: 0 }, group('man', 1, 'M1')]), false);
});

function assertBalanced(u: { ConditionExpression: string; UpdateExpression: string; ExpressionAttributeNames?: object; ExpressionAttributeValues: object }, why: string) {
  const text = `${u.ConditionExpression} ${u.UpdateExpression}`;
  const used = (re: RegExp) => new Set(text.match(re) ?? []);
  assert.deepEqual(new Set(Object.keys(u.ExpressionAttributeNames ?? {})), used(/#\w+/g), `${why}: names`);
  assert.deepEqual(new Set(Object.keys(u.ExpressionAttributeValues)), used(/:\w+/g), `${why}: values`);
}
const t0 = '2026-01-06T18:30:00.000Z';

test('pickup, nobody rides: the van is free, the spot is open again (red_no_bed) with the people still there, and the desk gets a notice', () => {
  const s = spot([group('woman', 1, 'W'), group('family', 3, 'F')]);
  const plan = pickupPlan(s, [shelter('W', 'women', 0, 1), shelter('F', 'family', 0, 3)], [0, 4]);
  assert.equal(plan.riding, 0);
  const w = pickupWrites(s, 'van-A', plan, t0);
  assert.equal(w.reopen, true);
  const sv = w.spotUpdate.ExpressionAttributeValues as Record<string, unknown>;
  assert.equal(sv[':open'], 'open');
  assert.equal(sv[':nobed'], 'red_no_bed');
  assert.deepEqual((sv[':groups'] as { category: string; count: number }[]).map((g) => [g.category, g.count]), [['family', 4]], 'the empty group is dropped');
  assert.match(w.spotUpdate.UpdateExpression, /REMOVE vanId, offeredAt, taskToken/, 'no van; the lifecycle parks a new token');
  assert.match(w.spotUpdate.ConditionExpression, /#s = :assigned AND vanId = :van/);
  assert.equal((w.vanUpdate.ExpressionAttributeValues as Record<string, unknown>)[':idle'], 'idle');
  assert.match(w.vanUpdate.UpdateExpression, /onboard = :zero.*REMOVE spotId/, 'free for new offers');
  assert.deepEqual(w.events.map((e) => e.kind), ['pickup', 'notice']);
  assert.equal(w.shown.text, 'No bed for group at Jama Masjid gate 1 — needs a manual call');
  assert.equal(w.shown.kind, 'notice');
  assertBalanced(w.spotUpdate, 'reopen spot');
  assertBalanced(w.vanUpdate, 'free van');
});

test('pickup, someone rides: picked, the van drives to the shelter with them, no notice', () => {
  const s = spot([group('woman', 1, 'W'), group('family', 3, 'F')]);
  const plan = pickupPlan(s, [shelter('W', 'women', 0, 1), shelter('F', 'family', 0, 3)], [1, 4]);
  assert.equal(plan.riding, 1);
  const w = pickupWrites(s, 'van-A', plan, t0);
  assert.equal(w.reopen, false);
  assert.equal((w.spotUpdate.ExpressionAttributeValues as Record<string, unknown>)[':picked'], 'picked');
  assert.deepEqual([(w.vanUpdate.ExpressionAttributeValues as Record<string, unknown>)[':toShelter'], (w.vanUpdate.ExpressionAttributeValues as Record<string, unknown>)[':n']], ['toShelter', 1]);
  assert.deepEqual(w.events.map((e) => e.kind), ['pickup']);
  assert.equal(w.shown.kind, 'pickup');
  assertBalanced(w.spotUpdate, 'picked spot');
  assertBalanced(w.vanUpdate, 'van to shelter');
});
