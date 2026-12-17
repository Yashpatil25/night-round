import type { Report, Spot } from '../../shared/types';

/**
 * The night as /core sees it. Internal to /core; later steps add shelters and vans.
 *
 * `night` is the run key, the same value as `Event.night`: e.g. "2026-01-06" for a live night,
 * or "replay-2026-01-06-s7" for a replay run. Spot ids are prefixed with it, so ids stay unique
 * across nights and replays in DynamoDB, and stay deterministic for the same night + input.
 */
export type NightState = { night: string; reports: Report[]; spots: Spot[] };

export function emptyState(night: string): NightState {
  if (!night) throw new Error('emptyState: a night key is required (e.g. "2026-01-06")');
  return { night, reports: [], spots: [] };
}
