'use client';

import { useEffect, useRef, useState } from 'react';
import type { Shelter } from '@shared/types';
import Compare from './_components/Compare';
import Player from './_components/Player';
import { HowTo } from '../components/Guide';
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
    <div className="space-y-6">
      <header className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-ink via-night to-[#1d2a52] px-6 py-8 text-white sm:px-10">
        <div aria-hidden="true" className="pointer-events-none absolute -right-16 -top-20 h-60 w-60 rounded-full bg-lamp/20 blur-3xl" />
        <p className="kicker">Replay · no sign-in</p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight sm:text-4xl">Replay a real night</h1>
        <p className="mt-3 max-w-3xl text-slate-300">
          11:40 PM in Old Delhi. The night desk has a list of reports, 3 rescue vans and 15 shelters that are filling up. Watch Night Round
          decide, minute by minute: who to reach first, which bed to hold, which van to send, and what happens when a van goes silent.
        </p>
        <div className="mt-4 grid max-w-3xl gap-2 text-sm sm:grid-cols-2">
          <p className="rounded-xl bg-white/5 px-3 py-2 text-slate-300 ring-1 ring-white/10">
            <b className="text-white">What&apos;s real:</b> the DUSIB shelters, their capacities and last-night occupancy, and that night&apos;s hourly temperatures.
          </p>
          <p className="rounded-xl bg-white/5 px-3 py-2 text-slate-300 ring-1 ring-white/10">
            <b className="text-white">What&apos;s synthetic:</b> the reports (a seeded generator, labelled synthetic). No names, no photos. No AI decides anything: fixed rules do.
          </p>
        </div>
        {devFixture && <p className="mt-3 rounded-lg bg-fuchsia-500/20 px-3 py-1.5 text-sm text-fuchsia-100">Dev fixture mode: local files, not AWS. Never the submitted path.</p>}
        {!started && (
          <div className="mt-6 flex flex-wrap items-center gap-4">
            <button className="btn-accent btn-lg" onClick={() => load()}>
              ▶ Replay a real night
            </button>
            <span className="text-sm text-slate-400">Takes a few seconds · runs on AWS Lambda · no sign-in</span>
          </div>
        )}
      </header>

      {started && (
        <div className="card flex flex-wrap items-end gap-4 p-4 text-sm">
          <label className="space-y-1">
            <span className="label block">Night</span>
            <select className="select" value={date} onChange={(e) => choose(e.target.value, seed, strategy)}>
              {NIGHTS.map((d) => <option key={d} value={d}>{nightLabel(d)}</option>)}
            </select>
          </label>
          <label className="space-y-1">
            <span className="label block">Synthetic reports (seed)</span>
            <select className="select" value={seed} onChange={(e) => choose(date, Number(e.target.value), strategy)}>
              {SEEDS.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
          <fieldset className="space-y-1">
            <legend className="label mb-1 block">Dispatch</legend>
            <div className="inline-flex rounded-xl bg-slate-100 p-1">
              {(['nr', 'base'] as const).map((st) => (
                <label key={st} className={`cursor-pointer rounded-lg px-3 py-1.5 font-medium transition has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-lamp ${strategy === st ? 'bg-white text-ink shadow-sm' : 'text-slate-600 hover:text-ink'}`}>
                  <input type="radio" name="strategy" className="sr-only" checked={strategy === st} onChange={() => choose(date, seed, st)} /> {STRATEGY[st]}
                </label>
              ))}
            </div>
          </fieldset>
          {loading && (
            <span role="status" className="flex items-center gap-2 pb-2 text-slate-600">
              <span className="h-3 w-3 animate-spin rounded-full border-2 border-slate-300 border-t-ink" aria-hidden="true" />
              Asking AWS Lambda (simulateNight)…
            </span>
          )}
        </div>
      )}

      {started && (
        <HowTo title="How to watch this night">
          <p><b>1. Press Play.</b> The night runs from 22:00 to 04:00, one night-minute per second at 60×. Drag the slider to jump.</p>
          <p><b>2. It stops at key moments</b> (a repeat report, a van going silent, a bed released) and explains what happened and why. Press <b>Continue</b>.</p>
          <p><b>3. Read the map:</b> coloured dots are people waiting (blue fine, amber not accepted yet, red stuck), green dots are shelters, pins are vans.</p>
          <p><b>4. Want the big picture?</b> Open <b>Compare the whole night</b> to see Night Round against &ldquo;send the nearest van&rdquo; over 20 nights.</p>
          <p className="text-slate-500">Change the night, the set of synthetic reports (seed) or the dispatch rule above: it replays straight away.</p>
        </HowTo>
      )}

      {error && (
        <p role="alert" className="notice">
          {error} <button className="font-semibold underline" onClick={() => load()}>Try again</button>
        </p>
      )}

      {started && (
        <>
          <div role="tablist" aria-label="View" className="inline-flex rounded-xl bg-slate-200/70 p-1">
            {([['replay', 'Replay'], ['compare', 'Compare the whole night']] as const).map(([id, label]) => (
              <button key={id} role="tab" aria-selected={tab === id} aria-controls={`panel-${id}`} id={`tab-${id}`}
                className={`rounded-lg px-4 py-1.5 text-sm font-semibold transition ${tab === id ? 'bg-white text-ink shadow-sm' : 'text-slate-600 hover:text-ink'}`}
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
                  <p className="mb-3 flex flex-wrap items-center gap-2 text-sm">
                    <b>{nightLabel(answer.date)}</b><span className="muted">·</span>seed {answer.seed}<span className="muted">·</span>
                    <b>{STRATEGY[answer.strategy]}</b>
                    <span className="chip">synthetic reports</span>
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
