import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PEOPLE,
  generateNight,
  HOTSPOTS,
  LAST_REPORT_MIN,
  mergeAudit,
  nightSeed,
  nightTime,
  REFERENCE_NIGHT,
  replayNight,
  type GeneratedNight,
  type NightConfig,
} from '../src/generate';
import { distanceM } from '../src/geo';
import { addReport, headCount, validateReport } from '../src/merge';
import { emptyState, type NightState } from '../src/state';

const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);

/** Feed every report through the real merging code, in time order. */
function replay(g: GeneratedNight): NightState {
  let s = emptyState(g.night);
  for (const r of g.reports) s = addReport(s, r).state;
  return s;
}

const minutesAfter10pm = (date: string, t: string) => (Date.parse(t) - Date.parse(`${date}T22:00:00+05:30`)) / 60_000;

describe('generateNight: determinism and shape', () => {
  it('the same seed and config give the same night; a different seed gives a different one', () => {
    const a = generateNight(7, { date: REFERENCE_NIGHT });
    const b = generateNight(7, { date: REFERENCE_NIGHT });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const c = generateNight(8, { date: REFERENCE_NIGHT });
    expect(JSON.stringify(c.reports)).not.toBe(JSON.stringify(a.reports));
  });

  it('uses the same run key as the simulate Lambda', () => {
    expect(generateNight(7, { date: REFERENCE_NIGHT }).night).toBe('replay-2026-01-06-s7');
    expect(replayNight('2026-01-05', 20)).toBe('replay-2026-01-05-s20');
  });

  it('does not change its config', () => {
    const config: NightConfig = Object.freeze({ date: REFERENCE_NIGHT, people: 12 });
    generateNight(3, config);
    expect(config).toEqual({ date: REFERENCE_NIGHT, people: 12 });
  });

  it('rejects a bad seed, date or people count with a clear error', () => {
    expect(() => generateNight(1.5, { date: REFERENCE_NIGHT })).toThrow(/seed/);
    expect(() => generateNight(NaN, { date: REFERENCE_NIGHT })).toThrow(/seed/);
    expect(() => generateNight(1, { date: '6 Jan' })).toThrow(/date/);
    expect(() => generateNight(1, { date: '2026-13-45' })).toThrow(/date/);
    expect(() => generateNight(1, { date: REFERENCE_NIGHT, people: -1 })).toThrow(/people/);
    expect(() => generateNight(1, { date: REFERENCE_NIGHT, people: 2.5 })).toThrow(/people/);
  });

  it('times are IST, run from 22:00 to 03:30 and roll over midnight', () => {
    expect(nightTime('2026-01-06', 0)).toBe('2026-01-06T22:00:00+05:30');
    expect(nightTime('2026-01-06', 150)).toBe('2026-01-07T00:30:00+05:30');
    expect(nightTime('2026-01-31', 330)).toBe('2026-02-01T03:30:00+05:30');
  });

  it('every report is valid, synthetic, in time order, within 22:00–03:30, and near a hotspot', () => {
    for (const seed of SEEDS) {
      const g = generateNight(seed, { date: REFERENCE_NIGHT });
      let prev = -Infinity;
      const ids = new Set<string>();
      for (const r of g.reports) {
        expect(() => validateReport(r)).not.toThrow();
        expect(r.synthetic).toBe(true);
        expect(r.night).toBe(g.night);
        expect(r.t.endsWith('+05:30')).toBe(true);
        const m = minutesAfter10pm(g.date, r.t);
        expect(m).toBeGreaterThanOrEqual(0);
        expect(m).toBeLessThanOrEqual(LAST_REPORT_MIN);
        expect(m).toBeGreaterThanOrEqual(prev);
        prev = m;
        expect(ids.has(r.id)).toBe(false);
        ids.add(r.id);
        const h = HOTSPOTS.find((x) => x.place === r.place)!;
        expect(h).toBeDefined();
        expect(distanceM(h, r)).toBeLessThanOrEqual(300 + 60 + 2); // spread + repeat spread + rounding
      }
    }
  });

  it('the truth accounts for every report exactly once, and matches what the reports say', () => {
    for (const seed of SEEDS) {
      const g = generateNight(seed, { date: REFERENCE_NIGHT });
      const owners = g.truth.flatMap((p) => p.reportIds);
      expect(owners.slice().sort()).toEqual(g.reports.map((r) => r.id).sort());
      const byId = new Map(g.reports.map((r) => [r.id, r]));
      for (const p of g.truth) {
        expect(p.reportIds.length).toBeGreaterThanOrEqual(1);
        expect(p.reportIds.length).toBeLessThanOrEqual(3);
        expect(p.actualCount).toBeGreaterThanOrEqual(1);
        expect(p.reportedCount - p.actualCount === 0 || p.reportedCount - p.actualCount === 1).toBe(true);
        for (const id of p.reportIds) {
          const r = byId.get(id)!;
          expect([r.category, r.count, r.flags.elderly]).toEqual([p.category, p.reportedCount, p.elderly]);
        }
      }
    }
  });

  it('three 6-seat vans; the reference night scripts Van B silent at 23:25 and back at 00:10', () => {
    const g = generateNight(1, { date: REFERENCE_NIGHT });
    expect(g.vans.map((v) => [v.id, v.seats, v.status])).toEqual([
      ['van-A', 6, 'idle'],
      ['van-B', 6, 'idle'],
      ['van-C', 6, 'idle'],
    ]);
    expect(g.script).toEqual([
      { t: '2026-01-06T23:25:00+05:30', kind: 'vanSilent', vanId: 'van-B' },
      { t: '2026-01-07T00:10:00+05:30', kind: 'vanAvailable', vanId: 'van-B' },
    ]);
    // Other nights have no script unless asked.
    const other = generateNight(1, { date: '2026-01-05' });
    expect(other.script).toEqual([]);
    expect(other.truth.some((p) => p.scripted)).toBe(false);
    expect(generateNight(1, { date: '2026-01-05', scripted: true }).truth.filter((p) => p.scripted)).toHaveLength(9);
  });

  it('vans are copies: changing one night never changes another', () => {
    const a = generateNight(1, { date: REFERENCE_NIGHT });
    a.vans[0]!.status = 'blocked';
    expect(generateNight(1, { date: REFERENCE_NIGHT }).vans[0]!.status).toBe('idle');
  });
});

