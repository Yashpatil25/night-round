import type { Category, Report, Risk, Spot } from '../../shared/types';
import { ACTIVE_STATUSES, headCount } from './merge';
import type { NightState } from './state';

// Risk score from fixed rules only (CLAUDE.md §4 item 2). Shown on every case card and in the README.
//   who      highest in the spot: child 35 · elderly 30 · family 28 · woman alone 25 · man 12
//   cold     +3 per °C below 10°C (rounded to a whole point)
//   wait     +5 per full 30 min since the first report, up to +30
//   extra    +4 for each additional person
//   injured  +20 (also shows the "call 112" option)
//   high risk = 50 or more

export const WHO_SCORE: Record<Category, number> = { child: 35, family: 28, woman: 25, man: 12 };
export const ELDERLY_SCORE = 30;
export const COLD_BELOW_C = 10;
export const COLD_PER_DEGREE = 3;
export const WAIT_PER_30_MIN = 5;
export const WAIT_CAP = 30;
export const EXTRA_PER_PERSON = 4;
export const INJURED_SCORE = 20;
export const HIGH_RISK = 50;

/**
 * Risk for one spot at `now`, given the hourly temperature in °C.
 * `reports` may be all of the night's reports; only this spot's are used (the injured flag lives on reports).
 */
export function risk(spot: Spot, tempC: number, now: string, reports: readonly Report[]): Risk {
  const who = Math.max(
    0,
    ...spot.groups.map((g) => Math.max(WHO_SCORE[g.category], g.elderly ? ELDERLY_SCORE : 0)),
  );
  const cold = Math.round(Math.max(0, COLD_BELOW_C - tempC) * COLD_PER_DEGREE);
  const waitedMin = Math.max(0, (Date.parse(now) - Date.parse(spot.createdAt)) / 60_000);
  const wait = Math.min(WAIT_CAP, WAIT_PER_30_MIN * Math.floor(waitedMin / 30));
  const extra = EXTRA_PER_PERSON * Math.max(0, headCount(spot) - 1);
  const injured = reports.some((r) => r.spotId === spot.id && r.flags.injured) ? INJURED_SCORE : 0;
  return { total: who + cold + wait + extra + injured, who, cold, wait, extra, injured };
}

export const isHighRisk = (r: Risk): boolean => r.total >= HIGH_RISK;

/** Injured or not responding → show the "call 112" option. */
export const showCall112 = (r: Risk): boolean => r.injured > 0;

const sameRisk = (a: Risk, b: Risk) =>
  a.total === b.total && a.who === b.who && a.cold === b.cold && a.wait === b.wait && a.extra === b.extra && a.injured === b.injured;

/** Re-score every active spot. A spot's version goes up only if its score changed. */
export function rescore(state: NightState, tempC: number, now: string): NightState {
  let changed = false;
  const spots = state.spots.map((s) => {
    if (!ACTIVE_STATUSES.includes(s.status)) return s;
    const r = risk(s, tempC, now, state.reports);
    if (sameRisk(r, s.risk)) return s;
    changed = true;
    return { ...s, risk: r, version: s.version + 1 };
  });
  return changed ? { ...state, spots } : state;
}
