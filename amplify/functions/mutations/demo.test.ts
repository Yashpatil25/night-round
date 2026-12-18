import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { isDemo } from '../demo';
import { DEMO_SYNTHETIC_ONLY, demoRefusal, handler } from './handler';

const demoDesk = { sub: 'u1', groups: ['desk', 'demo'] };
const realDesk = { sub: 'u2', groups: ['desk'] };

/** Stub DynamoDB: Get returns the row for its key from `rows`; anything else fails the test. */
async function withRows<T>(rows: Record<string, Record<string, unknown>>, fn: () => Promise<T>): Promise<T> {
  const send = DynamoDBDocumentClient.prototype.send;
  DynamoDBDocumentClient.prototype.send = (async (cmd: unknown) => {
    if (!(cmd instanceof GetCommand)) throw new Error(`unexpected ${(cmd as object).constructor.name}`);
    const key = cmd.input.Key as { id?: string; key?: string };
    return { Item: rows[key.id ?? key.key!] };
  }) as never;
  try { return await fn(); } finally { DynamoDBDocumentClient.prototype.send = send; }
}

test('isDemo: the demo group, from the identity or the token claims', () => {
  assert.equal(isDemo(demoDesk as never), true);
  assert.equal(isDemo({ sub: 'u', claims: { 'cognito:groups': ['van', 'demo'] } } as never), true);
  assert.equal(isDemo(realDesk as never), false);
  assert.equal(isDemo(null), false);
});

test('a demo account may act only on synthetic spots; real users are never checked', async () => {
  const rows = { real: { id: 'real', synthetic: false }, synth: { id: 'synth', synthetic: true } };
  await withRows(rows, async () => {
    for (const f of ['acceptOffer', 'operatorAcceptByPhone', 'recordOutcome']) {
      assert.deepEqual(await demoRefusal(f, { spotId: 'real', vanId: 'van-A' }), { ok: false, code: DEMO_SYNTHETIC_ONLY }, f);
      assert.deepEqual(await demoRefusal(f, { spotId: 'missing', vanId: 'van-A' }), { ok: false, code: DEMO_SYNTHETIC_ONLY }, `${f}: unknown spot`);
      assert.equal(await demoRefusal(f, { spotId: 'synth', vanId: 'van-A' }), null, f);
    }
    // through the handler: refused before any write
    assert.deepEqual(await handler({ fieldName: 'recordOutcome', arguments: { spotId: 'real', outcome: 'inside' }, identity: demoDesk as never }),
      { ok: false, code: DEMO_SYNTHETIC_ONLY });
  });
});

test('a demo van may tap "I\'m available" only for the running Live replay\'s vans', async () => {
  const run = { key: 'replay#current', night: 'replay-2026-01-06-s7-1', vans: ['van-A', 'van-B', 'van-C'], startedAt: new Date().toISOString(),
    endsAt: new Date(Date.now() + 60e3).toISOString(), timeScale: 1 / 60 };
  await withRows({ 'replay#current': run }, async () => {
    assert.equal(await demoRefusal('vanAvailable', { vanId: 'van-B' }), null);
    assert.deepEqual(await demoRefusal('vanAvailable', { vanId: 'van-Z' }), { ok: false, code: DEMO_SYNTHETIC_ONLY });
  });
  await withRows({ 'replay#current': { ...run, stoppedAt: new Date().toISOString() } }, async () => {
    assert.deepEqual(await demoRefusal('vanAvailable', { vanId: 'van-B' }), { ok: false, code: DEMO_SYNTHETIC_ONLY }, 'no replay running');
  });
});
