import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Category, Report, Shelter, ShelterType, Van, VanStatus } from '../../shared/types';
import { dispatch } from '../src/dispatch';
import {
  acceptOffer,
  escalationTick,
  recheckTime,
  recordRefusal,
  REFUSED_STATUS_LINE,
  vanAvailable,
} from '../src/escalation';
import { addReport } from '../src/merge';
import { emptyState, type NightState } from '../src/state';
import { straightLineTravel } from '../src/travel';

// Fixtures shaped like the dispatch tests (CLAUDE.md §5 neighbourhood around Jama Masjid Gate 1).
const NIGHT = '2026-01-06';
const GATE_1 = { lat: 28.6507, lng: 77.2334 };
const near = (dNorthM: number, dEastM = 0) => ({
  lat: GATE_1.lat + dNorthM / 111_320,
  lng: GATE_1.lng + dEastM / (111_320 * Math.cos((GATE_1.lat * Math.PI) / 180)),
});
const at = (hhmm: string) => `2026-01-0${hhmm < '12:00' ? 7 : 6}T${hhmm}:00+05:30`;
const plus = (iso: string, min: number) => new Date(Date.parse(iso) + min * 60_000).toISOString();
const WARM = 15; // no cold points: a woman alone scores 25, an injured child 55 (high risk)

function shelter(id: string, type: ShelterType, capacity: number, lastNightOccupied: number, north: number): Shelter {
  return {
    id, name: `${id} (test)`, ...near(north), capacity, type, typeSource: 'name', lastNightOccupied,
    occupancyDate: '2026-01-05', held: 0, checkedIn: 0, coordSource: 'manual', version: 0,
  };
}
const SHELTERS = [shelter('NS101', 'men', 50, 40, 200), shelter('NS113', 'family', 50, 40, 300), shelter('DEMO-W1', 'women', 20, 10, 250)];

function van(id: string, north: number, status: VanStatus = 'idle'): Van {
  return { id, ...near(north), seats: 6, onboard: 0, status, version: 0 };
}

let seq = 0;
function report(t: string, category: Category, o: { injured?: boolean; north?: number } = {}): Report {
  seq += 1;
  return {
    id: `r${seq}`, night: NIGHT, t, ...near(o.north ?? 0), place: `Place ${seq}`, category, count: 1,
    flags: { elderly: false, injured: o.injured ?? false, intoxicated: false, noBlanket: false },
    statusToken: `tok${seq}`, synthetic: true,
  };
}

function night(reports: Report[], vans: Van[]): NightState {
  return reports.reduce((s, r) => addReport(s, r).state, emptyState(NIGHT, SHELTERS, vans));
}
const spot = (s: NightState, i = 0) => s.spots[i]!;
const vanOf = (s: NightState, id: string) => s.vans.find((v) => v.id === id)!;
const send = async (s: NightState, now: string) => (await dispatch(s, now, straightLineTravel, WARM)).state;

/** One woman alone (low risk) offered to van A at 23:00, with van B idle further away. */
async function offeredWoman(vans = [van('A', 100), van('B', 2000)]) {
  const s = await send(night([report(at('23:00'), 'woman')], vans), at('23:00'));
  expect(spot(s).status).toBe('offered');
  expect(spot(s).vanId).toBe('A');
  return s;
}

/** An injured child (risk 55, high) offered to van A at 23:00. */
async function offeredChild(vans = [van('A', 100), van('B', 2000)]) {
  const s = await send(night([report(at('23:00'), 'child', { injured: true })], vans), at('23:00'));
  expect(spot(s).risk.total).toBeGreaterThanOrEqual(50);
  expect(spot(s).vanId).toBe('A');
  return s;
}

