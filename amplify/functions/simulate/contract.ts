import { createHash } from 'node:crypto';
import type { Category, DeskEvent, Metrics, Shelter, Spot, Van } from '../../../shared/types';

// The interface simulateNight/compareNights call. Today a stub (./stub.ts) implements it;
// @core's simulate() replaces it when it lands, without touching the handler or the cache.

export type Strategy = 'nr' | 'base';
export const STRATEGIES: readonly Strategy[] = ['nr', 'base'];

// CLAUDE.md §6.4 cost cap (no WAF): only these nights and seeds, all precomputed and cached.
// shortcut: 2026-01-06 is the reference night (§9); the other two are placeholders until A's
// replay night config (data/) names the real cold nights.
export const FIXED_NIGHTS: readonly string[] = ['2026-01-06', '2026-01-05', '2026-01-07'];
export const SEEDS: readonly number[] = Array.from({ length: 20 }, (_, i) => i + 1);

// Interactive edits on /replay ("add a report", "make a van go silent"), size-capped (§6.4).
export const MAX_EDITS = 5;
export type Edit =
  | { kind: 'addReport'; t: string; lat: number; lng: number; category: Category; count: number }
  | { kind: 'silenceVan'; vanId: string; t: string };

// Provisional playback shape for /replay. It travels as AWSJSON, so A and C can change it without a schema change.
export type Frame = { t: string; spots: Spot[]; vans: Van[]; shelters: { id: string; held: number; checkedIn: number }[] };
export type Timeline = { night: string; events: DeskEvent[]; frames: Frame[] };

export type SimInput = { night: string; date: string; seed: number; strategy: Strategy; shelters: Shelter[]; edits: Edit[] };
export type SimOutput = { timeline: Timeline; metrics: Metrics };
export type Simulator = { version: string; run(input: SimInput): SimOutput };

/** Run key for a replay, same convention as NightState.night in /core. */
export const replayNight = (date: string, seed: number) => `replay-${date}-s${seed}`;

const CATEGORIES: readonly Category[] = ['man', 'woman', 'child', 'family'];
// Rough Delhi NCT bounding box: anything outside is a typo or abuse.
const inDelhi = (lat: unknown, lng: unknown) =>
  typeof lat === 'number' && typeof lng === 'number' && lat >= 28.4 && lat <= 28.9 && lng >= 76.8 && lng <= 77.4;
const isTime = (t: unknown) => typeof t === 'string' && t.length <= 40 && !Number.isNaN(Date.parse(t));

export class InputError extends Error {}

export function checkNight(date: unknown): string {
  if (typeof date !== 'string' || !FIXED_NIGHTS.includes(date))
    throw new InputError(`date must be one of ${FIXED_NIGHTS.join(', ')}`);
  return date;
}
export function checkSeed(seed: unknown): number {
  if (typeof seed !== 'number' || !SEEDS.includes(seed)) throw new InputError(`seed must be an integer from 1 to ${SEEDS.length}`);
  return seed;
}
export function checkStrategy(s: unknown): Strategy {
  if (!STRATEGIES.includes(s as Strategy)) throw new InputError(`strategy must be one of ${STRATEGIES.join(', ')}`);
  return s as Strategy;
}

/** Edits arrive as AWSJSON: a JSON string or an already-parsed value, or nothing. */
export function checkEdits(raw: unknown): Edit[] {
  if (raw === undefined || raw === null || raw === '') return [];
  if (typeof raw === 'string' && raw.length > 4000) throw new InputError('edits too large');
  const v = typeof raw === 'string' ? safeParse(raw) : raw;
  if (!Array.isArray(v)) throw new InputError('edits must be a JSON array');
  if (v.length > MAX_EDITS) throw new InputError(`at most ${MAX_EDITS} edits`);
  return v.map((e, i): Edit => {
    const bad = (why: string) => new InputError(`edits[${i}]: ${why}`);
    if (!e || typeof e !== 'object') throw bad('must be an object');
    if (!isTime(e.t)) throw bad('t must be an ISO time');
    if (e.kind === 'addReport') {
      if (!inDelhi(e.lat, e.lng)) throw bad('lat/lng must be in Delhi');
      if (!CATEGORIES.includes(e.category)) throw bad(`category must be one of ${CATEGORIES.join(', ')}`);
      if (!Number.isInteger(e.count) || e.count < 1 || e.count > 10) throw bad('count must be 1 to 10');
      return { kind: 'addReport', t: e.t, lat: e.lat, lng: e.lng, category: e.category, count: e.count };
    }
    if (e.kind === 'silenceVan') {
      if (typeof e.vanId !== 'string' || !/^[\w:-]{1,40}$/.test(e.vanId)) throw bad('vanId is invalid');
      return { kind: 'silenceVan', vanId: e.vanId, t: e.t };
    }
    throw bad('kind must be addReport or silenceVan');
  });
}
function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    throw new InputError('edits is not valid JSON');
  }
}

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);

/** Only the fields a replay depends on (not the live held/checkedIn counts), in a stable order. */
export function shelterHash(shelters: Shelter[]): string {
  return sha(
    [...shelters]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((s) => [s.id, s.lat, s.lng, s.capacity, s.type, s.lastNightOccupied, s.occupancyDate]),
  );
}

/** Engine version + shelter data are part of the key, so a new engine or reseeded shelters never serve stale results. */
export function cacheKey(engine: string, shelters: string, date: string, seed: number, strategy: Strategy, edits: Edit[]): string {
  return ['sim', engine, shelters, date, seed, strategy, edits.length ? sha(edits) : 'none'].join('#');
}
