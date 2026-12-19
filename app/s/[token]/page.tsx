'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { getStatus, type Status } from '../../report/_lib/api';
import { looksLikeToken } from '../../report/_lib/report';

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
    <div className="mx-auto max-w-md space-y-4 pt-6 text-center">
      <h1 className="text-sm font-medium uppercase tracking-wide text-slate-600">Your report</h1>
      {notFound ? (
        <div className="space-y-2">
          <p className="text-xl">We can&apos;t find this report.</p>
          <p className="text-sm text-slate-600">Check that the link is complete. If you need help now, call <a className="underline" href="tel:14461">14461</a>.</p>
        </div>
      ) : status === undefined ? (
        <p className="text-slate-600" role="status">Checking…</p>
      ) : (
        <div className="space-y-3">
          <p role="status" aria-live="polite" className={`rounded-lg border px-4 py-6 text-2xl font-semibold ${status.done ? 'border-green-300 bg-green-50' : 'border-slate-200 bg-white'}`}>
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
      <Link className="text-sm underline" href="/report">Report someone else</Link>
    </div>
  );
}
