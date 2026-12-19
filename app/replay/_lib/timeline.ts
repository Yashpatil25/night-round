// Pure helpers for /replay: turn the simulateNight result into something the player can draw at any minute.
// No React, no AWS: tested in timeline.test.ts.
import type { KeyMoment, SimTimeline } from '@core';
import type { DeskEvent, Shelter, Spot, Van } from '@shared/types';

export type ShelterCount = { id: string; held: number; checkedIn: number };
/** The full picture after one frame: the latest row per id from every frame up to and including it. */
export type Snapshot = { t: string; min: number; spots: Spot[]; vans: Van[]; shelters: Record<string, ShelterCount> };
export type Night = { date: string; startMs: number; endMin: number; snapshots: Snapshot[]; events: (DeskEvent & { min: number })[];
  vanTracks: Record<string, { min: number; lat: number; lng: number }[]> };

/** The night starts at 22:00 IST on its evening date. */
export const nightStartMs = (date: string) => Date.parse(`${date}T22:00:00+05:30`);
/** Minutes after 22:00 for a timestamp of that night. */
export const minOf = (startMs: number, t: string) => (Date.parse(t) - startMs) / 60e3;
/** "23:40" for a minute of the night (IST; 120 → 00:00). */
export function clockLabel(min: number): string {
  const total = (22 * 60 + Math.floor(min)) % (24 * 60);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
/** The archived hourly °C (Open-Meteo, keys like "2026-01-06T23:00+05:30") for a minute of the night, or undefined. */
export function tempAt(byHour: Readonly<Record<string, number>> | undefined, startMs: number, min: number): number | undefined {
  if (!byHour) return undefined;
  const ist = new Date(startMs + Math.floor(min) * 60e3 + 5.5 * 3600e3).toISOString(); // shifted so the UTC fields read as IST
  return byHour[`${ist.slice(0, 13)}:00+05:30`];
}
/** "23:40" from a timeline timestamp, which carries its own +05:30 offset. */
export const hhmm = (t: string) => t.slice(11, 16);

/** `timeline` arrives as an AWSJSON string (shared/api.md); fixtures keep the same shape. Already-parsed input is accepted. */
export function parseTimeline(raw: unknown): SimTimeline {
  const tl = (typeof raw === 'string' ? JSON.parse(raw) : raw) as SimTimeline | null;
  if (!tl || !Array.isArray(tl.frames) || !Array.isArray(tl.events)) throw new Error('The replay came back without a timeline.');
  if (tl.frameMode !== 'delta') throw new Error(`Unknown frame mode: ${String(tl.frameMode)}`);
  return tl;
}

/** Rebuild every frame from the deltas, once, so drawing any minute is a lookup. */
export function buildNight(date: string, tl: SimTimeline): Night {
  const startMs = nightStartMs(date);
  const spots = new Map<string, Spot>(), vans = new Map<string, Van>(), shelters: Record<string, ShelterCount> = {};
  const vanTracks: Night['vanTracks'] = {};
  const snapshots: Snapshot[] = tl.frames.map((f) => {
    const min = minOf(startMs, f.t);
    for (const s of f.spots) spots.set(s.id, s);
    for (const v of f.vans) {
      vans.set(v.id, v);
      (vanTracks[v.id] ??= []).push({ min, lat: v.lat, lng: v.lng });
    }
    for (const s of f.shelters) shelters[s.id] = s;
    return { t: f.t, min, spots: [...spots.values()], vans: [...vans.values()], shelters: { ...shelters } };
  });
  const events = tl.events.map((e) => ({ ...e, min: minOf(startMs, e.t) }));
  const last = Math.max(snapshots.at(-1)?.min ?? 0, events.at(-1)?.min ?? 0);
  return { date, startMs, endMin: Math.ceil(last), snapshots, events, vanTracks };
}

/** Index of the last item whose `min` is ≤ the given minute (-1 if none). Items are in time order. */
export function lastAtOrBefore(items: readonly { min: number }[], min: number): number {
  let lo = 0, hi = items.length - 1, out = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid]!.min <= min + 1e-9) { out = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return out;
}

/** The picture at a minute: the latest snapshot at or before it (the empty start before the first frame). */
export function snapshotAt(night: Night, min: number): Snapshot {
  const i = lastAtOrBefore(night.snapshots, min);
  return night.snapshots[Math.max(0, i)] ?? { t: '', min: 0, spots: [], vans: [], shelters: {} };
}

/** Events that have happened by this minute, in order. */
export function eventsUpTo(night: Night, min: number) {
  return night.events.slice(0, lastAtOrBefore(night.events, min) + 1);
}

