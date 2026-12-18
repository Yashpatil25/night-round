import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Category, Report } from '../../shared/types';
import { distanceM } from '../src/geo';
import { addReport, headCount, splitGroup, spotId } from '../src/merge';
import { emptyState, type NightState } from '../src/state';

const NIGHT = '2026-01-06';
const S1 = '2026-01-06:spot-1';
const JAMA_MASJID_GATE_1 = { lat: 28.6507, lng: 77.2334 };

/** A point dNorth / dEast metres from base. */
function offset(base: { lat: number; lng: number }, dNorthM: number, dEastM = 0) {
  const lat = base.lat + dNorthM / 111_320;
  const lng = base.lng + dEastM / (111_320 * Math.cos((base.lat * Math.PI) / 180));
  return { lat, lng };
}

let seq = 0;
function report(
  t: string,
  category: Category,
  count = 1,
  opts: { at?: { lat: number; lng: number }; elderly?: boolean; night?: string } = {},
): Report {
  const at = opts.at ?? JAMA_MASJID_GATE_1;
  seq += 1;
  return {
    id: `r${seq}`,
    night: opts.night ?? NIGHT,
    t,
    lat: at.lat,
    lng: at.lng,
    place: 'Jama Masjid Gate 1',
    category,
    count,
    flags: { elderly: opts.elderly ?? false, injured: false, intoxicated: false, noBlanket: false },
    statusToken: `tok${seq}`,
    synthetic: true,
  };
}

/** Night of 6–7 Jan 2026 (IST): times before 06:00 are after midnight. */
const at = (hhmm: string) => `2026-01-0${hhmm < '06:00' ? 7 : 6}T${hhmm}:00+05:30`;

function run(reports: Report[], start: NightState = emptyState(NIGHT)) {
  let state = start;
  const merged: string[] = [];
  for (const r of reports) {
    const out = addReport(state, r);
    state = out.state;
    merged.push(out.merged);
  }
  return { state, merged };
}

