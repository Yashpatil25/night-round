import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Category, Report, Shelter, ShelterType } from '../../shared/types';
import { crewCount, estimatedFree, fits, holdBeds } from '../src/holds';
import { addReport } from '../src/merge';
import { emptyState, type NightState } from '../src/state';

// Test fixtures shaped like CLAUDE.md §5 entries. Coordinates and occupancies are made up for the tests;
// C delivers the real data/shelters.json.
const NIGHT = '2026-01-06';
const GATE_1 = { lat: 28.6507, lng: 77.2334 };
const near = (dNorthM: number, dEastM = 0) => ({
  lat: GATE_1.lat + dNorthM / 111_320,
  lng: GATE_1.lng + dEastM / (111_320 * Math.cos((GATE_1.lat * Math.PI) / 180)),
});
const at = (hhmm: string) => `2026-01-0${hhmm < '06:00' ? 7 : 6}T${hhmm}:00+05:30`;

function shelter(id: string, type: ShelterType, capacity: number, lastNightOccupied: number, north: number, east = 0): Shelter {
  return {
    id, name: `${id} (test)`, ...near(north, east), capacity, type, typeSource: 'name', lastNightOccupied,
    occupancyDate: '2026-01-05', held: 0, checkedIn: 0, coordSource: 'manual', version: 0,
  };
}

// The §16 neighbourhood: a men's (2 free), a women's demo (2 free), a family (3 free), a bigger men's
// further out (10 free) and a special shelter right next door (never used).
const MEN_NEAR = shelter('NS101', 'men', 50, 48, 200);
const WOMEN = shelter('DEMO-W1', 'women', 20, 18, 250);
const FAMILY = shelter('NS113', 'family', 50, 47, 300);
const MEN_FAR = shelter('NS099', 'men', 50, 40, 600);
const SPECIAL = shelter('NS900', 'special', 30, 0, 50);
const ALL = [MEN_NEAR, WOMEN, FAMILY, MEN_FAR, SPECIAL];

let seq = 0;
function report(t: string, category: Category, count = 1, o: { elderly?: boolean; at?: { lat: number; lng: number } } = {}): Report {
  seq += 1;
  const p = o.at ?? GATE_1;
  return {
    id: `r${seq}`, night: NIGHT, t, lat: p.lat, lng: p.lng, place: 'Jama Masjid Gate 1', category, count,
    flags: { elderly: o.elderly ?? false, injured: false, intoxicated: false, noBlanket: false },
    statusToken: `tok${seq}`, synthetic: true,
  };
}

function night(reports: Report[], shelters: Shelter[] = ALL): NightState {
  return reports.reduce((s, r) => addReport(s, r).state, emptyState(NIGHT, shelters));
}
const sh = (s: NightState, id: string) => s.shelters.find((x) => x.id === id)!;
const spot0 = (s: NightState) => s.spots[0]!;
const held = (s: NightState) => spot0(s).groups.map((g) => [g.category, g.holdShelterId, g.heldBeds]);

describe('estimatedFree and fits', () => {
  it('free = capacity − last night − held − checked in, never below 0', () => {
    expect(estimatedFree(FAMILY)).toBe(3);
    expect(estimatedFree({ ...FAMILY, held: 1, checkedIn: 1 })).toBe(1);
    expect(estimatedFree({ ...FAMILY, lastNightOccupied: 55 })).toBe(0); // overcrowded last night
  });

  it.each<[Category, ShelterType[]]>([
    ['woman', ['women', 'family']],
    ['child', ['women', 'family']],
    ['family', ['family']],
    ['man', ['men']],
  ])('%s fits only %j, and never special', (category, ok) => {
    for (const type of ['men', 'women', 'family', 'special'] as ShelterType[]) {
      expect(fits(category, shelter('X', type, 10, 0, 0))).toBe(ok.includes(type));
    }
  });
});

describe('holdBeds: fit (§9)', () => {
  it.each<[string, Category, boolean, string]>([
    ['a woman never goes to a men’s shelter', 'woman', false, 'DEMO-W1'],
    ['a child goes to a women’s or family shelter', 'child', false, 'DEMO-W1'],
    ['a family goes to a family shelter only', 'family', false, 'NS113'],
    ['a man goes to a men’s shelter only', 'man', false, 'NS101'],
    ['an elderly man still goes to a men’s shelter', 'man', true, 'NS101'],
  ])('%s', (_, category, elderly, expected) => {
    const s = night([report(at('23:30'), category, 1, { elderly })]);
    const out = holdBeds(s, spot0(s).id);
    expect(out.result).toBe('ok');
    expect(spot0(out.state).groups[0]!.holdShelterId).toBe(expected);
  });

  it('never uses a special shelter, even the nearest with plenty of room', () => {
    for (const category of ['man', 'woman', 'child', 'family'] as Category[]) {
      const s = night([report(at('23:30'), category)]);
      expect(spot0(holdBeds(s, spot0(s).id).state).groups[0]!.holdShelterId).not.toBe('NS900');
    }
  });
});

