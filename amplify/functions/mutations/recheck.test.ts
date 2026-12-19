import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Stack } from 'aws-cdk-lib';
import { Function as LambdaFn } from 'aws-cdk-lib/aws-lambda';
import { StateGraph } from 'aws-cdk-lib/aws-stepfunctions';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { END_MIN, RECHECK_MIN } from '../../../core/src/simulate';
import { caseLifecycleChain } from '../lifecycle/machine';
import { crewMoves, crewRefuses } from '../replay/handler';
import type { TrueGroup } from '../../../core/src/generate';
import { caseStep, nightMinute, recheckMinute, refusalPlan, reporterStatus, spotOutcomeUpdate } from './handler';

// Night times as UTC instants: 22:00 IST is 16:30Z.
const ist = (hhmm: string, day = hhmm < '12:00' ? '2026-01-07' : '2026-01-06') =>
  new Date(Date.parse(`${day}T${hhmm}:00+05:30`)).toISOString();

test('recheckMinute is #45\'s rule: 02:00, or +60 min past 02:00, never after 04:00; a second refusal is final', () => {
  assert.deepEqual([RECHECK_MIN, END_MIN], [240, 360]); // /core's constants, imported, so live and simulator can't drift
  assert.equal(recheckMinute(nightMinute(ist('23:00')), 0), 240); // → 02:00
  assert.equal(recheckMinute(nightMinute(ist('02:00')), 0), 300); // already 02:00 → 03:00
  assert.equal(recheckMinute(nightMinute(ist('03:00')), 0), 360); // → 04:00 exactly: still within the shift (m <= END_MIN)
  assert.equal(recheckMinute(nightMinute(ist('03:01')), 0), null); // → 04:01: no re-check tonight
  assert.equal(recheckMinute(nightMinute(ist('23:00')), 1), null); // the second refusal
  assert.equal(recheckMinute(nightMinute(ist('20:00')), 0), 240); // an early evening refusal waits for 02:00 too
  assert.deepEqual([nightMinute(ist('22:00')), nightMinute(ist('00:30')), nightMinute(ist('04:00')), nightMinute(ist('21:00'))], [0, 150, 360, -60]);
});

test('refusalPlan: the reporter\'s line, the re-check time, and the real wait (× timeScale)', () => {
  const t = ist('23:00');
  assert.deepEqual(refusalPlan(t, 0, 1 / 60), { count: 1, line: 'Chose to stay; blanket given. A van checks again at 02:00.', recheckAt: ist('02:00'), waitS: 180 });
  assert.equal(refusalPlan(t, 0, 1).waitS, 3 * 3600); // a real night waits the real 3 hours
  assert.deepEqual(refusalPlan(ist('03:30'), 0, 1), { count: 1, line: 'Chose to stay; blanket given. No re-check tonight: the rescue teams\' shift ends at 04:00.' });
  assert.deepEqual(refusalPlan(ist('02:30'), 1, 1), { count: 2, line: 'Chose to stay; blanket given.' });
});

test('a refusal\'s write: refusals counted; recheckAt only while a re-check is due; getStatus is done only on a final refusal', () => {
  const groups = [{ category: 'man', count: 1, heldBeds: 1, holdShelterId: 'NS1', reportIds: [] }] as never;
  const due = spotOutcomeUpdate(3, groups, 'refused', 'T', refusalPlan(ist('23:00'), 0, 1));
  assert.match(due.update.UpdateExpression, /, refusals = :ref, recheckAt = :at$/);
  assert.equal(due.update.ExpressionAttributeValues[':line'], 'Chose to stay; blanket given. A van checks again at 02:00.');
  const final = spotOutcomeUpdate(3, groups, 'refused', 'T', refusalPlan(ist('02:30'), 1, 1));
  assert.match(final.update.UpdateExpression, /, refusals = :ref REMOVE recheckAt$/);
  for (const u of [due.update, final.update]) { // DynamoDB rejects a name or value that is passed but unused
    const expr = `${u.ConditionExpression} ${u.UpdateExpression}`;
    for (const k of [...Object.keys(u.ExpressionAttributeValues), ...Object.keys(u.ExpressionAttributeNames)]) assert.ok(expr.includes(k), k);
  }
  const inside = spotOutcomeUpdate(3, groups, 'inside', 'T');
  assert.doesNotMatch(inside.update.UpdateExpression, /refusals|recheckAt/); // other outcomes write exactly as before
  assert.equal(reporterStatus({ status: 'declined', recheckAt: 'x', statusLine: 'l', updatedAt: 'u' }).done, false);
  assert.equal(reporterStatus({ status: 'declined', statusLine: 'l', updatedAt: 'u' }).done, true);
});