describe('addReport', () => {
  it('same people within 150 m and 30 min are counted once', () => {
    const { state, merged } = run([
      report(at('23:30'), 'woman'),
      report(at('23:38'), 'woman', 1, { at: offset(JAMA_MASJID_GATE_1, 60) }),
    ]);
    expect(merged).toEqual(['new', 'same']);
    expect(state.spots).toHaveLength(1);
    expect(state.spots[0]!.groups).toHaveLength(1);
    expect(state.spots[0]!.groups[0]!.reportIds).toEqual(state.reports.map((r) => r.id));
    expect(headCount(state.spots[0]!)).toBe(1);
  });

  it('a different person adds up', () => {
    const { state, merged } = run([report(at('23:30'), 'woman'), report(at('23:35'), 'man')]);
    expect(merged).toEqual(['new', 'different']);
    expect(headCount(state.spots[0]!)).toBe(2);
  });

  it('a different count or elderly flag is a different group', () => {
    const { state, merged } = run([
      report(at('23:30'), 'man'),
      report(at('23:31'), 'man', 2),
      report(at('23:32'), 'man', 1, { elderly: true }),
    ]);
    expect(merged).toEqual(['new', 'different', 'different']);
    expect(headCount(state.spots[0]!)).toBe(4);
  });

  it('just inside 150 m joins the spot; just outside starts a new spot', () => {
    // 149 m is past GROUP_RADIUS_M, so it joins the spot as a different person, not the same one.
    const inside = run([report(at('23:30'), 'woman'), report(at('23:31'), 'woman', 1, { at: offset(JAMA_MASJID_GATE_1, 149) })]);
    expect(inside.merged).toEqual(['new', 'different']);
    expect(inside.state.spots).toHaveLength(1);
    const outside = run([report(at('23:30'), 'woman'), report(at('23:31'), 'woman', 1, { at: offset(JAMA_MASJID_GATE_1, 151) })]);
    expect(outside.merged).toEqual(['new', 'new']);
    expect(outside.state.spots).toHaveLength(2);
  });

  it('the same person only within 75 m of one of their own reports (GROUP_RADIUS_M)', () => {
    const near = run([report(at('23:30'), 'woman'), report(at('23:31'), 'woman', 1, { at: offset(JAMA_MASJID_GATE_1, 74) })]);
    expect(near.merged).toEqual(['new', 'same']);
    const far = run([report(at('23:30'), 'woman'), report(at('23:31'), 'woman', 1, { at: offset(JAMA_MASJID_GATE_1, 76) })]);
    expect(far.merged).toEqual(['new', 'different']);
    expect(headCount(far.state.spots[0]!)).toBe(2);
    // Distance to ANY of the group's reports counts: a third report 70 m on from the second still matches.
    const chain = run([
      report(at('23:30'), 'woman'),
      report(at('23:35'), 'woman', 1, { at: offset(JAMA_MASJID_GATE_1, 70) }),
      report(at('23:40'), 'woman', 1, { at: offset(JAMA_MASJID_GATE_1, 140) }),
    ]);
    expect(chain.merged).toEqual(['new', 'same', 'same']);
  });

  it('reports whose injured / intoxicated / no-blanket flags disagree are two people', () => {
    for (const flag of ['injured', 'intoxicated', 'noBlanket'] as const) {
      const second = report(at('23:31'), 'man');
      second.flags[flag] = true;
      expect(run([report(at('23:30'), 'man'), second]).merged).toEqual(['new', 'different']);
    }
    const a = report(at('23:30'), 'man');
    const b = report(at('23:31'), 'man');
    a.flags.noBlanket = b.flags.noBlanket = true;
    expect(run([a, b]).merged).toEqual(['new', 'same']);
  });

  it('30 min since the latest report merges; 31 min starts a new spot', () => {
    expect(run([report(at('23:30'), 'woman'), report(at('00:00'), 'woman')]).merged).toEqual(['new', 'same']);
    expect(run([report(at('23:30'), 'woman'), report(at('00:01'), 'woman')]).merged).toEqual(['new', 'new']);
  });

  it('the window counts from the latest report, not the first', () => {
    const { merged } = run([report(at('23:00'), 'man'), report(at('23:25'), 'woman'), report(at('23:50'), 'woman')]);
    expect(merged).toEqual(['new', 'different', 'same']);
  });

  it('a spot whose people were picked up no longer takes reports', () => {
    const first = run([report(at('23:30'), 'woman')]).state;
    const picked: NightState = { ...first, spots: first.spots.map((s) => ({ ...s, status: 'picked' })) };
    const { state, merged } = run([report(at('23:40'), 'woman')], picked);
    expect(merged).toEqual(['new']);
    expect(state.spots).toHaveLength(2);
  });

  it('joins the nearest of several spots in range', () => {
    const a = offset(JAMA_MASJID_GATE_1, 0);
    const b = offset(JAMA_MASJID_GATE_1, 200);
    const { state } = run([
      report(at('23:30'), 'man', 1, { at: a }),
      report(at('23:31'), 'man', 1, { at: b }),
      report(at('23:32'), 'woman', 1, { at: offset(JAMA_MASJID_GATE_1, 120) }), // 120 m from a, 80 m from b
    ]);
    expect(state.spots).toHaveLength(2);
    expect(state.reports[2]!.spotId).toBe(state.spots[1]!.id);
  });

  it('stores the spotId on the report, starts spots open, and does not mutate its input', () => {
    const before = emptyState(NIGHT);
    const { state } = addReport(before, report(at('23:30'), 'woman'));
    expect(before).toEqual(emptyState(NIGHT));
    expect(state.reports[0]!.spotId).toBe(S1);
    expect(state.spots[0]).toMatchObject({
      status: 'open',
      alert: 'none',
      statusLine: 'Reported. Finding a van and a bed.',
      reofferCount: 0,
      version: 0,
      synthetic: true,
    });
  });

  it('spot ids carry the night key, so nights and replays never collide', () => {
    const a = run([report(at('23:30'), 'woman'), report(at('23:31'), 'man', 1, { at: offset(JAMA_MASJID_GATE_1, 500) })]);
    const b = run([report(at('23:30'), 'woman', 1, { night: 'replay-2026-01-06-s7' })], emptyState('replay-2026-01-06-s7'));
    expect(a.state.spots.map((s) => s.id)).toEqual([spotId(NIGHT, 1), spotId(NIGHT, 2)]);
    expect(a.state.spots.map((s) => s.id)).toEqual(['2026-01-06:spot-1', '2026-01-06:spot-2']);
    expect(b.state.spots[0]!.id).toBe('replay-2026-01-06-s7:spot-1');
    expect(b.state.spots[0]!.night).toBe('replay-2026-01-06-s7');
    expect(a.state.spots.every((s) => s.night === NIGHT)).toBe(true);
    expect(a.state.night).toBe(NIGHT);
    expect(() => emptyState('')).toThrow();
  });

  it('reproduces the CLAUDE.md §16 worked example (to 11:50)', () => {
    const { state, merged } = run([
      report(at('23:30'), 'woman'),
      report(at('23:38'), 'woman', 1, { at: offset(JAMA_MASJID_GATE_1, 60) }),
      report(at('23:41'), 'man', 1, { at: offset(JAMA_MASJID_GATE_1, 0, 90), elderly: true }),
      report(at('23:50'), 'family', 3),
    ]);
    expect(merged).toEqual(['new', 'same', 'different', 'different']);
    expect(state.spots).toHaveLength(1);
    const spot = state.spots[0]!;
    expect(spot.groups.map((g) => [g.category, g.count, g.elderly, g.reportIds.length])).toEqual([
      ['woman', 1, false, 2],
      ['man', 1, true, 1],
      ['family', 3, false, 1],
    ]);
    expect(headCount(spot)).toBe(5);
  });
});