describe('generateNight: the mix over 20 seeds (§5)', () => {
  const all = SEEDS.map((s) => generateNight(s, { date: REFERENCE_NIGHT, scripted: false }));
  const people = all.flatMap((g) => g.truth);

  it('makes the configured number of people', () => {
    for (const g of all) expect(g.truth).toHaveLength(DEFAULT_PEOPLE);
  });

  it('category mix is near man 40 · woman 18 · elderly 17 · family 15 · child 10 (±7 points)', () => {
    const share = (f: (p: (typeof people)[number]) => boolean) => (100 * people.filter(f).length) / people.length;
    const near = (actual: number, want: number) => expect(Math.abs(actual - want)).toBeLessThanOrEqual(7);
    near(share((p) => p.category === 'man' && !p.elderly), 40);
    near(share((p) => p.category === 'woman' && !p.elderly), 18);
    near(share((p) => p.elderly), 17);
    near(share((p) => p.category === 'family'), 15);
    near(share((p) => p.category === 'child'), 10);
  });

  it('about 45% of people get repeat reports (±10 points), never more than 2', () => {
    const repeated = people.filter((p) => p.reportIds.length > 1).length / people.length;
    expect(Math.abs(repeated - 0.45)).toBeLessThanOrEqual(0.1);
  });

  it('arrivals peak between 23:00 and 01:00', () => {
    const firsts = all.flatMap((g) => {
      const byId = new Map(g.reports.map((r) => [r.id, r]));
      return g.truth.map((p) => minutesAfter10pm(g.date, byId.get(p.reportIds[0]!)!.t));
    });
    const peak = firsts.filter((m) => m >= 60 && m < 180).length / firsts.length;
    expect(peak).toBeGreaterThan(0.45); // 4 of 11 half-hours hold 24/38 of the weight ≈ 63%
  });

  it('families are 2–5 people, women alone are 1, and only families are over-reported', () => {
    for (const p of people) {
      if (p.category === 'family') expect(p.actualCount).toBeGreaterThanOrEqual(2);
      if (p.category === 'family') expect(p.actualCount).toBeLessThanOrEqual(5);
      if (p.category === 'woman') expect(p.actualCount).toBe(1);
      if (p.category !== 'family') expect(p.reportedCount).toBe(p.actualCount);
    }
    expect(people.some((p) => p.reportedCount > p.actualCount)).toBe(true);
    expect(people.some((p) => p.refuses)).toBe(true);
  });
});

