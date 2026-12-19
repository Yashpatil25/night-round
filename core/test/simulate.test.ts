import { describe, expect, it } from 'vitest';
import shelterData from '../../data/shelters.json';
import weather from '../../data/weather/replay-nights.json';
import type { DeskEvent, Shelter, Spot, Van } from '../../shared/types';
import { generateNight, REFERENCE_NIGHT, type GeneratedNight } from '../src/generate';
import { BASELINE_NOTICE_MIN, simulate, type SimEdit, type SimResult, type Strategy } from '../src/simulate';

const SHELTERS = shelterData as Shelter[];
const TEMPS = weather.nights[REFERENCE_NIGHT];
const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);
// 20-seed tests take ~0.3–2 s here but several times that on a busy machine; vitest's 5 s default stays for the rest.
const HEAVY = { timeout: 60_000 };

const temps = (date: string) => (weather.nights as Record<string, Record<string, number>>)[date]!;
const run = (gen: GeneratedNight, strategy: Strategy, edits?: SimEdit[]) => simulate({ gen, shelters: SHELTERS, strategy, tempByHour: temps(gen.date), edits });
const ref = (seed = 1) => generateNight(seed, { date: REFERENCE_NIGHT });
const hhmm = (e: DeskEvent) => e.t.slice(11, 16);
const minutesBetween = (a: DeskEvent, b: DeskEvent) => (Date.parse(b.t) - Date.parse(a.t)) / 60_000;

/** Replays the delta frames: the full picture after each frame. */
function* playback(r: SimResult) {
  const spots = new Map<string, Spot>();
  const vans = new Map<string, Van>();
  const shelters = new Map<string, { held: number; checkedIn: number }>();
  for (const f of r.timeline.frames) {
    for (const s of f.spots) spots.set(s.id, s);
    for (const v of f.vans) vans.set(v.id, v);
    for (const s of f.shelters) shelters.set(s.id, s);
    yield { t: f.t, spots, vans, shelters };
  }
}

describe('simulate: determinism and shape', () => {
  it('same seed and input → identical output, both strategies', async () => {
    for (const strategy of ['nr', 'base'] as const) {
      expect(await run(ref(3), strategy)).toEqual(await run(ref(3), strategy));
    }
  });

  it('frames are deltas: the first has every van and shelter; every event is synthetic and from the Lambda', async () => {
    const r = await run(ref(), 'nr');
    expect(r.timeline.frameMode).toBe('delta');
    expect(r.timeline.frames[0]!.vans).toHaveLength(3);
    expect(r.timeline.frames[0]!.shelters).toHaveLength(SHELTERS.length);
    expect(r.timeline.events.every((e) => e.synthetic && e.service === 'Lambda: simulateNight' && e.night === r.timeline.night)).toBe(true);
    expect(r.timeline.events.at(-1)!.kind).toBe('end');
    for (const [a, b] of r.timeline.frames.slice(1).map((f, i) => [r.timeline.frames[i]!, f] as const)) expect(Date.parse(b.t)).toBeGreaterThan(Date.parse(a.t));
  });

  it('stays well under DynamoDB’s 400 KB item limit on all 20 reference nights', HEAVY, async () => {
    for (const seed of SEEDS) {
      for (const strategy of ['nr', 'base'] as const) {
        expect(JSON.stringify((await run(ref(seed), strategy)).timeline).length).toBeLessThan(350_000);
      }
    }
  });
});

describe('simulate: rules hold all night (§9), 20 seeds × both strategies', () => {
  it('beds never go negative or past the estimated free beds; vans never carry more than 6', HEAVY, async () => {
    for (const seed of SEEDS) {
      for (const strategy of ['nr', 'base'] as const) {
        const r = await run(ref(seed), strategy);
        for (const snap of playback(r)) {
          for (const sh of SHELTERS) {
            const x = snap.shelters.get(sh.id)!;
            expect(x.held).toBeGreaterThanOrEqual(0);
            expect(x.held + x.checkedIn).toBeLessThanOrEqual(Math.max(0, sh.capacity - sh.lastNightOccupied));
          }
          for (const v of snap.vans.values()) expect(v.onboard).toBeLessThanOrEqual(6);
        }
      }
    }
  });

  it('Night Round never drives anyone to a shelter that turns them away; the baseline does', HEAVY, async () => {
    let base = 0;
    for (const seed of SEEDS) {
      expect((await run(ref(seed), 'nr')).metrics.turnedAway).toBe(0);
      base += (await run(ref(seed), 'base')).metrics.turnedAway;
    }
    expect(base).toBeGreaterThan(0);
  });

  it('Night Round holds beds before any van moves: every offer comes after its spot’s beds_held', HEAVY, async () => {
    for (const seed of SEEDS) {
      const ev = (await run(ref(seed), 'nr')).timeline.events;
      for (const o of ev.filter((e) => e.kind === 'offered')) {
        const held = ev.findIndex((e) => e.kind === 'beds_held' && e.spotId === o.spotId);
        expect(held).toBeGreaterThanOrEqual(0);
        expect(held).toBeLessThan(ev.indexOf(o));
      }
    }
  });

  it('the metrics are whole people, consistent, and never NaN', HEAVY, async () => {
    for (const seed of SEEDS) {
      for (const strategy of ['nr', 'base'] as const) {
        const m = (await run(ref(seed), strategy)).metrics;
        for (const v of Object.values(m)) expect(Number.isFinite(v)).toBe(true);
        expect(m.highRiskInsideBy1am).toBeLessThanOrEqual(m.highRiskReportedBy1am);
        if (strategy === 'base') expect(m.underCountsFixed).toBe(0); // the baseline holds no beds to fix
      }
    }
  });
});

