import { LIVE_SERVICE, SIM_SERVICE } from '@core';
import type { DeskEvent } from '@shared/types';
import type { SimAnswer } from '../_lib/api';

const LIVE_STEPS = [...new Set(Object.values(LIVE_SERVICE))];

/** "How this runs on AWS" (R8): what ran for this replay, and which service does each step in Live mode on /desk. */
export default function AwsPanel({ answer, current }: { answer?: SimAnswer; current?: DeskEvent }) {
  const live = current ? LIVE_SERVICE[current.kind] : undefined;
  return (
    <section aria-labelledby="aws-h" className="rounded border border-slate-200 bg-white p-4 text-sm">
      <h2 id="aws-h" className="text-base font-semibold">How this runs on AWS</h2>
      <ol className="mt-2 list-decimal space-y-1 pl-5">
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
      <h3 className="mt-3 font-semibold">In Live mode (the night desk), each step runs on its own service</h3>
      {current && (
        <p className="mt-1 rounded bg-sky-50 px-2 py-1" aria-live="polite">
          Now: <span className="text-slate-700">{current.text}</span>
          {live && <> → Live: <b>{live}</b></>}
        </p>
      )}
      <ul className="mt-2 flex flex-wrap gap-1">
        {LIVE_STEPS.map((s) => (
          <li key={s} className={`rounded border px-2 py-0.5 ${s === live ? 'border-sky-600 bg-sky-100 font-medium' : 'border-slate-200 text-slate-600'}`}>{s}</li>
        ))}
      </ul>
      <p className="mt-2 text-slate-600">
        Travel times in this replay are straight-line distance × 1.4 at 20 km/h, which keeps it free; they are not Amazon Location routes.
      </p>
    </section>
  );
}
