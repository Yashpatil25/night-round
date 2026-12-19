'use client';
// /replay's only data source in the submitted app is AWS (R8): the simulateNight / compareNights Lambdas through
// AppSync with the public API key, and the shelters from DynamoDB. The /core fixtures are a dev-only stand-in
// (`?source=fixture` outside production), with exactly the API's shapes.
import { generateClient } from 'aws-amplify/data';
import type { Schema } from '../../../amplify/data/resource';
import type { Shelter } from '@shared/types';
import type { MetricSummary } from './timeline';

export type Strategy = 'nr' | 'base';
/** The fixed set the Lambda accepts (shared/api.md): 3 archived nights × seeds 1–20, all precomputed and cached. */
export const NIGHTS = ['2026-01-06', '2026-01-08', '2026-01-12'] as const;
export const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);
export const DEFAULT_NIGHT = '2026-01-06';

export type SimAnswer = { date: string; seed: number; strategy: Strategy; night: string; engine: string; cached: boolean;
  computedAt: string; metrics: Record<string, number>; timeline: unknown };
export type CompareAnswer = { date: string; engine: string; rows: { seed: number; nr: Record<string, number>; base: Record<string, number> }[];
  summary: MetricSummary[] };

/** A failure in plain words; the Lambda's codes (DAILY_LIMIT, bad input) are explained, not shown raw. */
export class ReplayError extends Error {}
function plain(errors: { message: string }[] | undefined): never {
  const msg = errors?.map((e) => e.message).join('; ') || 'No answer from the server.';
  if (msg.includes('DAILY_LIMIT'))
    throw new ReplayError('Today\'s free fresh runs are used up. Already-computed nights still play; try another night or seed, or come back after midnight IST.');
  if (/network|fetch/i.test(msg)) throw new ReplayError('Could not reach AWS. Check your connection and try again.');
  throw new ReplayError(msg);
}

let client: ReturnType<typeof generateClient<Schema>> | undefined;
const api = () => (client ??= generateClient<Schema>({ authMode: 'apiKey' })); // after ConfigureAmplify (root layout)

export const fixtureMode = () =>
  process.env.NODE_ENV !== 'production' && typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('source') === 'fixture';

export async function simulateNight(date: string, seed: number, strategy: Strategy): Promise<SimAnswer> {
  if (fixtureMode()) {
    if (date !== '2026-01-06' || seed !== 1) throw new ReplayError('Fixture mode has only 6 Jan, seed 1.');
    const f = strategy === 'nr'
      ? await import('../../../core/fixtures/simulateNight-2026-01-06-s1-nr.json')
      : await import('../../../core/fixtures/simulateNight-2026-01-06-s1-base.json');
    return f.default as unknown as SimAnswer;
  }
  const r = await api().queries.simulateNight({ date, seed, strategy });
  if (r.errors?.length || !r.data) plain(r.errors);
  return r.data as unknown as SimAnswer;
}

export async function compareNights(date: string): Promise<CompareAnswer> {
  if (fixtureMode()) {
    const f = date === '2026-01-08' ? await import('../../../core/fixtures/compareNights-2026-01-08.json')
      : date === '2026-01-12' ? await import('../../../core/fixtures/compareNights-2026-01-12.json')
      : await import('../../../core/fixtures/compareNights-2026-01-06.json');
    return f.default as unknown as CompareAnswer;
  }
  const r = await api().queries.compareNights({ date });
  if (r.errors?.length || !r.data) plain(r.errors);
  return r.data as unknown as CompareAnswer;
}

/** The district's DUSIB shelters from DynamoDB (public read). Only NS codes: sandbox tables can hold test rows. */
export async function listShelters(): Promise<Shelter[]> {
  if (fixtureMode()) return (await import('../../../data/shelters.json')).default as unknown as Shelter[];
  const out: Shelter[] = [];
  let nextToken: string | null | undefined;
  do {
    const r = await api().models.Shelter.list({ nextToken, limit: 100 });
    if (r.errors?.length) plain(r.errors);
    out.push(...(r.data as unknown as Shelter[]));
    nextToken = r.nextToken;
  } while (nextToken);
  return out.filter((s) => /^NS\d+$/.test(s.id)).sort((a, b) => a.id.localeCompare(b.id));
}