describe('simulate: the scripted reference night (§5, §12)', () => {
  it('Van B goes silent → amber at 3 min → reassigned (5 or 10 min) keeping the bed → blocked until "I\'m available"', async () => {
    const r = await run(ref(), 'nr');
    const ev = r.timeline.events;
    const silent = ev.find((e) => e.kind === 'van_silent')!;
    expect(hhmm(silent)).toBe('23:25');
    const offer = ev.find((e) => e.kind === 'offered' && e.vanId === 'van-B' && e.t >= silent.t)!;
    const amber = ev.find((e) => e.kind === 'amber' && e.spotId === offer.spotId)!;
    const moved = ev.find((e) => e.kind === 'reassigned' && e.spotId === offer.spotId)!;
    expect(minutesBetween(offer, amber)).toBe(3);
    expect([5, 10]).toContain(minutesBetween(offer, moved));
    expect(ev.some((e) => e.kind === 'accepted' && e.vanId === 'van-B' && e.t > moved.t && e.t < '2026-01-07T00:10')).toBe(false);
    expect(hhmm(ev.find((e) => e.kind === 'van_available')!)).toBe('00:10');

    // The held bed stays with the person through the reassignment.
    const holdsAt = (t: string) => {
      let last: Spot | undefined;
      for (const snap of playback(r)) if (snap.t <= t) last = snap.spots.get(offer.spotId!);
      return last!.groups.map((g) => [g.holdShelterId, g.heldBeds]);
    };
    expect(holdsAt(moved.t)).toEqual(holdsAt(offer.t));
    expect(r.metrics.escalations).toBe(1);
  });

  it('the baseline waits 30 min before anyone notices the silent van (labelled assumption)', async () => {
    const ev = (await run(ref(), 'base')).timeline.events;
    const moved = ev.find((e) => e.kind === 'reassigned')!;
    const offer = [...ev].reverse().find((e) => e.kind === 'offered' && e.spotId === moved.spotId && e.vanId === moved.vanId && e.t <= moved.t)!;
    expect(minutesBetween(offer, moved)).toBe(BASELINE_NOTICE_MIN);
    expect(ev.some((e) => e.kind === 'amber')).toBe(false);
  });

  it('the family reported as 3 turns out to be 2: the crew count releases a bed', async () => {
    const ev = (await run(ref(), 'nr')).timeline.events;
    expect(ev.some((e) => e.kind === 'crew_count' && /released/.test(e.text) && e.text.includes('Jama Masjid'))).toBe(true);
  });

  it('the person at Lahori Gate refuses: blanket now, re-check at 02:00', async () => {
    const ev = (await run(ref(), 'nr')).timeline.events;
    const refused = ev.find((e) => e.kind === 'refused' && e.text.includes('Lahori Gate'))!;
    expect(refused.text).toContain('re-check at 02:00');
    expect(ev.some((e) => e.kind === 'recheck' && hhmm(e) === '02:00' && e.text.includes('Lahori Gate'))).toBe(true);
  });
});

describe('simulate: edits from /replay', () => {
  it('silencing a van at 22:00 makes Night Round escalate', async () => {
    const gen = generateNight(2, { date: '2026-01-08' }); // no scripted silence on this night
    expect((await run(gen, 'nr')).metrics.escalations).toBe(0);
    const r = await run(gen, 'nr', [{ kind: 'silenceVan', vanId: 'van-A', t: '2026-01-08T22:00:00+05:30' }]);
    expect(r.metrics.escalations).toBeGreaterThan(0);
    expect(r.timeline.events.some((e) => e.kind === 'amber' && e.vanId === 'van-A')).toBe(true);
  });

  it('an added report becomes a spot like any other', async () => {
    const r = await run(ref(), 'nr', [{ kind: 'addReport', t: '2026-01-06T22:05:00+05:30', lat: 28.6507, lng: 77.2334, category: 'woman', count: 1 }]);
    expect(r.timeline.events.some((e) => e.kind === 'report_new' && e.t.startsWith('2026-01-06T22:05') && e.text.includes('Added on /replay'))).toBe(true);
  });

  it('rejects edits outside the night and unknown vans, with a clear error', async () => {
    await expect(run(ref(), 'nr', [{ kind: 'silenceVan', vanId: 'van-A', t: '2026-01-06T21:00:00+05:30' }])).rejects.toThrow(/outside 22:00–04:00/);
    await expect(run(ref(), 'nr', [{ kind: 'silenceVan', vanId: 'van-Z', t: '2026-01-06T23:00:00+05:30' }])).rejects.toThrow(/unknown van/);
  });
});

