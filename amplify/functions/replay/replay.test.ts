import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateNight } from '../../../core/src/generate';
import { FIXED_NIGHTS } from '../simulate/contract';
import { ACCEPT_AFTER_MIN, ARRIVE_AFTER_MIN, badStart, crewCounts, crewMoves, DEMO_NOT_ALLOWED, feedStep, handler, INSIDE_AFTER_MIN, newRecoveries, pickupAnswer, replayReport, silentAt, skipDropped, TICK_MS } from './handler';
import { plan } from '../lifecycle/handler';
import { archivedTempC, clockMs, NIGHT_MIN, nightStartOf, running, timeFor, timeScaleFor, type ReplayRun } from './run';

const startedAt = '2026-12-18T15:00:00.000Z';
const run: ReplayRun = { night: 'replay-2026-01-06-s7-3', date: '2026-01-06', seed: 7, timeScale: 1 / 60, reports: 40, vans: ['van-A', 'van-B', 'van-C'],
  startedAt, nightStart: nightStartOf('2026-01-06'), endsAt: '2026-12-18T15:06:00.000Z' };
const real = (s: number) => Date.parse(startedAt) + s * 1000;
const ist = (ms: number) => new Date(ms + 5.5 * 3600e3).toISOString().slice(11, 16);

test('replay clock: 22:00 at the start, one replay hour per real minute at 1/60, frozen once stopped', () => {
  assert.equal(nightStartOf('2026-01-06'), '2026-01-06T16:30:00.000Z');
  assert.equal(ist(clockMs(run, real(0))), '22:00');
  assert.equal(ist(clockMs(run, real(60))), '23:00');
  assert.equal(ist(clockMs(run, real(360))), '04:00', 'endsAt is the end of the night');
  const stopped = { ...run, stoppedAt: new Date(real(90)).toISOString() };
  assert.equal(ist(clockMs(stopped, real(300))), '23:30');
  assert.equal(timeFor(run, run.night, real(60)), '2026-01-06T17:30:00.000Z');
  assert.equal(timeFor(run, '2026-12-18', real(60)), new Date(real(60)).toISOString(), 'other nights keep the wall clock');
  assert.equal(timeFor(undefined, run.night, real(60)), new Date(real(60)).toISOString());
});

test('running: not stopped and not past endsAt', () => {
  assert.equal(running(run, real(10)), true);
  assert.equal(running(run, real(361)), false);
  assert.equal(running({ ...run, stoppedAt: startedAt }, real(10)), false);
  assert.equal(running(undefined), false);
});

test('timeScaleFor: the run\'s scale on its night only', () => {
  assert.equal(timeScaleFor({ ...run, timeScale: 1 / 120 }, { night: run.night, synthetic: true }), 1 / 120);
  assert.equal(timeScaleFor(run, { night: 'replay-2026-01-06-s7-2', synthetic: true }), 1 / 60);
  assert.equal(timeScaleFor(run, { night: '2026-12-18', synthetic: false }), 1);
});

test('archived temperature: the replay night\'s hourly reading at the replay clock', () => {
  assert.equal(archivedTempC('2026-01-06', '2026-01-06T17:40:00Z'), 10.3, '23:10 IST reads the 23:00 hour');
  assert.equal(archivedTempC('2026-01-06', '2026-01-06T19:00:00Z'), 10, '00:30 IST, next calendar day');
  assert.equal(archivedTempC('2026-01-05', '2026-01-05T17:40:00Z'), null, 'no archive for that night');
  for (const d of FIXED_NIGHTS) for (let h = 0; h < 6; h++) {
    assert.equal(typeof archivedTempC(d, new Date(Date.parse(nightStartOf(d)) + h * 3600e3).toISOString()), 'number', `${d} +${h}h`);
  }
});

test('badStart: fixed nights, seeds 1-20, timeScale 1/120-1', () => {
  assert.equal(badStart('2026-01-06', 7, 1 / 60), null);
  assert.equal(badStart('2026-01-08', 20, 1), null);
  for (const [d, s, t] of [['2026-01-05', 7, 1 / 60], ['2026-01-06', 0, 1 / 60], ['2026-01-06', 21, 1 / 60], ['2026-01-06', 1.5, 1 / 60],
    ['2026-01-06', 7, 1 / 200], ['2026-01-06', 7, 2], ['2026-01-06', 7, Number.NaN], [undefined, 7, 1 / 60]] as const) {
    assert.equal(badStart(d, s, t), 'BAD_NIGHT', JSON.stringify([d, s, t]));
  }
});

