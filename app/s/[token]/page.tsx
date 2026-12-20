'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { getStatus, type Status } from '../../report/_lib/api';
import { looksLikeToken } from '../../report/_lib/report';
import { Steps } from '../../components/Guide';

/** Where a status line sits on the usual path; null for any other line (a refusal, nobody found), which shows no steps. */
const STAGES = ['Reported', 'Van on the way', 'Picked up', 'Inside'];
function stageOf(line: string): number | null {
  if (/inside\.$/i.test(line)) return 3;
  if (/^picked up/i.test(line)) return 2;
  if (/is on the way\.$/i.test(line)) return 1;
  if (/^reported\./i.test(line)) return 0;
  return null;
}

/** shared/api.md: polling every 30 s is fine (one index query + one read, not capped). */
const POLL_MS = 30_000;
const when = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * /s/[token]: the reporter's one status line (§4.6), nothing else: no place, no people, no van or shelter.
 * Polls until the case is closed for the night (`done`).
 */
export default function StatusPage() {
  const { token: raw } = useParams<{ token: string }>();
  const token = decodeURIComponent(raw ?? '');
  const valid = looksLikeToken(token);
  const [status, setStatus] = useState<Status | null | undefined>(undefined); // undefined: not loaded yet; null: unknown token
  const [offline, setOffline] = useState(false);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (!valid) return;
    let stopped = false;
    async function poll() {
      try {
        const s = await getStatus(token);
        if (stopped) return;
        setStatus(s);
        setOffline(false);
        setCheckedAt(new Date());
        if (!s || s.done) return; // unknown token, or closed for the night: nothing more will change
      } catch {
        if (stopped) return;
        setOffline(true); // keep the last line on screen and try again
      }
      timer.current = setTimeout(poll, POLL_MS);
    }
    // Check again straight away when the reporter comes back to the tab.
    const onVisible = () => { if (document.visibilityState === 'visible' && !stopped) { clearTimeout(timer.current); poll(); } };
    poll();
    document.addEventListener('visibilitychange', onVisible);
    return () => { stopped = true; clearTimeout(timer.current); document.removeEventListener('visibilitychange', onVisible); };
  }, [token, valid]);

  const notFound = !valid || status === null;

  return (
    <div className="mx-auto max-w-md space-y-5 pt-8 text-center">
      <h1 className="kicker !text-amber-600">Your report</h1>
      {notFound ? (
        <div className="card-pad space-y-2">
          <p className="text-xl font-semibold text-ink">We can&apos;t find this report.</p>
          <p className="text-sm text-slate-600">Check that the link is complete. If you need help now, call <a className="underline" href="tel:14461">14461</a>.</p>
        </div>
      ) : status === undefined ? (
        <p className="text-slate-600" role="status">Checking…</p>
      ) : (
        <div className="space-y-4">
          {stageOf(status.statusLine) !== null && (
            <div className="flex justify-center"><Steps label="Report progress" steps={STAGES} current={stageOf(status.statusLine)! === 3 ? 4 : stageOf(status.statusLine)!} /></div>
          )}
          <p role="status" aria-live="polite" className={`rounded-3xl px-6 py-10 text-2xl font-bold shadow-sm ${status.done ? 'bg-emerald-600 text-white' : 'bg-ink text-white'}`}>
            {status.statusLine}
          </p>
          <p className="text-sm text-slate-600">
            Updated {when(status.updatedAt)}.{' '}
            {status.done ? 'This report is closed for the night. Thank you for reporting.' : 'This page checks again every 30 seconds.'}
          </p>
          {offline && <p className="text-sm text-amber-800">Can&apos;t reach the server right now; showing the last update{checkedAt ? ` (checked ${when(checkedAt.toISOString())})` : ''}.</p>}
        </div>
      )}
      <p className="text-xs text-slate-500">
        Only this one line is shown, for the person&apos;s privacy: no location, names or photos. Injured or not responding? Call <a className="underline" href="tel:112">112</a>.
      </p>
      <Link className="btn-ghost" href="/report">Report someone else</Link>
    </div>
  );
}
