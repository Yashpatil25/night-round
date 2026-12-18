import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Category, Report, Shelter, ShelterType, TravelTimes, Van, VanStatus } from '../../shared/types';
import { baselineDispatch, dispatch } from '../src/dispatch';
import { addReport, headCount } from '../src/merge';
import { emptyState, type NightState } from '../src/state';
import { straightLineMinutes, straightLineTravel } from '../src/travel';

// Fixtures shaped like the holds tests (CLAUDE.md §5 neighbourhood around Jama Masjid Gate 1).
const NIGHT = '2026-01-06';
const GATE_1 = { lat: 28.6507, lng: 77.2334 };
const near = (dNorthM: number, dEastM = 0) => ({
  lat: GATE_1.lat + dNorthM / 111_320,
  lng: GATE_1.lng + dEastM / (111_320 * Math.cos((GATE_1.lat * Math.PI) / 180)),
});
const at = (hhmm: string) => `2026-01-0${hhmm < '06:00' ? 7 : 6}T${hhmm}:00+05:30`;
const WARM = 15; // no cold points, so risk = who + wait + extra + injured

function shelter(id: string, type: ShelterType, capacity: number, lastNightOccupied: number, north: number, east = 0): Shelter {
  return {
    id, name: `${id} (test)`, ...near(north, east), capacity, type, typeSource: 'name', lastNightOccupied,
    occupancyDate: '2026-01-05', held: 0, checkedIn: 0, coordSource: 'manual', version: 0,
  };
}
const MEN_NEAR = shelter('NS101', 'men', 50, 48, 200);
const WOMEN = shelter('DEMO-W1', 'women', 20, 18, 250);
const FAMILY = shelter('NS113', 'family', 50, 47, 300);
const MEN_FAR = shelter('NS099', 'men', 50, 40, 600);
const SPECIAL = shelter('NS900', 'special', 30, 0, 50);
const ALL = [MEN_NEAR, WOMEN, FAMILY, MEN_FAR, SPECIAL];

function van(id: string, north: number, east = 0, o: { status?: VanStatus; onboard?: number } = {}): Van {
  return { id, ...near(north, east), seats: 6, onboard: o.onboard ?? 0, status: o.status ?? 'idle', version: 0 };
}

let seq = 0;
function report(t: string, category: Category, count = 1, o: { elderly?: boolean; injured?: boolean; at?: { lat: number; lng: number } } = {}): Report {
  seq += 1;
  const p = o.at ?? GATE_1;
  return {
    id: `r${seq}`, night: NIGHT, t, lat: p.lat, lng: p.lng, place: 'Jama Masjid Gate 1', category, count,
    flags: { elderly: o.elderly ?? false, injured: o.injured ?? false, intoxicated: false, noBlanket: false },
    statusToken: `tok${seq}`, synthetic: true,
  };
}

function night(reports: Report[], vans: Van[], shelters: Shelter[] = ALL): NightState {
  return reports.reduce((s, r) => addReport(s, r).state, emptyState(NIGHT, shelters, vans));
}
const spotOf = (s: NightState, i = 0) => s.spots[i]!;
const vanOf = (s: NightState, id: string) => s.vans.find((v) => v.id === id)!;

/** Travel times set per van id (looked up by the van's coordinates). */
function fixedTravel(vans: Van[], minutes: Record<string, number>): TravelTimes {
  const byPoint = new Map(vans.map((v) => [`${v.lat},${v.lng}`, minutes[v.id]!]));
  return { minutes: async (_from, to) => to.map(([lat, lng]) => byPoint.get(`${lat},${lng}`)!) };
}

describe('straight-line travel', () => {
  it('1 km straight → 1.4 km by road at 20 km/h = 4.2 min', () => {
    const a: [number, number] = [GATE_1.lat, GATE_1.lng];
    const b = near(1000);
    expect(straightLineMinutes(a, [b.lat, b.lng])).toBeCloseTo(4.2, 1);
  });
});

