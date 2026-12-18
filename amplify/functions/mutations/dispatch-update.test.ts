import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spotDispatchUpdate, type DispatchPlan } from './handler';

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