describe('escalation ladder (§4.4, §9)', () => {
  it('amber and a louder alert at exactly 3 min, not at 2:59', async () => {
    const s = await offeredWoman();
    const early = escalationTick(s, plus(at('23:00'), 2 + 59 / 60));
    expect(early.events).toEqual([]);
    expect(early.state).toBe(s);

    const t = escalationTick(s, plus(at('23:00'), 3));
    expect(spot(t.state).alert).toBe('amber');
    expect(spot(t.state).status).toBe('offered');
    expect(spot(t.state).version).toBe(spot(s).version + 1);
    expect(t.events.map((e) => e.kind)).toEqual(['reminder']);
    expect(t.reassigned).toEqual([]);
  });

  it('reassigns at 10 min for risk below 50, not at 9:59', async () => {
    const s = escalationTick(await offeredWoman(), plus(at('23:00'), 3)).state;
    expect(escalationTick(s, plus(at('23:00'), 9 + 59 / 60)).reassigned).toEqual([]);
    const t = escalationTick(s, plus(at('23:00'), 10));
    expect(t.reassigned).toEqual([spot(s).id]);
    expect(t.events.map((e) => e.kind)).toEqual(['reassigned']);
  });

  it('reassigns at 5 min for risk 50 or more, not at 4:59', async () => {
    const s = await offeredChild();
    expect(escalationTick(s, plus(at('23:00'), 4 + 59 / 60)).reassigned).toEqual([]);
    expect(escalationTick(s, plus(at('23:00'), 5)).reassigned).toEqual([spot(s).id]);
  });

  it('after reassignment the case keeps its held bed and its queue place, and the silent van is blocked', async () => {
    const s = await offeredWoman();
    const t = escalationTick(s, plus(at('23:00'), 10)).state;
    const sp = spot(t);
    expect(sp).toMatchObject({ status: 'open', alert: 'none', reofferCount: 1 });
    expect(sp.vanId).toBeUndefined();
    expect(sp.offeredAt).toBeUndefined();
    expect(sp.groups).toEqual(spot(s).groups); // the bed stays with the person, not the van
    expect(sp.risk).toEqual(spot(s).risk);
    expect(sp.createdAt).toBe(spot(s).createdAt);
    expect(t.shelters).toEqual(s.shelters); // no bed released
    expect(vanOf(t, 'A')).toMatchObject({ status: 'blocked', version: vanOf(s, 'A').version + 1 });
    expect(vanOf(t, 'A').spotId).toBeUndefined();

    const next = await send(t, plus(at('23:00'), 10));
    expect(spot(next)).toMatchObject({ status: 'offered', vanId: 'B', alert: 'none' });
    expect(spot(next).groups).toEqual(spot(s).groups);
  });

  it('a reassigned high-risk case is offered before a lower-risk case that arrived in the meantime', async () => {
    const s = await offeredChild([van('A', 100)]);
    const withWoman = addReport(s, report(at('23:02'), 'woman', { north: 900 })).state;
    const t = escalationTick(withWoman, plus(at('23:00'), 5)).state;
    const freed = vanAvailable(t, 'A', plus(at('23:00'), 6)).state;
    const next = await send(freed, plus(at('23:00'), 6));
    expect(spot(next, 0)).toMatchObject({ status: 'offered', vanId: 'A' });
    expect(spot(next, 1).status).toBe('open');
  });

  it('a blocked van gets no new jobs until its crew taps "I\'m available"', async () => {
    const s = escalationTick(await offeredWoman([van('A', 100)]), plus(at('23:00'), 10)).state;
    const still = await send(s, plus(at('23:00'), 11));
    expect(spot(still).status).toBe('open');
    expect(vanOf(still, 'A').status).toBe('blocked');

    const avail = vanAvailable(still, 'A', plus(at('23:00'), 12));
    expect(vanOf(avail.state, 'A')).toMatchObject({ status: 'idle', version: vanOf(still, 'A').version + 1 });
    expect(avail.events.map((e) => e.kind)).toEqual(['van_available']);
    const next = await send(avail.state, plus(at('23:00'), 12));
    expect(spot(next)).toMatchObject({ status: 'offered', vanId: 'A', reofferCount: 1 });
  });

  it('"I\'m available" on a van that isn\'t blocked changes nothing', async () => {
    const s = await offeredWoman();
    expect(vanAvailable(s, 'B', at('23:01'))).toEqual({ state: s, events: [] });
    expect(vanAvailable(s, 'A', at('23:01'))).toEqual({ state: s, events: [] });
  });

  it('red when no van can come, cleared when a van is offered', async () => {
    const t = escalationTick(await offeredWoman([van('A', 100)]), plus(at('23:00'), 10));
    expect(spot(t.state).alert).toBe('red_no_van');
    expect(t.events.map((e) => e.kind)).toEqual(['reminder', 'reassigned', 'red_no_van']);
    expect(t.events[2]!.text).toMatch(/call the crew.*borrow a van.*112/);

    const again = escalationTick(t.state, plus(at('23:00'), 11));
    expect(again.events).toEqual([]); // turns red once

    const freed = vanAvailable(t.state, 'A', plus(at('23:00'), 12)).state;
    expect(spot(freed).alert).toBe('red_no_van'); // still red until a van is actually offered
    const next = await send(freed, plus(at('23:00'), 12));
    expect(spot(next)).toMatchObject({ status: 'offered', alert: 'none' });
  });

  it('not red while another van is free to take it', async () => {
    const t = escalationTick(await offeredWoman(), plus(at('23:00'), 10));
    expect(spot(t.state).alert).toBe('none');
  });

  it('a tick that jumps past both steps applies them in ladder order', async () => {
    const t = escalationTick(await offeredWoman(), plus(at('23:00'), 15));
    expect(t.events.map((e) => e.kind)).toEqual(['reminder', 'reassigned']);
  });

  it('ticking again at the same time changes nothing (no duplicate events)', async () => {
    const s = await offeredWoman([van('A', 100)]);
    for (const min of [3, 10]) {
      const once = escalationTick(s, plus(at('23:00'), min));
      const twice = escalationTick(once.state, plus(at('23:00'), min));
      expect(twice.events).toEqual([]);
      expect(twice.state).toBe(once.state);
    }
  });

  it('event ids are unique and deterministic; the caller names the service (R8 panel)', async () => {
    const s = await offeredWoman([van('A', 100)]);
    const a = escalationTick(s, plus(at('23:00'), 15), { service: 'Lambda: simulateNight' });
    const b = escalationTick(s, plus(at('23:00'), 15), { service: 'Lambda: simulateNight' });
    expect(a.events).toEqual(b.events);
    expect(new Set(a.events.map((e) => e.id)).size).toBe(a.events.length);
    expect(a.events.every((e) => e.service === 'Lambda: simulateNight' && e.night === NIGHT && e.synthetic)).toBe(true);
    expect(escalationTick(s, plus(at('23:00'), 3)).events[0]!.service).toBe('Night Round engine');
  });

  it('does not touch its input state', async () => {
    const s = await offeredWoman([van('A', 100)]);
    const before = JSON.stringify(s);
    escalationTick(s, plus(at('23:00'), 15));
    acceptOffer(s, spot(s).id, 'A', at('23:01'));
    expect(JSON.stringify(s)).toBe(before);
  });

  it('bad times → clear errors', async () => {
    const s = await offeredWoman();
    expect(() => escalationTick(s, 'not-a-date')).toThrow(/escalationTick: now "not-a-date" is not a valid time/);
    const corrupt: NightState = { ...s, spots: s.spots.map((x) => ({ ...x, offeredAt: 'garbage' })) };
    expect(() => escalationTick(corrupt, at('23:05'))).toThrow(/offeredAt of .* is not a valid time/);
    expect(() => acceptOffer(s, spot(s).id, 'A', 'nope')).toThrow(/acceptOffer: now/);
    expect(() => vanAvailable(s, 'Z', at('23:01'))).toThrow(/unknown van Z/);
  });
});

