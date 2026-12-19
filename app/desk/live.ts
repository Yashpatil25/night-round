// Pure helpers for the live desk (handover §2). Tested in live.test.ts.

/** The night key: the IST evening date (before noon IST counts as the previous evening). Must match `nightOf` in amplify/functions/mutations/handler.ts. */
export const nightOf = (iso: string) => new Date(Date.parse(iso) + (5.5 - 12) * 3600e3).toISOString().slice(0, 10);

/** Keep the newer row by `version`, so an older reply never replaces a newer pushed row. */
export function upsert<T extends { id: string; version: number }>(rows: Record<string, T>, row: T): Record<string, T> {
  const old = rows[row.id];
  return old && old.version > row.version ? rows : { ...rows, [row.id]: row };
}

/** Merge shelter rows by version, keeping only DUSIB shelters (NS codes): yashdev also holds a test row. For first loads and pushed Changes alike. */
export const mergeShelters = <T extends { id: string; version: number }>(rows: Record<string, T>, list: readonly T[]): Record<string, T> =>
  list.filter((s) => /^NS\d+$/.test(s.id)).reduce((acc, s) => upsert(acc, s), rows);

/** A Live replay night that is no longer the running replay: its cases are read-only (stopReplay ended their runs). */
export const replayStopped = (night: string, runningNight: string | null | undefined): boolean =>
  night.startsWith('replay-') && runningNight !== night;

/** onChange rule: ignore Changes with ok = false, or where spot, van and event are all null. */
export const useful = (c: { ok: boolean; spot?: unknown; van?: unknown; event?: unknown } | null | undefined): boolean =>
  !!c && c.ok && !!(c.spot || c.van || c.event);
