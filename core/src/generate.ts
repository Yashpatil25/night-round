import type { Category, Report, ReportFlags, Van } from '../../shared/types';
import type { NightState } from './state';

// Seeded generator of synthetic replay nights (CLAUDE.md §5 "Synthetic reports", §9).
// Same seed + config → the same night, byte for byte: no Math.random, no clock.
// Everything it makes is synthetic and labelled so. Locations are area-level only (no person's details).
// Rates below come from the team's prototype (§4 "Prototype") and §5; they are assumptions, not measurements.

/** The reference night (§9): its replays include the scripted moments by default. */
export const REFERENCE_NIGHT = '2026-01-06';
/** Random people (or families) per night, before the scripted ones. */
export const DEFAULT_PEOPLE = 30;
/** Reports arrive between 22:00 and 03:30 IST: minutes after 22:00. */
export const NIGHT_START = '22:00';
export const LAST_REPORT_MIN = 330;

/**
 * Hotspots in Central/Old Delhi, weighted towards the areas where CHD recorded deaths (§5).
 * Coordinates are approximate area centres picked by hand (from the prototype), not addresses.
 */
export const HOTSPOTS: readonly { id: string; place: string; lat: number; lng: number; weight: number }[] = [
  { id: 'jm', place: 'Jama Masjid, Gate 1', lat: 28.6507, lng: 77.2334, weight: 4 },
  { id: 'kg', place: 'Kashmere Gate ISBT', lat: 28.6672, lng: 77.2285, weight: 3 },
  { id: 'mb', place: 'Meena Bazaar', lat: 28.6522, lng: 77.2357, weight: 2 },
  { id: 'hm', place: 'Hanuman Mandir, Yamuna Bazar', lat: 28.6625, lng: 77.2385, weight: 2 },
  { id: 'lg', place: 'Lahori Gate', lat: 28.6573, lng: 77.219, weight: 2 },
  { id: 'gp', place: 'Gandhi Park, Chandni Chowk', lat: 28.6575, lng: 77.2295, weight: 2 },
  { id: 'nd', place: 'New Delhi station, Paharganj side', lat: 28.6427, lng: 77.2185, weight: 2 },
  { id: 'dg', place: 'Delhi Gate', lat: 28.64, lng: 77.2405, weight: 1 },
];

/** Relative arrival weight per half hour from 22:00 (last slot 03:00–03:30); peak 23:00–01:00 (§5). */
export const ARRIVAL_WEIGHTS: readonly number[] = [2, 3, 6, 6, 6, 6, 3, 2, 2, 1, 1];

/** How far a person is from their hotspot's centre, and a repeat report from the person. */
export const SPREAD_M = 300;
export const REPEAT_SPREAD_M = 60;

/** Three vans (§4 scope), starting where the prototype starts them. 6 seats each (§4.3). */
export const DEFAULT_VANS: readonly Van[] = [
  { id: 'van-A', lat: 28.6675, lng: 77.2283, seats: 6, onboard: 0, status: 'idle', version: 0 },
  { id: 'van-B', lat: 28.6395, lng: 77.241, seats: 6, onboard: 0, status: 'idle', version: 0 },
  { id: 'van-C', lat: 28.644, lng: 77.215, seats: 6, onboard: 0, status: 'idle', version: 0 },
];

export type NightConfig = {
  /** The evening the night starts, IST, e.g. "2026-01-06" (reports run into the next morning). */
  date: string;
  /** Random people (or families) before the scripted ones. Default 30. */
  people?: number;
  /** Include the scripted moments. Default: only on the reference night. */
  scripted?: boolean;
};

/**
 * What was really there: one entry per real person or family (the generator's ground truth).
 * The engine never sees this; simulate() uses it for wrong merges, crew counts and refusals.
 */
export type TrueGroup = {
  id: string;
  category: Category;
  elderly: boolean;
  /** The count the reports give. */
  reportedCount: number;
  /** The count the van crew finds. */
  actualCount: number;
  lat: number;
  lng: number;
  place: string;
  /** Their reports, earliest first. */
  reportIds: string[];
  /** Whether they say no to a shelter when the van arrives (one refusal; the re-check is simulate()'s call). */
  refuses: boolean;
  /** Set on the scripted moments, e.g. "jm-woman". */
  scripted?: string;
};

