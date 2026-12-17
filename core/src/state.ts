import type { Report, Shelter, Spot } from '../../shared/types';

/**
 * The night as /core sees it. Internal to /core; later steps add vans.
 *
 * `night` is the run key, the same value as `Event.night`: e.g. "2026-01-06" for a live night,
 * or "replay-2026-01-06-s7" for a replay run. Spot ids are prefixed with it, so ids stay unique
 * across nights and replays in DynamoDB, and stay deterministic for the same night + input.
 */
export type NightState = { night: string; reports: Report[]; spots: Spot[]; shelters: Shelter[] };

export function emptyState(night: string, shelters: readonly Shelter[] = []): NightState {
  if (!night) throw new Error('emptyState: a night key is required (e.g. "2026-01-06")');
  const seen = new Set<string>();
  for (const s of shelters) {
    validateShelter(s);
    if (seen.has(s.id)) throw new Error(`emptyState: shelter ${s.id} is listed twice`);
    seen.add(s.id);
  }
  return { night, reports: [], spots: [], shelters: [...shelters] };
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
