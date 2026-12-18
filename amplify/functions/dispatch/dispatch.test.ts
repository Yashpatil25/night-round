import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dispatch } from '../../../core/src/dispatch';
import type { NightState } from '../../../core/src/state';
import { straightLineTravel } from '../../../core/src/travel';
import { COLD_BELOW_C } from '../../../core/src/risk';
import { plans, tempNow, TEMP_UNAVAILABLE } from './handler';

const t0 = '2026-12-18T17:00:00.000Z', now = '2026-12-18T17:05:00.000Z';
const night = (vans: { id: string; km: number; status?: string }[]): NightState => ({
  night: '2026-01-06',
  reports: [],
  spots: [{ id: 'S1', night: '2026-01-06', lat: 28.65, lng: 77.23, place: 'Jama Masjid gate 1', status: 'open', alert: 'none',
    groups: [{ category: 'woman', count: 1, elderly: false, reportIds: ['r1'], heldBeds: 0 }],
    risk: { total: 0, who: 0, cold: 0, wait: 0, extra: 0, injured: 0 }, reofferCount: 0, statusLine: '', createdAt: t0, lastReportAt: t0, version: 3, synthetic: true }],
  shelters: [{ id: 'NS113', name: 'Jama Masjid (iii) Family', lat: 28.651, lng: 77.231, capacity: 10, type: 'family', typeSource: 'name',
    lastNightOccupied: 2, occupancyDate: '2026-01-05', held: 0, checkedIn: 0, coordSource: 'manual', version: 1 }],
  vans: vans.map((v) => ({ id: v.id, lat: 28.65 + v.km / 111, lng: 77.23, seats: 6, onboard: 0, status: v.status ?? 'idle', version: 5 })),
} as unknown as NightState);

test('dispatcher plans: risk + bed hold + offer to the nearest idle van, against the versions dispatch() saw', async () => {
  const before = night([{ id: 'VB', km: 3 }, { id: 'VA', km: 1 }, { id: 'VC', km: 0.5, status: 'blocked' }]);
  const r = await dispatch(before, now, straightLineTravel, 5);
  const p = plans(before, r.state, r.offers);
  assert.equal(p.length, 1);
  const [spotId, plan] = p[0]!;
  assert.equal(spotId, 'S1');
  assert.equal(plan.version, 3, 'the version dispatch() saw, so a stale plan fails its condition');
  assert.deepEqual(plan.offer && { vanId: plan.offer.vanId, vanVersion: plan.offer.vanVersion }, { vanId: 'VA', vanVersion: 5 });
  assert.deepEqual(plan.groups.map((g) => [g.holdShelterId, g.heldBeds]), [['NS113', 1]], 'the bed is held before any van moves');
  assert.ok((plan.risk as { total: number }).total > 0, 'a new spot never sits at 0');

  const again = await dispatch(r.state, now, straightLineTravel, 5);
  assert.deepEqual(plans(r.state, again.state, again.offers), [], 'nothing changed → no writes (no trigger loop)');
});

test('dispatcher plans: no idle van → the hold is still written, no offer; the case waits for a van to free up', async () => {
  const before = night([{ id: 'VA', km: 1, status: 'blocked' }]);
  const r = await dispatch(before, now, straightLineTravel, 5);
  const [[, plan]] = plans(before, r.state, r.offers) as [[string, { offer?: unknown; groups: { heldBeds: number }[] }]];
  assert.equal(plan.offer, undefined);
  assert.equal(plan.groups[0]!.heldBeds, 1);
});

test('temperature: Open-Meteo down with no last value → null (cold score off, run continues); then a reading is used and cached', async () => {
  const real = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = (async () => { calls++; throw new Error('down'); }) as typeof fetch;
    assert.equal(await tempNow(), null);
    globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ current: { temperature_2m: 4.2 } })); }) as typeof fetch;
    assert.equal(await tempNow(), 4.2);
    assert.equal(await tempNow(), 4.2);
    assert.equal(calls, 2, 'cached for 30 min');
  } finally {
    globalThis.fetch = real;
  }
  // The fallback temperature: at COLD_BELOW_C the cold score is exactly 0, so dispatch still runs and scores the rest.
  const before = night([{ id: 'VA', km: 1 }]);
  const r = await dispatch(before, now, straightLineTravel, COLD_BELOW_C);
  assert.equal(r.state.spots[0]!.risk.cold, 0);
  assert.ok(TEMP_UNAVAILABLE.startsWith('Temperature unavailable: cold score off'));
});
