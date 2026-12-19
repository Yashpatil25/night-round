import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keyMoments } from '../../../core/src/moments';
import nr from '../../../core/fixtures/simulateNight-2026-01-06-s1-nr.json';
import compare from '../../../core/fixtures/compareNights-2026-01-06.json';
import {
  buildNight, clockLabel, estimatedFree, eventsUpTo, lastAtOrBefore, momentStops, parseTimeline, people, queue,
  snapshotAt, stopCrossed, tempAt, vanPosition, verdict, type MetricSummary,
} from './timeline';

const tl = parseTimeline(nr.timeline);
const night = buildNight('2026-01-06', tl);

test('parseTimeline: the AWSJSON string, or an object; refuses anything else', () => {
  assert.equal(parseTimeline(JSON.parse(nr.timeline)).frames.length, tl.frames.length);
  assert.throws(() => parseTimeline('null'), /without a timeline/);
  assert.throws(() => parseTimeline({ frameMode: 'full', frames: [], events: [] }), /Unknown frame mode/);
});

test('clock: minutes after 22:00 IST, across midnight', () => {
  assert.deepEqual([0, 100, 120, 335.7].map(clockLabel), ['22:00', '23:40', '00:00', '03:35']);
  assert.equal(night.snapshots[0]!.min, 0);
  assert.equal(clockLabel(night.snapshots.at(-1)!.min), '03:35');
});

test('delta frames: each snapshot holds the latest row per id from every frame so far', () => {
  // Rebuild the hard way and compare at every frame.
  const latest = new Map<string, { status: string; version: number }>();
  tl.frames.forEach((f, i) => {
    for (const s of f.spots) latest.set(s.id, s);
    const snap = night.snapshots[i]!;
    assert.equal(snap.spots.length, latest.size, `frame ${i}`);
    for (const s of snap.spots) assert.equal(s.version, latest.get(s.id)!.version);
    assert.equal(snap.vans.length, 3, 'every van from the first frame on');
  });
  // A spot that changed earlier but not in this frame is still there.
  const i = tl.frames.findIndex((f, k) => k > 0 && f.spots.length === 0);
  if (i > 0) assert.ok(night.snapshots[i]!.spots.length >= night.snapshots[i - 1]!.spots.length);
});

test('snapshotAt / eventsUpTo: the picture and the log at any minute, never ahead of the clock', () => {
  assert.equal(snapshotAt(night, -5).spots.length, 0);
  for (const m of [0, 15, 99.5, 200, 400]) {
    const s = snapshotAt(night, m);
    assert.ok(s.min <= m || s === night.snapshots[0]);
    const ev = eventsUpTo(night, m);
    assert.ok(ev.every((e) => e.min <= m + 1e-9));
    assert.equal(ev.length, night.events.filter((e) => e.min <= m + 1e-9).length);
  }
  assert.equal(lastAtOrBefore([], 3), -1);
});

test('vanPosition: straight line between two rows of the same van', () => {
  const track = night.vanTracks['van-B']!;
  const k = track.findIndex((p, j) => j > 0 && (p.lat !== track[j - 1]!.lat) && p.min - track[j - 1]!.min >= 2);
  assert.ok(k > 0, 'van-B moves at some point');
  const a = track[k - 1]!, b = track[k]!;
  const mid = vanPosition(night, 'van-B', (a.min + b.min) / 2)!;
  assert.ok(Math.abs(mid.lat - (a.lat + b.lat) / 2) < 1e-9 && Math.abs(mid.lng - (a.lng + b.lng) / 2) < 1e-9);
  assert.deepEqual(vanPosition(night, 'van-B', b.min), { lat: b.lat, lng: b.lng });
  assert.equal(vanPosition(night, 'van-Z', 10), undefined);
});

