'use client';

import { useEffect, useRef, useState } from 'react';
import type { Shelter } from '@shared/types';
import Compare from './_components/Compare';
import Player from './_components/Player';
import { DEFAULT_NIGHT, fixtureMode, listShelters, NIGHTS, ReplayError, SEEDS, simulateNight, type SimAnswer, type Strategy } from './_lib/api';

const nightLabel = (d: string) => new Date(`${d}T12:00:00+05:30`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const STRATEGY: Record<Strategy, string> = { nr: 'Night Round', base: 'Nearest van (baseline)' };

export default function Replay() {
  const [date, setDate] = useState(DEFAULT_NIGHT);
  const [seed, setSeed] = useState(1);
  const [strategy, setStrategy] = useState<Strategy>('nr');
  const [tab, setTab] = useState<'replay' | 'compare'>('replay');
  const [answer, setAnswer] = useState<SimAnswer | null>(null);
  const [shelters, setShelters] = useState<Shelter[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const seq = useRef(0);
  const [devFixture, setDevFixture] = useState(false); // read after mount: the server render has no URL
  useEffect(() => setDevFixture(fixtureMode()), []);

  async function load(d = date, s = seed, st = strategy) {
    const mine = ++seq.current;
    setLoading(true);
    setError('');
    try {
      const [a, sh] = await Promise.all([simulateNight(d, s, st), shelters ? Promise.resolve(shelters) : listShelters()]);
      if (mine !== seq.current) return; // the user picked another night, seed or strategy meanwhile: this reply is stale
      setShelters(sh);
      setAnswer(a);
    } catch (e) {
      if (mine === seq.current) setError(e instanceof ReplayError ? e.message : `Something went wrong: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }
  /** After the first replay, changing a choice replays straight away. */
  function choose(d: string, s: number, st: Strategy) {
    setDate(d); setSeed(s); setStrategy(st);
    if (answer || loading) load(d, s, st);
  }

  const started = !!answer || loading;
  const shown = answer && answer.date === date && answer.seed === seed && answer.strategy === strategy;

  return (
    <div className="space-y-4">
      <header className="space-y-2">
        <h1 className="text-2xl font-semibold">Replay a real night</h1>
        <p className="max-w-3xl">
          11:40 PM in Old Delhi. The night desk has a list of reports, 3 rescue vans and 15 shelters that are filling up. Watch Night Round
          decide, minute by minute: who to reach first, which bed to hold, which van to send, and what happens when a van goes silent.
        </p>
        <p className="max-w-3xl text-sm text-slate-600">
          <b>What&apos;s real:</b> the DUSIB shelters, their capacities and last-night occupancy, and that night&apos;s hourly temperatures.{' '}
          <b>What&apos;s synthetic:</b> the reports (a seeded generator, labelled synthetic). No names, no photos. No AI decides anything: fixed rules do.
        </p>
        {devFixture && <p className="rounded bg-fuchsia-50 px-2 py-1 text-sm text-fuchsia-900">Dev fixture mode: local files, not AWS. Never the submitted path.</p>}
      </header>

      {!started && (
        <button className="rounded-lg bg-slate-900 px-6 py-3 text-lg font-semibold text-white shadow hover:bg-slate-700" onClick={() => load()}>
          Replay a real night
        </button>
      )}

      {started && (
        <div className="flex flex-wrap items-end gap-3 text-sm">
          <label>
            <span className="block">Night</span>
            <select className="rounded border border-slate-300 px-2 py-1" value={date} onChange={(e) => choose(e.target.value, seed, strategy)}>
              {NIGHTS.map((d) => <option key={d} value={d}>{nightLabel(d)}</option>)}
            </select>
          </label>
          <label>
            <span className="block">Synthetic reports (seed)</span>
            <select className="rounded border border-slate-300 px-2 py-1" value={seed} onChange={(e) => choose(date, Number(e.target.value), strategy)}>
              {SEEDS.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
          <fieldset className="flex items-center gap-3">
            <legend className="block">Dispatch</legend>
            {(['nr', 'base'] as const).map((st) => (
              <label key={st} className="flex items-center gap-1">
                <input type="radio" name="strategy" checked={strategy === st} onChange={() => choose(date, seed, st)} /> {STRATEGY[st]}
              </label>
            ))}
          </fieldset>
          {loading && <span role="status" className="text-slate-600">Asking AWS Lambda (simulateNight)…</span>}
        </div>
      )}

      {error && (
        <p role="alert" className="rounded bg-amber-50 px-3 py-2 text-amber-900">
          {error} <button className="underline" onClick={() => load()}>Try again</button>
        </p>
      )}

      {started && (
        <>
          <div role="tablist" aria-label="View" className="flex gap-1 border-b border-slate-200">
            {([['replay', 'Replay'], ['compare', 'Compare the whole night']] as const).map(([id, label]) => (
              <button key={id} role="tab" aria-selected={tab === id} aria-controls={`panel-${id}`} id={`tab-${id}`}
                className={`-mb-px rounded-t border px-3 py-1.5 text-sm ${tab === id ? 'border-slate-200 border-b-white bg-white font-semibold' : 'border-transparent text-slate-600'}`}
                onClick={() => setTab(id)}>
                {label}
              </button>
            ))}
          </div>
          <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
            {tab === 'compare' ? <Compare date={date} />
              : answer && shelters ? (
                <>
                  {!shown && <p className="mb-2 text-sm text-slate-600">Loading your new choice; still showing the previous night.</p>}
                  <p className="mb-2 text-sm">
                    <b>{nightLabel(answer.date)}</b> · seed {answer.seed} · <b>{STRATEGY[answer.strategy]}</b> ·{' '}
                    <span className="rounded bg-slate-200 px-1">synthetic reports</span>
                  </p>
                  <Player answer={answer} shelters={shelters} />
                </>
              ) : <p className="text-slate-600">Loading the night from AWS…</p>}
          </div>
        </>
      )}
    </div>
  );
}
