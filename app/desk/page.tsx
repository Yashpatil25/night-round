'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { CONNECTION_STATE_CHANGE, ConnectionState, generateClient } from 'aws-amplify/data';
import { Hub } from 'aws-amplify/utils';
import type { Schema } from '../../amplify/data/resource';
import Map, { type MapPoint } from '../components/Map';
import { HowTo } from '../components/Guide';
import { whoAmI, type Who } from '../lib/session';
import { mergeShelters, nightOf, replayStopped, upsert, useful } from './live';

type Spot = Schema['SpotRow']['type'];
type Van = Schema['VanRow']['type'];
type Shelter = Schema['ShelterRow']['type'];
type Ev = Schema['EventRow']['type'];
type Change = Schema['Change']['type'];
type Page<T> = { data: T[]; nextToken?: string | null; errors?: { message: string }[] };

let client: ReturnType<typeof generateClient<Schema>> | undefined;
const api = () => (client ??= generateClient<Schema>({ authMode: 'userPool' })); // after Amplify.configure has run

async function all<T>(page: (nextToken?: string | null) => Promise<Page<T>>): Promise<T[]> {
  const out: T[] = [];
  let token: string | null | undefined;
  do {
    const r = await page(token);
    if (r.errors?.length) throw new Error(r.errors.map((e) => e.message).join('; '));
    out.push(...r.data);
    token = r.nextToken;
  } while (token);
  return out;
}

const ACTIVE = new Set(['open', 'offered', 'assigned', 'picked']);
const NOTICE = new Set(['notice', 'amber', 'red_no_van', 'red_no_bed']);
const CODE_TEXT: Record<string, string> = {
  ALREADY_TAKEN: 'another van already accepted it',
  NOT_OFFERED: 'it is no longer waiting for that van',
  NOT_BLOCKED: 'the van is not blocked',
  DEMO_SYNTHETIC_ONLY: 'demo accounts can act only on the Live replay’s synthetic cases',
  REAL_CASES_ACTIVE: 'A real case is still open. Close it before starting a replay.',
};
const hhmm = (t: string) => new Date(t).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
const free = (s: Shelter) => Math.max(0, s.capacity - s.lastNightOccupied - s.held - s.checkedIn);
const people = (s: Spot) => s.groups.map((g) => `${g.count} ${g.category}${g.elderly ? ' (elderly)' : ''}`).join(', ');
const alertColor = (s: Spot) => (s.alert.startsWith('red') ? '#dc2626' : s.alert === 'amber' ? '#d97706' : '#2563eb');