describe('generateNight: scripted moments on the reference night (§5, §9, §16)', () => {
  const g = generateNight(1, { date: REFERENCE_NIGHT, people: 0 });
  const tagged = (tag: string) => g.truth.find((p) => p.scripted === tag)!;
  const s = replay(g);
  const spotOf = (tag: string) => {
    const r = g.reports.find((x) => x.id === tagged(tag).reportIds[0])!;
    return s.reports.find((x) => x.id === r.id)!.spotId!;
  };

  it('the Jama Masjid woman is reported twice, ~60 m apart, and counted once', () => {
    const w = tagged('jm-woman');
    expect(w.reportIds).toHaveLength(2);
    const [r1, r2] = w.reportIds.map((id) => g.reports.find((r) => r.id === id)!);
    expect([r1!.t, r2!.t]).toEqual(['2026-01-06T23:30:00+05:30', '2026-01-06T23:38:00+05:30']);
    expect(distanceM(r1!, r2!)).toBeGreaterThan(50);
    expect(distanceM(r1!, r2!)).toBeLessThan(70);
  });

  it('§16 reproduces: 1 woman (2 reports) + 1 elderly man (~90 m) + a family of 3 → up to 5 in one spot', () => {
    const jm = s.spots.find((x) => x.id === spotOf('jm-woman'))!;
    expect(spotOf('jm-elderly-man')).toBe(jm.id);
    expect(spotOf('jm-family')).toBe(jm.id);
    expect(jm.groups.map((x) => [x.category, x.count, x.elderly, x.reportIds.length])).toEqual([
      ['woman', 1, false, 2],
      ['man', 1, true, 1],
      ['family', 3, false, 1],
    ]);
    expect(headCount(jm)).toBe(5);
    const man = g.reports.find((r) => r.id === tagged('jm-elderly-man').reportIds[0])!;
    expect(Math.round(distanceM(jm, man) / 10) * 10).toBe(90);
  });

  it('the family is reported as 3 but the crew will find 2', () => {
    expect([tagged('jm-family').reportedCount, tagged('jm-family').actualCount]).toEqual([3, 2]);
  });

  it('Kashmere Gate: a woman at 23:00 and another at 00:40, men in between → 2 women, not one', () => {
    const kg = s.spots.find((x) => x.id === spotOf('kg-woman-1'))!;
    for (const tag of ['kg-man', 'kg-men', 'kg-elderly-man', 'kg-woman-2']) expect(spotOf(tag)).toBe(kg.id);
    const women = kg.groups.filter((x) => x.category === 'woman');
    expect(women).toHaveLength(2);
    expect(women.map((x) => x.count)).toEqual([1, 1]);
    expect(g.reports.find((r) => r.id === tagged('kg-woman-2').reportIds[0])!.t).toBe('2026-01-07T00:40:00+05:30');
  });

  it('one scripted person will refuse; the scripted night has no wrong or missed merges', () => {
    expect(g.truth.filter((p) => p.refuses).map((p) => p.scripted)).toEqual(['lg-refusal']);
    expect(mergeAudit(s, g.truth)).toEqual({ wrongMerges: 0, missedMerges: 0 });
  });
});