/** A van between two of its rows moves in a straight line at constant speed (core/src/simulate.ts SimFrame). */
export function vanPosition(night: Night, vanId: string, min: number): { lat: number; lng: number } | undefined {
  const track = night.vanTracks[vanId];
  if (!track?.length) return undefined;
  const i = lastAtOrBefore(track, min);
  if (i < 0) return track[0];
  const a = track[i]!, b = track[i + 1];
  if (!b || b.min <= a.min) return a;
  const f = Math.min(1, (min - a.min) / (b.min - a.min));
  return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
}

export type MomentStop = { min: number; moments: KeyMoment[] };
/**
 * "Pause at key moments": one stop per minute, holding EVERY moment of that minute (several can share one, e.g. a
 * refusal and a crew count), so none is skipped.
 */
export function momentStops(startMs: number, moments: readonly KeyMoment[]): MomentStop[] {
  const stops: MomentStop[] = [];
  for (const m of moments) {
    const min = Math.floor(minOf(startMs, m.t));
    const last = stops.at(-1);
    if (last && last.min === min) last.moments.push(m);
    else stops.push({ min, moments: [m] });
  }
  return stops.sort((a, b) => a.min - b.min);
}
/** The first stop strictly after `from` and at or before `to` (playback moved from → to), if any. */
export const stopCrossed = (stops: readonly MomentStop[], from: number, to: number) => stops.find((s) => s.min > from && s.min <= to);

/** DUSIB's estimate, never live: capacity − last night's occupancy − held tonight − checked in tonight (§4.7). */
export const estimatedFree = (s: Pick<Shelter, 'capacity' | 'lastNightOccupied'>, c?: ShelterCount) =>
  Math.max(0, s.capacity - s.lastNightOccupied - (c?.held ?? 0) - (c?.checkedIn ?? 0));

const ACTIVE = new Set(['open', 'offered', 'assigned', 'picked']);
export const isActive = (s: Spot) => ACTIVE.has(s.status);
/** The desk's queue: active cases, highest risk first (ties: oldest first). */
export const queue = (spots: readonly Spot[]) =>
  spots.filter(isActive).sort((a, b) => b.risk.total - a.risk.total || a.createdAt.localeCompare(b.createdAt));

const WHO: Record<string, string> = { man: 'man', woman: 'woman', child: 'child', family: 'family' };
/** "1 woman, 2 men (elderly), family of 3". Groups with nobody left in them are not shown. */
export function people(s: Spot): string {
  return s.groups.filter((g) => g.count > 0).map((g) => {
    if (g.category === 'family') return `family of ${g.count}`;
    const noun = g.count === 1 ? WHO[g.category] : g.category === 'man' ? 'men' : g.category === 'woman' ? 'women' : 'children';
    return `${g.count} ${noun}${g.elderly ? ' (elderly)' : ''}`;
  }).join(', ') || 'nobody found';
}

// ---- Compare tab (compareNights): which way is better for each metric, so the verdict is computed, never hand-written.

export type MetricSummary = { metric: string; nrMean: number; nrMin: number; nrMax: number; baseMean: number; baseMin: number; baseMax: number };
type Better = 'higher' | 'lower' | 'neither';
export const METRICS: Record<string, { label: string; better: Better; note?: string }> = {
  highRiskInsideBy1am: { label: 'High-risk people inside by 1 AM', better: 'higher' },
  highRiskReportedBy1am: { label: 'High-risk people reported by 1 AM', better: 'neither', note: 'the same synthetic reports for both' },
  turnedAway: { label: 'People turned away at a shelter', better: 'lower' },
  avgWaitHighRiskMin: { label: 'Average wait for high-risk people (min)', better: 'lower' },
  wastedTrips: { label: 'Wasted trips', better: 'lower' },
  stillOutside4am: { label: 'Still outside at 4 AM', better: 'lower', note: 'people already on a van are not counted' },
  underCountsFixed: { label: 'Under-counts fixed on arrival', better: 'higher' },
  wrongMerges: { label: 'Wrong merges (two people counted as one)', better: 'lower', note: 'the same merging for both' },
  escalations: { label: 'Escalations (a silent van reassigned)', better: 'neither', note: 'the same scripted silent van' },
};
export type Verdict = 'better' | 'worse' | 'same' | 'n/a';
export function verdict(s: MetricSummary): Verdict {
  const m = METRICS[s.metric];
  if (!m || m.better === 'neither') return 'n/a';
  const d = s.nrMean - s.baseMean;
  if (Math.abs(d) < 1e-9) return 'same';
  return (m.better === 'higher' ? d > 0 : d < 0) ? 'better' : 'worse';
}
/** One decimal, without a trailing ".0" (no rounding in our favour: the same rule for both columns). */
export const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
