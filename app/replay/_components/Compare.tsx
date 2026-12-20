'use client';

import { useEffect, useRef, useState } from 'react';
import { compareNights, ReplayError, type CompareAnswer } from '../_lib/api';
import { fmt, METRICS, verdict, type Verdict } from '../_lib/timeline';

const HEADLINE = ['highRiskInsideBy1am', 'turnedAway'];
const VERDICT_TEXT: Record<Verdict, string> = { better: 'Night Round better', worse: 'Night Round worse', same: 'the same', 'n/a': '—' };
const VERDICT_CLASS: Record<Verdict, string> = { better: 'chip bg-emerald-50 text-emerald-800', worse: 'chip bg-red-50 text-red-800', same: 'chip', 'n/a': 'text-slate-500' };
const dateLabel = (d: string) => new Date(`${d}T12:00:00+05:30`).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });

/** "Compare the whole night": nearest van vs Night Round over 20 seeds, computed by the compareNights Lambda. */
export default function Compare({ date }: { date: string }) {
  const [data, setData] = useState<CompareAnswer | null>(null);
  const [error, setError] = useState('');
  const seq = useRef(0);

  useEffect(() => {
    const mine = ++seq.current;
    setData(null);
    setError('');
    compareNights(date)
      .then((d) => { if (mine === seq.current) setData(d); }) // ignore a reply for a night the user has left
      .catch((e) => { if (mine === seq.current) setError(e instanceof ReplayError ? e.message : `Could not load the comparison: ${String(e)}`); });
  }, [date]);

  if (error) return <p role="alert" className="notice">{error}</p>;
  if (!data) return <p className="card-pad text-slate-600">Loading the comparison from AWS…</p>;

  const rows = [...data.summary].sort((a, b) => Number(HEADLINE.includes(b.metric)) - Number(HEADLINE.includes(a.metric)));
  const notBetter = rows.filter((s) => ['worse', 'same'].includes(verdict(s)));
  const range = (min: number, max: number) => (min === max ? '' : ` (${fmt(min)}–${fmt(max)})`);

  return (
    <div className="space-y-5">
      <p className="max-w-4xl text-slate-700">
        The same night, <b>{dateLabel(date)}</b>, run {data.rows.length} times with different synthetic reports (seeds 1–{data.rows.length}),
        once with <b>Night Round</b> and once with <b>&ldquo;nearest van&rdquo;</b>: reports in arrival order, the closest free van,
        the nearest shelter without checking its type or its beds. Real shelters and real temperatures; computed by the{' '}
        <code>compareNights</code> Lambda. Mean per night, with the range in brackets. No rounding in our favour.
      </p>
      <div className="card overflow-x-auto">
        <table className="w-full min-w-[36rem] border-collapse text-sm">
          <caption className="sr-only">Night Round compared with nearest van, mean over {data.rows.length} nights</caption>
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs uppercase tracking-wider text-slate-500">
              <th scope="col" className="px-4 py-3">Metric</th>
              <th scope="col" className="px-4 py-3">Night Round</th>
              <th scope="col" className="px-4 py-3">Nearest van</th>
              <th scope="col" className="px-4 py-3">Result</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => {
              const m = METRICS[s.metric], v = verdict(s);
              return (
                <tr key={s.metric} className={`border-b border-slate-100 last:border-0 ${HEADLINE.includes(s.metric) ? 'bg-lamp-soft/60 font-semibold' : ''}`}>
                  <th scope="row" className="px-4 py-2.5 text-left font-[inherit]">
                    {m?.label ?? s.metric}{m?.note && <span className="block text-xs font-normal text-slate-500">{m.note}</span>}
                  </th>
                  <td className="px-4 py-2.5 tabular-nums">{fmt(s.nrMean)}<span className="text-slate-500">{range(s.nrMin, s.nrMax)}</span></td>
                  <td className="px-4 py-2.5 tabular-nums">{fmt(s.baseMean)}<span className="text-slate-500">{range(s.baseMin, s.baseMax)}</span></td>
                  <td className="px-4 py-2.5"><span className={VERDICT_CLASS[v]}>{VERDICT_TEXT[v]}</span></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <section aria-labelledby="not-better" className="card-pad text-sm">
        <h3 id="not-better" className="section-title mb-2">Where Night Round is not better</h3>
        {notBetter.length === 0 ? <p>On this night, every compared metric is better with Night Round.</p> : (
          <ul className="list-disc space-y-1 pl-5 text-slate-700">
            {notBetter.map((s) => (
              <li key={s.metric}>
                {METRICS[s.metric]?.label ?? s.metric}: {fmt(s.nrMean)} with Night Round vs {fmt(s.baseMean)} with nearest van
                {verdict(s) === 'same' ? ' (no difference).' : '.'}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="assumptions" className="card-pad text-sm">
        <h3 id="assumptions" className="section-title mb-2">What the simulation assumes</h3>
        <ul className="list-disc space-y-1 pl-5 text-slate-700">
          <li>The reports are <b>synthetic</b> (a seeded generator, weighted towards the areas where deaths were recorded). Shelters, capacities, last-night occupancy and hourly temperatures are real.</li>
          <li>Nearest van has no automatic escalation: we assume the operator notices a silent van after <b>30 minutes</b>. It holds no beds.</li>
          <li>A van accepts <b>1 minute</b> after an offer (unless it is the scripted silent van).</li>
          <li>Travel is straight-line distance × 1.4 at 20 km/h, not real routes.</li>
          <li>A person who refuses accepts at the re-check.</li>
          <li>&ldquo;High risk&rdquo; (score 50 or more) is judged once, at the first report, without the waiting points; only people first reported before 1 AM count.</li>
          <li>&ldquo;Still outside at 4 AM&rdquo; doesn&apos;t count people already on a van.</li>
          <li>Free beds are estimated from DUSIB&apos;s last nightly report, never live.</li>
        </ul>
      </section>
    </div>
  );
}
