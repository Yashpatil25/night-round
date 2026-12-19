'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { keyMoments } from '@core';
import type { Shelter, Spot } from '@shared/types';
import weather from '../../../data/weather/replay-nights.json';
import Map, { type MapPoint } from '../../components/Map';
import type { SimAnswer } from '../_lib/api';
import {
  buildNight, clockLabel, estimatedFree, eventsUpTo, hhmm, momentStops, parseTimeline, people, queue, snapshotAt,
  stopCrossed, tempAt, vanPosition, type MomentStop,
} from '../_lib/timeline';
import AwsPanel from './AwsPanel';

/** Playback speeds, in night-minutes per real second (1 = 60×). */
const SPEEDS = [1, 2, 5, 10] as const;
const TICK_MS = 100;
const ALERT_COLOR: Record<string, string> = { amber: '#d97706', red_no_van: '#dc2626', red_no_bed: '#dc2626', none: '#2563eb' };
const ALERT_TEXT: Record<string, string> = { amber: 'amber: not accepted yet', red_no_van: 'red: no van can come', red_no_bed: 'red: no fitting bed' };
const STATUS_TEXT: Record<string, string> = { open: 'waiting', offered: 'offered to a van', assigned: 'van on the way', picked: 'on the van' };
const VAN_TEXT: Record<string, string> = { idle: 'free', offered: 'job offered', toSpot: 'driving to a spot', toShelter: 'driving to a shelter', blocked: 'silent: no new jobs' };
const vanName = (id: string) => id.replace(/^van-/, 'Van ');
const shortName = (s: Shelter) => s.name.replace(/\s*\(.*$/, '').trim() || s.id;
const temps = (weather as { nights: Record<string, Record<string, number>> }).nights;

export default function Player({ answer, shelters }: { answer: SimAnswer; shelters: Shelter[] }) {
  const night = useMemo(() => buildNight(answer.date, parseTimeline(answer.timeline)), [answer]);
  const stops = useMemo(() => momentStops(night.startMs, keyMoments(parseTimeline(answer.timeline))), [answer, night.startMs]);

  const [clock, setClock] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState<number>(1);
  const [pauseAtMoments, setPauseAtMoments] = useState(true);
  const [stop, setStop] = useState<MomentStop | null>(null);
  const clockRef = useRef(0);
  const opts = useRef({ speed, pauseAtMoments, stops, end: night.endMin });
  opts.current = { speed, pauseAtMoments, stops, end: night.endMin };

  const jump = (min: number, at: MomentStop | null = null) => { clockRef.current = min; setClock(min); setStop(at); };

  // A new answer (another night, seed or strategy) starts from 22:00.
  useEffect(() => { jump(0); setPlaying(true); }, [answer]);

  useEffect(() => {
    if (!playing) return;
    let last = performance.now();
    const id = setInterval(() => {
      const now = performance.now(), o = opts.current;
      const from = clockRef.current, to = Math.min(o.end, from + (o.speed * (now - last)) / 1000);
      last = now;
      const hit = o.pauseAtMoments ? stopCrossed(o.stops, from, to) : undefined;
      if (hit) { jump(hit.min, hit); setPlaying(false); return; }
      jump(to);
      if (to >= o.end) setPlaying(false);
    }, TICK_MS);
    return () => clearInterval(id);
  }, [playing]);

  const snap = snapshotAt(night, clock);
  const events = eventsUpTo(night, clock);
  const latest = events.at(-1);
  const q = queue(snap.spots);
  const tempC = tempAt(temps[answer.date], night.startMs, clock);
  const nextStop = stops.find((s) => s.min > clock + 1e-9);
  const ended = clock >= night.endMin;
  const spotById = (id?: string) => (id ? snap.spots.find((s) => s.id === id) : undefined);

  const points: MapPoint[] = [
    ...shelters.map((s) => ({ id: s.id, lat: s.lat, lng: s.lng, color: '#15803d', radius: 6,
      label: `${shortName(s)} (${s.type}): about ${estimatedFree(s, snap.shelters[s.id])} beds free, estimated from DUSIB's last nightly report (${s.occupancyDate})` })),
    ...q.map((s) => ({ id: s.id, lat: s.lat, lng: s.lng, color: ALERT_COLOR[s.alert] ?? '#2563eb', radius: 9,
      label: `${s.place}: ${people(s)} · risk ${Math.round(s.risk.total)} · ${STATUS_TEXT[s.status] ?? s.status}${ALERT_TEXT[s.alert] ? ` · ${ALERT_TEXT[s.alert]}` : ''}` })),
    ...snap.vans.map((v) => ({ id: v.id, ...(vanPosition(night, v.id, clock) ?? v), pin: true,
      label: `${vanName(v.id)}: ${VAN_TEXT[v.status] ?? v.status}, ${v.onboard}/${v.seats} on board` })),
  ];

  return (
    <div className="space-y-4">
      {/* Clock and controls */}
      <div className="flex flex-wrap items-center gap-3 rounded border border-slate-200 bg-white p-3">
        <div className="mr-2">
          <div className="text-3xl font-semibold tabular-nums" aria-live="off">{clockLabel(clock)}</div>
          <div className="text-xs text-slate-600">{tempC !== undefined ? `${tempC} °C (Open-Meteo archive)` : 'temperature n/a'}</div>
        </div>
        <button className="rounded bg-slate-900 px-4 py-2 text-white" onClick={() => { if (ended) jump(0); setStop(null); setPlaying(!playing); }}>
          {playing ? 'Pause' : ended ? 'Play again' : 'Play'}
        </button>
        <button className="rounded border border-slate-300 px-3 py-2 disabled:opacity-50" disabled={!nextStop}
          onClick={() => { if (nextStop) { jump(nextStop.min, nextStop); setPlaying(false); } }}>
          Next key moment
        </button>
        <label className="flex items-center gap-1 text-sm">
          Speed
          <select className="rounded border border-slate-300 px-1 py-1" value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
            {SPEEDS.map((s) => <option key={s} value={s}>{s * 60}×</option>)}
          </select>
        </label>
        <label className="flex items-center gap-1 text-sm">
          <input type="checkbox" checked={pauseAtMoments} onChange={(e) => setPauseAtMoments(e.target.checked)} />
          Pause at key moments
        </label>
        <label className="w-full text-sm">
          <span className="sr-only">Time of night</span>
          <input type="range" className="w-full" min={0} max={night.endMin} step={1} value={Math.floor(clock)}
            aria-valuetext={clockLabel(clock)} onChange={(e) => { setPlaying(false); jump(Number(e.target.value)); }} />
          <span className="flex justify-between text-xs text-slate-500"><span>22:00</span><span>{clockLabel(night.endMin)}</span></span>
        </label>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-2 lg:col-span-2">
          <Map points={points} zoom={13} className="h-[26rem] w-full rounded border border-slate-200" />
          <p className="text-xs text-slate-600">
            Green: DUSIB shelters · blue / amber / red dots: people waiting (by alert) · pins: the 3 vans. Hover for details.
          </p>
        </div>

        {/* What just happened */}
        <section aria-labelledby="what-h" aria-live="polite" className="space-y-2 rounded border border-slate-200 bg-white p-3 text-sm">
          <h2 id="what-h" className="text-base font-semibold">{stop ? `Key moment · ${clockLabel(stop.min)}` : 'What just happened'}</h2>
          {stop ? stop.moments.map((m) => {
            const e = night.events.find((x) => x.id === m.eventId);
            const s = spotById(e?.spotId);
            return (
              <article key={m.eventId} className="rounded bg-amber-50 p-2">
                <h3 className="font-semibold">{m.title}</h3>
                <p>{m.why}</p>
                {e && <p className="mt-1 text-slate-700"><span className="text-slate-500">{hhmm(e.t)}</span> {e.text}</p>}
                {s && <p className="mt-1">The reporter&apos;s status line: <b>&ldquo;{s.statusLine}&rdquo;</b></p>}
              </article>
            );
          }) : latest ? (
            <ul className="space-y-1">
              {events.slice(-3).reverse().map((e) => <li key={e.id}><span className="text-slate-500">{hhmm(e.t)}</span> {e.text}</li>)}
            </ul>
          ) : <p>The night starts at 22:00. Reports arrive from about 22:10.</p>}
          {stop && <button className="rounded bg-slate-900 px-3 py-1 text-white" onClick={() => { setStop(null); setPlaying(true); }}>Continue</button>}
          {ended && <p className="font-medium">04:00: the rescue teams&apos; shift is over.</p>}
        </section>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        {/* Queue */}
        <section aria-labelledby="queue-h" className="space-y-2 lg:col-span-2">
          <h2 id="queue-h" className="font-semibold">Cases, highest risk first ({q.length} open)</h2>
          {q.length === 0 && <p className="text-sm text-slate-600">No open cases right now.</p>}
          <ul className="space-y-2">
            {q.slice(0, 8).map((s: Spot) => (
              <li key={s.id} className="rounded border border-slate-200 bg-white p-2 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <b>{s.place}</b>
                  <span>{people(s)}</span>
                  <span className="text-slate-600">{STATUS_TEXT[s.status] ?? s.status}{s.vanId ? ` · ${vanName(s.vanId)}` : ''}</span>
                  {ALERT_TEXT[s.alert] && <span className="rounded px-1 text-white" style={{ background: ALERT_COLOR[s.alert] }}>{ALERT_TEXT[s.alert]}</span>}
                </div>
                <p>
                  <b>Risk {Math.round(s.risk.total)}</b>{s.risk.total >= 50 && ' (high)'}{' '}
                  <span className="text-slate-600">= who {s.risk.who} + cold {s.risk.cold} + waiting {s.risk.wait} + extra people {s.risk.extra} + injured {s.risk.injured}</span>
                </p>
                {s.risk.injured > 0 && <p className="text-red-700">Injured: call 112 if the person is hurt or not responding.</p>}
              </li>
            ))}
          </ul>
          {q.length > 8 && <p className="text-sm text-slate-600">…and {q.length - 8} more.</p>}
        </section>

        {/* Vans */}
        <section aria-labelledby="vans-h" className="space-y-2">
          <h2 id="vans-h" className="font-semibold">Vans (6 seats each)</h2>
          {snap.vans.map((v) => (
            <div key={v.id} className="rounded border border-slate-200 bg-white p-2 text-sm">
              <b>{vanName(v.id)}</b>{' '}
              <span className={v.status === 'blocked' ? 'font-medium text-red-700' : ''}>{VAN_TEXT[v.status] ?? v.status}</span>
              <span className="text-slate-600"> · {v.onboard}/{v.seats} on board{spotById(v.spotId) ? ` · ${spotById(v.spotId)!.place}` : ''}</span>
            </div>
          ))}
        </section>
      </div>

      {/* Shelters */}
      <section aria-labelledby="shelters-h" className="space-y-2">
        <h2 id="shelters-h" className="font-semibold">Shelters: free beds are estimated from DUSIB&apos;s last nightly report, never live</h2>
        <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {shelters.map((s) => {
            const c = snap.shelters[s.id], free = estimatedFree(s, c), pct = (n: number) => `${(100 * n) / Math.max(1, s.capacity)}%`;
            return (
              <li key={s.id} className="rounded border border-slate-200 bg-white p-2 text-sm">
                <div className="flex justify-between gap-2"><b className="truncate" title={s.name}>{shortName(s)}</b><span className="shrink-0 text-slate-600">{s.type}</span></div>
                <div className="mt-1 flex h-2 overflow-hidden rounded bg-slate-100" aria-hidden="true">
                  <div className="bg-slate-400" style={{ width: pct(Math.min(s.capacity, s.lastNightOccupied)) }} />
                  <div className="bg-sky-600" style={{ width: pct(c?.checkedIn ?? 0) }} />
                  <div className="bg-amber-500" style={{ width: pct(c?.held ?? 0) }} />
                </div>
                <p className="text-xs text-slate-600">
                  {c?.checkedIn ?? 0} in tonight · {c?.held ?? 0} held · about {free} of {s.capacity} free (DUSIB, {s.occupancyDate})
                </p>
              </li>
            );
          })}
        </ul>
        <p className="text-xs text-slate-600">Grey: occupied last night · blue: brought in tonight · amber: held for someone on the way.</p>
      </section>

      <AwsPanel answer={answer} current={latest} />

      {/* Event log */}
      <section aria-labelledby="log-h">
        <h2 id="log-h" className="font-semibold">Event log ({events.length})</h2>
        <ol className="mt-1 max-h-72 overflow-y-auto rounded border border-slate-200 bg-white p-2 text-sm">
          {events.slice().reverse().map((e) => (
            <li key={e.id} className="border-b border-slate-50 py-0.5">
              <span className="tabular-nums text-slate-500">{hhmm(e.t)}</span> {e.text}{' '}
              <span className="text-xs text-slate-500">[{e.service}]</span>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
