import { FITS, type Category, type Group, type Shelter, type Spot } from '../../shared/types';
import { distanceM, type Point } from './geo';
import type { NightState } from './state';

// Bed holds (CLAUDE.md §4 items 1, 3, 7). A bed of the right type is held BEFORE any van moves.
// Never send anyone to a shelter that can't take them; if no bed fits, alert the operator.
//
// Versions: a shelter's version goes up whenever its held beds change, and a spot's version goes up whenever
// holdBeds or crewCount changes it (holds or alert). B's recordOutcome uses `version` as its optimistic lock,
// so a stale write can't overwrite new holds and leak beds (PR #8 review). acceptOffer doesn't check version
// (CLAUDE.md v2.3.1), so this can't make a van's acceptance fail.

/** Free beds, estimated from DUSIB's last nightly report (§4.7). Never shown as live. */
export function estimatedFree(s: Shelter): number {
  return Math.max(0, s.capacity - s.lastNightOccupied - s.held - s.checkedIn);
}

/** Type fit (§4.3): woman → women/family, child → family/women, family → family, man → men.
 *  Elderly keeps their category's fit. `special` shelters are never auto-assigned. */
export function fits(category: Category, s: Shelter): boolean {
  return s.type !== 'special' && FITS[category].includes(s.type);
}

type Shelters = Map<string, Shelter>;

function addHeld(shelters: Shelters, id: string, delta: number): void {
  if (delta === 0) return;
  const s = shelters.get(id);
  if (!s) throw new Error(`unknown shelter ${id}`);
  const held = s.held + delta;
  if (held < 0) throw new Error(`shelter ${id}: held would go below 0`); // a bug, never data
  shelters.set(id, { ...s, held, version: s.version + 1 });
}

/** Beds this group could have at shelter s: its free beds, plus the ones the group already holds there. */
const roomFor = (g: Group, s: Shelter) => estimatedFree(s) + (g.holdShelterId === s.id ? g.heldBeds : 0);

/**
 * Bring a group's hold up to its count. Prefer topping up where it already holds beds; otherwise move the
 * WHOLE group to the nearest fitting shelter with room for everyone (a family is never split).
 * Returns the updated group, or undefined if no shelter has room (the existing hold is then kept).
 */
function ensureBeds(g: Group, at: Point, shelters: Shelters): Group | undefined {
  if (g.heldBeds >= g.count) return g;
  const current = g.holdShelterId ? shelters.get(g.holdShelterId) : undefined;
  const best =
    current && roomFor(g, current) >= g.count
      ? current
      : nearestWithRoom(g, at, shelters);
  if (!best) return undefined;

  if (g.holdShelterId && g.holdShelterId !== best.id) addHeld(shelters, g.holdShelterId, -g.heldBeds);
  addHeld(shelters, best.id, best.id === g.holdShelterId ? g.count - g.heldBeds : g.count);
  return { ...g, holdShelterId: best.id, heldBeds: g.count };
}

/** Nearest fitting shelter with room for the whole group; ties go to the lower NS code. */
function nearestWithRoom(g: Group, at: Point, shelters: Shelters): Shelter | undefined {
  let best: { s: Shelter; d: number } | undefined;
  for (const s of shelters.values()) {
    // "Skip unless it fits": NaN anywhere fails these checks, so it never books.
    if (!fits(g.category, s)) continue;
    if (!(roomFor(g, s) >= g.count)) continue;
    const d = distanceM(at, s);
    if (!Number.isFinite(d)) continue;
    if (!best || d < best.d || (d === best.d && s.id < best.s.id)) best = { s, d };
  }
  return best?.s;
}

function findSpot(state: NightState, spotId: string, fn: string): Spot {
  const spot = state.spots.find((s) => s.id === spotId);
  if (!spot) throw new Error(`${fn}: unknown spot ${spotId}`);
  return spot;
}

const short = (g: Group) => g.heldBeds < g.count;

/** Set or clear the no-bed alert. Other alerts (amber, red_no_van) are left to the escalation step. */
function withBedAlert(spot: Spot, groups: Group[]): Spot {
  const alert = groups.some(short) ? 'red_no_bed' : spot.alert === 'red_no_bed' ? 'none' : spot.alert;
  return { ...spot, groups, alert };
}

