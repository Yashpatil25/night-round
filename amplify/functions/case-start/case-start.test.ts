import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executionFor, REPLAY_TIME_SCALE } from './handler';

test('executionFor: valid unique name per stream record; replay spots run at 1/60, real ones at 1', () => {
  const img = (synthetic: boolean) => ({ id: { S: '2026-01-06:spot-12' }, synthetic: { BOOL: synthetic } });
  const a = executionFor(img(true), 'c4ca4238a0b923820dcc509a6f75849b');
  assert.match(a.name, /^[A-Za-z0-9_-]{1,80}$/, 'Step Functions rejects ":" and names over 80 chars');
  assert.equal(a.name, '2026-01-06_spot-12-c4ca4238a0b923820dcc509a6f75849b');
  assert.deepEqual(JSON.parse(a.input), { spotId: '2026-01-06:spot-12', timeScale: REPLAY_TIME_SCALE });
  assert.equal(JSON.parse(executionFor(img(false), 'x').input).timeScale, 1);
  assert.equal(executionFor(img(true), 'e1').name === executionFor(img(true), 'e2').name, false, 're-inserted spot, new record: new run');
  assert.ok(executionFor({ id: { S: 'x'.repeat(200) } }, 'e').name.length <= 80);
});
