import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Stack } from 'aws-cdk-lib';
import { Function as LambdaFn } from 'aws-cdk-lib/aws-lambda';
import { StateGraph } from 'aws-cdk-lib/aws-stepfunctions';
import { HUMAN_MIN_S, humanWaits, plan } from '../lifecycle/handler';
import { caseLifecycleChain } from '../lifecycle/machine';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SFNClient } from '@aws-sdk/client-sfn';
import { caseStep, freeVanUpdate, offerResult, runOwnsVan } from '../mutations/handler';
import type { ReplayRun } from './run';
import { badHumanVan, liveRealCase, scriptFor, standIns } from './handler';

const run = (over: Partial<ReplayRun> = {}): ReplayRun => ({
  night: 'replay-2026-01-06-s7-1', date: '2026-01-06', seed: 7, timeScale: 1 / 60, reports: 53, vans: ['van-A', 'van-B', 'van-C'],
  startedAt: new Date(Date.now() - 10e3).toISOString(), nightStart: '2026-01-06T16:30:00.000Z',
  endsAt: new Date(Date.now() + 300e3).toISOString(), ...over,
});

test('humanWaits: at least 20 real seconds before amber and before reassignment; the scaled ladder when it is longer', () => {
  assert.deepEqual(humanWaits(60, 1 / 60), { offer: HUMAN_MIN_S, remind: HUMAN_MIN_S });
  assert.deepEqual(humanWaits(30, 1 / 120), { offer: 20, remind: 20 });
  const real = plan(60, 1);
  assert.deepEqual(humanWaits(60, 1), { offer: real.offer, remind: real.remind }); // real time: 180 s and 120 s, unchanged
});

test('offerResult: plain OFFERED unless the offer goes to the running replay\'s human van on its own night', () => {
  const plain = { result: 'OFFERED' };
  assert.deepEqual(offerResult('van-A', '2026-12-19', 60, undefined), plain); // a live night
  assert.deepEqual(offerResult('van-A', 'replay-2026-01-06-s7-1', 60, run()), plain); // a run without humanVan
  assert.deepEqual(offerResult('van-B', 'replay-2026-01-06-s7-1', 60, run({ humanVan: 'van-A' })), plain); // another van
  assert.deepEqual(offerResult('van-A', 'replay-2026-01-06-s7-2', 60, run({ humanVan: 'van-A' })), plain); // another night
  assert.deepEqual(offerResult('van-A', 'replay-2026-01-06-s7-1', 60, run({ humanVan: 'van-A', stoppedAt: new Date().toISOString() })), plain);
  assert.deepEqual(offerResult('van-A', 'replay-2026-01-06-s7-1', 60, run({ humanVan: 'van-A' })),
    { result: 'OFFERED_HUMAN', wait: { offer: 20, remind: 20 } });
});

test('caseStep: a case the dispatcher offered before Queue parked its token gets the same answer as dispatchSpot', async () => {
  const night = 'replay-2026-01-06-s7-99';
  const human: ReplayRun = { night, date: '2026-01-06', seed: 7, timeScale: 1 / 60, startedAt: new Date().toISOString(), nightStart: '2026-01-06T16:30:00.000Z',
    endsAt: new Date(Date.now() + 60e3).toISOString(), sent: 0, scriptSent: 0, reports: 1, humanVan: 'van-A' } as ReplayRun;
  const spots: Record<string, unknown> = {
    [`${night}:spot-1`]: { id: `${night}:spot-1`, night, status: 'offered', vanId: 'van-A', risk: { total: 40 } },
    [`${night}:spot-2`]: { id: `${night}:spot-2`, night, status: 'offered', vanId: 'van-B', risk: { total: 40 } },
    '2026-12-19:spot-3': { id: '2026-12-19:spot-3', night: '2026-12-19', status: 'offered', vanId: 'van-A', risk: { total: 40 } },
  };
  const outputs: unknown[] = [];
  const dbSend = DynamoDBDocumentClient.prototype.send;
  const sfnSend = SFNClient.prototype.send;
  DynamoDBDocumentClient.prototype.send = (async (cmd: { input: { Key: { id?: string; key?: string } } }) =>
    ({ Item: cmd.input.Key.key === 'replay#current' ? human : spots[cmd.input.Key.id!] })) as never;
  SFNClient.prototype.send = (async (cmd: { input: { output: string } }) => { outputs.push(JSON.parse(cmd.input.output)); return {}; }) as never;
  try {
    for (const id of Object.keys(spots)) assert.equal((await caseStep(id, 'queue', 'tok')).code, 'OFFERED');
  } finally {
    DynamoDBDocumentClient.prototype.send = dbSend;
    SFNClient.prototype.send = sfnSend;
  }
  assert.deepEqual(outputs, [
    { result: 'OFFERED_HUMAN', wait: humanWaits(40, 1 / 60) }, // the human van on the running replay's night
    { result: 'OFFERED' }, // a stand-in van: plain, exactly as before
    { result: 'OFFERED' }, // a real night: plain, and the run is never read
  ]);
});