describe('dispatch: beds before vans (§4.3, §9)', () => {
  it('holds a bed of the right type, then offers the van, with the stops', async () => {
    const vans = [van('A', -100)];
    const { state, offers } = await dispatch(night([report(at('23:40'), 'woman')], vans), at('23:40'), straightLineTravel, 3);
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ vanId: 'A', seats: 1, overflow: 0, stops: ['DEMO-W1'], offeredAt: at('23:40') });
    expect(spotOf(state)).toMatchObject({ status: 'offered', vanId: 'A', offeredAt: at('23:40'), alert: 'none' });
    expect(spotOf(state).groups[0]).toMatchObject({ holdShelterId: 'DEMO-W1', heldBeds: 1 });
    expect(vanOf(state, 'A')).toMatchObject({ status: 'offered', spotId: spotOf(state).id, version: 1 });
  });

  it('no fitting bed → red_no_bed and no van is sent', async () => {
    const vans = [van('A', -100)];
    const { state, offers } = await dispatch(night([report(at('23:30'), 'family', 9)], vans), at('23:30'), straightLineTravel, WARM);
    expect(offers).toEqual([]);
    expect(spotOf(state)).toMatchObject({ status: 'open', alert: 'red_no_bed' });
    expect(vanOf(state, 'A').status).toBe('idle');
  });

  it('mixed spot: the van goes for the man with a bed; the family with none stays red_no_bed', async () => {
    const vans = [van('A', -100)];
    const s = night([report(at('23:30'), 'man'), report(at('23:31'), 'family', 9, { at: near(20) })], vans);
    expect(s.spots).toHaveLength(1);
    const { state, offers } = await dispatch(s, at('23:31'), straightLineTravel, WARM);
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ vanId: 'A', seats: 1, overflow: 0, noBed: 9, stops: ['NS101'] });
    expect(spotOf(state)).toMatchObject({ status: 'offered', alert: 'red_no_bed' });
    expect(spotOf(state).groups.map((g) => g.heldBeds)).toEqual([1, 0]);
  });

  it('never an incompatible shelter: a man is never held at a women’s or special shelter', async () => {
    const { state } = await dispatch(night([report(at('23:30'), 'man')], [van('A', 0)]), at('23:30'), straightLineTravel, WARM);
    expect(spotOf(state).groups[0]!.holdShelterId).toBe('NS101');
  });

  it('re-scores risk itself, so a new spot never sits at 0', async () => {
    const s = night([report(at('23:40'), 'woman')], []);
    expect(spotOf(s).risk.total).toBe(0);
    const { state } = await dispatch(s, at('23:40'), straightLineTravel, 3);
    expect(spotOf(state).risk.total).toBe(46);
  });

  it('a spot with no free van stays open in the queue, keeps its held bed, and is not turned red', async () => {
    const { state, offers } = await dispatch(night([report(at('23:30'), 'man')], [van('A', 0, 0, { status: 'toSpot' })]), at('23:30'), straightLineTravel, WARM);
    expect(offers).toEqual([]);
    expect(spotOf(state)).toMatchObject({ status: 'open', alert: 'none' });
    expect(spotOf(state).groups[0]!.heldBeds).toBe(1);
  });
});

describe('dispatch: order and van choice', () => {
  it('the highest risk is offered first', async () => {
    const vans = [van('A', 0)];
    const s = night([report(at('23:30'), 'man'), report(at('23:31'), 'child', 1, { at: near(0, 800) })], vans);
    const { state, offers } = await dispatch(s, at('23:31'), straightLineTravel, WARM);
    expect(offers).toHaveLength(1);
    expect(offers[0]!.spotId).toBe(spotOf(state, 1).id); // the child (35) beats the man (12), though he's nearer
    expect(spotOf(state, 0).status).toBe('open');
  });

  it('equal risk → the oldest report first', async () => {
    const vans = [van('A', 0)];
    const s = night([report(at('23:30'), 'man', 1, { at: near(0, 800) }), report(at('23:30'), 'man', 1, { at: near(0, -800) })], vans);
    const { offers } = await dispatch(s, at('23:30'), straightLineTravel, WARM);
    expect(offers[0]!.spotId).toBe(spotOf(s, 0).id);
  });

  it('offers the nearest idle van by ETA; ties go to the lower van id', async () => {
    const vans = [van('C', 10), van('B', 20), van('D', 30)]; // distinct points: fixedTravel looks vans up by position
    const s = night([report(at('23:30'), 'man')], vans);
    const { offers } = await dispatch(s, at('23:30'), fixedTravel(vans, { B: 9, C: 4, D: 4 }), WARM);
    expect(offers[0]).toMatchObject({ vanId: 'C', etaMin: 4 });
  });

  it('never offers a blocked, offered or busy van', async () => {
    const vans = [van('A', 0, 0, { status: 'blocked' }), van('B', 0, 0, { status: 'offered' }), van('C', 0, 0, { status: 'toShelter' }), van('D', 2000)];
    const { offers } = await dispatch(night([report(at('23:30'), 'man')], vans), at('23:30'), straightLineTravel, WARM);
    expect(offers.map((o) => o.vanId)).toEqual(['D']);
  });

  it('one van gets at most one offer per pass', async () => {
    const vans = [van('A', 0)];
    const s = night([report(at('23:30'), 'man'), report(at('23:31'), 'man', 1, { at: near(0, 800) })], vans);
    const { state, offers } = await dispatch(s, at('23:31'), straightLineTravel, WARM);
    expect(offers).toHaveLength(1);
    expect(state.spots.filter((x) => x.status === 'open')).toHaveLength(1);
  });

  it('a van with enough free seats beats a nearer van without them', async () => {
    const vans = [van('NEAR', 0, 0, { onboard: 4 }), van('FAR', 2000)];
    const s = night([report(at('23:30'), 'family', 3)], vans);
    const { offers } = await dispatch(s, at('23:30'), straightLineTravel, WARM);
    expect(offers[0]).toMatchObject({ vanId: 'FAR', seats: 3, overflow: 0 });
  });

  it('if no van has enough seats, the nearest one goes; seats never exceed 6 and the overflow is reported', async () => {
    const big = shelter('NS120', 'men', 50, 0, 400);
    const vans = [van('NEAR', 100), van('FAR', 2000)];
    const s = night([report(at('23:30'), 'man', 8)], vans, [big]);
    const { offers } = await dispatch(s, at('23:30'), straightLineTravel, WARM);
    expect(offers[0]).toMatchObject({ vanId: 'NEAR', seats: 6, overflow: 2 });
  });

  it('a van with no reachable ETA (NaN) is skipped', async () => {
    const vans = [van('A', 10), van('B', 20)];
    const { offers } = await dispatch(night([report(at('23:30'), 'man')], vans), at('23:30'), fixedTravel(vans, { A: NaN, B: 7 }), WARM);
    expect(offers[0]!.vanId).toBe('B');
  });
});