describe('group window (PR #5 review)', () => {
  it("a same-looking report only joins a group whose own latest report is within 30 min", () => {
    // woman 23:00, men keep the spot alive, woman 00:40 → 2 women, not 'same'
    const { state, merged } = run([
      report(at('23:00'), 'woman'),
      report(at('23:20'), 'man'),
      report(at('23:45'), 'man'),
      report(at('00:10'), 'man'),
      report(at('00:40'), 'woman'),
    ]);
    expect(merged).toEqual(['new', 'different', 'same', 'same', 'different']);
    expect(state.spots).toHaveLength(1);
    const women = state.spots[0]!.groups.filter((g) => g.category === 'woman');
    expect(women).toHaveLength(2);
    expect(headCount(state.spots[0]!)).toBe(3);
  });

  it("counts from the group's latest report, not its first", () => {
    const joined = run([report(at('23:00'), 'woman'), report(at('23:25'), 'woman'), report(at('23:50'), 'woman')]);
    expect(joined.merged).toEqual(['new', 'same', 'same']);
    const apart = run([report(at('23:00'), 'woman'), report(at('23:25'), 'woman'), report(at('23:45'), 'man'), report(at('00:10'), 'woman')]);
    expect(apart.merged).toEqual(['new', 'same', 'different', 'different']);
  });

  it('a group exactly 30 min old still matches', () => {
    expect(run([report(at('23:00'), 'woman'), report(at('23:15'), 'man'), report(at('23:30'), 'woman')]).merged).toEqual([
      'new',
      'different',
      'same',
    ]);
  });
});

describe('invalid input never merges (PR #5 review)', () => {
  const base = () => report(at('23:30'), 'woman');

  it.each<[string, (r: Report) => Report, RegExp]>([
    ['a bad time', (r) => ({ ...r, t: 'not-a-date' }), /t "not-a-date" is not a valid time/],
    ['NaN lat', (r) => ({ ...r, lat: NaN }), /lat NaN is not a valid latitude/],
    ['NaN lng', (r) => ({ ...r, lng: NaN }), /lng NaN is not a valid longitude/],
    ['lat out of range', (r) => ({ ...r, lat: 128.6 }), /not a valid latitude/],
    ['count 0', (r) => ({ ...r, count: 0 }), /count 0/],
    ['count 1.5', (r) => ({ ...r, count: 1.5 }), /count 1.5/],
    ['an unknown category', (r) => ({ ...r, category: 'dog' as Report['category'] }), /category "dog"/],
    ['an empty id', (r) => ({ ...r, id: '' }), /id must be/],
    ['a missing night', (r) => ({ ...r, night: '' }), /night must be a non-empty string/],
    ['another night', (r) => ({ ...r, night: '2026-01-07' }), /is for night "2026-01-07", not "2026-01-06"/],
    ['a missing flag', (r) => ({ ...r, flags: { ...r.flags, injured: undefined as unknown as boolean } }), /flags.injured/],
  ])('rejects %s with a clear error, before touching state', (_, mutate, message) => {
    const start = run([base()]).state;
    expect(() => addReport(start, mutate(report(at('23:31'), 'woman')))).toThrow(message);
    expect(start.spots[0]!.groups[0]!.reportIds).toHaveLength(1);
  });

  it('a spot with a corrupt time never takes a report ("skip unless within")', () => {
    const s = run([base()]).state;
    const corrupt: NightState = { ...s, spots: s.spots.map((sp) => ({ ...sp, lastReportAt: 'not-a-date' })) };
    expect(addReport(corrupt, report(at('23:31'), 'woman')).merged).toBe('new');
  });

  it('a spot with a corrupt coordinate never takes a report', () => {
    const s = run([base()]).state;
    const corrupt: NightState = { ...s, spots: s.spots.map((sp) => ({ ...sp, lat: NaN })) };
    expect(addReport(corrupt, report(at('23:31'), 'woman')).merged).toBe('new');
  });

  it('a group whose report time is unknown never matches', () => {
    const s = run([base()]).state;
    const corrupt: NightState = { ...s, reports: s.reports.map((r) => ({ ...r, t: 'not-a-date' })) };
    expect(addReport(corrupt, report(at('23:31'), 'woman')).merged).toBe('different');
  });
});

