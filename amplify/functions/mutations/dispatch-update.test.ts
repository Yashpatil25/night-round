import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Stack } from 'aws-cdk-lib';
import { Function as LambdaFn } from 'aws-cdk-lib/aws-lambda';
import { StateGraph } from 'aws-cdk-lib/aws-stepfunctions';
import { dispatch } from '../../../core/src/dispatch';
import type { NightState } from '../../../core/src/state';
import { straightLineTravel } from '../../../core/src/travel';
import { plans } from '../dispatch/handler';
import { caseLifecycleChain } from '../lifecycle/machine';
import { caseStep, dispatchAlert, fromBackend, handler, spotDispatchUpdate, spotOutcomeUpdate, type DispatchPlan } from './handler';

// DynamoDB rejects an update that passes a #name or :value its expressions don't use, or uses one it wasn't given.
test('dispatchSpot spot update: every #name and :value passed is used, and every one used is passed, for each plan shape', () => {
  const risk = { total: 37, who: 25, cold: 12, wait: 0, extra: 0, injured: 0 };
  const groups = [{ category: 'woman', count: 1, elderly: false, reportIds: [], holdShelterId: 'NS113', heldBeds: 1 }];
  const base: DispatchPlan = { version: 3, risk, groups, alert: 'none' };
  const offer = { vanId: 'VA', vanVersion: 5, etaMin: 4 };
  const shapes = {
    'risk only': { p: base, holdsChange: false, bump: false },
    'holds only': { p: base, holdsChange: true, bump: true },
    'no-bed alert': { p: { ...base, alert: 'red_no_bed' }, holdsChange: false, bump: true },
    'offer, token parked': { p: { ...base, offer }, holdsChange: true, bump: true, token: 'tok' },
    'offer, no token yet': { p: { ...base, offer }, holdsChange: false, bump: true },
  };
  for (const [name, a] of Object.entries(shapes)) {
    const u = spotDispatchUpdate({ alert: a.p.alert, t: '2026-12-18T17:00:00.000Z', ...a });
    const text = `${u.ConditionExpression} ${u.UpdateExpression}`;
    const used = (re: RegExp) => new Set(text.match(re) ?? []);
    assert.deepEqual(new Set(Object.keys(u.ExpressionAttributeNames ?? {})), used(/#\w+/g), `${name}: names`);
    assert.deepEqual(new Set(Object.keys(u.ExpressionAttributeValues)), used(/:\w+/g), `${name}: values`);
  }
});

test('a red_no_van case left with the operator is still offered when a van frees up, with the alert cleared', async () => {
  const t0 = '2026-12-18T17:00:00.000Z';
  // LeftWithOperator: the execution has ended; the spot is still open, red, with Red's (now dead) task token on it.
  const state = (vanStatus: string) => ({ night: 'N', reports: [],
    spots: [{ id: 'S1', night: 'N', lat: 28.65, lng: 77.23, place: 'Jama Masjid', status: 'open', alert: 'red_no_van', taskToken: 'dead',
      groups: [{ category: 'woman', count: 1, elderly: false, reportIds: ['r1'], holdShelterId: 'NS113', heldBeds: 1 }],
      risk: { total: 40, who: 25, cold: 15, wait: 0, extra: 0, injured: 0 }, reofferCount: 1, statusLine: '', createdAt: t0, lastReportAt: t0, version: 7, synthetic: true }],
    shelters: [{ id: 'NS113', name: 'Jama Masjid (iii) Family', lat: 28.651, lng: 77.231, capacity: 10, type: 'family', typeSource: 'name',
      lastNightOccupied: 2, occupancyDate: '2026-01-05', held: 1, checkedIn: 0, coordSource: 'manual', version: 4 }],
    vans: [{ id: 'VB', lat: 28.66, lng: 77.23, seats: 6, onboard: 0, status: vanStatus, version: 9 }] }) as unknown as NightState;
  const blocked = state('blocked');
  assert.equal((await dispatch(blocked, t0, straightLineTravel, 5)).offers.length, 0, 'no van yet');
  const before = state('idle'); // "I'm available": the Van stream runs the dispatcher
  const r = await dispatch(before, t0, straightLineTravel, 5);
  const [[spotId, p]] = plans(before, r.state, r.offers) as [[string, DispatchPlan]];
  assert.equal(spotId, 'S1');
  assert.equal(p.offer?.vanId, 'VB');
  assert.equal(dispatchAlert(p, 'red_no_van'), 'none', 'the offer clears red');
  const u = spotDispatchUpdate({ p, alert: 'none', t: t0, holdsChange: false, bump: true, token: 'dead' });
  assert.match(u.ConditionExpression, /taskToken = :tok/, 'the dead token is matched, then removed; resuming it fails quietly');
  assert.match(u.UpdateExpression, /REMOVE taskToken/);
});

test('only the dispatcher offers: no lifecycle step can, and two offers from the same read cannot both win', async () => {
  const stack = new Stack();
  const chain = caseLifecycleChain(stack, LambdaFn.fromFunctionArn(stack, 'Fn', 'arn:aws:lambda:ap-southeast-2:123456789012:function:x'));
  const states = Object.values((new StateGraph(chain.startState, 't').toGraphJson() as { States: Record<string, { Parameters?: { step?: string; Payload?: { step?: string } } }> }).States);
  const steps = new Set(states.map((s) => s.Parameters?.Payload?.step ?? s.Parameters?.step).filter(Boolean));
  assert.deepEqual([...steps].sort(), ['await_accept', 'await_outcome', 'plan', 'queue', 'reassign', 'recheck', 'red', 'remind'], 'no offer step in the lifecycle'); // recheck only reopens
  assert.equal((await caseStep('S1', 'offer')).code, 'BAD_STEP', 'caseStep has no way to offer');
  // An offer needs the version the dispatcher read AND an open spot, and bumps the version: the second writer's condition fails.
  const p: DispatchPlan = { version: 3, risk: {}, groups: [], alert: 'none', offer: { vanId: 'VA', vanVersion: 5, etaMin: 4 } };
  const u = spotDispatchUpdate({ p, alert: 'none', t: 'x', holdsChange: false, bump: true });
  assert.match(u.ConditionExpression, /^version = :v AND #s = :open\b/);
  assert.match(u.UpdateExpression, /version = version \+ :one/);
  assert.match(u.UpdateExpression, /#s = :offered/);
});

test('caseStep / dispatchSpot / deskNotice: only the lifecycle and dispatch Lambda roles, never a user, API key or other IAM caller', async () => {
  const roles = ['lifecycle-role', 'dispatch-role'];
  const arn = (role: string) => `arn:aws:sts::123456789012:assumed-role/${role}/fn-session`;
  assert.equal(fromBackend({ userArn: arn('lifecycle-role'), cognitoIdentityPoolId: null, cognitoIdentityId: null }, roles), true);
  assert.equal(fromBackend({ userArn: arn('dispatch-role') }, roles), true);
  for (const [why, id] of [
    ['API key', null],
    ['Cognito user (even in step-functions-only)', { sub: 'u', claims: { 'cognito:groups': ['step-functions-only'] } }],
    ['identity-pool role', { userArn: arn('lifecycle-role'), cognitoIdentityPoolId: 'ap-southeast-2:pool', cognitoIdentityId: 'x' }],
    ['another IAM role in the account', { userArn: arn('admin') }],
    ['an IAM user', { userArn: 'arn:aws:iam::123456789012:user/lifecycle-role/' }],
  ] as const) assert.equal(fromBackend(id as never, roles), false, why);
  delete process.env.BACKEND_ROLES; // unset env: nobody passes
  for (const fieldName of ['caseStep', 'dispatchSpot', 'deskNotice']) {
    await assert.rejects(handler({ fieldName, arguments: { spotId: 'S1', step: 'queue' }, identity: { userArn: arn('lifecycle-role') } }), /Unauthorized/, fieldName);
    await assert.rejects(handler({ fieldName, arguments: {}, identity: null }), /Unauthorized/, fieldName);
  }
});

// Every #name / :value passed is used and vice versa (DynamoDB rejects the request otherwise).
function assertBalanced(u: { ConditionExpression: string; UpdateExpression: string; ExpressionAttributeNames?: object; ExpressionAttributeValues: object }, why: string) {
  const text = `${u.ConditionExpression} ${u.UpdateExpression}`;
  const used = (re: RegExp) => new Set(text.match(re) ?? []);
  assert.deepEqual(new Set(Object.keys(u.ExpressionAttributeNames ?? {})), used(/#\w+/g), `${why}: names`);
  assert.deepEqual(new Set(Object.keys(u.ExpressionAttributeValues)), used(/:\w+/g), `${why}: values`);
}

const t0 = '2026-12-18T17:00:00.000Z';
const woman = { category: 'woman', count: 1, elderly: false, reportIds: ['r1'], heldBeds: 0 };
const man = { category: 'man', count: 2, elderly: false, reportIds: ['r2'], heldBeds: 0 };

test('partial offer (#23 noBed): the van goes for the woman, red_no_bed stays for the men with no fitting bed', async () => {
  // Only a family shelter: the woman fits, the men don't (men → men's shelters only).
  const before = { night: 'N', reports: [],
    spots: [{ id: 'S1', night: 'N', lat: 28.65, lng: 77.23, place: 'Jama Masjid', status: 'open', alert: 'none', groups: [woman, man],
      risk: { total: 0, who: 0, cold: 0, wait: 0, extra: 0, injured: 0 }, reofferCount: 0, statusLine: '', createdAt: t0, lastReportAt: t0, version: 2, synthetic: true }],
    shelters: [{ id: 'NS113', name: 'Jama Masjid (iii) Family', lat: 28.651, lng: 77.231, capacity: 10, type: 'family', typeSource: 'name',
      lastNightOccupied: 2, occupancyDate: '2026-01-05', held: 0, checkedIn: 0, coordSource: 'manual', version: 1 }],
    vans: [{ id: 'VA', lat: 28.66, lng: 77.23, seats: 6, onboard: 0, status: 'idle', version: 5 }] } as unknown as NightState;
  const r = await dispatch(before, t0, straightLineTravel, 5);
  assert.equal(r.offers[0]?.noBed, 2, '/core: 2 people without a bed');
  const [[, p]] = plans(before, r.state, r.offers) as [[string, DispatchPlan]];
  assert.equal(p.offer?.vanId, 'VA');
  for (const was of ['none', 'amber', 'red_no_van', 'red_no_bed']) assert.equal(dispatchAlert(p, was), 'red_no_bed', `was ${was}`);
  const u = spotDispatchUpdate({ p, alert: dispatchAlert(p, 'none'), t: t0, holdsChange: true, bump: true });
  const uv = u.ExpressionAttributeValues as Record<string, unknown>;
  assert.equal(uv[':alert'], 'red_no_bed');
  assert.equal(uv[':offered'], 'offered');
  // A full offer still clears the lifecycle's alerts.
  assert.equal(dispatchAlert({ ...p, alert: 'none' }, 'red_no_van'), 'none');
});

test('outcome after a partial offer: closes the groups that rode, reopens the spot (red_no_bed, no van) for the rest', () => {
  const rode = { ...woman, holdShelterId: 'NS113', heldBeds: 1 };
  const o = spotOutcomeUpdate(4, [rode, man], 'inside', t0);
  assert.deepEqual(o.closed, [rode], 'only the woman checks in');
  assert.deepEqual(o.left, [man]);
  assert.equal(o.line, "She's inside.");
  const v = o.update.ExpressionAttributeValues as Record<string, unknown>;
  assert.deepEqual([v[':open'], v[':nobed'], v[':groups']], ['open', 'red_no_bed', [man]], 'open again, the men still need a bed');
  assert.match(o.update.UpdateExpression, /REMOVE vanId, offeredAt, taskToken/, 'no van; the lifecycle parks a new token');
  assertBalanced(o.update, 'reopen');

  const all = spotOutcomeUpdate(4, [rode], 'refused', t0); // every group rode: closes as before
  assert.deepEqual(all.left, []);
  assert.equal((all.update.ExpressionAttributeValues as Record<string, unknown>)[':status'], 'declined');
  assert.doesNotMatch(all.update.UpdateExpression, /REMOVE/);
  assertBalanced(all.update, 'close');
});
