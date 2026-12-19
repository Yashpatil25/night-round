import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nightOf as serverNightOf } from '../../amplify/functions/mutations/handler';
import { mergeShelters, nightOf, replayStopped, upsert, useful } from './live';

test('nightOf matches the server', () => {
  for (const t of ['2026-12-19T06:29:59Z', '2026-12-19T06:30:00Z', '2026-12-19T18:00:00Z', '2026-12-18T22:30:00Z', '2026-01-06T16:30:00Z']) {
    assert.equal(nightOf(t), serverNightOf(t), t);
  }
  assert.equal(nightOf('2026-12-19T06:00:00Z'), '2026-12-18'); // 11:30 IST: still last night
  assert.equal(nightOf('2026-12-19T07:00:00Z'), '2026-12-19'); // 12:30 IST: tonight
});

test('upsert keeps the newer version', () => {
  const rows = upsert({}, { id: 's1', version: 3, status: 'offered' });
  assert.equal(upsert(rows, { id: 's1', version: 2, status: 'open' }).s1.status, 'offered');
  assert.equal(upsert(rows, { id: 's1', version: 4, status: 'assigned' }).s1.status, 'assigned');
  assert.equal(upsert(rows, { id: 's2', version: 0, status: 'open' }).s2.status, 'open');
});

test('replayStopped: only a replay night that is not the running one', () => {
  assert.equal(replayStopped('replay-2026-01-06-s7-10', null), true);
  assert.equal(replayStopped('replay-2026-01-06-s7-10', 'replay-2026-01-06-s7-11'), true);
  assert.equal(replayStopped('replay-2026-01-06-s7-10', 'replay-2026-01-06-s7-10'), false);
  assert.equal(replayStopped('2026-12-19', null), false); // real nights are never "stopped"
});

test('useful ignores failed and empty Changes', () => {
  assert.equal(useful(null), false);
  assert.equal(useful({ ok: false, spot: {} }), false);
  assert.equal(useful({ ok: true, spot: null, van: null, event: null }), false);
  assert.equal(useful({ ok: true, event: {} }), true);
});

test('mergeShelters keeps only DUSIB shelters, by version, for loads and pushes alike', () => {
  const loaded = mergeShelters({}, [{ id: 'NS113', version: 2, held: 3 }, { id: 'test-shelter', version: 0, held: 0 }]);
  assert.deepEqual(Object.keys(loaded), ['NS113']);
  const pushed = mergeShelters(loaded, [{ id: 'NS113', version: 1, held: 0 }, { id: 'TEST1', version: 5, held: 1 }, { id: 'NS011', version: 0, held: 1 }]);
  assert.deepEqual(Object.keys(pushed).sort(), ['NS011', 'NS113']);
  assert.equal(pushed.NS113.held, 3); // the older pushed row lost
});