test('key-moment stops: every moment of a minute in one stop, none skipped, in time order', () => {
  const moments = keyMoments(tl);
  const stops = momentStops(night.startMs, moments);
  assert.equal(stops.flatMap((s) => s.moments).length, moments.length, 'none dropped');
  assert.ok(stops.every((s, i) => i === 0 || s.min > stops[i - 1]!.min), 'one stop per minute, increasing');
  const same = momentStops(night.startMs, [
    { eventId: 'a', t: '2026-01-06T23:10:00+05:30', kind: 'refused', moment: 'refused', title: '', why: '' },
    { eventId: 'b', t: '2026-01-06T23:10:00+05:30', kind: 'crew_count', moment: 'crew_fewer', title: '', why: '' },
  ]);
  assert.deepEqual(same.map((s) => [s.min, s.moments.map((m) => m.eventId)]), [[70, ['a', 'b']]]);
  assert.equal(stopCrossed(same, 69.9, 70)?.min, 70);
  assert.equal(stopCrossed(same, 70, 80), undefined, 'a stop already reached is not hit again');
});

test('queue: active cases only, highest risk first', () => {
  const q = queue(snapshotAt(night, 150).spots);
  assert.ok(q.every((s) => ['open', 'offered', 'assigned', 'picked'].includes(s.status)));
  assert.ok(q.every((s, i) => i === 0 || q[i - 1]!.risk.total >= s.risk.total));
});

test('people(): plain words, and an emptied group is not shown as "0 children"', () => {
  const base = snapshotAt(night, 150).spots[0]!;
  const g = (category: 'man' | 'woman' | 'child' | 'family', count: number, elderly = false) => ({ category, count, elderly, reportIds: [], heldBeds: 0 });
  assert.equal(people({ ...base, groups: [g('woman', 1), g('man', 2, true), g('family', 3)] }), '1 woman, 2 men (elderly), family of 3');
  assert.equal(people({ ...base, groups: [g('child', 0), g('man', 1)] }), '1 man');
  assert.equal(people({ ...base, groups: [g('child', 0)] }), 'nobody found');
});

test('tempAt: the archived hour the minute falls in, across midnight', () => {
  const t = { '2026-01-06T23:00+05:30': 10.3, '2026-01-07T00:00+05:30': 10, '2026-01-07T03:00+05:30': 8.3 };
  assert.equal(tempAt(t, night.startMs, 60), 10.3);
  assert.equal(tempAt(t, night.startMs, 119.9), 10.3);
  assert.equal(tempAt(t, night.startMs, 120), 10);
  assert.equal(tempAt(t, night.startMs, 330), 8.3);
  assert.equal(tempAt(t, night.startMs, 0), undefined, 'hour missing');
  assert.equal(tempAt(undefined, night.startMs, 60), undefined);
});

test('estimatedFree: capacity − last night − held − checked in, never below 0', () => {
  assert.equal(estimatedFree({ capacity: 50, lastNightOccupied: 40 }, { id: 'x', held: 3, checkedIn: 2 }), 5);
  assert.equal(estimatedFree({ capacity: 50, lastNightOccupied: 49 }, { id: 'x', held: 3, checkedIn: 0 }), 0);
  assert.equal(estimatedFree({ capacity: 20, lastNightOccupied: 5 }), 15);
});

test('Compare verdicts are computed from the numbers, both ways', () => {
  const by = Object.fromEntries((compare.summary as MetricSummary[]).map((s) => [s.metric, verdict(s)]));
  assert.equal(by.turnedAway, 'better');
  assert.equal(by.highRiskReportedBy1am, 'n/a');
  const s = (metric: string, nrMean: number, baseMean: number) => ({ metric, nrMean, baseMean, nrMin: 0, nrMax: 0, baseMin: 0, baseMax: 0 });
  assert.equal(verdict(s('stillOutside4am', 7, 6)), 'worse', 'lower is better');
  assert.equal(verdict(s('highRiskInsideBy1am', 1, 2)), 'worse', 'higher is better');
  assert.equal(verdict(s('wastedTrips', 3, 3)), 'same');
});
