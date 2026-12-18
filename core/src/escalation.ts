import type { DeskEvent, Spot, Van } from '../../shared/types';
import { releaseHolds } from './holds';
import { HIGH_RISK } from './risk';
import type { NightState, Refusal } from './state';

// The escalation ladder and refusal re-checks (CLAUDE.md §4 items 4 and 5). Never drop a case.
//
//   0 min                     the job is offered to a van (dispatch)
//   3 min                     a second, louder alert; the case turns amber: "not accepted yet"
//   5 min (risk ≥ 50) / 10    automatic reassignment: the silent van is blocked, the case goes back to the
//                             queue, keeping its place (same risk and age) and its held bed (groups untouched)
//   no van can come           red_no_van: the operator chooses (call the crew, borrow a van, call 112)
//
// A refusal is respected: a blanket now and a re-check at 02:00 (or +60 min if it's already past 02:00).
// A second refusal is final for the night.
//
// The thresholds are exported so B's Step Functions lifecycle uses the same numbers (§6.5).
// Every real change bumps `version` (as in holds.ts); acceptOffer checks status + vanId only (v2.3.1).

export const REMIND_AFTER_MIN = 3;
export const REASSIGN_HIGH_RISK_MIN = 5;
export const REASSIGN_AFTER_MIN = 10;
export const RECHECK_AT_IST = '02:00';
export const RECHECK_LATE_MIN = 60;

export const REFUSED_STATUS_LINE = 'Chose to stay; blanket given.';
export const RECHECK_STATUS_LINE = 'Finding a van and a bed.';
export const onTheWay = (vanId: string) => `Van ${vanId} is on the way.`;

/** Who did it, for the event log's "How this runs on AWS" tag (R8). The caller names the real service. */
export type EventOptions = { service?: string };
const DEFAULT_SERVICE = 'Night Round engine';

/** Minutes after the offer at which the case is reassigned: 5 for high risk, 10 for the rest. */
export const reassignAfterMin = (spot: Spot): number =>
  spot.risk.total >= HIGH_RISK ? REASSIGN_HIGH_RISK_MIN : REASSIGN_AFTER_MIN;

function checkTime(fn: string, name: string, t: unknown): number {
  const ms = typeof t === 'string' ? Date.parse(t) : NaN;
  if (!Number.isFinite(ms)) throw new Error(`${fn}: ${name} ${JSON.stringify(t)} is not a valid time`);
  return ms;
}

function findSpot(state: NightState, spotId: string, fn: string): Spot {
  const spot = state.spots.find((s) => s.id === spotId);
  if (!spot) throw new Error(`${fn}: unknown spot ${spotId}`);
  return spot;
}

function findVan(state: NightState, vanId: string, fn: string): Van {
  const van = state.vans.find((v) => v.id === vanId);
  if (!van) throw new Error(`${fn}: unknown van ${vanId}`);
  return van;
}

const putSpot = (state: NightState, spot: Spot): NightState => ({
  ...state,
  spots: state.spots.map((s) => (s.id === spot.id ? spot : s)),
});
const putVan = (state: NightState, van: Van): NightState => ({
  ...state,
  vans: state.vans.map((v) => (v.id === van.id ? van : v)),
});

function event(
  state: NightState,
  id: string,
  t: string,
  kind: string,
  text: string,
  ids: { spotId?: string; vanId?: string },
  synthetic: boolean,
  opts: EventOptions,
): DeskEvent {
  return { id, night: state.night, t, kind, service: opts.service ?? DEFAULT_SERVICE, text, ...ids, synthetic };
}

export type TickResult = {
  state: NightState;
  events: DeskEvent[];
  /** Spots sent back to the queue by a reassignment: the caller runs dispatch (a §4.3 trigger). */
  reassigned: string[];
  /** Refused spots reopened for their re-check: the caller runs dispatch (a §4.3 trigger). */
  rechecked: string[];
};

/**
 * One tick of the escalation clock at `now`. Pure and idempotent: ticking again at the same time changes
 * nothing and emits no events. A tick that jumps past several steps applies them in ladder order.
 */
