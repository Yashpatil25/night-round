'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { CONNECTION_STATE_CHANGE, ConnectionState, generateClient } from 'aws-amplify/data';
import { Hub } from 'aws-amplify/utils';
import type { Schema } from '../../amplify/data/resource';
import Map, { type MapPoint } from '../components/Map';
import { Steps } from '../components/Guide';
import { whoAmI, type Who } from '../lib/session';
import { mergeShelters, upsert, useful } from '../desk/live';

type Spot = Schema['SpotRow']['type'];
type Van = Schema['VanRow']['type'];
type Shelter = Schema['ShelterRow']['type'];
type Change = Schema['Change']['type'];
type Reply<T> = { data?: T | null; errors?: { message: string }[] };
type Voice = Schema['OfferVoice']['type'];

let client: ReturnType<typeof generateClient<Schema>> | undefined;
const api = () => (client ??= generateClient<Schema>({ authMode: 'userPool' }));

const CODE_TEXT: Record<string, string> = {
  ALREADY_TAKEN: 'another van took this job',
  NOT_OFFERED: 'this job is no longer offered to you',
  NOT_ASSIGNED: 'this job is not assigned to your van',
  BAD_COUNTS: 'the groups changed; check the numbers and send again',
  NOBODY_ON_BOARD: 'nobody is on board',
  NO_BED: 'no bed left at the shelter: call the desk',
  NOT_BLOCKED: 'the van is already available',
  ALREADY_DONE: 'this job is already closed',
};
const big = 'inline-flex w-full items-center justify-center rounded-2xl px-4 py-4 text-lg font-semibold shadow-sm transition active:scale-[0.99] disabled:opacity-50';

