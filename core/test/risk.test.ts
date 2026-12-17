import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Category, Report, Risk } from '../../shared/types';
import { addReport } from '../src/merge';
import { HIGH_RISK, isHighRisk, rescore, risk, showCall112 } from '../src/risk';
import { emptyState, type NightState } from '../src/state';

const NIGHT = '2026-01-06';
const GATE_1 = { lat: 28.6507, lng: 77.2334 };
const near = (dNorthM: number, dEastM = 0) => ({
  lat: GATE_1.lat + dNorthM / 111_320,
  lng: GATE_1.lng + dEastM / (111_320 * Math.cos((GATE_1.lat * Math.PI) / 180)),
});

/** Night of 6–7 Jan 2026 (IST): times before 06:00 are after midnight. */
const at = (hhmm: string) => `2026-01-0${hhmm < '06:00' ? 7 : 6}T${hhmm}:00+05:30`;

let seq = 0;
function report(
  t: string,
  category: Category,
  count = 1,
  o: { elderly?: boolean; injured?: boolean; at?: { lat: number; lng: number } } = {},
): Report {
  seq += 1;
  const p = o.at ?? GATE_1;
  return {
    id: `r${seq}`, night: NIGHT, t, lat: p.lat, lng: p.lng, place: 'Jama Masjid Gate 1', category, count,
    flags: { elderly: o.elderly ?? false, injured: o.injured ?? false, intoxicated: false, noBlanket: false },
    statusToken: `tok${seq}`, synthetic: true,
  };
}

function night(reports: Report[]): NightState {
  return reports.reduce((s, r) => addReport(s, r).state, emptyState(NIGHT));
}

/** Risk of the first spot. */
function riskOf(reports: Report[], tempC: number, now: string): Risk {
  const s = night(reports);
  return risk(s.spots[0]!, s.reports, tempC, now);
}

describe('risk: who', () => {
  it.each<[Category, boolean, number]>([
    ['child', false, 35],
    ['family', false, 28],
    ['woman', false, 25],
    ['man', false, 12],
    ['man', true, 30], // elderly man
    ['woman', true, 30], // elderly woman: elderly outranks woman
    ['child', true, 35], // a child's score is already higher
  ])('%s (elderly=%s) → %i', (category, elderly, who) => {
    expect(riskOf([report(at('23:30'), category, 1, { elderly })], 15, at('23:30')).who).toBe(who);
  });

  it('takes the highest group in the spot', () => {
    const r = riskOf([report(at('23:30'), 'man'), report(at('23:31'), 'woman'), report(at('23:32'), 'child')], 15, at('23:32'));
    expect(r.who).toBe(35);
  });
});

describe('risk: cold', () => {
  it.each([
    [15, 0],
    [10, 0],
    [9, 3],
    [3, 21],
    [0, 30],
    [-2, 36],
    [3.4, 20], // 6.6 × 3 = 19.8 → 20
    [9.9, 0], // 0.3 → 0
  ])('%s°C → +%i', (tempC, cold) => {
    expect(riskOf([report(at('23:30'), 'man')], tempC, at('23:30')).cold).toBe(cold);
  });
});

describe('risk: wait', () => {
  it.each([
    ['23:30', 0],
    ['23:59', 0], // 29 min
    ['00:00', 5], // 30 min
    ['00:29', 5],
    ['00:30', 10],
    ['02:30', 30], // 3 h → capped
    ['03:59', 30],
  ])('first report 23:30, now %s → +%i', (now, wait) => {
    expect(riskOf([report(at('23:30'), 'man')], 15, at(now)).wait).toBe(wait);
  });

  it('counts from the first report, not the latest', () => {
    const r = riskOf([report(at('23:00'), 'man'), report(at('23:25'), 'man')], 15, at('23:30'));
    expect(r.wait).toBe(5);
  });

  it('never goes negative if the clock is behind the first report', () => {
    expect(riskOf([report(at('23:30'), 'man')], 15, at('23:00')).wait).toBe(0);
  });
});

describe('risk: extra people and injured', () => {
  it('+4 for each person beyond the first', () => {
    expect(riskOf([report(at('23:30'), 'man')], 15, at('23:30')).extra).toBe(0);
    expect(riskOf([report(at('23:30'), 'family', 3)], 15, at('23:30')).extra).toBe(8);
    // the same person reported twice is one person
    expect(riskOf([report(at('23:30'), 'woman'), report(at('23:31'), 'woman')], 15, at('23:31')).extra).toBe(0);
  });

  it('+20 and the "call 112" option if any report in the spot is injured', () => {
    const r = riskOf([report(at('23:30'), 'man'), report(at('23:31'), 'man', 1, { injured: true })], 15, at('23:31'));
    expect(r.injured).toBe(20);
    expect(showCall112(r)).toBe(true);
    expect(showCall112(riskOf([report(at('23:30'), 'man')], 15, at('23:30')))).toBe(false);
  });

  it("only this spot's reports count", () => {
    const s = night([report(at('23:30'), 'man'), report(at('23:31'), 'man', 1, { injured: true, at: near(1000) })]);
    expect(s.spots).toHaveLength(2);
    expect(risk(s.spots[0]!, s.reports, 15, at('23:31')).injured).toBe(0);
    expect(risk(s.spots[1]!, s.reports, 15, at('23:31')).injured).toBe(20);
  });
});