export function escalationTick(state: NightState, now: string, opts: EventOptions = {}): TickResult {
  const nowMs = checkTime('escalationTick', 'now', now);
  let s = state;
  const events: DeskEvent[] = [];
  const reassigned: string[] = [];
  const rechecked: string[] = [];

  // 1. Offers not yet accepted: remind at 3 min, reassign at 5/10 min.
  for (const id of state.spots.filter((sp) => sp.status === 'offered').map((sp) => sp.id)) {
    let spot = findSpot(s, id, 'escalationTick');
    const waited = (nowMs - checkTime('escalationTick', `offeredAt of ${id}`, spot.offeredAt)) / 60_000;
    const vanId = spot.vanId;
    const n = spot.reofferCount;

    if (waited >= REMIND_AFTER_MIN && spot.alert !== 'amber') {
      spot = { ...spot, alert: 'amber', version: spot.version + 1 };
      s = putSpot(s, spot);
      events.push(event(s, `${id}:reminder:${n}`, now, 'reminder',
        `${spot.place}: not accepted yet. Second, louder alert to Van ${vanId}.`, { spotId: id, vanId }, spot.synthetic, opts));
    }

    const limit = reassignAfterMin(spot);
    if (waited >= limit) {
      spot = {
        ...spot, status: 'open', alert: 'none', vanId: undefined, offeredAt: undefined,
        reofferCount: n + 1, version: spot.version + 1,
      };
      s = putSpot(s, spot);
      const van = vanId ? s.vans.find((v) => v.id === vanId) : undefined;
      if (van && van.status === 'offered' && van.spotId === id) {
        s = putVan(s, { ...van, status: 'blocked', spotId: undefined, version: van.version + 1 });
      }
      reassigned.push(id);
      events.push(event(s, `${id}:reassign:${n}`, now, 'reassigned',
        `${spot.place}: Van ${vanId} didn't answer in ${limit} min. Reassigning; the case keeps its place in the queue and its bed. ` +
          `Van ${vanId} gets no new jobs until its crew taps "I'm available".`,
        { spotId: id, vanId }, spot.synthetic, opts));
    }
  }

  // 2. Refused spots whose re-check time has come go back to the queue.
  for (const [id, r] of Object.entries(state.refusals)) {
    if (r.count !== 1 || r.recheckAt === undefined) continue;
    if (nowMs < checkTime('escalationTick', `recheckAt of ${id}`, r.recheckAt)) continue;
    const spot = findSpot(s, id, 'escalationTick');
    if (spot.status !== 'declined') continue;
    s = putSpot(s, { ...spot, status: 'open', alert: 'none', statusLine: RECHECK_STATUS_LINE, version: spot.version + 1 });
    s = { ...s, refusals: { ...s.refusals, [id]: { count: 1 } } };
    rechecked.push(id);
    events.push(event(s, `${id}:recheck:1`, now, 'recheck',
      `${spot.place}: re-check after a refusal. Finding a van and a bed again.`, { spotId: id }, spot.synthetic, opts));
  }

  // 3. A reassigned case with no van free to take it turns red; the operator decides.
  const anyIdle = s.vans.some((v) => v.status === 'idle');
  if (!anyIdle) {
    for (const id of s.spots.filter((sp) => sp.status === 'open' && sp.reofferCount > 0).map((sp) => sp.id)) {
      const spot = findSpot(s, id, 'escalationTick');
      if (spot.alert === 'red_no_van' || spot.alert === 'red_no_bed') continue;
      s = putSpot(s, { ...spot, alert: 'red_no_van', version: spot.version + 1 });
      events.push(event(s, `${id}:red-no-van:${spot.reofferCount}`, now, 'red_no_van',
        `${spot.place}: no van can come. Operator: call the crew, borrow a van from another zone, or call 112 if the person is injured or not responding.`,
        { spotId: id }, spot.synthetic, opts));
    }
  }

  return { state: s, events, reassigned, rechecked };
}

export type AcceptResult = { state: NightState; result: 'ok' | 'ALREADY_TAKEN'; events: DeskEvent[] };

/**
 * A van accepts its offer (or the operator marks a phone accept, §4.4). Only one acceptance can win:
 * the spot must be `offered` to THIS van, the same condition as B's acceptOffer (status + vanId).
 * A late tap from a reassigned van gets ALREADY_TAKEN, and a blocked van stays blocked until "I'm available".
 */
export function acceptOffer(
  state: NightState,
  spotId: string,
  vanId: string,
  now: string,
  byPhone = false,
  opts: EventOptions = {},
): AcceptResult {
  checkTime('acceptOffer', 'now', now);
  const spot = state.spots.find((s) => s.id === spotId);
  const van = state.vans.find((v) => v.id === vanId);
  if (!spot || !van || spot.status !== 'offered' || spot.vanId !== vanId || van.status !== 'offered' || van.spotId !== spotId) {
    return { state, result: 'ALREADY_TAKEN', events: [] };
  }
  let s = putSpot(state, { ...spot, status: 'assigned', alert: 'none', statusLine: onTheWay(vanId), version: spot.version + 1 });
  s = putVan(s, { ...van, status: 'toSpot', version: van.version + 1 });
  const text = byPhone
    ? `Van ${vanId} accepted by phone (marked by the operator). Only one acceptance can win.`
    : `Van ${vanId} accepted. Only one acceptance can win.`;
  return {
    state: s,
    result: 'ok',
    events: [event(s, `${spotId}:accepted:${spot.reofferCount}`, now, 'accepted', text, { spotId, vanId }, spot.synthetic, opts)],
  };
}

