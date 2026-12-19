'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { CONNECTION_STATE_CHANGE, ConnectionState, generateClient } from 'aws-amplify/data';
import { Hub } from 'aws-amplify/utils';
import type { Schema } from '../../amplify/data/resource';
import Map, { type MapPoint } from '../components/Map';
import { whoAmI, type Who } from '../lib/session';
import { upsert, useful } from '../desk/live';

type Spot = Schema['SpotRow']['type'];
type Van = Schema['VanRow']['type'];
type Shelter = Schema['ShelterRow']['type'];
type Change = Schema['Change']['type'];
type Reply<T> = { data?: T | null; errors?: { message: string }[] };
type Voice = { url: string; text: string; expiresAt: string; cached: boolean };
// shortcut: recordPickup (#37) and getOfferVoice (#34) aren't in main's schema yet, so they're called untyped; drop this once both merge.
type Pending = {
  mutations: { recordPickup?: (a: { spotId: string; vanId: string; actualCounts: number[] }) => Promise<Reply<Change>> };
  queries: { getOfferVoice?: (a: { spotId: string }) => Promise<Reply<Voice>> };
};

let client: ReturnType<typeof generateClient<Schema>> | undefined;
const api = () => (client ??= generateClient<Schema>({ authMode: 'userPool' }));
const pending = () => api() as unknown as Pending;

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
const big = 'w-full rounded px-4 py-4 text-lg font-semibold disabled:opacity-50';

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
      setShelters((p) => sh.data.reduce((acc, s) => upsert(acc, s as Shelter), p));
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
    if (c.shelters?.length) setShelters((p) => c.shelters!.reduce((m, s) => upsert(m, s), p));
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
    const get = pending().queries.getOfferVoice;
    if (!get) return;
    get({ spotId: spot.id }).then((r) => {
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
    const record = pending().mutations.recordPickup;
    if (!spot || !vanId) return;
    if (!record) { setMessage('Picked up: not deployed here yet.'); return; }
    act('Picked up', () => record({ spotId: spot.id, vanId, actualCounts: counts }));
  }
  const outcome = (o: 'inside' | 'refused' | 'hospital' | 'not_found', label: string) =>
    act(label, () => api().mutations.recordOutcome({ spotId: spot!.id, outcome: o }));

  if (who === undefined) return <p>Checking sign-in…</p>;
  if (!who) return <p><Link className="underline" href="/login">Sign in</Link> with your van’s account.</p>;
  if (!vanId) return <p>This page is for van crews. You are signed in as {who.email}{who.groups.includes('desk') && <> (<Link className="underline" href="/desk">night desk</Link>)</>}.</p>;

  const heldAt = (g: Spot['groups'][number]) => (g.holdShelterId ? shelters[g.holdShelterId]?.name ?? g.holdShelterId : null);
  const points: MapPoint[] = [
    ...(van ? [{ id: van.id, lat: van.lat, lng: van.lng, pin: true, label: `${van.id} (you)` }] : []),
    ...(spot ? [{ id: spot.id, lat: spot.lat, lng: spot.lng, color: '#dc2626', radius: 10, label: spot.place }] : []),
    ...(spot ? [...new Set(spot.groups.map((g) => g.holdShelterId).filter(Boolean))].map((id) => shelters[id!]).filter(Boolean)
      .map((s) => ({ id: s.id, lat: s.lat, lng: s.lng, color: '#16a34a', radius: 7, label: `Bed booked: ${s.name}` })) : []),
  ];

  return (
    <div className="mx-auto max-w-md space-y-4">
      <div className="flex items-baseline justify-between">
        <h1 className="text-2xl font-semibold">Van {vanId}</h1>
        <span role="status" className={`text-sm ${conn === ConnectionState.Connected ? 'text-green-700' : 'text-amber-700'}`}>
          {conn === ConnectionState.Connected ? 'Live' : `Not live (${conn})`}
        </span>
      </div>
      {van && <p>{van.status} · {van.onboard}/{van.seats} on board</p>}
      {message && <p role="alert" className="rounded bg-amber-50 px-3 py-2 text-amber-900">{message}</p>}

      {van?.status === 'blocked' && (
        <button className={`${big} bg-green-700 text-white`} disabled={busy}
          onClick={() => act('I’m available', () => api().mutations.vanAvailable({ vanId }))}>
          I’m available
        </button>
      )}

      {spot && (spot.vanId === vanId || offered) ? (
        <section aria-label="Job" className="space-y-3 rounded border border-slate-300 bg-white p-3">
          <h2 className="text-xl font-semibold">{offered ? 'New job' : 'Your job'}: {spot.place}</h2>
          {spot.synthetic && <span className="rounded bg-slate-200 px-1 text-sm">synthetic (replay)</span>}
          <ul>
            {spot.groups.map((g, i) => (
              <li key={i}>
                {g.count} {g.category}{g.elderly ? ' (elderly)' : ''}: {heldAt(g) ? `bed booked at ${heldAt(g)}` : 'no bed yet'}
              </li>
            ))}
          </ul>
          {spot.risk.injured > 0 && <p className="font-semibold text-red-700">Injured: call 112 if the person is hurt or not responding.</p>}

          {offered && (
            <>
              {voice && (
                <div className="space-y-1">
                  <p lang="hi-Latn" className="italic">{voice.text}</p>
                  <audio ref={audio} controls src={voice.url} className="w-full" aria-label="Hindi job instruction" />
                </div>
              )}
              <button className={`${big} bg-slate-900 text-white`} disabled={busy}
                onClick={() => act('Accept', () => api().mutations.acceptOffer({ spotId: spot.id, vanId }))}>
                Accept
              </button>
            </>
          )}

          {spot.status === 'assigned' && (
            <form onSubmit={pickup} className="space-y-2">
              <h3 className="font-semibold">Picked up: how many people are actually here?</h3>
              {spot.groups.map((g, i) => (
                <label key={i} className="flex items-center justify-between gap-2">
                  <span>{g.category}{g.elderly ? ' (elderly)' : ''}, reported {g.count}</span>
                  <input type="number" min={0} max={20} required className="w-20 rounded border border-slate-300 px-2 py-2 text-lg"
                    value={counts[i] ?? g.count} onChange={(e) => setCounts((c) => c.map((x, j) => (j === i ? Number(e.target.value) : x)))} />
                </label>
              ))}
              <button className={`${big} bg-slate-900 text-white`} disabled={busy || counts.every((c) => c === 0)}>Picked up</button>
              <div className="grid grid-cols-2 gap-2">
                <button type="button" className={`${big} border border-slate-300`} disabled={busy} onClick={() => outcome('not_found', 'Nobody there')}>Nobody there</button>
                <button type="button" className={`${big} border border-slate-300`} disabled={busy} onClick={() => outcome('refused', 'Refused')}>Refused (blanket given)</button>
              </div>
            </form>
          )}

          {spot.status === 'picked' && (
            <div className="grid grid-cols-2 gap-2">
              <button className={`${big} bg-green-700 text-white`} disabled={busy} onClick={() => outcome('inside', 'Inside')}>Inside the shelter</button>
              <button className={`${big} border border-slate-300`} disabled={busy} onClick={() => outcome('hospital', 'Hospital')}>Taken to hospital</button>
            </div>
          )}
          <p className="text-sm text-slate-600">{spot.statusLine}</p>
        </section>
      ) : (
        van && van.status !== 'blocked' && <p>No job right now. New jobs appear here with a Hindi voice instruction.</p>
      )}

      <Map points={points} center={spot ? [spot.lat, spot.lng] : van ? [van.lat, van.lng] : undefined} className="h-72 w-full rounded border border-slate-200" />
    </div>
  );
}
