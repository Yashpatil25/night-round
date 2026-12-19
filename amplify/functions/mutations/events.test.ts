import assert from 'node:assert/strict';
import { test } from 'node:test';
import { availableBy, newEvent } from './handler';

const t = '2026-12-19T18:00:00.000Z';

test('event rows carry the spot\'s synthetic flag, on any night (handover §3)', () => {
  assert.equal(newEvent('2026-12-19', t, 'amber', 'x', 'y', { spotId: 's', synthetic: true }).synthetic, true, 'a synthetic spot on a real night');
  assert.equal(newEvent('2026-12-19', t, 'amber', 'x', 'y', { spotId: 's', synthetic: false }).synthetic, false);
  assert.equal(newEvent('2026-12-19', t, 'notice', 'x', 'y', {}).synthetic, false, 'no spot, real night');
  assert.equal(newEvent('replay-2026-01-06-s7-9', t, 'van_available', 'x', 'y', { vanId: 'van-A' }).synthetic, true, 'no spot, a Live replay night');
});

test('"I\'m available" says who pressed it: crew, desk or the replay\'s stand-in crew (handover §3)', () => {
  assert.equal(availableBy({ claims: { 'cognito:groups': ['van'] } }), 'crew tapped "I\'m available"');
  assert.equal(availableBy({ claims: { 'cognito:groups': ['desk'] } }), 'the operator marked it available from the desk');
  assert.equal(availableBy({ claims: { 'cognito:groups': ['desk', 'demo'] } }), 'the operator marked it available from the desk');
  const replayRole = { userArn: 'arn:aws:sts::1:assumed-role/replay-role/fn', cognitoIdentityPoolId: null, cognitoIdentityId: null };
  const was = process.env.BACKEND_ROLES;
  process.env.BACKEND_ROLES = 'lifecycle-role,replay-role';
  try {
    assert.equal(availableBy(replayRole), 'the Live replay\'s stand-in crew tapped "I\'m available"');
  } finally {
    process.env.BACKEND_ROLES = was;
  }
  assert.equal(availableBy(null), 'marked available');
});
