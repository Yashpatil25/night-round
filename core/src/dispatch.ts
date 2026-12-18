import type { Spot, TravelTimes, Van } from '../../shared/types';
import { distanceM, type Point } from './geo';
import { holdBeds } from './holds';
import { headCount } from './merge';
import { rescore } from './risk';
import type { NightState } from './state';

// The dispatcher (CLAUDE.md §4 item 3, v2 scope: a single risk-first pass, no batching).
// The caller runs it only on the triggers in §4.3: a new spot, a van becoming free, a reassignment,
// a refusal re-check, or a crew count change.

export type Offer = {
  spotId: string;
  vanId: string;
  /** Minutes for the van to reach the spot (travel times passed in). */
  etaMin: number;
  /** Seats this job takes in the van: min(people, free seats). */
  seats: number;
  /** People who don't fit in this van (> 0 → the desk shows "needs a second van"). */
  overflow: number;
  /** People at the spot with no fitting bed: the van doesn't take them, and the spot stays `red_no_bed`. */
  noBed: number;
  /** Held shelters to drop people at, nearest-first from the spot (§4.3). Empty for the baseline's unchecked stop. */
  stops: string[];
  offeredAt: string;
};

export type DispatchResult = { state: NightState; offers: Offer[] };

const freeSeats = (v: Van) => v.seats - v.onboard;

function checkNow(fn: string, now: string): void {
  if (typeof now !== 'string' || !Number.isFinite(Date.parse(now))) throw new Error(`${fn}: now ${JSON.stringify(now)} is not a valid time`);
}

/** Travel minutes from the spot to each van; an unreachable or invalid answer (NaN, negative) rules that van out. */
async function etas(travel: TravelTimes, spot: Spot, vans: Van[], fn: string): Promise<number[]> {
  const out = await travel.minutes([spot.lat, spot.lng], vans.map((v) => [v.lat, v.lng] as [number, number]));
  if (!Array.isArray(out) || out.length !== vans.length) {
    throw new Error(`${fn}: travel times returned ${Array.isArray(out) ? out.length : typeof out} answers for ${vans.length} vans`);
  }
  return out;
}

/**
 * Nearest van by ETA among those with enough free seats; if none has enough, the nearest one (§4.3).
 * Ties go to the lower van id. "Skip unless reachable": NaN or negative ETAs never win.
 */
function pickVan(vans: Van[], mins: number[], need: number): { van: Van; eta: number } | undefined {
  const reachable = vans.map((van, i) => ({ van, eta: mins[i]! })).filter((x) => Number.isFinite(x.eta) && x.eta >= 0);
  const fits = reachable.filter((x) => freeSeats(x.van) >= need);
  const pool = fits.length > 0 ? fits : reachable;
  let best: { van: Van; eta: number } | undefined;
  for (const x of pool) {
    if (!best || x.eta < best.eta || (x.eta === best.eta && x.van.id < best.van.id)) best = x;
  }
  return best;
}

/** The spot's held shelters, visited nearest-first: from the spot to the nearest, then the nearest from there. */
export function shelterStops(state: NightState, spot: Spot): string[] {
  const ids = [...new Set(spot.groups.filter((g) => g.heldBeds > 0 && g.holdShelterId).map((g) => g.holdShelterId!))];
  const at = new Map(state.shelters.map((s) => [s.id, s as Point]));
  const order: string[] = [];
  let from: Point = spot;
  const left = ids.filter((id) => at.has(id));
  while (left.length > 0) {
    left.sort((a, b) => distanceM(from, at.get(a)!) - distanceM(from, at.get(b)!) || (a < b ? -1 : 1));
    const next = left.shift()!;
    order.push(next);
    from = at.get(next)!;
  }
  return order;
}

