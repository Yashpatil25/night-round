// Pure form logic for /report: the keyword fill, the same checks the server makes (shared/api.md submitReport), and the
// reporter's own words for every code. No React, no AWS: tested in report.test.ts.
import { keywordFill } from '@core';
import type { Category, ReportFlags } from '@shared/types';

export type ReportForm = {
  lat: number | null; lng: number | null; place: string;
  category: Category | null; count: number; flags: ReportFlags; note: string;
};
export const EMPTY_FORM: ReportForm = {
  lat: null, lng: null, place: '', category: null, count: 1,
  flags: { elderly: false, injured: false, intoxicated: false, noBlanket: false }, note: '',
};

/** Limits from shared/api.md: the server rejects anything outside them (BAD_REPORT). */
export const LIMITS = { latMin: 28.4, latMax: 28.9, lngMin: 76.8, lngMax: 77.4, placeMax: 120, countMin: 1, countMax: 20, noteMax: 500 } as const;

export const CATEGORY_LABEL: Record<Category, string> = { man: 'A man', woman: 'A woman', child: 'A child', family: 'A family' };
export const FLAG_LABEL: Record<keyof ReportFlags, string> = {
  elderly: 'Elderly', injured: 'Injured or not responding', intoxicated: 'Drunk or high', noBlanket: 'No blanket / very cold',
};

/**
 * The note's keywords (/core keywordFill, never AI) as suggestions: a category it finds replaces the chosen one only
 * when none was chosen yet, and a flag it finds is ticked. It never unticks a box the reporter ticked.
 * Returns the new form and what it changed, so the page can say so.
 */
export function applyKeywords(form: ReportForm): { form: ReportForm; filled: string[] } {
  const fill = keywordFill(form.note);
  const filled: string[] = [];
  let category = form.category;
  if (fill.category && !form.category) { category = fill.category; filled.push(CATEGORY_LABEL[fill.category].toLowerCase()); }
  const flags = { ...form.flags };
  for (const k of Object.keys(flags) as (keyof ReportFlags)[]) {
    if (fill.flags?.[k] && !flags[k]) { flags[k] = true; filled.push(FLAG_LABEL[k].toLowerCase()); }
  }
  return { form: { ...form, category, flags }, filled };
}

/** Field → message, for everything the server would refuse. Empty when the form can be sent. */
export function problems(f: ReportForm): Partial<Record<'location' | 'place' | 'category' | 'count' | 'note', string>> {
  const out: ReturnType<typeof problems> = {};
  if (f.lat === null || f.lng === null || !Number.isFinite(f.lat) || !Number.isFinite(f.lng)) out.location = 'Choose where the person is.';
  else if (f.lat < LIMITS.latMin || f.lat > LIMITS.latMax || f.lng < LIMITS.lngMin || f.lng > LIMITS.lngMax)
    out.location = 'That location is outside Delhi. For other cities, call the local helpline.';
  const place = f.place.trim();
  if (!place) out.place = 'Say where, in a few words (e.g. "Jama Masjid gate 1").';
  else if (place.length > LIMITS.placeMax) out.place = `At most ${LIMITS.placeMax} characters.`;
  if (!f.category) out.category = 'Choose who needs help.';
  if (!Number.isInteger(f.count) || f.count < LIMITS.countMin || f.count > LIMITS.countMax) out.count = `How many people: ${LIMITS.countMin} to ${LIMITS.countMax}.`;
  if (f.note.length > LIMITS.noteMax) out.note = `At most ${LIMITS.noteMax} characters.`;
  return out;
}

/** The mutation's arguments, exactly as the reporter confirmed them (the server never re-runs the fill). */
export function toInput(f: ReportForm) {
  const note = f.note.trim();
  return { lat: f.lat!, lng: f.lng!, place: f.place.trim(), category: f.category!, count: f.count, flags: { ...f.flags }, ...(note ? { note } : {}) };
}

/** One line for the confirm step: "1 woman, elderly, injured". */
export function summary(f: ReportForm): string {
  const who = !f.category ? '?' : f.category === 'family' ? `a family of ${f.count}`
    : `${f.count} ${f.count === 1 ? f.category : f.category === 'man' ? 'men' : f.category === 'woman' ? 'women' : 'children'}`;
  const flags = (Object.keys(f.flags) as (keyof ReportFlags)[]).filter((k) => f.flags[k]).map((k) => FLAG_LABEL[k].toLowerCase());
  return [who, ...flags].join(', ');
}

/** The reporter's words for the server's answer codes and errors (shared/api.md). */
export function explain(codeOrMessage: string): string {
  if (codeOrMessage.startsWith('DAILY_LIMIT')) return 'Online reports are full for today. Please call 14461 (DUSIB helpline) instead.';
  if (codeOrMessage.startsWith('CONFLICT')) return 'Many reports arrived at once. Please press Send again.';
  if (codeOrMessage.startsWith('BAD_REPORT')) return `Something in the report isn't accepted: ${codeOrMessage.replace(/^BAD_REPORT:\s*/, '')}`;
  if (/network|fetch|failed to fetch/i.test(codeOrMessage)) return 'Could not reach the server. Check your connection, or call 14461.';
  return `The report was not sent (${codeOrMessage}). Please try again, or call 14461.`;
}

/** A status token is 16 random bytes in base64url: 22 characters. Anything else can't be one, so don't ask the server. */
export const looksLikeToken = (t: string) => /^[A-Za-z0-9_-]{22}$/.test(t);