test('reassign records which night blocked the van (blockedNight), so a replay stop can tell a real case\'s block apart', async () => {
  const spot = { id: '2026-12-19:spot-1', night: '2026-12-19', status: 'offered', vanId: 'van-A', place: 'Jama Masjid gate 1', synthetic: false };
  const writes: { Update?: { Key: { id: string }; UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown> } }[] = [];
  const dbSend = DynamoDBDocumentClient.prototype.send;
  DynamoDBDocumentClient.prototype.send = (async (cmd: { input: { Key?: { id?: string }; TransactItems?: typeof writes } }) => {
    if (cmd.input.TransactItems) { writes.push(...cmd.input.TransactItems); return {}; }
    return { Item: cmd.input.Key?.id === spot.id ? spot : undefined };
  }) as never;
  try {
    assert.equal((await caseStep(spot.id, 'reassign')).code, 'OK');
  } finally {
    DynamoDBDocumentClient.prototype.send = dbSend;
  }
  const van = writes.find((w) => w.Update?.Key.id === 'van-A')!.Update!;
  assert.match(van.UpdateExpression, /SET #s = :blocked, blockedNight = :night,/);
  assert.equal(van.ExpressionAttributeValues[':night'], '2026-12-19');
  assert.equal(runOwnsVan({ status: 'blocked', blockedNight: van.ExpressionAttributeValues[':night'] }, 'replay-2026-01-06-s7-1'), false);
});

test('state machine: OFFERED goes straight to AwaitAccept as before; OFFERED_HUMAN copies the van\'s waits into $.t first', () => {
  const stack = new Stack();
  const chain = caseLifecycleChain(stack, LambdaFn.fromFunctionArn(stack, 'Fn', 'arn:aws:lambda:ap-southeast-2:123456789012:function:x'));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { States } = new StateGraph(chain.startState, 'test').toGraphJson() as { States: Record<string, any> };
  const choices = States['Offered?'].Choices as { Variable: string; StringEquals: string; Next: string }[];
  assert.equal(choices.find((c) => c.StringEquals === 'OFFERED')?.Next, 'AwaitAccept');
  assert.equal(choices.find((c) => c.StringEquals === 'OFFERED_HUMAN')?.Next, 'HumanWaits');
  assert.equal(States.HumanWaits.Next, 'AwaitAccept');
  assert.equal(States.AwaitAccept.TimeoutSecondsPath, '$.t.offer');
  assert.equal(States.Remind.TimeoutSecondsPath, '$.t.remind');
  // What the Pass state outputs for a human-van offer: the case's fields, with the van's waits in $.t.
  const input = { spotId: 'S', timeScale: 1 / 60, fails: 0, t: { ...plan(60, 1 / 60) }, r: { result: 'OFFERED_HUMAN', wait: { offer: 20, remind: 20 } } };
  const get = (p: string) => p.slice(2).split('.').reduce((x: unknown, k) => (x as Record<string, unknown>)?.[k], input);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fill = (o: Record<string, any>): Record<string, unknown> => Object.fromEntries(Object.entries(o).map(([k, v]) =>
    k.endsWith('.$') ? [k.slice(0, -2), get(v)] : [k, typeof v === 'object' ? fill(v) : v]));
  assert.deepEqual(fill(States.HumanWaits.Parameters), { spotId: 'S', timeScale: 1 / 60, fails: 0,
    t: { offer: 20, remind: 20, noVan: plan(60, 1 / 60).noVan, outcome: plan(60, 1 / 60).outcome } });
});

test('startReplay humanVan: absent or one of the night\'s vans; that van gets no stand-in crew and no scripted silence', () => {
  const vans = ['van-A', 'van-B', 'van-C'];
  assert.equal(badHumanVan(undefined, vans), null);
  assert.equal(badHumanVan(null, vans), null);
  assert.equal(badHumanVan('van-A', vans), null);
  assert.equal(badHumanVan('van-Z', vans), 'BAD_VAN');
  assert.equal(badHumanVan(1, vans), 'BAD_VAN');
  assert.deepEqual(standIns([{ id: 'van-A' }, { id: 'van-B' }], 'van-A').map((v) => v.id), ['van-B']);
  assert.deepEqual(standIns([{ id: 'van-A' }, { id: 'van-B' }]).map((v) => v.id), ['van-A', 'van-B']);
  const script = [{ t: 'x', kind: 'vanSilent' as const, vanId: 'van-B' }, { t: 'y', kind: 'vanAvailable' as const, vanId: 'van-B' }];
  assert.equal(scriptFor(script, 'van-A').length, 2);
  assert.equal(scriptFor(script, 'van-B').length, 0);
});

test('stopReplay frees the run\'s vans: idle, 0 on board, no spotId; never a van a real case holds or blocked', () => {
  const run = 'replay-2026-01-06-s7-1';
  assert.equal(runOwnsVan({ status: 'toSpot', spotId: `${run}:spot-3` }, run), true); // the run's own job
  assert.equal(runOwnsVan({ status: 'blocked', blockedNight: run }, run), true); // blocked by the run's escalation
  assert.equal(runOwnsVan({ status: 'idle' }, run), true); // nothing to protect
  assert.equal(runOwnsVan({ status: 'offered', spotId: '2026-12-19:spot-1' }, run), false); // a real case's job
  assert.equal(runOwnsVan({ status: 'blocked', blockedNight: '2026-12-19' }, run), false); // a real case's escalation
  assert.equal(runOwnsVan({ status: 'blocked', blockedNight: 'replay-2026-01-06-s7-0' }, run), false); // another run's
  assert.equal(runOwnsVan({ status: 'blocked' }, run), false); // blocked before blockedNight was recorded: unknown, keep it
  const u = freeVanUpdate('van-A', 7, '2026-01-06T17:00:00.000Z');
  assert.deepEqual(u.Key, { id: 'van-A' });
  assert.match(u.UpdateExpression, /SET #s = :idle, onboard = :zero, version = version \+ :one, updatedAt = :t REMOVE spotId, blockedNight$/);
  assert.equal(u.ExpressionAttributeValues[':idle'], 'idle');
  assert.equal(u.ExpressionAttributeValues[':zero'], 0);
  // Written only if the van is unchanged since runOwnsVan was checked.
  assert.equal(u.ConditionExpression, 'version = :v');
  assert.equal(u.ExpressionAttributeValues[':v'], 7);
  // DynamoDB rejects a name or value that is passed but unused.
  const expr = `${u.ConditionExpression} ${u.UpdateExpression}`;
  for (const k of [...Object.keys(u.ExpressionAttributeValues), ...Object.keys(u.ExpressionAttributeNames)]) assert.ok(expr.includes(k), k);
});

test('liveRealCase: startReplay refuses (REAL_CASES_ACTIVE) only for a real-night spot a van or bed may still serve', () => {
  for (const status of ['open', 'offered', 'assigned', 'picked']) assert.equal(liveRealCase({ night: '2026-12-19', status }), true, status);
  for (const status of ['inside', 'empty', 'declined']) assert.equal(liveRealCase({ night: '2026-12-19', status }), false, status);
  assert.equal(liveRealCase({ night: 'replay-2026-01-06-s7-13', status: 'open' }), false, 'a replay night never blocks a start');
  assert.equal(liveRealCase({ status: 'open' }), false, 'no night: not a case');
});
