import type { Group, Report, Spot, SpotStatus } from '../../shared/types';
import { distanceM } from './geo';
import type { NightState } from './state';

// Grouping reports into spots (CLAUDE.md §4 item 1).
// A wrong merge is dangerous; a missed merge only wastes a seat. When in doubt, don't merge.

export const MERGE_RADIUS_M = 150;
export const MERGE_WINDOW_MIN = 30;
export const ACTIVE_STATUSES: readonly SpotStatus[] = ['open', 'offered', 'assigned'];
export const FIRST_STATUS_LINE = 'Reported. Finding a van and a bed.';

export type MergeResult = 'same' | 'different' | 'new';

const minutesBetween = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 60_000;

/** Spot ids carry the night key so they never collide across nights or replays: "2026-01-06:spot-1". */
export const spotId = (night: string, n: number) => `${night}:spot-${n}`;

/** Estimated head-count: the sum of the spot's distinct groups. */
export const headCount = (spot: Spot): number => spot.groups.reduce((n, g) => n + g.count, 0);

const groupFor = (r: Report): Group => ({
  category: r.category,
  count: r.count,
  elderly: r.flags.elderly,
  reportIds: [r.id],
  heldBeds: 0,
});

const sameGroup = (g: Group, r: Report) =>
  g.category === r.category && g.count === r.count && g.elderly === r.flags.elderly;

/** The nearest active spot within 150 m whose latest report is within 30 min; ties go to the older spot. */
function findSpot(spots: Spot[], r: Report): Spot | undefined {
  let best: { spot: Spot; d: number } | undefined;
  for (const spot of spots) {
    if (!ACTIVE_STATUSES.includes(spot.status)) continue;
    if (minutesBetween(spot.lastReportAt, r.t) > MERGE_WINDOW_MIN) continue;
    const d = distanceM(spot, r);
    if (d > MERGE_RADIUS_M) continue;
    if (!best || d < best.d) best = { spot, d }; // strict <: earlier (older) spot keeps a tie
  }
  return best?.spot;
}

export function addReport(
  state: NightState,
  report: Report,
): { state: NightState; spotId: string; merged: MergeResult } {
  const target = findSpot(state.spots, report);

  if (!target) {
    const spot: Spot = {
      id: spotId(state.night, state.spots.length + 1),
      lat: report.lat,
      lng: report.lng,
      place: report.place,
      groups: [groupFor(report)],
      risk: { total: 0, who: 0, cold: 0, wait: 0, extra: 0, injured: 0 },
      status: 'open',
      alert: 'none',
      reofferCount: 0,
      statusLine: FIRST_STATUS_LINE,
      createdAt: report.t,
      lastReportAt: report.t,
      version: 0,
      synthetic: report.synthetic,
    };
    return {
      state: { ...state, reports: [...state.reports, { ...report, spotId: spot.id }], spots: [...state.spots, spot] },
      spotId: spot.id,
      merged: 'new',
    };
  }

  const i = target.groups.findIndex((g) => sameGroup(g, report));
  const groups =
    i >= 0
      ? target.groups.map((g, j) => (j === i ? { ...g, reportIds: [...g.reportIds, report.id] } : g))
      : [...target.groups, groupFor(report)];
  const updated: Spot = {
    ...target,
    groups,
    lastReportAt: Date.parse(report.t) > Date.parse(target.lastReportAt) ? report.t : target.lastReportAt,
    version: target.version + 1,
  };
  return {
    state: {
      ...state,
      reports: [...state.reports, { ...report, spotId: target.id }],
      spots: state.spots.map((s) => (s.id === target.id ? updated : s)),
    },
    spotId: target.id,
    merged: i >= 0 ? 'same' : 'different',
  };
}

/**
 * "These are different people": split merged groups back into one group per report.
 * With groupIndex, only that group; otherwise every merged group in the spot.
 * The spot keeps its id and queue place. The first resulting group keeps any existing hold.
 */
export function splitGroup(state: NightState, spotId: string, groupIndex?: number): NightState {
  const spot = state.spots.find((s) => s.id === spotId);
  if (!spot) throw new Error(`splitGroup: unknown spot ${spotId}`);
  if (groupIndex !== undefined && !spot.groups[groupIndex]) {
    throw new Error(`splitGroup: spot ${spotId} has no group ${groupIndex}`);
  }
  const byId = new Map(state.reports.map((r) => [r.id, r]));

  const groups = spot.groups.flatMap((g, j) => {
    if (g.reportIds.length < 2 || (groupIndex !== undefined && j !== groupIndex)) return [g];
    return g.reportIds.map((id, k) => {
      const r = byId.get(id);
      if (!r) throw new Error(`splitGroup: unknown report ${id}`);
      const one = groupFor(r);
      return k === 0 ? { ...one, holdShelterId: g.holdShelterId, heldBeds: g.heldBeds } : one;
    });
  });

  if (groups.length === spot.groups.length) return state; // nothing to split
  const updated: Spot = { ...spot, groups, version: spot.version + 1 };
  return { ...state, spots: state.spots.map((s) => (s.id === spotId ? updated : s)) };
}
