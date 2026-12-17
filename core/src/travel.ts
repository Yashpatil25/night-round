import type { TravelTimes } from '../../shared/types';
import { distanceM } from './geo';

// Straight-line travel-time fallback (CLAUDE.md §6.6). /core and the simulator use it by default, so they
// cost nothing; B's Amazon Location adapter implements the same TravelTimes interface for the live desk.
// Points are [lat, lng].

/** Road distance ≈ straight line × 1.4 in old-city lanes. */
export const DETOUR_FACTOR = 1.4;
/** Deliberately slow: Old Delhi lanes at night. */
export const STRAIGHT_LINE_KMH = 20;

export function straightLineMinutes(from: [number, number], to: [number, number]): number {
  const km = (distanceM({ lat: from[0], lng: from[1] }, { lat: to[0], lng: to[1] }) / 1000) * DETOUR_FACTOR;
  return (km / STRAIGHT_LINE_KMH) * 60;
}

export const straightLineTravel: TravelTimes = {
  async minutes(from, to) {
    return to.map((p) => straightLineMinutes(from, p));
  },
};
