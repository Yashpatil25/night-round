'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { HOTSPOTS } from '@core';
import type { Category, ReportFlags } from '@shared/types';
import Map from '../components/Map';
import { Steps } from '../components/Guide';
import { ReportError, submitReport, type Receipt } from './_lib/api';
import { applyKeywords, CATEGORY_LABEL, EMPTY_FORM, FLAG_LABEL, LIMITS, problems, summary, type ReportForm } from './_lib/report';

const CATEGORIES: Category[] = ['woman', 'man', 'child', 'family'];
const FLAGS = Object.keys(FLAG_LABEL) as (keyof ReportFlags)[];
const input = 'field';
const err = 'text-sm font-medium text-red-700';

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
    <div className="mx-auto max-w-xl space-y-5">
      <header className="space-y-2">
        <p className="kicker !text-amber-600">Takes under a minute</p>
        <h1 className="page-title">Report someone out in the cold</h1>
        <Steps label="Report progress" steps={['Where and who', 'Check', 'Sent']} current={step === 'form' ? 0 : step === 'confirm' ? 1 : 2} />
      </header>
      <p className="danger">
        <b>Emergency?</b> If someone is injured or not responding, call <a className="font-semibold underline" href="tel:112">112</a> first
        (ambulance <a className="underline" href="tel:102">102</a>). Night shelter helpline (DUSIB): <a className="underline" href="tel:14461">14461</a>.
      </p>
      <p className="text-sm leading-relaxed text-slate-600">
        No names, no photos: just where, who and how many. The night desk sends a rescue van with a bed already held, and you get one
        status line to follow. This is the Night Round demo for Winter Hacks 2026.
      </p>

      {step === 'sent' && receipt ? (
        <section aria-labelledby="sent-h" className="card-pad space-y-4 border-emerald-200 bg-emerald-50/60">
          <h2 id="sent-h" className="text-xl font-bold text-ink">✓ Thank you. The report is in.</h2>
          <p role="status" className="rounded-xl bg-white px-4 py-3 text-lg font-semibold text-ink shadow-sm">&ldquo;{receipt.statusLine}&rdquo;</p>
          <p>Keep this link to see what happens next. It shows only this one status line:</p>
          <p className="break-all rounded-xl border border-slate-200 bg-white px-3 py-2 font-mono text-sm">{statusUrl}</p>
          <div className="flex flex-wrap gap-2">
            <Link className="btn-primary" href={statusPath}>Follow this report</Link>
            <button className="btn-ghost"
              onClick={() => navigator.clipboard?.writeText(statusUrl).then(() => setCopied(true), () => setCopied(false))}>
              {copied ? 'Link copied' : 'Copy link'}
            </button>
            <button className="btn-ghost" onClick={() => { setForm(EMPTY_FORM); setFilled([]); setShowErrors(false); setReceipt(null); setCopied(false); setStep('form'); }}>
              Report someone else
            </button>
          </div>
        </section>
      ) : step === 'confirm' ? (
        <section aria-labelledby="confirm-h" className="card-pad space-y-4">
          <h2 id="confirm-h" className="text-xl font-bold text-ink">Check before sending</h2>
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 rounded-xl bg-slate-50 p-4">
            <dt className="text-slate-600">Where</dt><dd>{form.place}</dd>
            <dt className="text-slate-600">Who</dt><dd>{summary(form)}</dd>
            {form.note.trim() && <><dt className="text-slate-600">Note</dt><dd className="break-words">{form.note.trim()}</dd></>}
          </dl>
          {form.flags.injured && <p className="font-semibold text-red-700">Injured or not responding: please also call 112 now.</p>}
          {error && <p role="alert" className="notice">{error}</p>}
          <div className="flex gap-2">
            <button className="btn-primary btn-lg" disabled={sending} onClick={send}>
              {sending ? 'Sending…' : 'Send report'}
            </button>
            <button className="btn-ghost btn-lg" disabled={sending} onClick={() => setStep('form')}>Change something</button>
          </div>
        </section>
      ) : (
        <form noValidate onSubmit={review} className="space-y-4">
          <fieldset className="card-pad space-y-3">
            <legend className="float-left mb-1 w-full font-semibold text-ink">1. Where is the person?</legend>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="btn-ghost" onClick={useMyLocation}>◎ Use my location</button>
              <span className="text-sm text-slate-600">or pick a place:</span>
              <select aria-label="Pick a place in Old Delhi" className="select" value=""
                onChange={(e) => { const h = HOTSPOTS.find((x) => x.id === e.target.value); if (h) { set({ lat: h.lat, lng: h.lng, place: !form.place.trim() || HOTSPOTS.some((x) => x.place === form.place) ? h.place : form.place }); setLocating(''); } }}>
                <option value="" disabled>Old Delhi places…</option>
                {HOTSPOTS.map((h) => <option key={h.id} value={h.id}>{h.place}</option>)}
              </select>
            </div>
            {locating && <p role="status" className="text-sm text-slate-600">{locating}</p>}
            {point.length > 0 && <Map key={`${point[0]!.lat},${point[0]!.lng}`} points={point} center={[point[0]!.lat, point[0]!.lng]} zoom={16} className="h-48 w-full rounded-xl border border-slate-200" />}
            {showErrors && bad.location && <p className={err}>{bad.location}</p>}
            <label className="block space-y-1">
              <span className="text-sm font-medium text-slate-700">Landmark, in a few words</span>
              <input className={input} maxLength={LIMITS.placeMax} placeholder='e.g. "Jama Masjid gate 1, near the bus stop"' value={form.place}
                onChange={(e) => set({ place: e.target.value })} aria-invalid={showErrors && !!bad.place} />
            </label>
            {showErrors && bad.place && <p className={err}>{bad.place}</p>}
          </fieldset>

          <fieldset className="card-pad space-y-3">
            <legend className="float-left mb-1 w-full font-semibold text-ink">2. Who needs help?</legend>
            <div className="grid grid-cols-2 gap-2">
              {CATEGORIES.map((c) => (
                <label key={c} className={`flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-3 transition has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-lamp ${form.category === c ? 'border-ink bg-ink font-semibold text-white shadow-sm' : 'border-slate-300 bg-white hover:border-slate-400'}`}>
                  <input type="radio" name="category" className="sr-only" checked={form.category === c} onChange={() => set({ category: c })} /> {CATEGORY_LABEL[c]}
                </label>
              ))}
            </div>
            {showErrors && bad.category && <p className={err}>{bad.category}</p>}
            <label className="flex items-center gap-3">
              <span className="text-sm font-medium text-slate-700">{form.category === 'family' ? 'People in the family' : 'How many people'}</span>
              <input type="number" inputMode="numeric" min={LIMITS.countMin} max={LIMITS.countMax} className="field w-24"
                value={Number.isFinite(form.count) ? form.count : ''} onChange={(e) => set({ count: e.target.value === '' ? Number.NaN : Number(e.target.value) })} />
            </label>
            {showErrors && bad.count && <p className={err}>{bad.count}</p>}
            <div className="grid gap-2 sm:grid-cols-2">
              {FLAGS.map((k) => (
                <label key={k} className="flex cursor-pointer items-center gap-2 rounded-xl border border-slate-200 px-3 py-2 text-sm has-[:checked]:border-amber-300 has-[:checked]:bg-lamp-soft">
                  <input type="checkbox" checked={form.flags[k]} onChange={(e) => set({ flags: { ...form.flags, [k]: e.target.checked } })} /> {FLAG_LABEL[k]}
                </label>
              ))}
            </div>
          </fieldset>

          <fieldset className="card-pad space-y-3">
            <legend className="float-left mb-1 w-full font-semibold text-ink">3. Anything else? <span className="font-normal text-slate-600">(optional, Hindi or English)</span></legend>
            <textarea className={input} rows={3} maxLength={LIMITS.noteMax} placeholder='e.g. "budhi amma, kambal nahi hai"' value={form.note}
              onChange={(e) => set({ note: e.target.value })} />
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <button type="button" className="btn-ghost py-1.5" disabled={!form.note.trim()} onClick={fillFromNote}>
                Fill in from my note
              </button>
              <span role="status" className="text-slate-600">
                {filled.length ? `Filled in: ${filled.join(', ')}. Check it's right.` : 'Fixed keywords only (e.g. budhi, aurat, bachcha, chot, kambal nahi); no AI.'}
              </span>
            </div>
            {showErrors && bad.note && <p className={err}>{bad.note}</p>}
          </fieldset>

          <button className="btn-primary btn-lg w-full">Next: check and send →</button>
        </form>
      )}
    </div>
  );
}