describe('each night has its own reports', () => {
  it('other nights mix the date into the seed; the reference night keeps the plain seed', () => {
    const where = (date: string) => generateNight(4, { date }).reports.map((r) => `${r.t.slice(11, 16)} ${r.lat},${r.lng} ${r.category}`);
    expect(where('2026-01-08')).not.toEqual(where('2026-01-12'));
    expect(generateNight(4, { date: '2026-01-08' })).toEqual(generateNight(4, { date: '2026-01-08' }));
    expect(nightSeed(4, '2026-01-08')).not.toBe(nightSeed(4, '2026-01-12'));
  });
});

describe('wrong merges over 20 seeds (§4.1, §9: as few as reports allow, measured: 3 of 780)', () => {
  // Measured, not a goal. Strangers with the same description, the same flags, within 75 m of each other and
  // 30 min can't be told apart from the reports alone, so they are still merged (§4.1). Over 20 reference nights
  // that happens 3 times in 780 groups (14 before the group radius + flag match); the crew count on arrival is
  // the safety net. If this number changes, the generator or the merge rule changed: update it here and in
  // docs/NOTES.md, honestly.
  it('is 3 wrong and 8 missed merges in 780 groups', () => {
    let wrong = 0;
    let missed = 0;
    let groups = 0;
    for (const seed of SEEDS) {
      const g = generateNight(seed, { date: REFERENCE_NIGHT });
      const a = mergeAudit(replay(g), g.truth);
      wrong += a.wrongMerges;
      missed += a.missedMerges;
      groups += g.truth.length;
    }
    expect({ wrong, missed, groups }).toEqual({ wrong: 3, missed: 8, groups: 780 });
  });
});

describe('mergeAudit', () => {
  it('counts look-alike strangers folded into one group as a wrong merge', () => {
    // Two different men, same description, 30 m and 10 min apart: the merge rule can't tell them apart.
    const base = generateNight(1, { date: '2026-01-05', people: 0 });
    const night = base.night;
    const mk = (n: number, t: string, lat: number) => ({
      id: `${night}:report-${n}`, night, t, lat, lng: 77.2334, place: 'Jama Masjid, Gate 1', category: 'man' as const,
      count: 1, flags: { elderly: false, injured: false, intoxicated: false, noBlanket: false },
      statusToken: `x${n}`, synthetic: true,
    });
    let s = emptyState(night);
    s = addReport(s, mk(1, '2026-01-05T23:00:00+05:30', 28.6507)).state;
    s = addReport(s, mk(2, '2026-01-05T23:10:00+05:30', 28.6510)).state;
    const truth = [
      { id: 'p1', category: 'man' as const, elderly: false, reportedCount: 1, actualCount: 1, lat: 0, lng: 0, place: '', reportIds: [mk(1, '', 0).id], refuses: false },
      { id: 'p2', category: 'man' as const, elderly: false, reportedCount: 1, actualCount: 1, lat: 0, lng: 0, place: '', reportIds: [mk(2, '', 0).id], refuses: false },
    ];
    expect(mergeAudit(s, truth)).toEqual({ wrongMerges: 1, missedMerges: 0 });
  });

  it('ignores reports the truth does not know (e.g. added on /replay)', () => {
    const g = generateNight(2, { date: REFERENCE_NIGHT });
    expect(mergeAudit(replay(g), [])).toEqual({ wrongMerges: 0, missedMerges: 0 });
  });

  it('property: any seed and size gives a valid night that the merging code accepts', () => {
    fc.assert(
      fc.property(fc.integer({ min: -1_000_000, max: 1_000_000 }), fc.integer({ min: 0, max: 60 }), fc.boolean(), (seed, people, scripted) => {
        const g = generateNight(seed, { date: REFERENCE_NIGHT, people, scripted });
        const s = replay(g);
        const audit = mergeAudit(s, g.truth);
        expect(audit.wrongMerges).toBeGreaterThanOrEqual(0);
        expect(audit.missedMerges).toBeGreaterThanOrEqual(0);
        expect(s.reports).toHaveLength(g.reports.length);
      }),
      { numRuns: 60 },
    );
  });
});
