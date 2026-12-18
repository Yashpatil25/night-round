import type { Group, Report, Spot, SpotStatus } from '../../shared/types';
import { distanceM } from './geo';
import type { NightState } from './state';

// Grouping reports into spots (CLAUDE.md §4 item 1).
// A wrong merge is dangerous; a missed merge only wastes a seat. When in doubt, don't merge.

export const MERGE_RADIUS_M = 150;
export const MERGE_WINDOW_MIN = 30;
/** A report counts as an existing group only within this distance of one of that group's own reports. */
export const GROUP_RADIUS_M = 75;
export const ACTIVE_STATUSES: readonly SpotStatus[] = ['open', 'offered', 'assigned'];
export const FIRST_STATUS_LINE = 'Reported. Finding a van and a bed.';

export type MergeResult = 'same' | 'different' | 'new';

const CATEGORIES = new Set(['man', 'woman', 'child', 'family']);

/** Minutes between two ISO times. NaN if either is invalid, so callers must test "within", never "beyond". */
const minutesBetween = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 60_000;
const withinWindow = (a: string, b: string) => minutesBetween(a, b) <= MERGE_WINDOW_MIN; // false for NaN

/** Rejects a report /core can't place safely, with a clear error. */
export function validateReport(r: Report): void {
  const bad = (why: string): never => {
    throw new Error(`addReport: invalid report ${JSON.stringify(r?.id)}: ${why}`);
  };
  if (typeof r?.id !== 'string' || r.id === '') bad('id must be a non-empty string');
  if (typeof r.night !== 'string' || r.night === '') bad('night must be a non-empty string (e.g. "2026-01-06")');
  if (typeof r.t !== 'string' || !Number.isFinite(Date.parse(r.t))) bad(`t ${JSON.stringify(r.t)} is not a valid time`);
  if (!Number.isFinite(r.lat) || r.lat < -90 || r.lat > 90) bad(`lat ${r.lat} is not a valid latitude`);
  if (!Number.isFinite(r.lng) || r.lng < -180 || r.lng > 180) bad(`lng ${r.lng} is not a valid longitude`);
  if (!CATEGORIES.has(r.category)) bad(`category ${JSON.stringify(r.category)} is not man/woman/child/family`);
  if (!Number.isInteger(r.count) || r.count < 1) bad(`count ${r.count} must be a whole number of at least 1`);
  for (const f of ['elderly', 'injured', 'intoxicated', 'noBlanket'] as const) {
    if (typeof r.flags?.[f] !== 'boolean') bad(`flags.${f} must be true or false`);
  }
}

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

/**
 * A report counts as an existing group only if category, count and elderly all match, that group's own latest
 * report is within 30 min (the spot can stay alive on other people's reports; an old group can't), the report is
 * within GROUP_RADIUS_M of one of the group's reports, and its injured / intoxicated / no-blanket flags match.
 * Two reports that disagree are treated as two people: a missed merge only wastes a seat.
 */
const sameGroup = (g: Group, r: Report, timeOf: Map<string, string>, byId: Map<string, Report>) =>
  g.category === r.category &&
  g.count === r.count &&
  g.elderly === r.flags.elderly &&
  withinWindow(latestOf(g, timeOf), r.t) &&
  nearGroup(g, r, byId) &&
  sameFlags(g, r, byId);

const MATCH_FLAGS = ['injured', 'intoxicated', 'noBlanket'] as const;

/** Flags must agree with the group's first report. */
function sameFlags(g: Group, r: Report, byId: Map<string, Report>): boolean {
  const first = byId.get(g.reportIds[0]!);
  return first !== undefined && MATCH_FLAGS.every((k) => first.flags[k] === r.flags[k]);
}

/**
 * The report must be within GROUP_RADIUS_M of one of the group's own reports. A repeat report about the same
 * person comes from where that person is; a look-alike stranger elsewhere in the same 150 m spot does not.
 * (NaN distances fail the check, so a bad coordinate never merges.)
 */
function nearGroup(g: Group, r: Report, byId: Map<string, Report>): boolean {
  return g.reportIds.some((id) => {
    const p = byId.get(id);
    return p !== undefined && distanceM(p, r) <= GROUP_RADIUS_M;
  });
}

/** The group's latest report time ('' → NaN → never within the window, if no time is known). */
function latestOf(g: Group, timeOf: Map<string, string>): string {
  let latest = '';
  for (const id of g.reportIds) {
    const t = timeOf.get(id);
    if (t !== undefined && (latest === '' || Date.parse(t) > Date.parse(latest))) latest = t;
  }
  return latest;
}

/** The nearest active spot within 150 m whose latest report is within 30 min; ties go to the older spot. */
function findSpot(spots: Spot[], r: Report): Spot | undefined {
  let best: { spot: Spot; d: number } | undefined;
  for (const spot of spots) {
    if (!ACTIVE_STATUSES.includes(spot.status)) continue;
    // "Skip unless within": NaN (a bad time or coordinate) fails these checks, so it never merges.
    if (!withinWindow(spot.lastReportAt, r.t)) continue;
    const d = distanceM(spot, r);
    if (!(d <= MERGE_RADIUS_M)) continue;
    if (!best || d < best.d) best = { spot, d }; // strict <: earlier (older) spot keeps a tie
  }
  return best?.spot;
}

export function addReport(
  state: NightState,
  report: Report,
): { state: NightState; spotId: string; merged: MergeResult } {
  validateReport(report);
  if (report.night !== state.night) {
    throw new Error(`addReport: report ${JSON.stringify(report.id)} is for night ${JSON.stringify(report.night)}, not ${JSON.stringify(state.night)}`);
  }
  const target = findSpot(state.spots, report);

  if (!target) {
    const spot: Spot = {
      // Ids count spots, so spots must never be removed from state.spots (finished ones only change status).
      id: spotId(state.night, state.spots.length + 1),
      night: state.night,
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

  const timeOf = new Map(state.reports.map((r) => [r.id, r.t]));
  const byId = new Map(state.reports.map((r) => [r.id, r]));
  const i = target.groups.findIndex((g) => sameGroup(g, report, timeOf, byId));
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