export default function Desk() {
  const [who, setWho] = useState<Who | null | undefined>(undefined);
  const [nightInput, setNightInput] = useState(() => nightOf(new Date().toISOString()));
  const [night, setNight] = useState(nightInput);
  const nightRef = useRef(night);
  const seq = useRef(0);
  const [spots, setSpots] = useState<Record<string, Spot>>({});
  const [vans, setVans] = useState<Record<string, Van>>({});
  const [shelters, setShelters] = useState<Record<string, Shelter>>({});
  const [events, setEvents] = useState<Ev[]>([]);
  const [conn, setConn] = useState('Connecting');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState('');
  const [stopped, setStopped] = useState(false); // a stopped Live replay night: no case actions
  const [route, setRoute] = useState<{ spotId: string; line: [number, number][]; text: string; attribution?: string } | null>(null);

  useEffect(() => { whoAmI().then(setWho); }, []);
  const isDesk = !!who?.groups.includes('desk');

  const addEvents = useCallback((rows: Ev[]) => setEvents((prev) => {
    const byId = new globalThis.Map(prev.map((e) => [e.id, e]));
    rows.forEach((e) => byId.set(e.id, e));
    return [...byId.values()].sort((a, b) => b.t.localeCompare(a.t)).slice(0, 200);
  }), []);

  const apply = useCallback((c: Change | null | undefined) => {
    if (!c || !useful(c)) return; // handover §2: ignore ok = false, and Changes with no spot, van or event
    if (c.spot && c.spot.night === nightRef.current) setSpots((p) => upsert(p, c.spot!));
    if (c.van) setVans((p) => upsert(p, c.van!));
    if (c.shelters?.length) setShelters((p) => mergeShelters(p, c.shelters!));
    if (c.event && c.event.night === nightRef.current) addEvents([c.event]);
    // stopReplay (or the run's 04:00 end) frees the run's busy vans; that push is the live "stopped" signal.
    // shortcut: a stop with no busy van sends no van_freed, so the page learns it on the next load (reload, reconnect, night change).
    if (c.event?.kind === 'van_freed' && c.event.night === nightRef.current && replayStopped(c.event.night, null)) setStopped(true);
  }, [addEvents]);

  // Merges by version into what is on screen, so a slow reply never undoes a newer pushed row.
  const load = useCallback(async (n: string) => {
    const mine = ++seq.current;
    try {
      const m = api().models;
      const [sp, vs, sh, ev, run] = await Promise.all([
        // shortcut: scans the Spot table with a night filter; add a night index if nights grow past a few thousand spots.
        all<Spot>((nextToken) => m.Spot.list({ filter: { night: { eq: n } }, limit: 1000, nextToken }) as Promise<Page<Spot>>),
        all<Van>((nextToken) => m.Van.list({ nextToken }) as Promise<Page<Van>>),
        all<Shelter>((nextToken) => m.Shelter.list({ nextToken }) as Promise<Page<Shelter>>),
        // shortcut: the latest 200 events only; page back if the desk needs the whole night's log.
        m.Event.listEventByNightAndT({ night: n }, { sortDirection: 'DESC', limit: 200 }) as Promise<Page<Ev>>,
        replayStopped(n, null) ? api().queries.getReplay() : null,
      ]);
      if (mine !== seq.current || n !== nightRef.current) return; // a newer load, or another night
      if (ev.errors?.length) throw new Error(ev.errors.map((e) => e.message).join('; '));
      setSpots((p) => sp.reduce((acc, s) => upsert(acc, s), p));
      setVans((p) => vs.reduce((acc, v) => upsert(acc, v), p));
      setShelters((p) => mergeShelters(p, sh));
      addEvents(ev.data);
      // getReplay failed: keep the stopped state as it was, so a running replay is never shown as stopped on an error.
      if (!run?.errors?.length) setStopped(replayStopped(n, run ? run.data?.night : n));
    } catch (e) {
      setMessage(`Could not load the night: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, [addEvents]);

  // A new night starts empty.
  useEffect(() => {
    nightRef.current = night;
    setSpots({});
    setEvents([]);
    setMessage('');
    setStopped(false);
    setRoute(null);
    if (isDesk) load(night);
  }, [night, isDesk, load]);

  // Live pushes. A push sent while the socket is down is never redelivered, so reload on every reconnect.
  useEffect(() => {
    if (!isDesk) return;
    const sub = api().subscriptions.onChange().subscribe({
      next: apply,
      error: (e: unknown) => setMessage(`Live updates stopped: ${e instanceof Error ? e.message : JSON.stringify(e)}`),
    });
    const stop = Hub.listen('api', ({ payload }) => {
      if (payload.event !== CONNECTION_STATE_CHANGE) return;
      const state = (payload.data as { connectionState: string }).connectionState;
      setConn(state);
      if (state === ConnectionState.Connected) load(nightRef.current);
    });
    return () => { sub.unsubscribe(); stop(); };
  }, [isDesk, apply, load]);

  async function act(label: string, run: () => Promise<{ data?: Change | null; errors?: { message: string }[] }>) {
    setBusy(label);
    setMessage('');
    try {
      const r = await run();
      if (r.errors?.length) setMessage(`${label}: ${r.errors.map((e) => e.message).join('; ')}`);
      else if (!r.data?.ok) setMessage(`${label}: not done, ${CODE_TEXT[r.data?.code ?? ''] ?? r.data?.code ?? 'no reply'}.`);
      else apply(r.data);
    } catch (e) {
      setMessage(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy('');
    }
  }

  async function showRoute(s: Spot) {
    setBusy('Route');
    setMessage('');
    try {
      const r = await api().queries.getRoute({ spotId: s.id });
      const d = r.data;
      if (r.errors?.length || !d?.ok) { setMessage(`Route: ${r.errors?.map((e) => e.message).join('; ') ?? CODE_TEXT[d?.code ?? ''] ?? d?.code ?? 'no reply'}`); return; }
      const line = (typeof d.path === 'string' ? JSON.parse(d.path) : d.path) as [number, number][];
      const how = d.source === 'location' ? 'by car (Amazon Location, routing © HERE)'
        : `straight-line sketch (${d.code === 'DAILY_LIMIT' ? 'today’s 200 routes are used up' : 'routing unavailable'})`;
      setRoute({ spotId: s.id, line, text: `Route for ${s.place}: van ${d.vanId} → spot → ${d.shelterId}, ${d.distanceKm} km, about ${d.durationMin} min, ${how}.`,
        attribution: d.source === 'location' ? 'Routing © HERE' : undefined });
    } catch (e) {
      setMessage(`Route: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy('');
    }
  }

  async function loadRunningReplay() {
    const r = await api().queries.getReplay();
    if (r.data?.night) { setNightInput(r.data.night); setNight(r.data.night); } else setMessage('No Live replay is running.');
  }

  if (who === undefined) return <p className="text-center text-slate-500">Checking sign-in…</p>;
  if (!who) return <p className="card-pad mx-auto max-w-md text-center"><Link className="btn-primary" href="/login">Sign in</Link> <span className="mt-2 block text-slate-600">to use the night desk.</span></p>;
  if (!isDesk) return <p className="card-pad mx-auto max-w-md">This page is for the night desk. You are signed in as {who.email}{who.vanId && <> (<Link className="underline" href="/van">van {who.vanId}</Link>)</>}.</p>;

  const spotList = Object.values(spots).sort((a, b) =>
    Number(ACTIVE.has(b.status)) - Number(ACTIVE.has(a.status)) || b.risk.total - a.risk.total);
  const vanList = Object.values(vans).sort((a, b) => a.id.localeCompare(b.id));
  const shelterList = Object.values(shelters);
  const notices = events.filter((e) => NOTICE.has(e.kind)).slice(0, 8);
  const points: MapPoint[] = [
    ...shelterList.map((s) => ({ id: s.id, lat: s.lat, lng: s.lng, color: '#16a34a', radius: 5,
      label: `${s.id} ${s.name}: about ${free(s)} beds free (estimated from DUSIB’s last nightly report, ${s.occupancyDate})` })),
    ...spotList.filter((s) => ACTIVE.has(s.status)).map((s) => ({ id: s.id, lat: s.lat, lng: s.lng, color: alertColor(s), radius: 9,
      label: `${s.place}: risk ${Math.round(s.risk.total)}, ${s.status}${s.alert !== 'none' ? `, ${s.alert}` : ''}` })),
    ...vanList.map((v) => ({ id: v.id, lat: v.lat, lng: v.lng, pin: true, label: `${v.id}: ${v.status}, ${v.onboard}/${v.seats} on board` })),
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end gap-3">
        <div className="mr-auto">
          <p className="kicker !text-amber-600">Night of {night}</p>
          <h1 className="page-title">Night desk</h1>
        </div>
        <form className="flex items-end gap-2" onSubmit={(e: FormEvent) => { e.preventDefault(); setNight(nightInput.trim()); }}>
          <label className="space-y-1 text-sm">
            <span className="label block">Night</span>
            <input className="field w-36 py-1.5" value={nightInput} onChange={(e) => setNightInput(e.target.value)} />
          </label>
          <button className="btn-ghost">Show</button>
        </form>
        <button className="btn-ghost" onClick={loadRunningReplay}>Running replay</button>
        <span role="status" className={`chip py-1.5 ${conn === ConnectionState.Connected ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-800'}`}>
          <span className={`dot ${conn === ConnectionState.Connected ? 'animate-pulse bg-emerald-500' : 'bg-amber-500'}`} aria-hidden="true" />
          {conn === ConnectionState.Connected ? 'Live' : `Not live (${conn})`}
        </span>
      </div>
      {message && <p role="alert" className="notice">{message}</p>}

      <HowTo title="How the night desk works">
        <p><b>Cases</b> are people reported tonight, highest risk first. The number is the risk score (50 or more is high risk); the coloured edge is the alert: <b className="text-blue-700">blue</b> fine, <b className="text-amber-700">amber</b> a van hasn&apos;t accepted in 3 minutes, <b className="text-red-700">red</b> no van or no fitting bed.</p>
        <p><b>The system acts by itself:</b> it holds a bed of the right type, offers the job to the nearest free van, and reassigns it if the van stays silent. You step in only when asked.</p>
        <p><b>Your buttons:</b> <i>accepted by phone</i> when a crew calls in instead of tapping, <i>Mark available</i> when a paused van is ready again, and <i>Route</i> to draw a case&apos;s drive (van → person → shelter) on the map.</p>
        <p className="text-slate-500">Pick another night with the Night box, or &ldquo;Running replay&rdquo; to jump to the Live replay.</p>
      </HowTo>

      {notices.length > 0 && (
        <section aria-label="Notices" className="rounded-2xl border border-amber-200 bg-amber-50 p-4">
          <h2 className="section-title text-amber-900">⚠ Notices</h2>
          <ul className="mt-1 space-y-0.5 text-sm text-amber-900">{notices.map((e) => <li key={e.id}><span className="font-mono text-xs">{hhmm(e.t)}</span> {e.text}</li>)}</ul>
        </section>
      )}

      <div className="grid gap-5 lg:grid-cols-2">
        <div className="space-y-1">
          <Map points={points} line={route?.line} lineAttribution={route?.attribution} className="h-[28rem] w-full rounded-2xl border border-slate-200" />
          <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
            <span><i className="dot mr-1 bg-green-600" />shelters</span>
            <span><i className="dot mr-1 bg-blue-600" /><i className="dot mr-1 bg-amber-600" /><i className="dot mr-1 bg-red-600" />open cases (by alert)</span>
            <span>📍 vans</span>
            <span className="muted">Hover a dot for details.</span>
          </p>
          {route && <p className="rounded-xl bg-violet-50 px-3 py-2 text-sm text-violet-900" role="status">{route.text}</p>}
        </div>
        <section aria-label="Vans" className="space-y-2">
          <h2 className="section-title">Vans</h2>
          {vanList.length === 0 && <p className="card-pad text-sm text-slate-600">No vans.</p>}
          {vanList.map((v) => (
            <div key={v.id} className={`card flex flex-wrap items-center gap-2 p-3 text-sm ${v.status === 'blocked' ? 'border-red-200 bg-red-50/50' : ''}`}>
              <b className="text-ink">{v.id}</b>
              <span className={`chip ${v.status === 'blocked' ? 'bg-red-100 text-red-700' : v.status === 'idle' ? 'bg-emerald-50 text-emerald-700' : 'bg-sky-50 text-sky-700'}`}>{v.status}</span>
              <span>{v.onboard}/{v.seats} on board</span>
              {v.spotId && <span className="text-slate-600">case {spots[v.spotId]?.place ?? v.spotId}</span>}
              {v.status === 'blocked' && (
                <button className="btn-success ml-auto py-1.5" disabled={!!busy} title="The crew is ready again: allow new jobs"
                  onClick={() => act(`Mark ${v.id} available`, () => api().mutations.vanAvailable({ vanId: v.id }))}>
                  Mark available
                </button>
              )}
            </div>
          ))}
        </section>
      </div>

      <section aria-label="Cases" className="space-y-2">
        <h2 className="section-title">Cases, highest risk first <span className="chip ml-1">{spotList.filter((s) => ACTIVE.has(s.status)).length} open</span></h2>
        {spotList.length === 0 && <p className="card-pad text-sm text-slate-600">No cases for night {night} yet. New reports appear here on their own; to see a demo, press <b>Running replay</b>.</p>}
        {stopped && <p role="status" className="rounded-xl bg-slate-200/70 px-4 py-3 text-sm">Replay stopped. Its cases are read-only: the run ended them, and its vans were freed.</p>}
        {spotList.map((s) => (
          <article key={s.id} className={`card border-l-4 p-4 text-sm ${ACTIVE.has(s.status) ? '' : 'opacity-60'}`} style={{ borderLeftColor: ACTIVE.has(s.status) ? alertColor(s) : '#cbd5e1' }}>
            <div className="flex flex-wrap items-center gap-2">
              <span className={`grid h-9 min-w-9 place-items-center rounded-lg px-1.5 font-bold ${s.risk.total >= 50 ? 'bg-red-50 text-red-700' : 'bg-slate-100 text-slate-700'}`} title="Risk score">{Math.round(s.risk.total)}</span>
              <b className="text-base text-ink">{s.place}</b>
              <span className="chip">{s.status}</span>
              {s.alert !== 'none' && <span className="chip text-white" style={{ background: alertColor(s) }}>{s.alert}</span>}
              {s.synthetic && <span className="chip bg-slate-200">synthetic</span>}
              {s.vanId && <span>van {s.vanId}</span>}
              {stopped && ACTIVE.has(s.status) && <span className="ml-auto text-slate-600">replay stopped</span>}
              {!stopped && ACTIVE.has(s.status) && s.vanId && s.groups.some((g) => g.holdShelterId) && (
                <button className="btn-ghost py-1.5" disabled={!!busy} title="Draw the drive: van → person → booked shelter" onClick={() => showRoute(s)}>↗ Route</button>
              )}
              {!stopped && s.status === 'offered' && s.vanId && (
                <button className="btn-primary ml-auto py-1.5" disabled={!!busy} title="The crew accepted by phone: mark it for them"
                  onClick={() => act(`Accept by phone for ${s.vanId}`, () => api().mutations.operatorAcceptByPhone({ spotId: s.id, vanId: s.vanId! }))}>
                  {s.vanId} accepted by phone
                </button>
              )}
            </div>
            <p className="mt-2 font-medium text-slate-800">{people(s)}</p>
            <p className="mt-0.5 text-xs text-slate-500">
              <b className="text-slate-700">Risk {Math.round(s.risk.total)}</b>{' '}
              <span>= who {s.risk.who} + cold {s.risk.cold} + waiting {s.risk.wait} + extra people {s.risk.extra} + injured {s.risk.injured}</span>
            </p>
            {s.risk.injured > 0 && <p className="mt-1 font-medium text-red-700">Injured: call 112 if the person is hurt or not responding.</p>}
            <p className="mt-2 text-slate-600">“{s.statusLine}”</p>
          </article>
        ))}
      </section>

      <section aria-label="Event log" className="space-y-2">
        <h2 className="section-title">Event log</h2>
        <ul className="card max-h-80 divide-y divide-slate-100 overflow-y-auto px-4 py-1 text-sm">
          {events.map((e) => (
            <li key={e.id} className={`flex gap-3 py-1.5 ${NOTICE.has(e.kind) ? 'text-amber-800' : ''}`}>
              <span className="shrink-0 font-mono text-xs leading-5 text-slate-500">{hhmm(e.t)}</span>
              <span className="flex-1">{e.text}{e.synthetic ? ' (synthetic)' : ''}</span>
              <span className="shrink-0 text-right text-xs leading-5 text-slate-400">{e.service}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
