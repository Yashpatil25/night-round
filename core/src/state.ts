import type { Report, Shelter, Spot, Van } from '../../shared/types';

/**
 * The night as /core sees it. Internal to /core.
 *
 * `night` is the run key, the same value as `Event.night`: e.g. "2026-01-06" for a live night,
 * or "replay-2026-01-06-s7" for a replay run. Spot ids are prefixed with it, so ids stay unique
 * across nights and replays in DynamoDB, and stay deterministic for the same night + input.
 */
export type NightState = {
  night: string;
  reports: Report[];
  spots: Spot[];
  shelters: Shelter[];
  vans: Van[];
  /** Refusals per spot id (CLAUDE.md §4.5). Internal to /core, so shared/types.ts doesn't change. */
  refusals: Record<string, Refusal>;
};

/** `recheckAt` is set after a first refusal and cleared once the re-check has reopened the spot. */
export type Refusal = { count: number; recheckAt?: string };

/** Seats per van (CLAUDE.md §4.3). */
export const VAN_SEATS = 6;

export function emptyState(night: string, shelters: readonly Shelter[] = [], vans: readonly Van[] = []): NightState {
  if (!night) throw new Error('emptyState: a night key is required (e.g. "2026-01-06")');
  const seen = new Set<string>();
  for (const s of shelters) {
    validateShelter(s);
    if (seen.has(s.id)) throw new Error(`emptyState: shelter ${s.id} is listed twice`);
    seen.add(s.id);
  }
  const vanIds = new Set<string>();
  for (const v of vans) {
    validateVan(v);
    if (vanIds.has(v.id)) throw new Error(`emptyState: van ${v.id} is listed twice`);
    vanIds.add(v.id);
  }
  return { night, reports: [], spots: [], shelters: [...shelters], vans: [...vans], refusals: {} };
}

const VAN_STATUSES = new Set(['idle', 'offered', 'toSpot', 'toShelter', 'blocked']);

/** Rejects a van /core can't dispatch safely, with a clear error. */
export function validateVan(v: Van): void {
  const bad = (why: string): never => {
    throw new Error(`invalid van ${JSON.stringify(v?.id)}: ${why}`);
  };
  if (typeof v?.id !== 'string' || v.id === '') bad('id must be a non-empty string');
  if (!Number.isFinite(v.lat) || v.lat < -90 || v.lat > 90) bad(`lat ${v.lat} is not a valid latitude`);
  if (!Number.isFinite(v.lng) || v.lng < -180 || v.lng > 180) bad(`lng ${v.lng} is not a valid longitude`);
  if (!Number.isInteger(v.seats) || v.seats < 1 || v.seats > VAN_SEATS) bad(`seats ${v.seats} must be a whole number from 1 to ${VAN_SEATS}`);
  if (!Number.isInteger(v.onboard) || v.onboard < 0 || v.onboard > v.seats) bad(`onboard ${v.onboard} must be a whole number from 0 to seats`);
  if (!VAN_STATUSES.has(v.status)) bad(`status ${JSON.stringify(v.status)} is not idle/offered/toSpot/toShelter/blocked`);
  if (!Number.isInteger(v.version) || v.version < 0) bad(`version ${v.version} must be a whole number of at least 0`);
}

const SHELTER_TYPES = new Set(['men', 'women', 'family', 'special']);

/** Rejects a shelter /core can't book safely, with a clear error (bad numbers must never cause a booking). */
export function validateShelter(s: Shelter): void {
  const bad = (why: string): never => {
    throw new Error(`invalid shelter ${JSON.stringify(s?.id)}: ${why}`);
  };
  const count = (name: 'capacity' | 'lastNightOccupied' | 'held' | 'checkedIn' | 'version') => {
    const v = s[name];
    if (!Number.isInteger(v) || v < 0) bad(`${name} ${v} must be a whole number of at least 0`);
  };
  if (typeof s?.id !== 'string' || s.id === '') bad('id must be a non-empty string');
  if (!Number.isFinite(s.lat) || s.lat < -90 || s.lat > 90) bad(`lat ${s.lat} is not a valid latitude`);
  if (!Number.isFinite(s.lng) || s.lng < -180 || s.lng > 180) bad(`lng ${s.lng} is not a valid longitude`);
  if (!SHELTER_TYPES.has(s.type)) bad(`type ${JSON.stringify(s.type)} is not men/women/family/special`);
  count('capacity');
  count('lastNightOccupied'); // may exceed capacity (overcrowded nights): estimatedFree is then 0
  count('held');
  count('checkedIn');
  count('version');
}