function commit(state: NightState, spot: Spot, shelters: Shelters): NightState {
  return {
    ...state,
    spots: state.spots.map((s) => (s.id === spot.id ? spot : s)),
    shelters: state.shelters.map((s) => shelters.get(s.id)!),
  };
}

/**
 * Hold beds for every group in the spot that doesn't have enough yet. Groups that are already held are
 * left alone, so it's safe to call again after a new report or a split. If any group gets no bed, the
 * others keep theirs, the spot's alert becomes `red_no_bed`, and the result is 'no_bed' (no van is sent).
 */
export function holdBeds(state: NightState, spotId: string): { state: NightState; result: 'ok' | 'no_bed' } {
  const spot = findSpot(state, spotId, 'holdBeds');
  const shelters: Shelters = new Map(state.shelters.map((s) => [s.id, s]));
  const groups = spot.groups.map((g) => ensureBeds(g, spot, shelters) ?? g);
  const withAlert = withBedAlert(spot, groups);
  const result = groups.some(short) ? 'no_bed' : 'ok';
  const changed = withAlert.alert !== spot.alert || groups.some((g, i) => g !== spot.groups[i]);
  if (!changed) return { state, result };
  return { state: commit(state, { ...withAlert, version: spot.version + 1 }, shelters), result };
}

/**
 * The crew's real count, one number per group in `spot.groups` order (§4.1, recordPickup in §6.4).
 * Fewer people → the extra beds are released straight away (0 releases the whole hold).
 * More people → extra beds in the same shelter, or the whole group moves to the nearest fitting shelter
 * with room; if none has room, the existing hold is kept, the spot gets `red_no_bed`, and `alerted` is true.
 */
export function crewCount(
  state: NightState,
  spotId: string,
  actual: readonly number[],
): { state: NightState; released: number; extraBooked: number; alerted: boolean } {
  const spot = findSpot(state, spotId, 'crewCount');
  if (!Array.isArray(actual) || actual.length !== spot.groups.length) {
    throw new Error(`crewCount: expected ${spot.groups.length} counts (one per group) for ${spotId}, got ${JSON.stringify(actual)}`);
  }
  for (const n of actual) {
    if (!Number.isInteger(n) || n < 0) throw new Error(`crewCount: count ${n} must be a whole number of at least 0`);
  }

  const shelters: Shelters = new Map(state.shelters.map((s) => [s.id, s]));
  let released = 0;
  let extraBooked = 0;
  let alerted = false;

  const groups = spot.groups.map((g, i) => {
    const n = actual[i]!;
    const before = g.heldBeds;
    let next: Group = { ...g, count: n };

    if (n < next.heldBeds) {
      // fewer people: release the extra beds now
      addHeld(shelters, g.holdShelterId!, n - next.heldBeds);
      next = n === 0 ? { ...next, heldBeds: 0, holdShelterId: undefined } : { ...next, heldBeds: n };
    }
    if (n > next.heldBeds) {
      const booked = ensureBeds(next, spot, shelters);
      if (booked) next = booked;
      else alerted = true;
    }
    if (next.heldBeds < before) released += before - next.heldBeds;
    if (next.heldBeds > before) extraBooked += next.heldBeds - before;
    return next;
  });

  const updated = { ...withBedAlert(spot, groups), version: spot.version + 1 };
  return { state: commit(state, updated, shelters), released, extraBooked, alerted };
}

/**
 * Release every bed the spot holds (a refusal, §4.5). Each group keeps its `holdShelterId` with
 * `heldBeds: 0`, so a re-check tries the same shelter first (matching B's recordOutcome).
 * Returns the same state when nothing was held.
 */
export function releaseHolds(state: NightState, spotId: string): NightState {
  const spot = findSpot(state, spotId, 'releaseHolds');
  if (!spot.groups.some((g) => g.heldBeds > 0)) return state;
  const shelters: Shelters = new Map(state.shelters.map((s) => [s.id, s]));
  const groups = spot.groups.map((g) => {
    if (g.heldBeds === 0) return g;
    addHeld(shelters, g.holdShelterId!, -g.heldBeds);
    return { ...g, heldBeds: 0 };
  });
  return commit(state, { ...spot, groups, version: spot.version + 1 }, shelters);
}