test('every generated report and script event falls inside the replayed night, so the feeder sends them all', () => {
  for (const date of FIXED_NIGHTS) {
    const g = generateNight(7, { date });
    const start = Date.parse(nightStartOf(date)), end = start + NIGHT_MIN * 60e3;
    for (const x of [...g.reports, ...g.script]) assert.ok(Date.parse(x.t) >= start && Date.parse(x.t) < end, `${date} ${x.t}`);
  }
});

test('replayReport: ids unique per run, the run\'s night, synthetic, a fresh status token', () => {
  const g = generateNight(7, { date: '2026-01-06' });
  const a = replayReport(g.reports[0]!, run.night), b = replayReport(g.reports[0]!, 'replay-2026-01-06-s7-4');
  assert.equal(a.night, run.night);
  assert.ok(a.id.startsWith(`${run.night}:`) && a.id !== b.id);
  assert.equal(a.synthetic, true);
  assert.match(a.statusToken, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(a.statusToken, b.statusToken);
  assert.deepEqual([a.t, a.category, a.count, a.flags], [g.reports[0]!.t, g.reports[0]!.category, g.reports[0]!.count, g.reports[0]!.flags]);
});

test('script: Van B is silent from 23:25 until it is available again at 00:10', () => {
  const script = generateNight(7, { date: '2026-01-06' }).script;
  const at = (hhmm: string, next = false) => Date.parse(`2026-01-0${next ? 7 : 6}T${hhmm}:00+05:30`);
  assert.equal(silentAt(script, 'van-B', at('23:24')), false);
  assert.equal(silentAt(script, 'van-B', at('23:25')), true);
  assert.equal(silentAt(script, 'van-B', at('00:09', true)), true);
  assert.equal(silentAt(script, 'van-B', at('00:10', true)), false);
  assert.equal(silentAt(script, 'van-A', at('23:30')), false);
});

test('crewMoves: accept after a minute, pick up on arrival, inside after the drive; a silent van accepts nothing but finishes its job', () => {
  const now = Date.parse('2026-01-06T18:00:00Z');
  const ago = (min: number) => new Date(now - min * 60e3).toISOString();
  const spots = new Map<string, Record<string, unknown>>([
    ['s1', { id: 's1', status: 'offered', vanId: 'van-A', offeredAt: ago(ACCEPT_AFTER_MIN) }],
    ['s2', { id: 's2', status: 'offered', vanId: 'van-B', offeredAt: ago(5) }],
    ['s3', { id: 's3', status: 'assigned', vanId: 'van-C', acceptedAt: ago(ARRIVE_AFTER_MIN), groups: [{ count: 3 }, { count: 1 }] }],
    ['s4', { id: 's4', status: 'offered', vanId: 'van-D', offeredAt: ago(0.5) }],
    ['s5', { id: 's5', status: 'assigned', vanId: 'van-E', acceptedAt: ago(ARRIVE_AFTER_MIN - 1), groups: [{ count: 1 }] }],
    ['s6', { id: 's6', status: 'picked', vanId: 'van-G', pickedAt: ago(INSIDE_AFTER_MIN) }],
    ['s7', { id: 's7', status: 'picked', vanId: 'van-H', pickedAt: ago(INSIDE_AFTER_MIN - 1) }],
  ]);
  const vans = [
    { id: 'van-A', status: 'offered', spotId: 's1' }, { id: 'van-B', status: 'offered', spotId: 's2' }, { id: 'van-C', status: 'toSpot', spotId: 's3' },
    { id: 'van-D', status: 'offered', spotId: 's4' }, { id: 'van-E', status: 'toSpot', spotId: 's5' }, { id: 'van-F', status: 'idle' },
    { id: 'van-G', status: 'toShelter', spotId: 's6' }, { id: 'van-H', status: 'toShelter', spotId: 's7' },
  ];
  assert.deepEqual(crewMoves(vans, spots, now, (id) => id === 'van-B'), [
    { kind: 'accept', spotId: 's1', vanId: 'van-A' },
    { kind: 'pickup', spotId: 's3', vanId: 'van-C', counts: [3, 1] }, // no truth given: the reported counts
    { kind: 'inside', spotId: 's6', vanId: 'van-G' },
  ]);
  assert.deepEqual(crewMoves(vans, spots, now, () => false, () => [2, 1]).find((m) => m.kind === 'pickup'), { kind: 'pickup', spotId: 's3', vanId: 'van-C', counts: [2, 1] });
  assert.deepEqual(crewMoves(vans, spots, now, () => false).map((m) => m.vanId), ['van-A', 'van-B', 'van-C', 'van-G']);
  assert.deepEqual(crewMoves(vans, spots, now, (id) => id === 'van-C' || id === 'van-G').map((m) => m.vanId), ['van-A', 'van-B', 'van-C', 'van-G'], 'silent vans still pick up and report inside');
});

test('crewCounts: the crew finds the truth, so the scripted family of 3 is 2; each person once; unknown reports keep their count', () => {
  const g = generateNight(7, { date: '2026-01-06' });
  const ownerOf = new Map(g.truth.flatMap((p) => p.reportIds.map((id) => [id.split(':').pop()!, p] as const)));
  const asReplay = (ids: string[]) => ids.map((id) => `replay-2026-01-06-s7-9:${id.split(':').pop()}`);
  const family = g.truth.find((p) => p.scripted === 'jm-family')!;
  assert.deepEqual([family.reportedCount, family.actualCount], [3, 2]);
  assert.deepEqual(crewCounts([{ count: 3, reportIds: asReplay(family.reportIds) }], ownerOf), [2]);
  const woman = g.truth.find((p) => p.scripted === 'jm-woman')!;
  assert.equal(woman.reportIds.length, 2);
  assert.deepEqual(crewCounts([{ count: 1, reportIds: asReplay([woman.reportIds[0]!]) }, { count: 1, reportIds: asReplay([woman.reportIds[1]!]) }], ownerOf), [1, 0],
    'a missed merge: the same woman is found once');
  assert.deepEqual(crewCounts([{ count: 4, reportIds: ['x:report-99999'] }], ownerOf), [4]);
});

test('crewMoves: a blocked van the script did not silence is recovered (stand-in "I\'m available"); a silenced one is not', () => {
  const vans = [{ id: 'van-A', status: 'blocked' }, { id: 'van-B', status: 'blocked' }, { id: 'van-C', status: 'idle' }];
  assert.deepEqual(crewMoves(vans, new Map(), 0, (id) => id === 'van-B'), [{ kind: 'recover', vanId: 'van-A' }]);
  assert.deepEqual(crewMoves(vans, new Map(), 0, () => true), []);
});

test('stand-in recovery notice: once per block, not every tick while "I\'m available" keeps failing; a new block gets a new one', () => {
  const noticed = new Set<string>();
  const blocked = [{ id: 'van-A', status: 'blocked' }, { id: 'van-B', status: 'idle' }];
  assert.deepEqual(newRecoveries(blocked, ['van-A'], noticed), ['van-A'], 'first tick of the block: notice');
  for (let tick = 0; tick < 5; tick++) assert.deepEqual(newRecoveries(blocked, ['van-A'], noticed), [], 'still blocked (vanAvailable failing): no repeat');
  assert.deepEqual(newRecoveries([{ id: 'van-A', status: 'idle' }], [], noticed), [], 'recovered');
  assert.deepEqual(newRecoveries(blocked, ['van-A'], noticed), ['van-A'], 'blocked again later: a new notice');
  assert.deepEqual(newRecoveries([...blocked, { id: 'van-C', status: 'blocked' }], ['van-A', 'van-C'], noticed), ['van-C'], 'per van');
});

test('feeder tick: a crew sees an offer and accepts it before amber, at the fastest replay scale', () => {
  const amberS = plan(0, 1 / 120).offer; // 2 s at 1/120 (Step Functions rounds to whole seconds)
  // Worst case: the offer lands just after a scan, so the accept goes out ACCEPT_AFTER_MIN + one tick later (+ the tick's own work).
  assert.ok((ACCEPT_AFTER_MIN * 60 / 120) + TICK_MS / 1000 <= amberS / 2, `accept by ${ACCEPT_AFTER_MIN * 0.5 + TICK_MS / 1000} s vs amber at ${amberS} s`);
});

test('startReplay / stopReplay: demo (judge) accounts are refused before anything is read or written', async () => {
  const args = { date: '2026-01-06', seed: 7, timeScale: 1 / 120 };
  for (const identity of [{ sub: 'j', groups: ['desk', 'demo'] }, { sub: 'j', claims: { 'cognito:groups': ['desk', 'demo'] } }]) {
    assert.deepEqual(await handler({ fieldName: 'startReplay', arguments: args, identity }), { ok: false, code: DEMO_NOT_ALLOWED });
    assert.deepEqual(await handler({ fieldName: 'stopReplay', arguments: {}, identity }), { ok: false, code: DEMO_NOT_ALLOWED });
  }
});

test('startReplay while a run is going: ALREADY_RUNNING before the night counter moves', async () => {
  const { DynamoDBDocumentClient } = await import('@aws-sdk/lib-dynamodb');
  const sent: string[] = [];
  const now = Date.now(), going = { ...run, startedAt: new Date(now - 10e3).toISOString(), endsAt: new Date(now + 60e3).toISOString() };
  const saved = DynamoDBDocumentClient.prototype.send;
  DynamoDBDocumentClient.prototype.send = (async (c: { constructor: { name: string } }) => {
    sent.push(c.constructor.name);
    return c.constructor.name === 'GetCommand' ? { Item: going } : {};
  }) as never;
  try {
    assert.deepEqual(await handler({ fieldName: 'startReplay', arguments: { date: '2026-01-06', seed: 7, timeScale: 1 / 120 }, identity: { sub: 't', groups: ['desk'] } }),
      { ok: false, code: 'ALREADY_RUNNING' });
    assert.deepEqual(sent, ['GetCommand'], 'no UpdateCommand: the counter is untouched');
  } finally {
    DynamoDBDocumentClient.prototype.send = saved;
  }
});

test('feedStep: the run ends by itself at endsAt (04:00 replay time) whether or not stopReplay is called', () => {
  assert.equal(feedStep(run, run.night, real(10)), 'go');
  assert.equal(feedStep(run, run.night, real(359)), 'go');
  assert.equal(feedStep(run, run.night, real(360)), 'end', 'endsAt: stop the cases and exit');
  assert.equal(feedStep(run, run.night, real(3600)), 'end', 'a late retry of the feeder also just ends');
  assert.equal(feedStep({ ...run, stoppedAt: new Date(real(30)).toISOString() }, run.night, real(31)), 'exit', 'stopReplay already stopped the cases');
  assert.equal(feedStep(run, 'replay-2026-01-06-s7-2', real(10)), 'exit', 'a newer run replaced this one');
  assert.equal(feedStep(undefined, run.night, real(10)), 'exit');
});

test('stand-in pickup answered NOT_ASSIGNED (someone else handled the spot): dropped quietly, never sent again', () => {
  assert.equal(pickupAnswer('OK'), 'ok');
  assert.equal(pickupAnswer('NOT_ASSIGNED'), 'drop', 'no retry, no log line');
  for (const code of ['BAD_COUNTS', 'NO_BED', 'CONFLICT', 'DEMO_SYNTHETIC_ONLY', undefined]) assert.equal(pickupAnswer(code), 'warn', String(code));
  const moves = [
    { kind: 'pickup' as const, spotId: 's1', vanId: 'van-A', counts: [2] },
    { kind: 'pickup' as const, spotId: 's2', vanId: 'van-B', counts: [1] },
    { kind: 'inside' as const, spotId: 's1', vanId: 'van-A' },
    { kind: 'recover' as const, vanId: 'van-C' },
  ];
  assert.deepEqual(skipDropped(moves, new Set(['s1'])), moves.slice(1), "only s1's pickup is skipped; its other moves and other spots still go");
  assert.deepEqual(skipDropped(moves, new Set()), moves);
});
