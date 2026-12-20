import { LIVE_SERVICE, SIM_SERVICE } from '@core';
import type { DeskEvent } from '@shared/types';
import type { SimAnswer } from '../_lib/api';

const LIVE_STEPS = [...new Set(Object.values(LIVE_SERVICE))];

/** "How this runs on AWS" (R8): what ran for this replay, and which service does each step in Live mode on /desk. */
export default function AwsPanel({ answer, current }: { answer?: SimAnswer; current?: DeskEvent }) {
  const live = current ? LIVE_SERVICE[current.kind] : undefined;
  return (
    <section aria-labelledby="aws-h" className="card-pad border-l-4 border-l-lamp text-sm">
      <h2 id="aws-h" className="flex items-center gap-2 section-title"><span className="chip bg-ink text-lamp">AWS</span> How this runs on AWS</h2>
      <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-slate-700">
        <li>This page is served by <b>AWS Amplify Hosting</b>.</li>
        <li>
          <b>Replay</b> calls <b>AWS AppSync</b> (GraphQL, public API key), which runs the <b>AWS Lambda</b> function{' '}
          <code>simulateNight</code>. It reads the real DUSIB shelters from <b>Amazon DynamoDB</b> and runs Night Round&apos;s fixed
          rules (no AI) over the whole night.
        </li>
        <li>
          The result is cached in <b>DynamoDB</b> per night, seed and strategy, so a repeat click costs nothing.
          {answer && (
            <span className="text-slate-600">
              {' '}This answer: {answer.cached ? 'served from the DynamoDB cache' : 'computed just now by Lambda'} · engine{' '}
              <code>{answer.engine}</code> · computed {new Date(answer.computedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST.
            </span>
          )}
        </li>
        <li>Your browser only plays the result back. Every event below is tagged &ldquo;{SIM_SERVICE}&rdquo;.</li>
      </ol>
      <h3 className="mt-4 font-semibold text-ink">In Live mode (the night desk), each step runs on its own service</h3>
      {current && (
        <p className="mt-2 rounded-xl bg-sky-50 px-3 py-2" aria-live="polite">
          Now: <span className="text-slate-700">{current.text}</span>
          {live && <> → Live: <b>{live}</b></>}
        </p>
      )}
      <ul className="mt-3 flex flex-wrap gap-1.5">
        {LIVE_STEPS.map((s) => (
          <li key={s} className={`rounded-full border px-3 py-1 text-xs transition ${s === live ? 'border-sky-600 bg-sky-600 font-semibold text-white' : 'border-slate-200 text-slate-600'}`}>{s}</li>
        ))}
      </ul>
      <p className="mt-3 text-xs text-slate-500">
        Travel times in this replay are straight-line distance × 1.4 at 20 km/h, which keeps it free; they are not Amazon Location routes.
      </p>
    </section>
  );
}