describe('holdBeds: behaviour', () => {
  it('the nearest fitting shelter wins; a full one is skipped', () => {
    const s = night([report(at('23:30'), 'man')], [{ ...MEN_NEAR, lastNightOccupied: 50 }, MEN_FAR]);
    expect(spot0(holdBeds(s, spot0(s).id).state).groups[0]!.holdShelterId).toBe('NS099');
  });

  it('ties go to the lower NS code', () => {
    const a = shelter('NS120', 'men', 10, 0, 100);
    const b = shelter('NS110', 'men', 10, 0, -100);
    const s = night([report(at('23:30'), 'man')], [a, b]);
    expect(spot0(holdBeds(s, spot0(s).id).state).groups[0]!.holdShelterId).toBe('NS110');
  });

  it('a family is never split across shelters', () => {
    const twoBeds = shelter('NS113', 'family', 50, 48, 100); // 2 free, nearest
    const threeBeds = shelter('NS114', 'family', 50, 47, 900); // 3 free, further
    const s = night([report(at('23:30'), 'family', 3)], [twoBeds, threeBeds]);
    const out = holdBeds(s, spot0(s).id);
    expect(held(out.state)).toEqual([['family', 'NS114', 3]]);
    expect(sh(out.state, 'NS113').held).toBe(0);
  });

  it('no fitting bed → red_no_bed and no_bed; the groups that did get a bed keep it', () => {
    const s = night([report(at('23:30'), 'man'), report(at('23:31'), 'family', 4)]);
    const out = holdBeds(s, spot0(s).id);
    expect(out.result).toBe('no_bed');
    expect(spot0(out.state).alert).toBe('red_no_bed');
    expect(held(out.state)).toEqual([
      ['man', 'NS101', 1],
      ['family', undefined, 0],
    ]);
  });

  it('calling again does not double-hold, and returns the same state', () => {
    const s = night([report(at('23:30'), 'man')]);
    const once = holdBeds(s, spot0(s).id).state;
    const twice = holdBeds(once, spot0(once).id);
    expect(twice.state).toBe(once);
    expect(sh(twice.state, 'NS101').held).toBe(1);
  });

  it('a new group after a merge gets its own bed; the old hold is untouched', () => {
    const s1 = holdBeds(night([report(at('23:30'), 'man')]), `${NIGHT}:spot-1`).state;
    const s2 = addReport(s1, report(at('23:35'), 'woman')).state;
    const out = holdBeds(s2, spot0(s2).id);
    expect(held(out.state)).toEqual([
      ['man', 'NS101', 1],
      ['woman', 'DEMO-W1', 1],
    ]);
    expect(sh(out.state, 'NS101').held).toBe(1);
  });

  it('the no-bed alert clears once beds free up', () => {
    const s = night([report(at('23:30'), 'family', 3)], [shelter('NS113', 'family', 50, 50, 300)]);
    const first = holdBeds(s, spot0(s).id).state;
    expect(spot0(first).alert).toBe('red_no_bed');
    const freed: NightState = { ...first, shelters: first.shelters.map((x) => ({ ...x, lastNightOccupied: 40 })) };
    const second = holdBeds(freed, spot0(freed).id);
    expect(second.result).toBe('ok');
    expect(spot0(second.state).alert).toBe('none');
  });

  it("bumps the version of each shelter whose beds change, and of the spot (PR #8 review)", () => {
    const s = night([report(at('23:30'), 'man')]);
    const out = holdBeds(s, spot0(s).id).state;
    expect(sh(out, 'NS101').version).toBe(1);
    expect(sh(out, 'NS099').version).toBe(0);
    expect(spot0(out).version).toBe(spot0(s).version + 1);
  });

  it('bumps the spot version when only the alert changes', () => {
    const s = night([report(at('23:30'), 'family', 9)]);
    const out = holdBeds(s, spot0(s).id).state; // no bed anywhere → red_no_bed, no holds
    expect(spot0(out).alert).toBe('red_no_bed');
    expect(spot0(out).version).toBe(spot0(s).version + 1);
    expect(out.shelters.every((x) => x.version === 0)).toBe(true);
  });

  it('leaves every version alone when nothing changes', () => {
    const once = holdBeds(night([report(at('23:30'), 'man')]), `${NIGHT}:spot-1`).state;
    const twice = holdBeds(once, spot0(once).id).state;
    expect(twice).toBe(once);
    expect(spot0(twice).version).toBe(spot0(once).version);
  });

  it("a stale copy of the spot is detectable: its version is behind after a hold (recordOutcome's lock)", () => {
    const s = night([report(at('23:30'), 'man')]);
    const stale = spot0(s);
    const fresh = spot0(holdBeds(s, stale.id).state);
    expect(fresh.version).not.toBe(stale.version);
  });

  it('rejects an unknown spot', () => {
    expect(() => holdBeds(night([]), 'nope')).toThrow(/holdBeds: unknown spot nope/);
  });
});