describe('acceptOffer: only one acceptance can win (§4.4)', () => {
  it('the offered van wins: assigned, "on the way", van heading to the spot', async () => {
    const s = escalationTick(await offeredWoman(), plus(at('23:00'), 3)).state;
    const r = acceptOffer(s, spot(s).id, 'A', at('23:04'));
    expect(r.result).toBe('ok');
    expect(spot(r.state)).toMatchObject({ status: 'assigned', alert: 'none', statusLine: 'Van A is on the way.', version: spot(s).version + 1 });
    expect(vanOf(r.state, 'A')).toMatchObject({ status: 'toSpot', spotId: spot(s).id });
    expect(r.events.map((e) => e.kind)).toEqual(['accepted']);
  });

  it('a second accept, or a van it was not offered to, gets ALREADY_TAKEN and changes nothing', async () => {
    const s = await offeredWoman();
    const won = acceptOffer(s, spot(s).id, 'A', at('23:01')).state;
    expect(acceptOffer(won, spot(s).id, 'A', at('23:01'))).toEqual({ state: won, result: 'ALREADY_TAKEN', events: [] });
    expect(acceptOffer(s, spot(s).id, 'B', at('23:01'))).toEqual({ state: s, result: 'ALREADY_TAKEN', events: [] });
    expect(acceptOffer(s, 'no-such-spot', 'A', at('23:01')).result).toBe('ALREADY_TAKEN');
  });

  it('a late tap from the silent van after reassignment gets ALREADY_TAKEN, and the van stays blocked', async () => {
    const t = escalationTick(await offeredWoman(), plus(at('23:00'), 10)).state;
    const reoffered = await send(t, plus(at('23:00'), 10));
    const late = acceptOffer(reoffered, spot(t).id, 'A', plus(at('23:00'), 11));
    expect(late.result).toBe('ALREADY_TAKEN');
    expect(vanOf(late.state, 'A').status).toBe('blocked');
    expect(acceptOffer(reoffered, spot(t).id, 'B', plus(at('23:00'), 11)).result).toBe('ok');
  });

  it('the operator can mark a phone accept', async () => {
    const s = await offeredWoman();
    const r = acceptOffer(s, spot(s).id, 'A', at('23:02'), true);
    expect(r.result).toBe('ok');
    expect(r.events[0]!.text).toMatch(/accepted by phone \(marked by the operator\)/);
  });

  it('an accepted case is never reminded or reassigned', async () => {
    const s = await offeredWoman();
    const won = acceptOffer(s, spot(s).id, 'A', at('23:01')).state;
    expect(escalationTick(won, plus(at('23:00'), 30)).events).toEqual([]);
  });
});