describe('dispatch: stops and versions', () => {
  it('§16 spot: the van visits its held shelters nearest-first', async () => {
    const reports = [
      report(at('23:30'), 'woman'),
      report(at('23:41'), 'man', 1, { elderly: true, at: near(0, 90) }),
      report(at('23:50'), 'family', 3),
    ];
    const { offers } = await dispatch(night(reports, [van('A', -100)]), at('23:50'), straightLineTravel, 3);
    // from the spot: NS101 (200 m), then DEMO-W1 (50 m on), then NS113
    expect(offers[0]!.stops).toEqual(['NS101', 'DEMO-W1', 'NS113']);
    expect(offers[0]).toMatchObject({ seats: 5, overflow: 0 });
  });

  it('the spot version goes up for the holds and for the offer; the van version for the offer', async () => {
    const s = night([report(at('23:30'), 'man')], [van('A', 0)]);
    const v0 = spotOf(s).version;
    const { state } = await dispatch(s, at('23:30'), straightLineTravel, WARM);
    expect(spotOf(state).version).toBe(v0 + 2);
    expect(vanOf(state, 'A').version).toBe(1);
  });

  it('does not touch its input state', async () => {
    const s = night([report(at('23:30'), 'man')], [van('A', 0)]);
    await dispatch(s, at('23:30'), straightLineTravel, WARM);
    expect(spotOf(s).status).toBe('open');
    expect(vanOf(s, 'A').status).toBe('idle');
  });
});

describe('dispatch: bad input', () => {
  const s = () => night([report(at('23:30'), 'man')], [van('A', 0)]);

  it.each<[string, string, number, RegExp]>([
    ['NaN temperature', at('23:30'), NaN, /tempC NaN/],
    ['a bad time', 'not-a-date', 3, /now "not-a-date"/],
  ])('%s → clear error', async (_, now, tempC, message) => {
    await expect(dispatch(s(), now, straightLineTravel, tempC)).rejects.toThrow(message);
  });

  it('travel times with the wrong number of answers → clear error', async () => {
    const broken: TravelTimes = { minutes: async () => [] };
    await expect(dispatch(s(), at('23:30'), broken, WARM)).rejects.toThrow(/returned 0 answers for 1 vans/);
  });

  it.each<[string, Partial<Van>, RegExp]>([
    ['7 seats', { seats: 7 }, /seats 7/],
    ['more on board than seats', { onboard: 7 }, /onboard 7/],
    ['an unknown status', { status: 'parked' as VanStatus }, /status "parked"/],
    ['a NaN coordinate', { lat: NaN }, /lat NaN/],
  ])('rejects a van with %s on load', (_, change, message) => {
    expect(() => emptyState(NIGHT, [], [{ ...van('A', 0), ...change }])).toThrow(message);
  });

  it('rejects a van listed twice', () => {
    expect(() => emptyState(NIGHT, [], [van('A', 0), van('A', 10)])).toThrow(/van A is listed twice/);
  });
});