describe('risk: high risk = 50 or more', () => {
  it('a woman alone at 3°C: 46 at first, 51 after 30 min (§4 moment)', () => {
    const first = riskOf([report(at('23:40'), 'woman')], 3, at('23:40'));
    expect(first).toEqual({ total: 46, who: 25, cold: 21, wait: 0, extra: 0, injured: 0 });
    expect(isHighRisk(first)).toBe(false);
    const later = riskOf([report(at('23:40'), 'woman')], 3, at('00:10'));
    expect(later.total).toBe(51);
    expect(isHighRisk(later)).toBe(true);
    expect(HIGH_RISK).toBe(50);
  });

  it('the §16 spot at 11:50, 3°C: 30 + 21 + 0 + 16 + 0 = 67', () => {
    const r = riskOf(
      [
        report(at('23:30'), 'woman'),
        report(at('23:38'), 'woman', 1, { at: near(60) }),
        report(at('23:41'), 'man', 1, { elderly: true, at: near(0, 90) }),
        report(at('23:50'), 'family', 3),
      ],
      3,
      at('23:50'),
    );
    expect(r).toEqual({ total: 67, who: 30, cold: 21, wait: 0, extra: 16, injured: 0 });
  });
});

describe('risk: bad input throws (PR #6 review)', () => {
  const s = night([report(at('23:30'), 'woman')]);
  const spot = s.spots[0]!;

  it.each<[string, number, string, RegExp]>([
    ['NaN temperature', NaN, at('23:30'), /tempC NaN is not a valid temperature/],
    ['infinite temperature', Infinity, at('23:30'), /tempC Infinity/],
    ['a bad time', 3, 'not-a-date', /now "not-a-date" is not a valid time/],
    ['an empty time', 3, '', /now "" is not a valid time/],
  ])('%s → clear error, never a NaN score', (_, tempC, now, message) => {
    expect(() => risk(spot, s.reports, tempC, now)).toThrow(message);
  });

  it('a spot with a corrupt createdAt → clear error', () => {
    expect(() => risk({ ...spot, createdAt: 'not-a-date' }, s.reports, 3, at('23:30'))).toThrow(/createdAt "not-a-date"/);
  });
});

describe('rescore', () => {
  it('updates active spots and never bumps the version (risk is derived data, PR #6)', () => {
    const s = night([report(at('23:30'), 'woman')]);
    const v0 = s.spots[0]!.version;
    const a = rescore(s, 3, at('23:30'));
    expect(a.spots[0]!.risk.total).toBe(46);
    expect(a.spots[0]!.version).toBe(v0);
    const b = rescore(a, 3, at('23:45')); // nothing changed
    expect(b).toBe(a);
    const c = rescore(b, 3, at('00:00')); // +5 wait
    expect(c.spots[0]!.risk.total).toBe(51);
    expect(c.spots[0]!.version).toBe(v0);
  });

  it('does not touch the input state', () => {
    const s = night([report(at('23:30'), 'woman')]);
    rescore(s, 3, at('23:30'));
    expect(s.spots[0]!.risk.total).toBe(0);
  });

  it('rejects NaN instead of re-scoring (and so never touches the version)', () => {
    const s = rescore(night([report(at('23:30'), 'woman')]), 3, at('23:30'));
    for (let i = 0; i < 3; i++) {
      expect(() => rescore(s, NaN, at('23:30'))).toThrow(/tempC NaN/);
      expect(() => rescore(s, 3, 'not-a-date')).toThrow(/now "not-a-date"/);
    }
    expect(s.spots[0]!.version).toBe(0);
    expect(s.spots[0]!.risk.total).toBe(46);
  });

  it('rejects bad input even when no spot is active', () => {
    expect(() => rescore(emptyState(NIGHT), NaN, at('23:30'))).toThrow(/rescore: tempC NaN/);
  });

  it('leaves finished spots alone', () => {
    const s = night([report(at('23:30'), 'woman')]);
    const done: NightState = { ...s, spots: s.spots.map((sp) => ({ ...sp, status: 'inside' })) };
    expect(rescore(done, 3, at('01:00'))).toBe(done);
  });
});

describe('risk properties', () => {
  const step = fc.record({
    category: fc.constantFrom<Category>('man', 'woman', 'child', 'family'),
    count: fc.integer({ min: 1, max: 5 }),
    elderly: fc.boolean(),
    injured: fc.boolean(),
    gapMin: fc.integer({ min: 0, max: 10 }),
  });

  it('total = sum of parts, parts within bounds, and never lower when colder or later', () => {
    fc.assert(
      fc.property(
        fc.array(step, { minLength: 1, maxLength: 8 }),
        fc.double({ min: -5, max: 25, noNaN: true }),
        fc.integer({ min: 0, max: 300 }),
        (steps, tempC, laterMin) => {
          let ms = Date.parse(at('22:00'));
          const reports = steps.map((s) => {
            ms += s.gapMin * 60_000;
            return report(new Date(ms).toISOString(), s.category, s.count, { elderly: s.elderly, injured: s.injured });
          });
          const st = night(reports);
          const now = new Date(ms + laterMin * 60_000).toISOString();
          for (const spot of st.spots) {
            const r = risk(spot, st.reports, tempC, now);
            expect(r.total).toBe(r.who + r.cold + r.wait + r.extra + r.injured);
            for (const part of [r.who, r.cold, r.wait, r.extra, r.injured]) expect(part).toBeGreaterThanOrEqual(0);
            expect(r.wait).toBeLessThanOrEqual(30);
            expect([12, 25, 28, 30, 35]).toContain(r.who);
            expect([0, 20]).toContain(r.injured);
            expect(risk(spot, st.reports, tempC - 1, now).total).toBeGreaterThanOrEqual(r.total);
            const later = new Date(Date.parse(now) + 30 * 60_000).toISOString();
            expect(risk(spot, st.reports, tempC, later).total).toBeGreaterThanOrEqual(r.total);
          }
        },
      ),
    );
  });
});