describe('simulate: bad input → clear errors, never NaN', () => {
  it('a missing hour of temperature', async () => {
    const { ['2026-01-07T01:00+05:30']: _gone, ...holed } = TEMPS;
    await expect(simulate({ gen: ref(), shelters: SHELTERS, strategy: 'nr', tempByHour: holed })).rejects.toThrow(/no temperature/);
  });
  it('a bad temperature value', async () => {
    await expect(simulate({ gen: ref(), shelters: SHELTERS, strategy: 'nr', tempByHour: { ...TEMPS, '2026-01-07T01:00+05:30': Number.NaN } })).rejects.toThrow(/bad temperature/);
  });
  it('an unknown strategy', async () => {
    await expect(simulate({ gen: ref(), shelters: SHELTERS, strategy: 'fast' as Strategy, tempByHour: TEMPS })).rejects.toThrow(/strategy/);
  });
});

describe('simulate: fixes from the frontend handover (19 Dec)', () => {
  const NIGHTS = ['2026-01-06', '2026-01-08', '2026-01-12'];
  const lastRows = (r: SimResult) => {
    const rows = new Map<string, Spot>();
    for (const f of r.timeline.frames) for (const s of f.spots) rows.set(s.id, s);
    return [...rows.values()];
  };

  it('never promises a re-check after 04:00, and never logs one: the shift is over (3 nights × 20 seeds × both)', HEAVY, async () => {
    let late = 0;
    for (const date of NIGHTS) for (const seed of SEEDS) for (const strategy of ['nr', 'base'] as const) {
      const r = await run(generateNight(seed, { date }), strategy);
      for (const e of r.timeline.events) {
        if (e.kind === 'refused') {
          expect(e.text, `${date} s${seed} ${strategy} ${hhmm(e)}`).not.toMatch(/re-check at 0[4-9]/);
          if (/no re-check tonight/.test(e.text)) { late += 1; expect(hhmm(e) >= '03:00').toBe(true); }
        }
        if (e.kind === 'recheck') expect(hhmm(e) <= '04:00' || hhmm(e) >= '22:00', `${date} s${seed} ${strategy}`).toBe(true);
      }
    }
    expect(late, 'the nights do have refusals after 03:00 (11 on 19 Dec)').toBeGreaterThan(0);
  });

  it('a declined spot shows the people who chose to stay, not "0 children"; no active case ever has an empty group', HEAVY, async () => {
    let declined = 0;
    for (const date of NIGHTS) for (const seed of SEEDS) for (const strategy of ['nr', 'base'] as const) {
      const r = await run(generateNight(seed, { date }), strategy);
      for (const f of r.timeline.frames) for (const s of f.spots) {
        if (['open', 'offered', 'assigned'].includes(s.status)) expect(s.groups.every((g) => g.count > 0), `${date} s${seed} ${strategy} ${s.id} ${s.status}`).toBe(true);
      }
      for (const s of lastRows(r).filter((x) => x.status === 'declined')) {
        declined += 1;
        expect(s.groups.reduce((n, g) => n + g.count, 0), `${date} s${seed} ${strategy} ${s.id}`).toBeGreaterThan(0);
      }
    }
    expect(declined).toBeGreaterThan(0);
  });

  it('a wrong merge is caught by the crew count: 6 Jan seed 10, two look-alike women 54 m apart, both get a bed', async () => {
    // Strangers with the same description, flags and place can't be told apart from anonymous reports, so they merge
    // (generate.test.ts measures how often). The crew confirms who is there on arrival: that is the safety net.
    const r = await run(ref(10), 'nr');
    expect(r.metrics.wrongMerges).toBe(1);
    const at = (kind: string) => r.timeline.events.filter((e) => e.kind === kind && /Paharganj side/.test(e.text));
    expect(at('report_same').length).toBeGreaterThan(0);
    expect(at('crew_count').map((e) => e.text)).toContainEqual(expect.stringMatching(/counts 2 .*, not 1: 1 extra booked/));
    expect(at('picked').map((e) => e.text)).toContainEqual(expect.stringMatching(/picks up 2 at New Delhi station/));
  });
});