describe('baselineDispatch ("nearest van", §4 headline comparison)', () => {
  it('takes reports in arrival order, not by risk', async () => {
    const s = night([report(at('23:30'), 'man'), report(at('23:31'), 'child', 1, { at: near(0, 800) })], [van('A', 0)]);
    const { offers } = await baselineDispatch(s, at('23:31'), straightLineTravel);
    expect(offers.map((o) => o.spotId)).toEqual([spotOf(s, 0).id]);
  });

  it('goes to the nearest shelter without checking type or beds, and holds nothing', async () => {
    const s = night([report(at('23:30'), 'woman')], [van('A', 0)]);
    const { state, offers } = await baselineDispatch(s, at('23:30'), straightLineTravel);
    expect(offers[0]!.stops).toEqual(['NS900']); // the special shelter 50 m away: wrong type, unchecked
    expect(spotOf(state).groups[0]!.heldBeds).toBe(0);
    expect(state.shelters.every((x) => x.held === 0)).toBe(true);
  });

  it('sends the closest free van, ignoring seats', async () => {
    const vans = [van('NEAR', 0, 0, { onboard: 5 }), van('FAR', 2000)];
    const { offers } = await baselineDispatch(night([report(at('23:30'), 'family', 3)], vans), at('23:30'), straightLineTravel);
    expect(offers[0]).toMatchObject({ vanId: 'NEAR', seats: 1, overflow: 2 });
  });
});

describe('dispatch properties', () => {
  const arbReport = fc.record({
    category: fc.constantFrom<Category>('man', 'woman', 'child', 'family'),
    count: fc.integer({ min: 1, max: 4 }),
    elderly: fc.boolean(),
    injured: fc.boolean(),
    north: fc.integer({ min: -1500, max: 1500 }),
    east: fc.integer({ min: -1500, max: 1500 }),
    gapMin: fc.integer({ min: 0, max: 20 }),
  });
  const arbVan = fc.record({
    north: fc.integer({ min: -2000, max: 2000 }),
    onboard: fc.integer({ min: 0, max: 6 }),
    status: fc.constantFrom<VanStatus>('idle', 'idle', 'idle', 'blocked', 'toSpot'),
  });

  it('one offer per van, every rider has a held bed, no van when nobody has one, and risk order respected', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(arbReport, { minLength: 1, maxLength: 12 }),
        fc.array(arbVan, { minLength: 0, maxLength: 4 }),
        fc.integer({ min: -2, max: 14 }),
        async (reportSpecs, vanSpecs, tempC) => {
          let ms = Date.parse(at('22:00'));
          const reports = reportSpecs.map((x) => {
            ms += x.gapMin * 60_000;
            return report(new Date(ms).toISOString(), x.category, x.count, { elderly: x.elderly, injured: x.injured, at: near(x.north, x.east) });
          });
          const vans = vanSpecs.map((x, i) => van(`V${i}`, x.north, 0, { onboard: x.onboard, status: x.status }));
          const s = night(reports, vans);
          const now = new Date(ms).toISOString();
          const { state, offers } = await dispatch(s, now, straightLineTravel, tempC);

          const idle = vans.filter((v) => v.status === 'idle').length;
          expect(offers.length).toBeLessThanOrEqual(idle);
          expect(new Set(offers.map((o) => o.vanId)).size).toBe(offers.length);
          for (const o of offers) {
            const sp = state.spots.find((x) => x.id === o.spotId)!;
            expect(sp.status).toBe('offered');
            const withBeds = sp.groups.filter((g) => g.heldBeds === g.count).reduce((n, g) => n + g.count, 0);
            expect(withBeds).toBeGreaterThan(0);
            expect(o.seats + o.overflow).toBe(withBeds); // only people with a held bed ride
            expect(o.noBed).toBe(headCount(sp) - withBeds);
            expect(sp.alert === 'red_no_bed').toBe(o.noBed > 0);
            expect(o.seats).toBeLessThanOrEqual(6);
          }
          // A spot left waiting with all beds held means every idle van was used, on spots at least as risky.
          const waiting = state.spots.filter((x) => x.status === 'open' && x.alert !== 'red_no_bed' && headCount(x) > 0);
          if (waiting.length > 0) {
            expect(offers.length).toBe(idle);
            const minOffered = Math.min(...offers.map((o) => state.spots.find((x) => x.id === o.spotId)!.risk.total));
            for (const w of waiting) expect(w.risk.total).toBeLessThanOrEqual(minOffered);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