describe('§16 worked example', () => {
  const reports = () => [
    report(at('23:30'), 'woman'),
    report(at('23:38'), 'woman', 1, { at: near(60) }),
    report(at('23:41'), 'man', 1, { elderly: true, at: near(0, 90) }),
    report(at('23:50'), 'family', 3),
  ];

  it('11:50: beds held in a women’s, a men’s and a family shelter (5 beds)', () => {
    const s = night(reports());
    const out = holdBeds(s, spot0(s).id);
    expect(out.result).toBe('ok');
    expect(held(out.state)).toEqual([
      ['woman', 'DEMO-W1', 1],
      ['man', 'NS101', 1],
      ['family', 'NS113', 3],
    ]);
    expect(out.state.shelters.reduce((n, x) => n + x.held, 0)).toBe(5);
  });

  it('12:05: the crew finds the woman, the man and a family of 2 → 4 picked up, 1 family bed released', () => {
    const s = night(reports());
    const heldState = holdBeds(s, spot0(s).id).state;
    const out = crewCount(heldState, spot0(heldState).id, [1, 1, 2]);
    expect(out).toMatchObject({ released: 1, extraBooked: 0, alerted: false });
    expect(held(out.state)).toEqual([
      ['woman', 'DEMO-W1', 1],
      ['man', 'NS101', 1],
      ['family', 'NS113', 2],
    ]);
    expect(sh(out.state, 'NS113').held).toBe(2);
    expect(spot0(out.state).groups.reduce((n, g) => n + g.count, 0)).toBe(4);
    expect(spot0(out.state).version).toBe(spot0(heldState).version + 1);
  });
});

describe('crewCount', () => {
  const heldFor = (reports: Report[], shelters: Shelter[] = ALL) => {
    const s = night(reports, shelters);
    return holdBeds(s, spot0(s).id).state;
  };

  it('nobody there → the whole hold is released', () => {
    const s = heldFor([report(at('23:30'), 'family', 3)]);
    const out = crewCount(s, spot0(s).id, [0]);
    expect(out.released).toBe(3);
    expect(held(out.state)).toEqual([['family', undefined, 0]]);
    expect(sh(out.state, 'NS113').held).toBe(0);
  });

  it('more people, room in the same shelter → extra beds booked there', () => {
    const s = heldFor([report(at('23:30'), 'man')]);
    const out = crewCount(s, spot0(s).id, [2]);
    expect(out).toMatchObject({ released: 0, extraBooked: 1, alerted: false });
    expect(held(out.state)).toEqual([['man', 'NS101', 2]]);
  });

  it('more people, no room there → the whole group moves to the nearest shelter with room', () => {
    const s = heldFor([report(at('23:30'), 'man')]);
    const out = crewCount(s, spot0(s).id, [4]); // NS101 has 2 free in total
    expect(out).toMatchObject({ extraBooked: 3, alerted: false });
    expect(held(out.state)).toEqual([['man', 'NS099', 4]]);
    expect(sh(out.state, 'NS101').held).toBe(0);
    expect(sh(out.state, 'NS099').held).toBe(4);
  });

  it('more people, no room anywhere → operator alerted, the existing hold kept', () => {
    const s = heldFor([report(at('23:30'), 'family', 2)]);
    const out = crewCount(s, spot0(s).id, [6]);
    expect(out.alerted).toBe(true);
    expect(out.extraBooked).toBe(0);
    expect(held(out.state)).toEqual([['family', 'NS113', 2]]);
    expect(spot0(out.state).groups[0]!.count).toBe(6);
    expect(spot0(out.state).alert).toBe('red_no_bed');
  });

  it.each<[string, unknown, RegExp]>([
    ['the wrong number of counts', [1, 1], /expected 1 counts/],
    ['a negative count', [-1], /count -1/],
    ['a fraction', [1.5], /count 1.5/],
    ['NaN', [NaN], /count NaN/],
    ['not a list', 2, /expected 1 counts/],
  ])('rejects %s', (_, actual, message) => {
    const s = heldFor([report(at('23:30'), 'man')]);
    expect(() => crewCount(s, spot0(s).id, actual as number[])).toThrow(message);
  });

  it('rejects an unknown spot', () => {
    expect(() => crewCount(night([]), 'nope', [])).toThrow(/crewCount: unknown spot nope/);
  });
});

