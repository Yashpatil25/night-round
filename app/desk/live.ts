// Pure helpers for the live desk (handover §2). Tested in live.test.ts.

/** The night key: the IST evening date (before noon IST counts as the previous evening). Must match `nightOf` in amplify/functions/mutations/handler.ts. */
export const nightOf = (iso: string) => new Date(Date.parse(iso) + (5.5 - 12) * 3600e3).toISOString().slice(0, 10);

/** Keep the newer row by `version`, so an older reply never replaces a newer pushed row. */
export function upsert<T extends { id: string; version: number }>(rows: Record<string, T>, row: T): Record<string, T> {
  const old = rows[row.id];
  return old && old.version > row.version ? rows : { ...rows, [row.id]: row };
}

/** onChange rule: ignore Changes with ok = false, or where spot, van and event are all null. */
export const useful = (c: { ok: boolean; spot?: unknown; van?: unknown; event?: unknown } | null | undefined): boolean =>
  !!c && c.ok && !!(c.spot || c.van || c.event);