test('state machine: RECHECK waits $.r.waitS, then Recheck reopens the spot and plans it again; anything else ends as before', () => {
  const stack = new Stack();
  const chain = caseLifecycleChain(stack, LambdaFn.fromFunctionArn(stack, 'Fn', 'arn:aws:lambda:ap-southeast-2:123456789012:function:x'));
  const S = (new StateGraph(chain.startState, 't').toGraphJson() as { States: Record<string, Record<string, unknown>> }).States;
  const others = S['OthersWaiting?'] as { Choices: { StringEquals: string; Next: string }[]; Default: string };
  assert.deepEqual(others.Choices.map((c) => [c.StringEquals, c.Next]), [['REOPENED', 'Plan'], ['RECHECK', 'RecheckWait']]);
  assert.equal(others.Default, 'Done');
  assert.deepEqual([S.RecheckWait.Type, S.RecheckWait.SecondsPath, S.RecheckWait.Next], ['Wait', '$.r.waitS', 'Recheck']);
  const reopened = S['Reopened for re-check?'] as { Choices: { Variable: string; StringEquals: string; Next: string }[]; Default: string };
  assert.deepEqual([reopened.Choices[0].Variable, reopened.Choices[0].StringEquals, reopened.Choices[0].Next, reopened.Default], ['$.r.code', 'OK', 'Plan', 'Done']);
  assert.ok((S.Recheck.Catch as { Next: string }[]).some((c) => c.Next === 'StepFailed'));
});

test('replay crews: refuse on arrival once where everyone there refuses; at the re-check they accept', () => {
  const man = { id: 'p1', refuses: true } as TrueGroup, other = { id: 'p2', refuses: false } as TrueGroup;
  const ownerOf = new Map([['report-1', man], ['report-2', other]]);
  assert.equal(crewRefuses([{ reportIds: ['n:report-1'] }], ownerOf), true);
  assert.equal(crewRefuses([{ reportIds: ['n:report-1', 'n:report-2'] }], ownerOf), false); // only some: picked up whole (shortcut)
  assert.equal(crewRefuses([{ reportIds: [] }], ownerOf), false);
  const ms = Date.parse('2026-01-06T18:00:00Z');
  const van = { id: 'van-C', status: 'toSpot', spotId: 'n:spot-1' };
  const spot = (extra = {}) => new Map([['n:spot-1', { id: 'n:spot-1', status: 'assigned', vanId: 'van-C', acceptedAt: '2026-01-06T17:40:00Z', groups: [], ...extra }]]);
  const kinds = (s: ReturnType<typeof spot>) => crewMoves([van], s, ms, () => false, () => [1], () => true).map((m) => m.kind);
  assert.deepEqual(kinds(spot()), ['refuse']);
  assert.deepEqual(kinds(spot({ refusals: 1 })), ['pickup']); // the re-check: accepted, as in /core
  assert.deepEqual(crewMoves([van], spot(), ms, () => false, () => [1]).map((m) => m.kind), ['pickup']); // no refuses() given: as before
});

test('recheck step: a declined spot with a re-check due opens again with no van and no held bed; anything else is NOT_OPEN', async () => {
  const declined = { id: 'n:spot-1', night: '2026-12-19', status: 'declined', recheckAt: 'x', version: 4, vanId: 'van-A', place: 'Lahori Gate', synthetic: false,
    groups: [{ category: 'man', count: 1, heldBeds: 0, holdShelterId: 'NS1', reportIds: ['r1'] }] };
  let item: Record<string, unknown> = declined;
  const writes: { Update?: { UpdateExpression: string; ConditionExpression: string; ExpressionAttributeValues: Record<string, unknown> } }[] = [];
  const send = DynamoDBDocumentClient.prototype.send;
  DynamoDBDocumentClient.prototype.send = (async (cmd: { input: { TransactItems?: typeof writes } }) => {
    if (cmd.input.TransactItems) { writes.push(...cmd.input.TransactItems); return {}; }
    return { Item: item };
  }) as never;
  try {
    assert.equal((await caseStep('n:spot-1', 'recheck')).code, 'OK');
    item = { ...declined, recheckAt: undefined }; // a final refusal: nothing to re-check
    assert.equal((await caseStep('n:spot-1', 'recheck')).code, 'NOT_OPEN');
    item = { ...declined, status: 'inside' };
    assert.equal((await caseStep('n:spot-1', 'recheck')).code, 'NOT_OPEN');
  } finally {
    DynamoDBDocumentClient.prototype.send = send;
  }
  const u = writes.find((w) => w.Update)!.Update!;
  assert.match(u.ConditionExpression, /version = :v AND #s = :declined/);
  assert.match(u.UpdateExpression, /SET #s = :open, alert = :none,.* REMOVE recheckAt, vanId, offeredAt, acceptedAt, pickedAt, taskToken$/);
  assert.deepEqual(u.ExpressionAttributeValues[':groups'], [{ category: 'man', count: 1, heldBeds: 0, holdShelterId: undefined, reportIds: ['r1'] }]);
  assert.equal(u.ExpressionAttributeValues[':line'], 'Re-check: a van is coming back to ask again.');
});