/** Make the offer: spot and van both become `offered` (a real change, so both versions go up). */
function offer(state: NightState, spot: Spot, van: Van, eta: number, now: string, stops: string[], need = headCount(spot)): DispatchResult {
  const seats = Math.min(need, freeSeats(van));
  const o: Offer = { spotId: spot.id, vanId: van.id, etaMin: eta, seats, overflow: need - seats, noBed: headCount(spot) - need, stops, offeredAt: now };
  const next: NightState = {
    ...state,
    spots: state.spots.map((s) =>
      s.id === spot.id ? { ...s, status: 'offered', vanId: van.id, offeredAt: now, version: s.version + 1 } : s,
    ),
    vans: state.vans.map((v) => (v.id === van.id ? { ...v, status: 'offered', spotId: spot.id, version: v.version + 1 } : v)),
  };
  return { state: next, offers: [o] };
}

/** People in groups whose beds are all held. */
const bedded = (s: Spot) => s.groups.filter((g) => g.heldBeds >= g.count).reduce((n, g) => n + g.count, 0);
const isWaiting = (s: Spot) => s.status === 'open' && headCount(s) > 0;
const idleVans = (state: NightState, used: Set<string>) => state.vans.filter((v) => v.status === 'idle' && !used.has(v.id));
const byOldest = (a: Spot, b: Spot) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : 1);

/**
 * Night Round's dispatcher, one pass:
 *  1. re-score risk (so a new spot never sits at 0);
 *  2. open spots, highest risk first (ties: oldest first report, then spot id);
 *  3. hold beds first; a group with no fitting bed → `red_no_bed` on the spot, and the van never takes it;
 *  4. if any group has its beds, offer the nearest idle van with enough free seats for those groups
 *     (else the nearest idle van). A spot where no group has a bed gets no van.
 * A spot with no free van stays `open` in the queue (escalation decides when it turns red).
 */
export async function dispatch(state: NightState, now: string, travel: TravelTimes, tempC: number): Promise<DispatchResult> {
  checkNow('dispatch', now);
  let s = rescore(state, tempC, now); // also rejects a bad tempC
  const queue = s.spots
    .filter(isWaiting)
    .sort((a, b) => b.risk.total - a.risk.total || byOldest(a, b))
    .map((sp) => sp.id);

  const offers: Offer[] = [];
  const used = new Set<string>();
  for (const id of queue) {
    const held = holdBeds(s, id);
    s = held.state;
    const spot = s.spots.find((x) => x.id === id)!;
    // Never send a van to a shelter that can't take them: only groups with all their beds held ride.
    // The others stay in the spot with `red_no_bed`, so people who have a bed aren't left waiting for them.
    const need = held.result === 'ok' ? headCount(spot) : bedded(spot);
    if (need === 0) continue;

    const vans = idleVans(s, used);
    if (vans.length === 0) continue;
    const pick = pickVan(vans, await etas(travel, spot, vans, 'dispatch'), need);
    if (!pick) continue;

    const r = offer(s, spot, pick.van, pick.eta, now, shelterStops(s, spot), need);
    s = r.state;
    offers.push(...r.offers);
    used.add(pick.van.id);
  }
  return { state: s, offers };
}

/**
 * The "nearest van" baseline for the comparison (§4, headline number): reports in arrival order, the
 * closest free van, and the nearest shelter WITHOUT checking its type or free beds. No holds, no escalation
 * (the simulator assumes the operator notices a silent van after 30 min). `stops` is the nearest shelter.
 */
export async function baselineDispatch(state: NightState, now: string, travel: TravelTimes): Promise<DispatchResult> {
  checkNow('baselineDispatch', now);
  let s = state;
  const queue = s.spots.filter(isWaiting).sort(byOldest).map((sp) => sp.id);
  const offers: Offer[] = [];
  const used = new Set<string>();
  for (const id of queue) {
    const vans = idleVans(s, used);
    if (vans.length === 0) break;
    const spot = s.spots.find((x) => x.id === id)!;
    const mins = await etas(travel, spot, vans, 'baselineDispatch');
    const pick = pickVan(vans, mins, 0); // closest free van, seats not considered
    if (!pick) continue;
    const nearest = [...s.shelters].sort((a, b) => distanceM(spot, a) - distanceM(spot, b) || (a.id < b.id ? -1 : 1))[0];
    const r = offer(s, spot, pick.van, pick.eta, now, nearest ? [nearest.id] : []);
    s = r.state;
    offers.push(...r.offers);
    used.add(pick.van.id);
  }
  return { state: s, offers };
}