describe('splitGroup ("These are different people")', () => {
  const twoWomen = () => run([report(at('23:30'), 'woman'), report(at('23:35'), 'woman')]).state;

  it('splits a merged group into one group per report', () => {
    const state = splitGroup(twoWomen(), S1);
    const spot = state.spots[0]!;
    expect(spot.groups).toHaveLength(2);
    expect(spot.groups.every((g) => g.reportIds.length === 1)).toBe(true);
    expect(headCount(spot)).toBe(2);
    expect(spot.version).toBe(2);
  });

  it('keeps an existing hold on the first resulting group', () => {
    const s = twoWomen();
    const held: NightState = {
      ...s,
      spots: s.spots.map((sp) => ({ ...sp, groups: sp.groups.map((g) => ({ ...g, holdShelterId: 'NS113', heldBeds: 1 })) })),
    };
    const groups = splitGroup(held, S1).spots[0]!.groups;
    expect(groups[0]).toMatchObject({ holdShelterId: 'NS113', heldBeds: 1 });
    expect(groups[1]!.holdShelterId).toBeUndefined();
    expect(groups[1]!.heldBeds).toBe(0);
  });

  it('with a group index, splits only that group', () => {
    const s = run([
      report(at('23:30'), 'woman'),
      report(at('23:31'), 'woman'),
      report(at('23:32'), 'man'),
      report(at('23:33'), 'man'),
    ]).state;
    const groups = splitGroup(s, S1, 1).spots[0]!.groups;
    expect(groups.map((g) => [g.category, g.reportIds.length])).toEqual([
      ['woman', 2],
      ['man', 1],
      ['man', 1],
    ]);
  });

  it('returns the same state when there is nothing to split, and rejects unknown ids', () => {
    const s = run([report(at('23:30'), 'woman')]).state;
    expect(splitGroup(s, S1)).toBe(s);
    expect(() => splitGroup(s, '2026-01-06:spot-9')).toThrow();
    expect(() => splitGroup(s, S1, 5)).toThrow();
  });
});

describe('merging properties', () => {
  const step = fc.record({
    north: fc.integer({ min: -400, max: 400 }),
    east: fc.integer({ min: -400, max: 400 }),
    gapMin: fc.integer({ min: 0, max: 20 }),
    category: fc.constantFrom<Category>('man', 'woman', 'child', 'family'),
    count: fc.integer({ min: 1, max: 4 }),
    elderly: fc.boolean(),
  });

  it('never merges beyond 150 m or 30 min, and head-counts always add up', () => {
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 40 }), (steps) => {
        let ms = Date.parse('2026-01-06T22:00:00+05:30');
        const reports = steps.map((s) => {
          ms += s.gapMin * 60_000;
          return report(new Date(ms).toISOString(), s.category, s.count, {
            at: offset(JAMA_MASJID_GATE_1, s.north, s.east),
            elderly: s.elderly,
          });
        });
        const { state } = run(reports);

        for (const spot of state.spots) {
          const mine = state.reports.filter((r) => r.spotId === spot.id);
          // within 150 m of the spot
          for (const r of mine) expect(distanceM(spot, r)).toBeLessThanOrEqual(150);
          // consecutive reports in a spot are at most 30 min apart
          for (let i = 1; i < mine.length; i++) {
            expect(Date.parse(mine[i]!.t) - Date.parse(mine[i - 1]!.t)).toBeLessThanOrEqual(30 * 60_000);
          }
          // inside a group, each report is within 30 min of the group's previous report
          for (const g of spot.groups) {
            const times = g.reportIds.map((id) => Date.parse(mine.find((x) => x.id === id)!.t));
            for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeLessThanOrEqual(30 * 60_000);
          }
          // every report sits in exactly one group, and groups match their reports
          const ids = spot.groups.flatMap((g) => g.reportIds);
          expect(ids.sort()).toEqual(mine.map((r) => r.id).sort());
          for (const g of spot.groups) {
            for (const id of g.reportIds) {
              const r = mine.find((x) => x.id === id)!;
              expect([r.category, r.count, r.flags.elderly]).toEqual([g.category, g.count, g.elderly]);
            }
          }
          expect(headCount(spot)).toBe(spot.groups.reduce((n, g) => n + g.count, 0));
        }
        expect(state.reports).toHaveLength(reports.length);
      }),
    );
  });
});