describe('refusals are respected (§4.5, §9)', () => {
  async function assigned(t = '23:00') {
    const s = await send(night([report(at(t), 'woman')], [van('A', 100)]), at(t));
    return acceptOffer(s, spot(s).id, 'A', at(t)).state;
  }

  it('re-check time: 02:00 for an evening or early-morning refusal, +60 min from 02:00 on', () => {
    expect(recheckTime(at('23:30'))).toBe(new Date(at('02:00')).toISOString());
    expect(recheckTime(at('00:45'))).toBe(new Date(at('02:00')).toISOString());
    expect(recheckTime(at('01:59'))).toBe(new Date(at('02:00')).toISOString());
    expect(recheckTime(at('02:00'))).toBe(plus(at('02:00'), 60));
    expect(recheckTime(at('03:10'))).toBe(plus(at('03:10'), 60));
    expect(() => recheckTime('bad')).toThrow(/recheckTime: now/);
  });

  it('first refusal: blanket, status line, beds released for others, van free; re-check at 02:00', async () => {
    const s = await assigned();
    const held = s.shelters.find((x) => x.id === spot(s).groups[0]!.holdShelterId)!;
    const r = recordRefusal(s, spot(s).id, at('23:20'));
    expect(r.final).toBe(false);
    expect(r.recheckAt).toBe(new Date(at('02:00')).toISOString());
    expect(spot(r.state)).toMatchObject({ status: 'declined', statusLine: REFUSED_STATUS_LINE, alert: 'none' });
    expect(spot(r.state).groups[0]).toMatchObject({ heldBeds: 0, holdShelterId: held.id });
    expect(r.state.shelters.find((x) => x.id === held.id)!.held).toBe(held.held - 1);
    expect(vanOf(r.state, 'A')).toMatchObject({ status: 'idle' });
    expect(r.events[0]!.text).toMatch(/Respected; blanket given\. Re-check at 02:00/);
  });

  it('nothing happens before the re-check; at 02:00 the case goes back to the queue and gets its bed again', async () => {
    const s = await assigned();
    const id = spot(s).id;
    const shelterId = spot(s).groups[0]!.holdShelterId;
    const refused = recordRefusal(s, id, at('23:20')).state;

    const before = escalationTick(refused, at('01:59'));
    expect(before.events).toEqual([]);
    expect(before.state).toBe(refused);

    const t = escalationTick(refused, at('02:00'));
    expect(t.rechecked).toEqual([id]);
    expect(t.events.map((e) => e.kind)).toEqual(['recheck']);
    expect(spot(t.state)).toMatchObject({ status: 'open', statusLine: 'Finding a van and a bed.' });
    expect(escalationTick(t.state, at('02:30')).events).toEqual([]); // re-checked once

    const next = await send(t.state, at('02:00'));
    expect(spot(next)).toMatchObject({ status: 'offered', vanId: 'A' });
    expect(spot(next).groups[0]).toMatchObject({ heldBeds: 1, holdShelterId: shelterId }); // same shelter first
  });

  it('second refusal is final for the night: no more re-checks', async () => {
    const s = await assigned();
    const first = recordRefusal(s, spot(s).id, at('23:20')).state;
    const reopened = escalationTick(first, at('02:00')).state;
    const reoffered = await send(reopened, at('02:00'));
    const back = acceptOffer(reoffered, spot(s).id, 'A', at('02:01')).state;
    const second = recordRefusal(back, spot(s).id, at('02:20'));
    expect(second.final).toBe(true);
    expect(second.recheckAt).toBeUndefined();
    expect(second.events[0]!.text).toMatch(/final for tonight/);
    expect(escalationTick(second.state, at('05:00')).events).toEqual([]);
    expect(spot(escalationTick(second.state, at('05:00')).state).status).toBe('declined');
  });

  it('a refusal after 02:00 is re-checked 60 min later', async () => {
    const s = await assigned('02:30');
    const r = recordRefusal(s, spot(s).id, at('02:40'));
    expect(escalationTick(r.state, plus(at('02:40'), 59)).rechecked).toEqual([]);
    expect(escalationTick(r.state, plus(at('02:40'), 60)).rechecked).toEqual([spot(s).id]);
  });

  it('a refusal is recorded only when the van is with them', async () => {
    const s = await offeredWoman();
    expect(() => recordRefusal(s, spot(s).id, at('23:05'))).toThrow(/is offered; a refusal is recorded when the van is with them/);
    expect(() => recordRefusal(s, 'nope', at('23:05'))).toThrow(/unknown spot nope/);
  });
});