describe('shelter validation', () => {
  it.each<[string, Partial<Shelter>, RegExp]>([
    ['NaN capacity', { capacity: NaN }, /capacity NaN/],
    ['negative held', { held: -1 }, /held -1/],
    ['a fractional occupancy', { lastNightOccupied: 2.5 }, /lastNightOccupied 2.5/],
    ['a bad coordinate', { lat: NaN }, /lat NaN/],
    ['an unknown type', { type: 'mixed' as ShelterType }, /type "mixed"/],
  ])('rejects %s on load', (_, change, message) => {
    expect(() => emptyState(NIGHT, [{ ...MEN_NEAR, ...change }])).toThrow(message);
  });

  it('rejects a shelter listed twice', () => {
    expect(() => emptyState(NIGHT, [MEN_NEAR, MEN_NEAR])).toThrow(/listed twice/);
  });
});

describe('holds properties', () => {
  const arbShelter = fc.record({
    type: fc.constantFrom<ShelterType>('men', 'women', 'family', 'special'),
    capacity: fc.integer({ min: 0, max: 8 }),
    occupied: fc.integer({ min: 0, max: 10 }),
    north: fc.integer({ min: -800, max: 800 }),
    east: fc.integer({ min: -800, max: 800 }),
  });
  const arbReport = fc.record({
    category: fc.constantFrom<Category>('man', 'woman', 'child', 'family'),
    count: fc.integer({ min: 1, max: 4 }),
    north: fc.integer({ min: -400, max: 400 }),
    gapMin: fc.integer({ min: 0, max: 15 }),
  });

  it('holds never go negative or over capacity, held = sum of group holds, and every hold fits', () => {
    fc.assert(
      fc.property(
        fc.array(arbShelter, { minLength: 1, maxLength: 6 }),
        fc.array(arbReport, { minLength: 1, maxLength: 12 }),
        fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 40, maxLength: 40 }),
        (shelterSpecs, reportSpecs, crew) => {
          const shelters = shelterSpecs.map((x, i) =>
            shelter(`NS${String(i).padStart(3, '0')}`, x.type, x.capacity, x.occupied, x.north, x.east),
          );
          let ms = Date.parse(at('22:00'));
          const reports = reportSpecs.map((x) => {
            ms += x.gapMin * 60_000;
            return report(new Date(ms).toISOString(), x.category, x.count, { at: near(x.north) });
          });
          let s = night(reports, shelters);
          for (const spot of s.spots) s = holdBeds(s, spot.id).state;
          check(s);
          let k = 0;
          for (const spot of s.spots) {
            const counts = spot.groups.map(() => crew[k++ % crew.length]!);
            s = crewCount(s, spot.id, counts).state;
            check(s);
          }
        },
      ),
    );

    function check(s: NightState) {
      for (const shel of s.shelters) {
        expect(shel.held).toBeGreaterThanOrEqual(0);
        expect(shel.held + shel.checkedIn).toBeLessThanOrEqual(Math.max(0, shel.capacity - shel.lastNightOccupied));
        const sum = s.spots.flatMap((sp) => sp.groups).filter((g) => g.holdShelterId === shel.id).reduce((n, g) => n + g.heldBeds, 0);
        expect(shel.held).toBe(sum);
      }
      for (const sp of s.spots) {
        for (const g of sp.groups) {
          expect(g.heldBeds).toBeLessThanOrEqual(g.count);
          expect(g.heldBeds > 0).toBe(g.holdShelterId !== undefined);
          if (g.holdShelterId) expect(fits(g.category, s.shelters.find((x) => x.id === g.holdShelterId)!)).toBe(true);
        }
        expect(sp.alert === 'red_no_bed').toBe(sp.groups.some((g) => g.heldBeds < g.count));
      }
    }
  });
});

describe('night (shared types v2.3, #4)', () => {
  it('spots made from the fixtures carry the night, and their ids are night-scoped', () => {
    const s = holdBeds(night([report(at('23:30'), 'man')]), `${NIGHT}:spot-1`).state;
    expect(s.spots[0]).toMatchObject({ id: `${NIGHT}:spot-1`, night: NIGHT });
  });
});