/** The crew taps "I'm available": a blocked van can get jobs again (a van-free trigger for dispatch). */
export function vanAvailable(state: NightState, vanId: string, now: string, opts: EventOptions = {}): { state: NightState; events: DeskEvent[] } {
  checkTime('vanAvailable', 'now', now);
  const van = findVan(state, vanId, 'vanAvailable');
  if (van.status !== 'blocked') return { state, events: [] }; // a busy or idle van: nothing to unblock
  const s = putVan(state, { ...van, status: 'idle', version: van.version + 1 });
  return {
    state: s,
    events: [event(s, `${state.night}:${vanId}:available:${van.version + 1}`, now, 'van_available',
      `Van ${vanId}: crew tapped "I'm available". It can get new jobs again.`, { vanId }, false, opts)],
  };
}

/**
 * The re-check time after a first refusal: 02:00 IST at the end of this night, or +60 min if the
 * refusal comes at or after 02:00 (until noon; an evening refusal waits for the coming 02:00).
 */
export function recheckTime(now: string): string {
  const ms = checkTime('recheckTime', 'now', now);
  const ist = new Date(ms + 5.5 * 3600e3); // IST wall clock, read with the UTC getters
  const [h, m] = RECHECK_AT_IST.split(':').map(Number) as [number, number];
  const minuteOfDay = ist.getUTCHours() * 60 + ist.getUTCMinutes() + ist.getUTCSeconds() / 60;
  const recheckMinute = h * 60 + m;
  if (minuteOfDay >= recheckMinute && minuteOfDay < 12 * 60) return new Date(ms + RECHECK_LATE_MIN * 60_000).toISOString();
  const day = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + (minuteOfDay >= 12 * 60 ? 1 : 0)));
  return new Date(day.getTime() + recheckMinute * 60_000 - 5.5 * 3600e3).toISOString();
}

export type RefusalResult = { state: NightState; final: boolean; recheckAt?: string; events: DeskEvent[] };

/**
 * The person chose to stay (§4.5). Respected: a blanket now. The spot's held beds are released for others
 * until the re-check (each group keeps its shelter id, so the re-check tries the same shelter first), and
 * the van is free again (a dispatch trigger). First refusal → re-check at 02:00 (or +60 min); second → final.
 */
export function recordRefusal(state: NightState, spotId: string, now: string, opts: EventOptions = {}): RefusalResult {
  checkTime('recordRefusal', 'now', now);
  const spot = findSpot(state, spotId, 'recordRefusal');
  if (spot.status !== 'assigned') {
    throw new Error(`recordRefusal: spot ${spotId} is ${spot.status}; a refusal is recorded when the van is with them (assigned)`);
  }
  const count = (state.refusals[spotId]?.count ?? 0) + 1;
  const final = count >= 2;
  const recheckAt = final ? undefined : recheckTime(now);

  let s = releaseHolds(state, spotId);
  const held = findSpot(s, spotId, 'recordRefusal');
  s = putSpot(s, {
    ...held, status: 'declined', alert: 'none', vanId: undefined, offeredAt: undefined,
    statusLine: REFUSED_STATUS_LINE, version: held.version + 1,
  });
  const van = spot.vanId ? s.vans.find((v) => v.id === spot.vanId) : undefined;
  if (van && van.spotId === spotId) s = putVan(s, { ...van, status: 'idle', spotId: undefined, version: van.version + 1 });
  const refusal: Refusal = recheckAt ? { count, recheckAt } : { count };
  s = { ...s, refusals: { ...s.refusals, [spotId]: refusal } };

  const text = final
    ? `${spot.place}: refused again. Respected; final for tonight. Blanket given.`
    : `${spot.place}: chose to stay. Respected; blanket given. Re-check at ${istClock(recheckAt!)}.`;
  return {
    state: s,
    final,
    recheckAt,
    events: [event(s, `${spotId}:refused:${count}`, now, 'refused', text, { spotId, vanId: spot.vanId }, spot.synthetic, opts)],
  };
}

const istClock = (iso: string) => new Date(Date.parse(iso) + 5.5 * 3600e3).toISOString().slice(11, 16);