export default function VanPage() {
  const [who, setWho] = useState<Who | null | undefined>(undefined);
  const [van, setVan] = useState<Van | null>(null);
  const [spots, setSpots] = useState<Record<string, Spot>>({});
  const [shelters, setShelters] = useState<Record<string, Shelter>>({});
  const [voice, setVoice] = useState<Voice | null>(null);
  const [counts, setCounts] = useState<number[]>([]);
  const [conn, setConn] = useState('Connecting');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const audio = useRef<HTMLAudioElement>(null);
  const vanId = who?.vanId ?? null;
  const spotIdRef = useRef<string | null>(null);

  useEffect(() => { whoAmI().then(setWho); }, []);

  const loadSpot = useCallback(async (id: string) => {
    const r = await api().models.Spot.get({ id });
    if (r.data) setSpots((p) => upsert(p, r.data as Spot));
  }, []);

  const load = useCallback(async () => {
    if (!vanId) return;
    try {
      const r = await api().models.Van.get({ id: vanId });
      if (r.errors?.length) throw new Error(r.errors.map((e) => e.message).join('; '));
      if (!r.data) { setMessage(`No van "${vanId}" in the system. Ask the desk.`); return; }
      setVan((v) => (v && v.version > r.data!.version ? v : (r.data as Van)));
      if (r.data.spotId) await loadSpot(r.data.spotId);
      const sh = await api().models.Shelter.list({ limit: 1000 });
      setShelters((p) => mergeShelters(p, sh.data as Shelter[]));
    } catch (e) {
      setMessage(`Could not load the van: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, [vanId, loadSpot]);

  const apply = useCallback((c: Change | null | undefined) => {
    if (!c || !useful(c)) return; // ignore ok = false, and Changes with no spot, van or event
    if (c.van && c.van.id === vanId) {
      setVan((v) => (v && v.version > c.van!.version ? v : c.van!));
      if (c.van.spotId && c.van.spotId !== c.spot?.id) loadSpot(c.van.spotId);
    }
    if (c.spot && (c.spot.vanId === vanId || c.spot.id === spotIdRef.current)) setSpots((p) => upsert(p, c.spot!));
    if (c.shelters?.length) setShelters((p) => mergeShelters(p, c.shelters!));
  }, [vanId, loadSpot]);

  useEffect(() => {
    if (!vanId) return;
    load();
    const sub = api().subscriptions.onChange().subscribe({
      next: apply,
      error: (e: unknown) => setMessage(`Live updates stopped: ${e instanceof Error ? e.message : JSON.stringify(e)}`),
    });
    // A push sent while the socket is down is never redelivered: reload on every reconnect.
    const stop = Hub.listen('api', ({ payload }) => {
      if (payload.event !== CONNECTION_STATE_CHANGE) return;
      const state = (payload.data as { connectionState: string }).connectionState;
      setConn(state);
      if (state === ConnectionState.Connected) load();
    });
    return () => { sub.unsubscribe(); stop(); };
  }, [vanId, load, apply]);

  const spot = van?.spotId ? spots[van.spotId] : undefined;
  spotIdRef.current = van?.spotId ?? null;
  const offered = !!spot && spot.status === 'offered' && spot.vanId === vanId;
  const groupKey = spot ? `${spot.id}:${spot.groups.map((g) => g.count).join(',')}` : '';

  // The crew count starts at what was reported; it resets when the groups change.
  useEffect(() => { setCounts(spot ? spot.groups.map((g) => g.count) : []); }, [groupKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // A new offer: fetch the Hindi job line (Polly, cached in S3) and try to play it.
  useEffect(() => {
    setVoice(null);
    if (!offered || !spot) return;
    api().queries.getOfferVoice({ spotId: spot.id }).then((r) => {
      if (!r.data) return;
      setVoice(r.data);
      setTimeout(() => audio.current?.play().catch(() => {}), 0); // the browser may block autoplay; the Play button stays
    }).catch(() => {});
  }, [offered, spot?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function act(label: string, run: () => Promise<Reply<Change>>) {
    setBusy(true);
    setMessage('');
    try {
      const r = await run();
      if (r.errors?.length) setMessage(`${label}: ${r.errors.map((e) => e.message).join('; ')}`);
      else if (!r.data?.ok) setMessage(`${label}: not done, ${CODE_TEXT[r.data?.code ?? ''] ?? r.data?.code ?? 'no reply'}.`);
      else apply(r.data);
    } catch (e) {
      setMessage(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  function pickup(e: FormEvent) {
    e.preventDefault();
    if (!spot || !vanId) return;
    act('Picked up', () => api().mutations.recordPickup({ spotId: spot.id, vanId, actualCounts: counts }));
  }
  const outcome = (o: 'inside' | 'refused' | 'hospital' | 'not_found', label: string) =>
    act(label, () => api().mutations.recordOutcome({ spotId: spot!.id, outcome: o }));

  if (who === undefined) return <p className="text-center text-slate-500">Checking sign-in…</p>;
  if (!who) return <p className="card-pad mx-auto max-w-md text-center"><Link className="btn-primary" href="/login">Sign in</Link> <span className="mt-2 block text-slate-600">with your van’s account.</span></p>;
  if (!vanId) return <p className="card-pad mx-auto max-w-md">This page is for van crews. You are signed in as {who.email}{who.groups.includes('desk') && <> (<Link className="underline" href="/desk">night desk</Link>)</>}.</p>;

  const heldAt = (g: Spot['groups'][number]) => (g.holdShelterId ? shelters[g.holdShelterId]?.name ?? g.holdShelterId : null);
  const points: MapPoint[] = [
    ...(van ? [{ id: van.id, lat: van.lat, lng: van.lng, pin: true, label: `${van.id} (you)` }] : []),
    ...(spot ? [{ id: spot.id, lat: spot.lat, lng: spot.lng, color: '#dc2626', radius: 10, label: spot.place }] : []),
    ...(spot ? [...new Set(spot.groups.map((g) => g.holdShelterId).filter(Boolean))].map((id) => shelters[id!]).filter(Boolean)
      .map((s) => ({ id: s.id, lat: s.lat, lng: s.lng, color: '#16a34a', radius: 7, label: `Bed booked: ${s.name}` })) : []),
  ];

  return (
    <div className="mx-auto max-w-md space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="page-title">Van {vanId}</h1>
        <span role="status" className={`chip py-1.5 ${conn === ConnectionState.Connected ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-800'}`}>
          <span className={`dot ${conn === ConnectionState.Connected ? 'animate-pulse bg-emerald-500' : 'bg-amber-500'}`} aria-hidden="true" />
          {conn === ConnectionState.Connected ? 'Live' : `Not live (${conn})`}
        </span>
      </div>
      {van && (
        <div className="card flex items-center gap-3 p-3 text-sm">
          <span className="chip">{van.status}</span>
          <div className="flex flex-1 gap-1" aria-hidden="true">
            {Array.from({ length: van.seats }, (_, i) => <span key={i} className={`h-2 flex-1 rounded-full ${i < van.onboard ? 'bg-ink' : 'bg-slate-200'}`} />)}
          </div>
          <span className="text-slate-600">{van.onboard}/{van.seats} on board</span>
        </div>
      )}
      {message && <p role="alert" className="notice">{message}</p>}

      {van?.status === 'blocked' && (
        <div className="danger space-y-3">
          <p><b>Paused: you get no new jobs.</b> A job wasn&apos;t accepted in time, so it went to another van. Tap below when your crew is ready again.</p>
          <button className={`${big} bg-emerald-600 text-white hover:bg-emerald-700`} disabled={busy}
            onClick={() => act('I’m available', () => api().mutations.vanAvailable({ vanId }))}>
            I’m available
          </button>
        </div>
      )}

      {spot && (spot.vanId === vanId || offered) ? (
        <section aria-label="Job" className={`card-pad space-y-4 ${offered ? 'ring-2 ring-lamp' : ''}`}>
          <div className="space-y-1">
            <p className="kicker !text-amber-600">{offered ? 'New job' : 'Your job'}</p>
            <h2 className="text-2xl font-bold text-ink">{spot.place}</h2>
            {spot.synthetic && <span className="chip">synthetic (replay)</span>}
          </div>
          <Steps label="Job progress" steps={['Offered', 'Accepted', 'Picked up', 'Inside']}
            current={offered ? 0 : spot.status === 'assigned' ? 1 : spot.status === 'picked' ? 2 : 3} />
          <ul className="divide-y divide-slate-100 rounded-xl bg-slate-50 px-3">
            {spot.groups.map((g, i) => (
              <li key={i} className="flex flex-wrap justify-between gap-x-3 py-2">
                <b className="text-ink">{g.count} {g.category}{g.elderly ? ' (elderly)' : ''}</b>
                <span className={heldAt(g) ? 'text-emerald-700' : 'text-slate-500'}>{heldAt(g) ? `bed booked at ${heldAt(g)}` : 'no bed yet'}</span>
              </li>
            ))}
          </ul>
          {spot.risk.injured > 0 && <p className="danger font-semibold">Injured: call 112 if the person is hurt or not responding.</p>}

          {offered && (
            <>
              {voice && (
                <div className="space-y-1">
                  <p lang="hi-Latn" className="rounded-xl bg-lamp-soft px-3 py-2 italic text-amber-900">🔊 {voice.text}</p>
                  <audio ref={audio} controls src={voice.url} className="w-full" aria-label="Hindi job instruction" />
                </div>
              )}
              <button className={`${big} bg-ink text-white hover:bg-night`} disabled={busy}
                onClick={() => act('Accept', () => api().mutations.acceptOffer({ spotId: spot.id, vanId }))}>
                Accept
              </button>
              <p className="text-center text-xs text-slate-500">The bed is already held. If you don&apos;t accept within 3 minutes the desk is alerted.</p>
            </>
          )}

          {spot.status === 'assigned' && (
            <form onSubmit={pickup} className="space-y-3">
              <h3 className="font-semibold text-ink">Picked up: how many people are actually here?</h3>
              <p className="text-xs text-slate-500">Change the numbers if fewer or more people are here: extra beds are freed or booked for you.</p>
              {spot.groups.map((g, i) => (
                <label key={i} className="flex items-center justify-between gap-2">
                  <span>{g.category}{g.elderly ? ' (elderly)' : ''}, reported {g.count}</span>
                  <input type="number" min={0} max={20} required className="field w-20 text-center text-lg"
                    value={counts[i] ?? g.count} onChange={(e) => setCounts((c) => c.map((x, j) => (j === i ? Number(e.target.value) : x)))} />
                </label>
              ))}
              <button className={`${big} bg-ink text-white hover:bg-night`} disabled={busy || counts.every((c) => c === 0)}>Picked up</button>
              <div className="grid grid-cols-2 gap-2">
                <button type="button" className={`${big} border border-slate-300 bg-white text-base`} disabled={busy} onClick={() => outcome('not_found', 'Nobody there')}>Nobody there</button>
                <button type="button" className={`${big} border border-slate-300 bg-white text-base`} disabled={busy} onClick={() => outcome('refused', 'Refused')}>Refused (blanket given)</button>
              </div>
            </form>
          )}

          {spot.status === 'picked' && (
            <div className="grid grid-cols-2 gap-2">
              <p className="col-span-2 text-xs text-slate-500">Drive to the booked shelter. Tap when everyone is inside.</p>
              <button className={`${big} bg-emerald-600 text-white hover:bg-emerald-700`} disabled={busy} onClick={() => outcome('inside', 'Inside')}>Inside the shelter</button>
              <button className={`${big} border border-slate-300 bg-white text-base`} disabled={busy} onClick={() => outcome('hospital', 'Hospital')}>Taken to hospital</button>
            </div>
          )}
          <p className="text-sm text-slate-500">“{spot.statusLine}”</p>
        </section>
      ) : (
        van && van.status !== 'blocked' && <p className="card-pad text-center text-slate-600">No job right now. New jobs appear here with a Hindi voice instruction.</p>
      )}

      <Map points={points} center={spot ? [spot.lat, spot.lng] : van ? [van.lat, van.lng] : undefined} className="h-72 w-full rounded-2xl border border-slate-200" />
    </div>
  );
}