describe('escalation properties', () => {
  const arbStep = fc.oneof(
    fc.record({ kind: fc.constant('tick' as const), min: fc.integer({ min: 0, max: 12 }) }),
    fc.record({ kind: fc.constant('accept' as const), spot: fc.nat(5), van: fc.nat(3) }),
    fc.record({ kind: fc.constant('available' as const), van: fc.nat(3) }),
    fc.record({ kind: fc.constant('report' as const), category: fc.constantFrom<Category>('man', 'woman', 'child', 'family'), north: fc.integer({ min: -1500, max: 1500 }), injured: fc.boolean() }),
    fc.record({ kind: fc.constant('refuse' as const), spot: fc.nat(5) }),
  );

  it('one van per case, beds never lost or double-held, no case dropped, across any sequence', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(arbStep, { minLength: 1, maxLength: 25 }), fc.integer({ min: 1, max: 3 }), async (steps, nVans) => {
        let ms = Date.parse(at('22:30'));
        const vans = Array.from({ length: nVans }, (_, i) => van(`V${i}`, i * 700));
        let s = emptyState(NIGHT, SHELTERS, vans);
        for (const step of steps) {
          const now = new Date(ms).toISOString();
          if (step.kind === 'tick') {
            ms += step.min * 60_000;
            const t = escalationTick(s, new Date(ms).toISOString());
            s = t.state;
            // Never drop a case: right after a tick, a reassigned case with no idle van is red.
            if (!s.vans.some((v) => v.status === 'idle')) {
              for (const sp of s.spots.filter((x) => x.status === 'open' && x.reofferCount > 0)) {
                expect(['red_no_van', 'red_no_bed']).toContain(sp.alert);
              }
            }
            if (t.reassigned.length || t.rechecked.length) s = await send(s, new Date(ms).toISOString());
          } else if (step.kind === 'accept') {
            const sp = s.spots[step.spot % Math.max(1, s.spots.length)];
            const v = s.vans[step.van % s.vans.length]!;
            if (sp) s = acceptOffer(s, sp.id, v.id, now).state;
          } else if (step.kind === 'available') {
            s = await send(vanAvailable(s, s.vans[step.van % s.vans.length]!.id, now).state, now);
          } else if (step.kind === 'report') {
            s = await send(addReport(s, report(now, step.category, { north: step.north, injured: step.injured })).state, now);
          } else {
            const sp = s.spots[step.spot % Math.max(1, s.spots.length)];
            if (sp && sp.status === 'assigned') s = await send(recordRefusal(s, sp.id, now).state, now);
          }

          // A van works on at most one case, and both sides agree on it.
          for (const v of s.vans) {
            if (v.status === 'offered' || v.status === 'toSpot') {
              const sp = s.spots.find((x) => x.id === v.spotId)!;
              expect(sp.vanId).toBe(v.id);
              expect(sp.status).toBe(v.status === 'offered' ? 'offered' : 'assigned');
            } else {
              expect(v.spotId).toBeUndefined();
            }
          }
          for (const sp of s.spots) {
            if (sp.status === 'offered' || sp.status === 'assigned') {
              expect(s.vans.filter((v) => v.spotId === sp.id).length).toBe(1);
            }
          }
          // Every held bed belongs to a group, and no shelter's count drifts or goes over its estimate.
          for (const sh of s.shelters) {
            const groupsHold = s.spots.flatMap((sp) => sp.groups).filter((g) => g.holdShelterId === sh.id).reduce((n, g) => n + g.heldBeds, 0);
            expect(sh.held).toBe(groupsHold);
            expect(sh.held).toBeLessThanOrEqual(Math.max(0, sh.capacity - sh.lastNightOccupied));
          }
        }
      }),
      { numRuns: 150 },
    );
  });
});
