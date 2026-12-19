'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { HOTSPOTS } from '@core';
import type { Category, ReportFlags } from '@shared/types';
import Map from '../components/Map';
import { ReportError, submitReport, type Receipt } from './_lib/api';
import { applyKeywords, CATEGORY_LABEL, EMPTY_FORM, FLAG_LABEL, LIMITS, problems, summary, type ReportForm } from './_lib/report';

const CATEGORIES: Category[] = ['woman', 'man', 'child', 'family'];
const FLAGS = Object.keys(FLAG_LABEL) as (keyof ReportFlags)[];
const input = 'w-full rounded border border-slate-300 px-3 py-2';
const err = 'text-sm text-red-700';

/** /report: someone sleeping out in the cold, reported in under a minute. No names, no photos. */
export default function ReportPage() {
  const [form, setForm] = useState<ReportForm>(EMPTY_FORM);
  const [step, setStep] = useState<'form' | 'confirm' | 'sent'>('form');
  const [filled, setFilled] = useState<string[]>([]);
  const [showErrors, setShowErrors] = useState(false);
  const [locating, setLocating] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [copied, setCopied] = useState(false);
  const set = (patch: Partial<ReportForm>) => setForm((f) => ({ ...f, ...patch }));
  const bad = problems(form);

  function fillFromNote() {
    const r = applyKeywords(form);
    setForm(r.form);
    setFilled(r.filled);
  }

  function useMyLocation() {
    if (!navigator.geolocation) { setLocating('Your browser cannot share its location. Pick a place from the list instead.'); return; }
    setLocating('Finding your location…');
    navigator.geolocation.getCurrentPosition(
      (p) => { set({ lat: Number(p.coords.latitude.toFixed(5)), lng: Number(p.coords.longitude.toFixed(5)) }); setLocating(`Location found (about ${Math.round(p.coords.accuracy)} m).`); },
      () => setLocating('Could not get your location. Pick a place from the list instead.'),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000 },
    );
  }

  function review(e: FormEvent) {
    e.preventDefault();
    setShowErrors(true);
    if (Object.keys(bad).length === 0) { setError(''); setStep('confirm'); }
  }

  async function send() {
    setSending(true);
    setError('');
    try {
      setReceipt(await submitReport(form));
      setStep('sent');
    } catch (e) {
      setError(e instanceof ReportError ? e.message : `The report was not sent: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSending(false);
    }
  }

  const statusPath = receipt ? `/s/${receipt.statusToken}` : '';
  const statusUrl = receipt && typeof window !== 'undefined' ? `${window.location.origin}${statusPath}` : statusPath;
  const point = form.lat !== null && form.lng !== null ? [{ id: 'here', lat: form.lat, lng: form.lng, pin: true, label: form.place || 'Here' }] : [];

  return (
    <div className="mx-auto max-w-xl space-y-4">
      <h1 className="text-2xl font-semibold">Report someone out in the cold</h1>
      <p className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">
        <b>Emergency?</b> If someone is injured or not responding, call <a className="font-semibold underline" href="tel:112">112</a> first
        (ambulance <a className="underline" href="tel:102">102</a>). Night shelter helpline (DUSIB): <a className="underline" href="tel:14461">14461</a>.
      </p>
      <p className="text-sm text-slate-600">
        No names, no photos: just where, who and how many. The night desk sends a rescue van with a bed already held, and you get one
        status line to follow. This is the Night Round demo for Winter Hacks 2026.
      </p>

      {step === 'sent' && receipt ? (
        <section aria-labelledby="sent-h" className="space-y-3 rounded border border-green-300 bg-green-50 p-4">
          <h2 id="sent-h" className="text-xl font-semibold">Thank you. The report is in.</h2>
          <p role="status" className="text-lg">&ldquo;{receipt.statusLine}&rdquo;</p>
          <p>Keep this link to see what happens next. It shows only this one status line:</p>
          <p className="break-all rounded bg-white px-2 py-1 font-mono text-sm">{statusUrl}</p>
          <div className="flex flex-wrap gap-2">
            <Link className="rounded bg-slate-900 px-4 py-2 text-white" href={statusPath}>Follow this report</Link>
            <button className="rounded border border-slate-300 bg-white px-4 py-2"
              onClick={() => navigator.clipboard?.writeText(statusUrl).then(() => setCopied(true), () => setCopied(false))}>
              {copied ? 'Link copied' : 'Copy link'}
            </button>
            <button className="rounded border border-slate-300 bg-white px-4 py-2" onClick={() => { setForm(EMPTY_FORM); setFilled([]); setShowErrors(false); setReceipt(null); setCopied(false); setStep('form'); }}>
              Report someone else
            </button>
          </div>
        </section>
      ) : step === 'confirm' ? (
        <section aria-labelledby="confirm-h" className="space-y-3 rounded border border-slate-300 bg-white p-4">
          <h2 id="confirm-h" className="text-xl font-semibold">Check before sending</h2>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            <dt className="text-slate-600">Where</dt><dd>{form.place}</dd>
            <dt className="text-slate-600">Who</dt><dd>{summary(form)}</dd>
            {form.note.trim() && <><dt className="text-slate-600">Note</dt><dd className="break-words">{form.note.trim()}</dd></>}
          </dl>
          {form.flags.injured && <p className="font-semibold text-red-700">Injured or not responding: please also call 112 now.</p>}
          {error && <p role="alert" className="rounded bg-amber-50 px-3 py-2 text-amber-900">{error}</p>}
          <div className="flex gap-2">
            <button className="rounded bg-slate-900 px-5 py-3 text-lg font-semibold text-white disabled:opacity-50" disabled={sending} onClick={send}>
              {sending ? 'Sending…' : 'Send report'}
            </button>
            <button className="rounded border border-slate-300 px-4 py-3" disabled={sending} onClick={() => setStep('form')}>Change something</button>
          </div>
        </section>
      ) : (
        <form noValidate onSubmit={review} className="space-y-5">
          <fieldset className="space-y-2">
            <legend className="font-semibold">1. Where is the person?</legend>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="rounded border border-slate-300 bg-white px-3 py-2" onClick={useMyLocation}>Use my location</button>
              <span className="text-sm text-slate-600">or pick a place:</span>
              <select aria-label="Pick a place in Old Delhi" className="rounded border border-slate-300 px-2 py-2" value=""
                onChange={(e) => { const h = HOTSPOTS.find((x) => x.id === e.target.value); if (h) { set({ lat: h.lat, lng: h.lng, place: !form.place.trim() || HOTSPOTS.some((x) => x.place === form.place) ? h.place : form.place }); setLocating(''); } }}>
                <option value="" disabled>Old Delhi places…</option>
                {HOTSPOTS.map((h) => <option key={h.id} value={h.id}>{h.place}</option>)}
              </select>
            </div>
            {locating && <p role="status" className="text-sm text-slate-600">{locating}</p>}
            {point.length > 0 && <Map key={`${point[0]!.lat},${point[0]!.lng}`} points={point} center={[point[0]!.lat, point[0]!.lng]} zoom={16} className="h-48 w-full rounded border border-slate-200" />}
            {showErrors && bad.location && <p className={err}>{bad.location}</p>}
            <label className="block space-y-1">
              <span>Landmark, in a few words</span>
              <input className={input} maxLength={LIMITS.placeMax} placeholder='e.g. "Jama Masjid gate 1, near the bus stop"' value={form.place}
                onChange={(e) => set({ place: e.target.value })} aria-invalid={showErrors && !!bad.place} />
            </label>
            {showErrors && bad.place && <p className={err}>{bad.place}</p>}
          </fieldset>

          <fieldset className="space-y-2">
            <legend className="font-semibold">2. Who needs help?</legend>
            <div className="grid grid-cols-2 gap-2">
              {CATEGORIES.map((c) => (
                <label key={c} className={`flex cursor-pointer items-center gap-2 rounded border px-3 py-3 ${form.category === c ? 'border-slate-900 bg-slate-100 font-medium' : 'border-slate-300 bg-white'}`}>
                  <input type="radio" name="category" checked={form.category === c} onChange={() => set({ category: c })} /> {CATEGORY_LABEL[c]}
                </label>
              ))}
            </div>
            {showErrors && bad.category && <p className={err}>{bad.category}</p>}
            <label className="flex items-center gap-3">
              <span>{form.category === 'family' ? 'People in the family' : 'How many people'}</span>
              <input type="number" inputMode="numeric" min={LIMITS.countMin} max={LIMITS.countMax} className="w-24 rounded border border-slate-300 px-3 py-2"
                value={Number.isFinite(form.count) ? form.count : ''} onChange={(e) => set({ count: e.target.value === '' ? Number.NaN : Number(e.target.value) })} />
            </label>
            {showErrors && bad.count && <p className={err}>{bad.count}</p>}
            <div className="grid gap-1 sm:grid-cols-2">
              {FLAGS.map((k) => (
                <label key={k} className="flex items-center gap-2">
                  <input type="checkbox" checked={form.flags[k]} onChange={(e) => set({ flags: { ...form.flags, [k]: e.target.checked } })} /> {FLAG_LABEL[k]}
                </label>
              ))}
            </div>
          </fieldset>

          <fieldset className="space-y-2">
            <legend className="font-semibold">3. Anything else? <span className="font-normal text-slate-600">(optional, Hindi or English)</span></legend>
            <textarea className={input} rows={3} maxLength={LIMITS.noteMax} placeholder='e.g. "budhi amma, kambal nahi hai"' value={form.note}
              onChange={(e) => set({ note: e.target.value })} />
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <button type="button" className="rounded border border-slate-300 bg-white px-3 py-1.5 disabled:opacity-50" disabled={!form.note.trim()} onClick={fillFromNote}>
                Fill in from my note
              </button>
              <span role="status" className="text-slate-600">
                {filled.length ? `Filled in: ${filled.join(', ')}. Check it's right.` : 'Fixed keywords only (e.g. budhi, aurat, bachcha, chot, kambal nahi); no AI.'}
              </span>
            </div>
            {showErrors && bad.note && <p className={err}>{bad.note}</p>}
          </fieldset>

          <button className="w-full rounded bg-slate-900 px-5 py-3 text-lg font-semibold text-white">Next: check and send</button>
        </form>
      )}
    </div>
  );
}
