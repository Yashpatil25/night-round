import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import weather from '../../../data/weather/replay-nights.json';

/** The Live replay run (shared/api.md startReplay), one item in the SimCache table. */
export type ReplayRun = {
  night: string; date: string; seed: number; timeScale: number; reports: number; vans: string[];
  startedAt: string; nightStart: string; endsAt: string; stoppedAt?: string;
  humanVan?: string; // a van played by a person (no stand-in crew, real-time offer waits); absent when every van has a stand-in
  sent?: number; scriptSent?: number; // the feeder's progress, so a re-invoked feeder carries on where it was
};
export const RUN_KEY = 'replay#current';
export const NIGHT_MIN = 6 * 60; // 22:00 → 04:00 IST
export const isReplayNight = (night: string) => night.startsWith('replay-');
export const nightStartOf = (date: string) => new Date(`${date}T22:00:00+05:30`).toISOString();
export const running = (run: ReplayRun | undefined, realMs = Date.now()): run is ReplayRun =>
  !!run && !run.stoppedAt && Date.parse(run.endsAt) > realMs;

/**
 * The replay clock: the replayed night's own time. Every timestamp written for a replay night uses it, so the 30-min
 * merge window, the risk wait term and the desk log read as on the real night, while the lifecycle's waits (real
 * seconds × timeScale) stay in step. A stopped run's clock stops at stoppedAt.
 */
export function clockMs(run: ReplayRun, realMs: number): number {
  const until = run.stoppedAt ? Math.min(realMs, Date.parse(run.stoppedAt)) : realMs;
  return Date.parse(run.nightStart) + (until - Date.parse(run.startedAt)) / run.timeScale;
}

/** The time to write for `night`: the replay clock for the run's own night, the wall clock otherwise. */
export function timeFor(run: ReplayRun | undefined, night: string, realMs = Date.now()): string {
  return run && run.night === night ? new Date(clockMs(run, realMs)).toISOString() : new Date(realMs).toISOString();
}

// §6.5: TIME_SCALE is 1 in real use. Synthetic spots outside a replay run (integration tests) keep 1/60.
export const SYNTHETIC_TIME_SCALE = 1 / 60;
export function timeScaleFor(run: ReplayRun | undefined, spot: { night: string; synthetic?: boolean }): number {
  if (run && run.night === spot.night) return run.timeScale;
  return spot.synthetic ? SYNTHETIC_TIME_SCALE : 1;
}

/** That night's archived hourly temperature (Open-Meteo archive) at a replay-clock time, or null outside the file. */
export function archivedTempC(date: string, iso: string): number | null {
  const ist = new Date(Date.parse(iso) + 5.5 * 3600e3).toISOString().slice(0, 13); // "YYYY-MM-DDTHH" in IST
  const c = (weather.nights as Record<string, Record<string, number>>)[date]?.[`${ist}:00+05:30`];
  return typeof c === 'number' ? c : null;
}

// One read per container every few seconds at most: the clock fields never change during a run, only stoppedAt does.
let cache: { run?: ReplayRun; at: number } | undefined;
export async function currentRun(db: DynamoDBDocumentClient, table: string, maxAgeMs = 5000): Promise<ReplayRun | undefined> {
  if (cache && Date.now() - cache.at < maxAgeMs) return cache.run;
  const r = await db.send(new GetCommand({ TableName: table, Key: { key: RUN_KEY }, ConsistentRead: true }));
  cache = { run: r.Item as ReplayRun | undefined, at: Date.now() };
  return cache.run;
}

/** The time to write for `night` (reads the run only for replay nights). */
export async function nowFor(db: DynamoDBDocumentClient, table: string, night: string): Promise<string> {
  return timeFor(isReplayNight(night) ? await currentRun(db, table) : undefined, night);
}