/** Things that happen to vans during the night (the scripted Van B silence). */
export type ScriptEvent = { t: string; kind: 'vanSilent' | 'vanAvailable'; vanId: string };

export type GeneratedNight = {
  /** Run key, same as NightState.night and the simulate Lambda's replayNight(): "replay-2026-01-06-s7". */
  night: string;
  date: string;
  seed: number;
  /** Every report, in time order. All synthetic. */
  reports: Report[];
  truth: TrueGroup[];
  vans: Van[];
  script: ScriptEvent[];
};

/** Run key for a replay. Must match amplify/functions/simulate/contract.ts replayNight(). */
export const replayNight = (date: string, seed: number) => `replay-${date}-s${seed}`;

/** The seed for a non-reference night: FNV-1a of the date, mixed with the seed. */
export function nightSeed(seed: number, date: string): number {
  let h = 0x811c9dc5;
  for (const c of date) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
  return (h ^ Math.imul(seed, 0x9e3779b1)) | 0;
}

/** mulberry32: a small, fast, seeded PRNG giving numbers in [0, 1). */
export function seededRandom(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let a = Math.imul(s ^ (s >>> 15), s | 1);
    a ^= a + Math.imul(a ^ (a >>> 7), a | 61);
    return ((a ^ (a >>> 14)) >>> 0) / 4294967296;
  };
}

const IST_OFFSET_MS = 5.5 * 60 * 60_000;

/** ISO time in IST for `min` minutes after 22:00 on the evening of `date`. */
export function nightTime(date: string, min: number): string {
  const ms = Date.parse(`${date}T${NIGHT_START}:00+05:30`) + Math.round(min) * 60_000;
  return `${new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 19)}+05:30`;
}

/** A point dNorth / dEast metres from base, rounded to 5 decimals (~1 m). */
export function offsetM(base: { lat: number; lng: number }, dNorthM: number, dEastM: number) {
  const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
  return {
    lat: r5(base.lat + dNorthM / 111_320),
    lng: r5(base.lng + dEastM / (111_320 * Math.cos((base.lat * Math.PI) / 180))),
  };
}

type Draft = {
  group: TrueGroup;
  /** Minutes after 22:00 of each report, first one first. */
  times: number[];
  points: { lat: number; lng: number }[];
  flags: ReportFlags;
};

/**
 * One synthetic night: reports (labelled synthetic), the truth behind them, the vans and the script.
 * Deterministic in (seed, config). Throws on a bad date, seed or people count.
 */
export function generateNight(seed: number, config: NightConfig): GeneratedNight {
  if (!Number.isInteger(seed)) throw new Error(`generateNight: seed ${seed} must be a whole number`);
  const { date } = config;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`))) {
    throw new Error(`generateNight: date ${JSON.stringify(date)} must look like "2026-01-06"`);
  }
  const peopleN = config.people ?? DEFAULT_PEOPLE;
  if (!Number.isInteger(peopleN) || peopleN < 0 || peopleN > 500) {
    throw new Error(`generateNight: people ${peopleN} must be a whole number from 0 to 500`);
  }
  const scripted = config.scripted ?? date === REFERENCE_NIGHT;

  const night = replayNight(date, seed);
  // Other nights mix their date into the seed, so each night has its own reports. The reference night keeps the
  // plain seed: its replays (and every pinned number measured on them) stay exactly as they were.
  const rand = seededRandom(date === REFERENCE_NIGHT ? seed : nightSeed(seed, date));
  const chance = (p: number) => rand() < p;
  const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1)); // inclusive

  const drafts: Draft[] = [];
  for (let i = 0; i < peopleN; i++) drafts.push(randomDraft(i + 1));
  if (scripted) drafts.push(...scriptedDrafts());

  // Number the reports in time order (ties: the order they were drafted), then hand out ids.
  const flat = drafts.flatMap((d, di) => d.times.map((m, k) => ({ d, di, k, m })));
  flat.sort((a, b) => a.m - b.m || a.di - b.di || a.k - b.k);
  const reports: Report[] = flat.map(({ d, k, m }, n) => {
    const id = `${night}:report-${n + 1}`;
    d.group.reportIds.push(id);
    const p = d.points[k]!;
    return {
      id,
      night,
      t: nightTime(date, m),
      lat: p.lat,
      lng: p.lng,
      place: d.group.place,
      category: d.group.category,
      count: d.group.reportedCount,
      flags: { ...d.flags },
      statusToken: `${night}:status-${n + 1}`,
      synthetic: true,
    };
  });

  const script: ScriptEvent[] = scripted
    ? [
        { t: nightTime(date, 85), kind: 'vanSilent', vanId: 'van-B' }, // 23:25
        { t: nightTime(date, 130), kind: 'vanAvailable', vanId: 'van-B' }, // 00:10
      ]
    : [];

  return {
    night,
    date,
    seed,
    reports,
    truth: drafts.map((d) => d.group),
    vans: DEFAULT_VANS.map((v) => ({ ...v })),
    script,
  };

  // ---- helpers (closures over rand) ----

  function pickHotspot() {
    const total = HOTSPOTS.reduce((n, h) => n + h.weight, 0);
    let r = rand() * total;
    for (const h of HOTSPOTS) if ((r -= h.weight) < 0) return h;
    return HOTSPOTS[HOTSPOTS.length - 1]!;
  }

  function arrivalMin(): number {
    const total = ARRIVAL_WEIGHTS.reduce((n, w) => n + w, 0);
    let r = rand() * total;
    let slot = ARRIVAL_WEIGHTS.length - 1;
    for (let i = 0; i < ARRIVAL_WEIGHTS.length; i++) {
      if ((r -= ARRIVAL_WEIGHTS[i]!) < 0) {
        slot = i;
        break;
      }
    }
    return slot * 30 + Math.floor(rand() * 30);
  }

  /** Uniform over a disc of radius r metres. */
  function near(base: { lat: number; lng: number }, r: number) {
    const angle = rand() * 2 * Math.PI;
    const d = r * Math.sqrt(rand());
    return offsetM(base, d * Math.cos(angle), d * Math.sin(angle));
  }

  function randomDraft(n: number): Draft {
    const h = pickHotspot();
    // §5 mix: man 40% · woman 18% · elderly 17% · family 15% · child 10%.
    const roll = rand();
    let category: Category;
    let elderly = false;
    if (roll < 0.4) category = 'man';
    else if (roll < 0.58) category = 'woman';
    else if (roll < 0.75) {
      elderly = true;
      category = chance(0.6) ? 'man' : 'woman';
    } else if (roll < 0.9) category = 'family';
    else category = 'child';

    const actualCount =
      category === 'family' ? int(2, 5) : category === 'man' && !elderly && chance(0.3) ? 2 : category === 'child' && chance(0.3) ? 2 : 1;
    // Prototype: 30% of families are reported as one more person than are really there.
    const reportedCount = category === 'family' && chance(0.3) ? actualCount + 1 : actualCount;
    const adult = category === 'man' || category === 'woman';
    const flags: ReportFlags = {
      elderly,
      injured: chance(0.05),
      intoxicated: adult && chance(0.1),
      noBlanket: chance(0.5),
    };
    // Prototype: men refuse 15% of the time, everyone else 5%.
    const refuses = chance(category === 'man' ? 0.15 : 0.05);

    const home = near(h, SPREAD_M);
    const first = arrivalMin();
    const times = [first];
    const points = [home];
    // §5: about 45% of people get 1–2 repeat reports, 5–25 min after the first, from passers-by nearby.
    const repeats = chance(0.45) ? (chance(0.4) ? 2 : 1) : 0;
    for (let k = 0; k < repeats; k++) {
      const m = first + int(5, 25);
      const p = near(home, REPEAT_SPREAD_M);
      if (m <= LAST_REPORT_MIN) {
        times.push(m);
        points.push(p);
      }
    }
    order(times, points);
    return {
      group: { id: `${night}:person-${n}`, category, elderly, reportedCount, actualCount, lat: home.lat, lng: home.lng, place: h.place, reportIds: [], refuses },
      times,
      points,
      flags,
    };
  }

  function scriptedDrafts(): Draft[] {
    const jm = HOTSPOTS.find((h) => h.id === 'jm')!;
    const kg = HOTSPOTS.find((h) => h.id === 'kg')!;
    const lg = HOTSPOTS.find((h) => h.id === 'lg')!;
    const flags = (o: Partial<ReportFlags> = {}): ReportFlags => ({ elderly: false, injured: false, intoxicated: false, noBlanket: true, ...o });
    const draft = (
      tag: string,
      place: string,
      category: Category,
      reportedCount: number,
      actualCount: number,
      at: { lat: number; lng: number }[],
      times: number[],
      o: { elderly?: boolean; refuses?: boolean } = {},
    ): Draft => ({
      group: {
        id: `${night}:scripted-${tag}`,
        category,
        elderly: o.elderly ?? false,
        reportedCount,
        actualCount,
        lat: at[0]!.lat,
        lng: at[0]!.lng,
        place,
        reportIds: [],
        refuses: o.refuses ?? false,
        scripted: tag,
      },
      times,
      points: at,
      flags: flags({ elderly: o.elderly ?? false }),
    });
    const jmGate = offsetM(jm, 0, 0);
    const kgGate = offsetM(kg, 0, 0);
    return [
      // §16 worked example at Jama Masjid Gate 1.
      draft('jm-woman', jm.place, 'woman', 1, 1, [jmGate, offsetM(jm, 40, 45)], [90, 98]), // 23:30, again 23:38 ~60 m away
      draft('jm-elderly-man', jm.place, 'man', 1, 1, [offsetM(jm, -60, -67)], [101], { elderly: true }), // 23:41, ~90 m away
      draft('jm-family', jm.place, 'family', 3, 2, [offsetM(jm, 10, -15)], [110]), // 23:50, reported 3, really 2
      // §9: a woman at 23:00 and another at 00:40 at Kashmere Gate, men reported in between → 2 women.
      draft('kg-woman-1', kg.place, 'woman', 1, 1, [kgGate], [60]), // 23:00
      draft('kg-man', kg.place, 'man', 1, 1, [offsetM(kg, 50, 30)], [85]), // 23:25
      draft('kg-men', kg.place, 'man', 2, 2, [offsetM(kg, -40, 50)], [110]), // 23:50
      draft('kg-elderly-man', kg.place, 'man', 1, 1, [offsetM(kg, 30, -60)], [135], { elderly: true }), // 00:15
      draft('kg-woman-2', kg.place, 'woman', 1, 1, [offsetM(kg, -20, 25)], [160]), // 00:40
      // Someone who chooses to stay (§4.5): blanket now, re-check later.
      draft('lg-refusal', lg.place, 'man', 1, 1, [offsetM(lg, 0, 0)], [140], { refuses: true }), // 00:20
    ];
  }
}

function order(times: number[], points: { lat: number; lng: number }[]) {
  const idx = times.map((_, i) => i).sort((a, b) => times[a]! - times[b]! || a - b);
  const t = idx.map((i) => times[i]!);
  const p = idx.map((i) => points[i]!);
  times.splice(0, times.length, ...t);
  points.splice(0, points.length, ...p);
}

/**
 * Checks the engine's grouping against the truth.
 * - wrongMerges: extra real people folded into a group that should have been separate
 *   (a group whose reports come from k real people adds k − 1). The dangerous kind.
 * - missedMerges: extra groups made for one real person (k groups for one person adds k − 1). Only wastes a seat.
 * Reports the truth doesn't know (e.g. added on /replay) are ignored.
 */
export function mergeAudit(state: NightState, truth: readonly TrueGroup[]): { wrongMerges: number; missedMerges: number } {
  const owner = new Map<string, string>();
  for (const g of truth) for (const r of g.reportIds) owner.set(r, g.id);
  let wrongMerges = 0;
  const groupsPerPerson = new Map<string, number>();
  for (const spot of state.spots) {
    for (const g of spot.groups) {
      const people = new Set(g.reportIds.map((r) => owner.get(r)).filter((x): x is string => x !== undefined));
      wrongMerges += Math.max(0, people.size - 1);
      for (const p of people) groupsPerPerson.set(p, (groupsPerPerson.get(p) ?? 0) + 1);
    }
  }
  let missedMerges = 0;
  for (const n of groupsPerPerson.values()) missedMerges += n - 1;
  return { wrongMerges, missedMerges };
}
