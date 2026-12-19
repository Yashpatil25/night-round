import type { Category, DeskEvent, Metrics, Report, Shelter, Spot, TravelTimes, Van } from '../../shared/types';
import { baselineDispatch, dispatch, type Offer } from './dispatch';
import { nightTime, mergeAudit, type GeneratedNight, type TrueGroup } from './generate';
import { distanceM } from './geo';
import { crewCount, estimatedFree, fits } from './holds';
import { addReport } from './merge';
import { HIGH_RISK, risk } from './risk';
import { emptyState, type NightState } from './state';
import { straightLineMinutes, straightLineTravel } from './travel';

// The night simulator (CLAUDE.md §4 "headline number", §6.3 simulate(), §9 "Simulator").
// It replays one generated night minute by minute, 22:00 → 04:00 IST (the rescue teams' hours), with either
// Night Round's dispatcher ('nr') or the "nearest van" baseline ('base'), and returns a timeline for /replay to
// play back plus the metrics for the comparison. Pure and deterministic: same input → same output, no clock,
// no randomness (the generator already decided who is really there and who refuses).
//
// What the simulation assumes (say these with the results; they are assumptions, not measurements):
//  - A van that isn't silent accepts 1 min after the offer. A silent van never accepts.
//  - Travel is straight-line × 1.4 at 20 km/h (travel.ts), rounded up to whole minutes.
//  - The crew finds the real people (the generator's truth): fewer, more, or someone who refuses.
//  - A person who refuses gets a blanket and a re-check at 02:00 (or +60 min if it's already past 2 AM),
//    which they accept (the truth only records one refusal per person).
//  - Night Round escalates by the ladder: amber at 3 min, reassigned at 5 min (risk ≥ 50) or 10 min.
//    The baseline has no automatic escalation: the operator notices a silent van after 30 min (§4, labelled).
//  - Both strategies use the same merging, so the comparison isolates the dispatch decision.
//  - A shelter that can't take a group (wrong type, or no free bed) turns them away; the operator then phones
//    round and the van goes to the nearest shelter that fits with room for the whole group.

export type Strategy = 'nr' | 'base';

/** Interactive changes from /replay (§4.8), validated again here. */
export type SimEdit =
  | { kind: 'addReport'; t: string; lat: number; lng: number; category: Category; count: number }
  | { kind: 'silenceVan'; vanId: string; t: string };

export type SimulateInput = {
  gen: GeneratedNight;
  shelters: readonly Shelter[];
  strategy: Strategy;
  /** Hourly °C keyed by ISO hour (e.g. "2026-01-06T22:00+05:30"), each value holding for that hour. */
  tempByHour: Readonly<Record<string, number>>;
  edits?: readonly SimEdit[];
  /** Defaults to the straight-line fallback (free). */
  travel?: TravelTimes;
};

/**
 * One moment of playback. Frames are DELTAS: each holds only the rows that changed since the previous frame
 * (the first frame has every van and shelter). Keep the latest row per id to get the full picture at a time.
 * A van row appears when the van changes; between two rows of the same van it moves in a straight line at
 * constant speed, so the player can interpolate.
 */
export type SimFrame = { t: string; spots: Spot[]; vans: Van[]; shelters: { id: string; held: number; checkedIn: number }[] };
export type SimTimeline = { night: string; frameMode: 'delta'; events: DeskEvent[]; frames: SimFrame[] };
export type SimResult = { timeline: SimTimeline; metrics: Metrics };

/** Minutes after 22:00 when the simulation stops: 04:00, the end of the rescue teams' shift (§4). */
export const END_MIN = 360;
/** 01:00, the headline cut-off. */
export const ONE_AM_MIN = 180;
/** 02:00, the refusal re-check (§4.5). */
export const RECHECK_MIN = 240;
export const ACCEPT_AFTER_MIN = 1;
export const AMBER_AFTER_MIN = 3;
export const REASSIGN_HIGH_RISK_MIN = 5;
export const REASSIGN_OTHER_MIN = 10;
/** Baseline: the operator notices a silent van after 30 min (§4, labelled as an assumption). */
export const BASELINE_NOTICE_MIN = 30;

/** Every simulated event is computed by the simulateNight Lambda. */
export const SIM_SERVICE = 'Lambda: simulateNight';

/** For the "How this runs on AWS" panel: which service does this step in Live mode (§4.8, R8). */
export const LIVE_SERVICE: Readonly<Record<string, string>> = {
  report_new: 'AppSync + DynamoDB: submitReport',
  report_same: 'AppSync + DynamoDB: submitReport',
  report_different: 'AppSync + DynamoDB: submitReport',
  beds_held: 'Lambda: dispatcher (DynamoDB conditional write on bed counts)',
  red_no_bed: 'Lambda: dispatcher',
  offered: 'Step Functions: offer (+ Polly: Hindi voice)',
  accepted: 'DynamoDB conditional write: only one van wins',
  amber: 'Step Functions: escalation',
  reassigned: 'Step Functions: escalation',
  red_no_van: 'Step Functions: escalation',
  van_silent: 'Step Functions: escalation',
  van_available: 'AppSync: vanAvailable',
  crew_count: 'AppSync: recordPickup',
  refused: 'AppSync: recordOutcome',
  recheck: 'Step Functions: wait until the re-check',
  turned_away: 'AppSync: recordOutcome',
  inside: 'DynamoDB conditional write: recordOutcome',
  empty: 'AppSync: recordOutcome',
};

// ---------------------------------------------------------------------------------------------------------

/** A real person or family on the van: who they are in the truth and how many people. */
type Rider = { personId: string; n: number; category: Category; shelterId?: string; held: number };
type Job = { spotId: string; riders: Rider[]; stops: string[] };
type Leg = { fromMin: number; toMin: number; to: { lat: number; lng: number }; kind: 'toSpot' | 'toShelter' };
type VanSim = { silent: boolean; job?: Job; leg?: Leg; offeredAtMin?: number; ambered?: boolean };
type Person = TrueGroup & { firstMin: number; highRisk: boolean; insideMin?: number; onboard: boolean; refused: boolean };

export async function simulate(input: SimulateInput): Promise<SimResult> {
  const { gen, strategy } = input;
  if (strategy !== 'nr' && strategy !== 'base') throw new Error(`simulate: strategy ${JSON.stringify(strategy)} must be 'nr' or 'base'`);
  const travel = input.travel ?? straightLineTravel;
  const nr = strategy === 'nr';
  const at = (m: number) => nightTime(gen.date, m);
  const minOf = (t: string) => Math.round((Date.parse(t) - Date.parse(at(0))) / 60_000);
  const tempAt = makeTemps(input.tempByHour, at);

  // ---- inputs: generated reports + edits, the truth behind them, the script
  const reports: Report[] = [...gen.reports];
  const people = new Map<string, Person>();
  const ownerOf = new Map<string, string>();
  for (const g of gen.truth) {
    for (const r of g.reportIds) ownerOf.set(r, g.id);
    people.set(g.id, { ...g, reportIds: [...g.reportIds], firstMin: Infinity, highRisk: false, onboard: false, refused: false });
  }
  const silentAt = new Map<number, string[]>();
  const availableAt = new Map<number, string[]>();
  const push = (m: Map<number, string[]>, k: number, v: string) => m.set(k, [...(m.get(k) ?? []), v]);
  for (const e of gen.script) push(e.kind === 'vanSilent' ? silentAt : availableAt, minOf(e.t), e.vanId);
  (input.edits ?? []).forEach((e, i) => {
    const m = minOf(e.t);
    if (!Number.isFinite(m) || m < 0 || m > END_MIN) throw new Error(`simulate: edit ${i} at ${JSON.stringify(e.t)} is outside 22:00–04:00`);
    if (e.kind === 'silenceVan') {
      if (!gen.vans.some((v) => v.id === e.vanId)) throw new Error(`simulate: edit ${i}: unknown van ${JSON.stringify(e.vanId)}`);
      push(silentAt, m, e.vanId);
      return;
    }
    const id = `${gen.night}:edit-${i + 1}`;
    const personId = `${gen.night}:edit-person-${i + 1}`;
    reports.push({
      id, night: gen.night, t: at(m), lat: e.lat, lng: e.lng, place: 'Added on /replay', category: e.category, count: e.count,
      flags: { elderly: false, injured: false, intoxicated: false, noBlanket: false }, statusToken: `${gen.night}:edit-status-${i + 1}`, synthetic: true,
    });
    ownerOf.set(id, personId);
    people.set(personId, {
      id: personId, category: e.category, elderly: false, reportedCount: e.count, actualCount: e.count, lat: e.lat, lng: e.lng,
      place: 'Added on /replay', reportIds: [id], refuses: false, firstMin: Infinity, highRisk: false, onboard: false, refused: false,
    });
  });
  const byMin = new Map<number, Report[]>();
  for (const r of reports) {
    const m = minOf(r.t);
    if (!Number.isFinite(m)) throw new Error(`simulate: report ${r.id} has an invalid time`);
    byMin.set(m, [...(byMin.get(m) ?? []), r]);
  }

  // High risk is judged once, at each person's first report (who + cold + extra + injured; no waiting yet),
  // so it depends only on the reports and the weather: both strategies count the same people.
  for (const r of [...reports].sort((a, b) => Date.parse(a.t) - Date.parse(b.t))) {
    const p = people.get(ownerOf.get(r.id)!)!;
    if (p.firstMin !== Infinity) continue;
    p.firstMin = minOf(r.t);
    const alone: Spot = {
      id: 'x', night: gen.night, lat: r.lat, lng: r.lng, place: r.place, risk: { total: 0, who: 0, cold: 0, wait: 0, extra: 0, injured: 0 },
      groups: [{ category: r.category, count: r.count, elderly: r.flags.elderly, reportIds: [r.id], heldBeds: 0 }],
      status: 'open', alert: 'none', reofferCount: 0, statusLine: '', createdAt: r.t, lastReportAt: r.t, version: 0, synthetic: true,
    };
    p.highRisk = risk(alone, [{ ...r, spotId: 'x' }], tempAt(p.firstMin), r.t).total >= HIGH_RISK;
  }

  // ---- state
  let s: NightState = emptyState(gen.night, input.shelters.map((x) => ({ ...x, held: 0, checkedIn: 0 })), gen.vans.map((v) => ({ ...v })));
  const vs = new Map<string, VanSim>(gen.vans.map((v) => [v.id, { silent: false }]));
  const recheckAt = new Map<number, string[]>();
  let recheckSeq = 0;
  const metrics: Metrics = {
    highRiskInsideBy1am: 0, highRiskReportedBy1am: 0, turnedAway: 0, avgWaitHighRiskMin: 0,
    wastedTrips: 0, stillOutside4am: 0, underCountsFixed: 0, wrongMerges: 0, escalations: 0,
  };

  // ---- timeline
  const events: DeskEvent[] = [];
  const frames: SimFrame[] = [];
  let last = { spots: new Map<string, Spot>(), vans: new Map<string, Van>(), shelters: new Map<string, string>() };
  let now = 0;
  const log = (kind: string, text: string, ids: { spotId?: string; vanId?: string; shelterId?: string } = {}) =>
    events.push({ id: `${gen.night}:e${events.length + 1}`, night: gen.night, t: at(now), kind, service: SIM_SERVICE, text, ...ids, synthetic: true });
  const frame = () => {
    const f: SimFrame = { t: at(now), spots: [], vans: [], shelters: [] };
    const next = { spots: new Map<string, Spot>(), vans: new Map<string, Van>(), shelters: new Map<string, string>() };
    for (const x of s.spots) {
      next.spots.set(x.id, x);
      if (last.spots.get(x.id) !== x) f.spots.push(x);
    }
    for (const v of s.vans) {
      const prev = last.vans.get(v.id);
      next.vans.set(v.id, prev && sameVan(prev, v) ? prev : v);
      if (!prev || !sameVan(prev, v)) f.vans.push(v);
    }
    for (const sh of s.shelters) {
      const key = `${sh.held}/${sh.checkedIn}`;
      next.shelters.set(sh.id, key);
      if (last.shelters.get(sh.id) !== key) f.shelters.push({ id: sh.id, held: sh.held, checkedIn: sh.checkedIn });
    }
    last = next;
    if (f.spots.length || f.vans.length || f.shelters.length) frames.push(f);
  };

  // ---- helpers over the state
  const spot = (id: string) => s.spots.find((x) => x.id === id)!;
  const van = (id: string) => s.vans.find((v) => v.id === id)!;
  const shelter = (id: string) => s.shelters.find((x) => x.id === id)!;
  const setSpot = (id: string, f: (x: Spot) => Spot) => (s = { ...s, spots: s.spots.map((x) => (x.id === id ? f(x) : x)) });
  const setVan = (id: string, f: (v: Van) => Van) => (s = { ...s, vans: s.vans.map((v) => (v.id === id ? f(v) : v)) });
  const setShelter = (id: string, f: (x: Shelter) => Shelter) => (s = { ...s, shelters: s.shelters.map((x) => (x.id === id ? f(x) : x)) });
  const vanName = (id: string) => `Van ${id.replace(/^van-/, '')}`;
  const startLeg = (vanId: string, to: { lat: number; lng: number }, kind: Leg['kind']) => {
    const from = van(vanId);
    const mins = Math.max(1, Math.ceil(straightLineMinutes([from.lat, from.lng], [to.lat, to.lng])));
    vs.get(vanId)!.leg = { fromMin: now, toMin: now + mins, to, kind };
  };
  /** Ends a leg: the van's state position becomes the destination. */
  const endLeg = (vanId: string) => {
    const leg = vs.get(vanId)!.leg!;
    setVan(vanId, (v) => ({ ...v, lat: leg.to.lat, lng: leg.to.lng, version: v.version + 1 }));
    vs.get(vanId)!.leg = undefined;
  };

  // ---- the night
  let needDispatch = false;
  for (now = 0; now <= END_MIN; now++) {
    // 1. Vans arriving (before new work, so a van that frees up this minute can take it).
    for (const v of s.vans) {
      const leg = vs.get(v.id)!.leg;
      if (leg && leg.toMin <= now) needDispatch = arrive(v.id, leg.kind) || needDispatch;
    }

    // 2. Script and edits: vans going silent / their crew tapping "I'm available".
    for (const id of silentAt.get(now) ?? []) {
      vs.get(id)!.silent = true;
      log('van_silent', `${vanName(id)} stops answering (simulated: no signal).`, { vanId: id });
    }
    for (const id of availableAt.get(now) ?? []) {
      vs.get(id)!.silent = false;
      if (van(id).status === 'blocked') {
        setVan(id, (v) => ({ ...v, status: 'idle', version: v.version + 1 }));
        log('van_available', `${vanName(id)}'s crew taps "I'm available": it can take jobs again.`, { vanId: id });
        needDispatch = true;
      }
    }

    // 3. New reports and refusal re-checks.
    for (const r of [...(byMin.get(now) ?? []), ...recheckReports(now)]) {
      const out = addReport(s, r);
      s = out.state;
      const sp = spot(out.spotId);
      const who = describe(r.category, r.count, r.flags.elderly);
      if (out.merged === 'new') log('report_new', `New report at ${r.place}: ${who}. New spot.`, { spotId: sp.id });
      else if (out.merged === 'same') log('report_same', `Another report about the same person (${who}) at ${r.place}: counted once.`, { spotId: sp.id });
      else log('report_different', `A different person at ${r.place}: ${who}. The spot now has ${sp.groups.reduce((n, g) => n + g.count, 0)} people.`, { spotId: sp.id });
      if (out.merged !== 'same') needDispatch = true;
    }

    // 4. Offers: accept after 1 min, or escalate.
    for (const v of s.vans) {
      const sim = vs.get(v.id)!;
      if (v.status !== 'offered' || sim.offeredAtMin === undefined) continue;
      const waited = now - sim.offeredAtMin;
      const sp = spot(v.spotId!);
      if (!sim.silent && waited >= ACCEPT_AFTER_MIN) {
        accept(v.id, sp.id);
        continue;
      }
      if (nr && !sim.ambered && waited >= AMBER_AFTER_MIN) {
        sim.ambered = true;
        setSpot(sp.id, (x) => ({ ...x, alert: 'amber' })); // an alert is derived: no version bump
        log('amber', `${vanName(v.id)} hasn't accepted in ${AMBER_AFTER_MIN} min: louder alert. The case is amber.`, { spotId: sp.id, vanId: v.id });
      }
      const limit = nr ? (sp.risk.total >= HIGH_RISK ? REASSIGN_HIGH_RISK_MIN : REASSIGN_OTHER_MIN) : BASELINE_NOTICE_MIN;
      if (waited >= limit) {
        reassign(v.id, sp.id);
        needDispatch = true;
      }
    }

    // 5. Dispatch, only on a trigger (§4.3).
    if (needDispatch && now < END_MIN) {
      needDispatch = false;
      await runDispatch();
    }
    frame();
  }
  now = END_MIN;

  // ---- metrics
  for (const p of people.values()) {
    const n = p.actualCount;
    if (p.highRisk && p.firstMin < ONE_AM_MIN) {
      metrics.highRiskReportedBy1am += n;
      if (p.insideMin !== undefined && p.insideMin <= ONE_AM_MIN) metrics.highRiskInsideBy1am += n;
    }
    if (p.insideMin === undefined && !p.onboard) metrics.stillOutside4am += n;
  }
  const hr = [...people.values()].filter((p) => p.highRisk);
  const hrPeople = hr.reduce((n, p) => n + p.actualCount, 0);
  metrics.avgWaitHighRiskMin = hrPeople === 0 ? 0 : hr.reduce((n, p) => n + p.actualCount * ((p.insideMin ?? END_MIN) - p.firstMin), 0) / hrPeople;
  metrics.wrongMerges = mergeAudit(s, [...people.values()]).wrongMerges;
  log('end', `04:00: the rescue teams' shift ends.`);
  frame();
  return { timeline: { night: gen.night, frameMode: 'delta', events, frames }, metrics };

  // ---------------------------------------------------------------------------------------------------------

  async function runDispatch() {
    const before = s;
    const r = nr ? await dispatch(s, at(now), travel, tempAt(now)) : await baselineDispatch(s, at(now), travel);
    s = r.state;
    if (nr) {
      for (const sp of s.spots) {
        const old = before.spots.find((x) => x.id === sp.id);
        if (!old) continue;
        for (const [i, g] of sp.groups.entries()) {
          const o = old.groups[i];
          if (g.holdShelterId && g.heldBeds > 0 && (o?.holdShelterId !== g.holdShelterId || o?.heldBeds !== g.heldBeds)) {
            const who = describe(g.category, g.count, g.elderly);
            log('beds_held', `${who.charAt(0).toUpperCase()}${who.slice(1)}: ${g.heldBeds} bed${g.heldBeds > 1 ? 's' : ''} held at ${shelter(g.holdShelterId).name} before any van moves.`, { spotId: sp.id, shelterId: g.holdShelterId });
          }
        }
        if (sp.alert === 'red_no_bed' && old.alert !== 'red_no_bed') {
          log('red_no_bed', `${sp.place}: no shelter that can take them has a free bed. No van is sent; the operator is alerted.`, { spotId: sp.id });
        }
      }
    }
    for (const o of r.offers) offerMade(o);
    if (nr) {
      // Red: a reassigned case that no van can take now.
      for (const sp of s.spots) {
        if (sp.status === 'open' && sp.reofferCount > 0 && sp.alert === 'none' && !r.offers.some((o) => o.spotId === sp.id)) {
          setSpot(sp.id, (x) => ({ ...x, alert: 'red_no_van' }));
          log('red_no_van', `${sp.place}: no other van can come now. Operator: call the crew, borrow a van from another zone, or call 112 if someone is injured.`, { spotId: sp.id });
        }
      }
    }
  }

  function offerMade(o: Offer) {
    const sim = vs.get(o.vanId)!;
    sim.offeredAtMin = now;
    sim.ambered = false;
    sim.job = { spotId: o.spotId, riders: [], stops: o.stops };
    setSpot(o.spotId, (x) => ({ ...x, alert: x.alert === 'red_no_bed' ? x.alert : 'none' }));
    const sp = spot(o.spotId);
    const extra = o.overflow > 0 ? ` ${o.overflow} won't fit: a second van is needed.` : '';
    log('offered', `Job offered to ${vanName(o.vanId)}: ${sp.place} (risk ${sp.risk.total}), ${Math.ceil(o.etaMin)} min away.${extra}`, { spotId: o.spotId, vanId: o.vanId });
  }

  function accept(vanId: string, spotId: string) {
    const sim = vs.get(vanId)!;
    sim.offeredAtMin = undefined;
    setSpot(spotId, (x) => ({ ...x, status: 'assigned', alert: x.alert === 'amber' ? 'none' : x.alert, statusLine: `${vanName(vanId)} is on the way.`, version: x.version + 1 }));
    setVan(vanId, (v) => ({ ...v, status: 'toSpot', version: v.version + 1 }));
    log('accepted', `${vanName(vanId)} accepts: on the way to ${spot(spotId).place}.`, { spotId, vanId });
    const sp = spot(spotId);
    startLeg(vanId, { lat: sp.lat, lng: sp.lng }, 'toSpot');
  }

  function reassign(vanId: string, spotId: string) {
    const sim = vs.get(vanId)!;
    sim.offeredAtMin = undefined;
    sim.job = undefined;
    metrics.escalations += 1;
    setSpot(spotId, (x) => ({ ...x, status: 'open', alert: 'none', vanId: undefined, offeredAt: undefined, reofferCount: x.reofferCount + 1, version: x.version + 1 }));
    setVan(vanId, (v) => ({ ...v, status: 'blocked', spotId: undefined, version: v.version + 1 }));
    const why = nr ? `didn't answer: reassigned automatically. The case keeps its place in the queue and its held bed.` : `didn't answer: the operator noticed after ${BASELINE_NOTICE_MIN} min (baseline assumption) and reassigns.`;
    log('reassigned', `${vanName(vanId)} ${why} ${vanName(vanId)} gets no new jobs until its crew taps "I'm available".`, { spotId, vanId });
  }

  /** Returns true if the dispatcher should run (a van became free or beds changed). */
  function arrive(vanId: string, kind: Leg['kind']): boolean {
    endLeg(vanId);
    const job = vs.get(vanId)!.job!;
    return kind === 'toSpot' ? atSpot(vanId, job) : atShelter(vanId, job);
  }

  function atSpot(vanId: string, job: Job): boolean {
    const sp = spot(job.spotId);
    // Who is really here, per group. A person in two groups (a missed merge) is only found once.
    const found = new Set<string>();
    const perGroup = sp.groups.map((g) => {
      const ps: Person[] = [];
      for (const rid of g.reportIds) {
        const p = people.get(ownerOf.get(rid)!)!;
        if (found.has(p.id) || p.insideMin !== undefined || p.onboard) continue;
        found.add(p.id);
        ps.push(p);
      }
      return ps;
    });
    const refusers = perGroup.flat().filter((p) => p.refuses);
    for (const p of refusers) {
      p.refused = true;
      p.refuses = false; // the truth records one refusal; the re-check is accepted (see the header)
      const m = now >= RECHECK_MIN ? now + 60 : RECHECK_MIN;
      // A re-check after 04:00 can't happen: the rescue teams' shift is over (§4). Say so, don't promise one.
      if (m <= END_MIN) push(recheckAt, m, p.id);
      const next = m <= END_MIN ? `re-check at ${at(m).slice(11, 16)}` : 'no re-check tonight: the rescue teams\' shift ends at 04:00';
      log('refused', `At ${sp.place}: ${describe(p.category, p.actualCount, p.elderly)} chooses to stay. Blanket given; ${next}.`, { spotId: sp.id, vanId });
    }
    const willing = perGroup.map((ps) => ps.filter((p) => !refusers.includes(p)));
    const actual = willing.map((ps) => ps.reduce((n, p) => n + p.actualCount, 0));
    const foundN = perGroup.map((ps) => ps.reduce((n, p) => n + p.actualCount, 0));

    let changed = false;
    if (nr) {
      const reported = sp.groups.reduce((n, g) => n + g.count, 0);
      const c = crewCount(s, sp.id, actual);
      s = c.state;
      changed = c.released > 0 || c.extraBooked > 0 || c.alerted;
      // Under- or over-counts the crew corrected on arrival (beds released or booked); refusals aren't counts.
      // Only groups the crew actually found: a late report about someone already inside isn't a miscount.
      if (c.released > 0 || c.extraBooked > 0) metrics.underCountsFixed += sp.groups.filter((g, i) => foundN[i]! > 0 && g.count !== foundN[i]).length;
      if (changed) {
        const parts = [c.released ? `${c.released} bed${c.released > 1 ? 's' : ''} released` : '', c.extraBooked ? `${c.extraBooked} extra booked` : '', c.alerted ? 'no bed for the extra people: operator alerted' : ''].filter(Boolean);
        const counted = actual.reduce((x, y) => x + y, 0);
        const head = counted === reported ? `The crew confirms ${counted} at ${sp.place}` : `The crew counts ${counted} at ${sp.place}, not ${reported}`;
        log('crew_count', `${head}: ${parts.join(', ')}.`, { spotId: sp.id, vanId });
      }
    } else {
      setSpot(sp.id, (x) => ({ ...x, groups: x.groups.map((g, i) => ({ ...g, count: actual[i]! })), version: x.version + 1 }));
    }

    // Board whole groups (a family is never split) while seats last; the rest wait for another van.
    // Night Round only boards a group whose beds are all held: a group short of beds (more people than reported,
    // and no room to book) is re-homed whole if a fitting shelter has room, or stays at the spot (red_no_bed).
    // Each rider takes its share of the group's held beds with it.
    const after = spot(sp.id);
    let seats = van(vanId).seats - van(vanId).onboard;
    const riders: Rider[] = [];
    const left: number[] = [];
    const boardedGroups: number[] = [];
    after.groups.forEach((g, i) => {
      const ps = willing[i]!;
      const n = ps.reduce((k, p) => k + p.actualCount, 0);
      if (n === 0) return;
      if (n > seats) {
        left.push(i);
        return;
      }
      let shelterId = g.holdShelterId;
      if (nr && g.heldBeds < n) {
        const to = rehome({ category: g.category, n, own: g.heldBeds > 0 ? g.holdShelterId : undefined, ownHeld: g.heldBeds }, after);
        if (!to) {
          left.push(i);
          log('red_no_bed', `At ${sp.place}: no bed that fits ${describe(g.category, n, g.elderly)}. They stay at the spot; the operator is alerted.`, { spotId: sp.id, vanId });
          return;
        }
        if (g.holdShelterId && g.heldBeds > 0) releaseBeds(g.holdShelterId, g.heldBeds);
        setShelter(to, (x) => ({ ...x, held: x.held + n, version: x.version + 1 }));
        shelterId = to;
      }
      seats -= n;
      boardedGroups.push(i);
      for (const p of ps) riders.push({ personId: p.id, n: p.actualCount, category: g.category, shelterId: nr ? shelterId : undefined, held: nr ? p.actualCount : 0 });
    });
    for (const r of riders) people.get(r.personId)!.onboard = true;
    const boarded = riders.reduce((n, r) => n + r.n, 0);
    // The boarded groups' holds now travel with their riders.
    setSpot(sp.id, (x) => ({ ...x, groups: x.groups.map((g, i) => (boardedGroups.includes(i) ? { ...g, heldBeds: 0, holdShelterId: undefined } : g)), version: x.version + 1 }));

    if (boarded === 0 && left.length === 0) {
      const allRefused = refusers.length > 0;
      // The crew count left out the people who chose to stay (so their beds were released), but they are still
      // here: a declined spot shows them, not "0 children". Groups keep their reports, so the merge audit is unchanged.
      const staying = perGroup.map((ps) => ps.filter((p) => refusers.includes(p)).reduce((n, p) => n + p.actualCount, 0));
      setSpot(sp.id, (x) => ({ ...x, status: allRefused ? 'declined' : 'empty', alert: 'none', statusLine: allRefused ? 'Chose to stay; blanket given.' : 'No one was found there.',
        ...(allRefused ? { groups: x.groups.map((g, i) => ({ ...g, count: staying[i] ?? 0 })) } : {}), version: x.version + 1 }));
      if (!allRefused && found.size === 0) {
        metrics.wastedTrips += 1;
        log('empty', `${vanName(vanId)} finds no one at ${sp.place}.`, { spotId: sp.id, vanId });
      }
      freeVan(vanId);
      return true;
    }
    if (left.length > 0) {
      // Seated groups leave the spot; the others stay open in the queue with their holds.
      setSpot(sp.id, (x) => ({ ...x, status: 'open', vanId: undefined, offeredAt: undefined, groups: x.groups.filter((_, i) => left.includes(i)), version: x.version + 1 }));
      log('picked', `${vanName(vanId)} picks up ${boarded} at ${sp.place}; ${left.length === 1 ? '1 group needs' : `${left.length} groups need`} another van.`, { spotId: sp.id, vanId });
    } else {
      setSpot(sp.id, (x) => ({ ...x, status: 'picked', statusLine: 'Picked up.', version: x.version + 1 }));
      log('picked', `${vanName(vanId)} picks up ${boarded} at ${sp.place}.`, { spotId: sp.id, vanId });
    }
    if (boarded === 0) {
      freeVan(vanId);
      return true;
    }
    job.riders = riders;
    if (nr) job.stops = nearestFirst(after, [...new Set(riders.map((r) => r.shelterId!))]);
    else for (const r of riders) r.shelterId = job.stops[0]; // the baseline's unchecked nearest shelter
    setVan(vanId, (v) => ({ ...v, status: 'toShelter', onboard: v.onboard + boarded, version: v.version + 1 }));
    nextStop(vanId, job);
    return changed;
  }

  function nextStop(vanId: string, job: Job) {
    // Riders whose shelter isn't a stop yet (re-homed after a turn-away) get one; anyone with nowhere stays out.
    for (const r of job.riders) if (r.shelterId && !job.stops.includes(r.shelterId)) job.stops.push(r.shelterId);
    if (job.riders.length === 0 || job.stops.length === 0) {
      for (const r of job.riders) people.get(r.personId)!.onboard = false;
      freeVan(vanId);
      return;
    }
    const sh = shelter(job.stops[0]!);
    startLeg(vanId, { lat: sh.lat, lng: sh.lng }, 'toShelter');
  }

  /** Nearest shelter that fits with room for the whole group (the operator phones round). '' if none. */
  function rehome(r: { category: Category; n: number; own?: string; ownHeld?: number }, from: { lat: number; lng: number }): string {
    const ok = s.shelters
      .filter((x) => fits(r.category, x) && estimatedFree(x) + (x.id === r.own ? r.ownHeld ?? 0 : 0) >= r.n)
      .sort((a, b) => distanceM(from, a) - distanceM(from, b) || (a.id < b.id ? -1 : 1));
    return ok[0]?.id ?? '';
  }

  function atShelter(vanId: string, job: Job): boolean {
    const shId = job.stops.shift()!;
    const sh = shelter(shId);
    let turned = 0;
    let taken = 0;
    let wrongType = false;
    for (const r of job.riders.filter((x) => x.shelterId === shId)) {
      const p = people.get(r.personId)!;
      const room = estimatedFree(shelter(shId)) + r.held;
      if (r.held > 0) releaseBeds(shId, r.held);
      r.held = 0;
      if (fits(r.category, sh) && r.n <= room) {
        setShelter(shId, (x) => ({ ...x, checkedIn: x.checkedIn + r.n, version: x.version + 1 }));
        p.insideMin = now;
        p.onboard = false;
        taken += r.n;
        job.riders = job.riders.filter((x) => x !== r);
      } else {
        wrongType ||= !fits(r.category, sh);
        turned += r.n;
        r.shelterId = rehome(r, sh) || undefined; // the operator phones round
      }
    }
    if (taken > 0) {
      const done = job.riders.length === 0 && spot(job.spotId).status === 'picked';
      if (done) setSpot(job.spotId, (x) => ({ ...x, status: 'inside', statusLine: insideLine(x), version: x.version + 1 }));
      log('inside', `${taken} ${taken === 1 ? 'person is' : 'people are'} inside ${sh.name}.`, { spotId: job.spotId, vanId, shelterId: shId });
    }
    if (turned > 0) {
      metrics.turnedAway += turned;
      metrics.wastedTrips += 1;
      const why = wrongType ? "it can't take them (wrong shelter type)" : 'it has no free bed';
      log('turned_away', `${sh.name} turns ${turned} away: ${why}. The operator phones round for another shelter.`, { spotId: job.spotId, vanId, shelterId: shId });
      const stranded = job.riders.filter((r) => r.shelterId === undefined);
      for (const r of stranded) people.get(r.personId)!.onboard = false;
      job.riders = job.riders.filter((r) => r.shelterId !== undefined);
    }
    const onboard = job.riders.reduce((n, r) => n + r.n, 0);
    setVan(vanId, (v) => ({ ...v, onboard, version: v.version + 1 }));
    nextStop(vanId, job);
    return true;
  }

  function releaseBeds(shId: string, n: number) {
    setShelter(shId, (x) => ({ ...x, held: x.held - n, version: x.version + 1 }));
  }

  function freeVan(vanId: string) {
    const sim = vs.get(vanId)!;
    sim.job = undefined;
    sim.offeredAtMin = undefined;
    setVan(vanId, (v) => ({ ...v, status: v.status === 'blocked' ? 'blocked' : 'idle', spotId: undefined, onboard: 0, version: v.version + 1 }));
  }

  function nearestFirst(from: { lat: number; lng: number }, ids: string[]): string[] {
    const order: string[] = [];
    let p = from;
    const left = [...ids];
    while (left.length) {
      left.sort((a, b) => distanceM(p, shelter(a)) - distanceM(p, shelter(b)) || (a < b ? -1 : 1));
      const next = left.shift()!;
      order.push(next);
      p = shelter(next);
    }
    return order;
  }

  /** Re-check reports for people who refused earlier: the crew asks again (§4.5). */
  function recheckReports(m: number): Report[] {
    return (recheckAt.get(m) ?? []).map((pid) => {
      const p = people.get(pid)!;
      recheckSeq += 1;
      const id = `${gen.night}:recheck-${recheckSeq}`;
      p.reportIds.push(id);
      ownerOf.set(id, p.id);
      log('recheck', `Re-check: the crew goes back to ${p.place} for ${describe(p.category, p.actualCount, p.elderly)} who chose to stay.`);
      return {
        id, night: gen.night, t: at(m), lat: p.lat, lng: p.lng, place: p.place, category: p.category, count: p.actualCount,
        flags: { elderly: p.elderly, injured: false, intoxicated: false, noBlanket: false }, note: 're-check', statusToken: `${gen.night}:recheck-status-${recheckSeq}`, synthetic: true,
      };
    });
  }
}

// ---------------------------------------------------------------------------------------------------------

const HOUR_MS = 3_600_000;
const IST_MS = 5.5 * HOUR_MS;

/** Hourly temperatures, looked up by the IST hour a minute falls in. A missing hour is an error, never NaN. */
function makeTemps(byHour: Readonly<Record<string, number>>, at: (m: number) => string): (m: number) => number {
  const table = new Map<number, number>();
  for (const [k, v] of Object.entries(byHour)) {
    const ms = Date.parse(k);
    if (!Number.isFinite(ms) || typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`simulate: bad temperature entry ${JSON.stringify(k)}: ${v}`);
    table.set(ms, v);
  }
  return (m) => {
    const ms = Date.parse(at(m));
    const hourStart = Math.floor((ms + IST_MS) / HOUR_MS) * HOUR_MS - IST_MS;
    const v = table.get(hourStart);
    if (v === undefined) throw new Error(`simulate: no temperature for the hour of ${at(m)}`);
    return v;
  };
}

const sameVan = (a: Van, b: Van) =>
  a.status === b.status && a.lat === b.lat && a.lng === b.lng && a.onboard === b.onboard && a.spotId === b.spotId;

function describe(category: Category, count: number, elderly: boolean): string {
  const old = elderly ? 'elderly ' : '';
  if (category === 'family') return `a family of ${count}`;
  if (category === 'child') return count === 1 ? 'a child alone' : `${count} children`;
  if (category === 'woman') return count === 1 ? `an ${old ? 'elderly woman' : 'woman'} alone`.replace('an woman', 'a woman') : `${count} ${old}women`;
  return count === 1 ? `${old ? 'an elderly man' : 'a man'}` : `${count} ${old}men`;
}

function insideLine(x: Spot): string {
  const n = x.groups.reduce((k, g) => k + g.count, 0);
  const g = x.groups[0];
  if (n === 1 && g?.category === 'woman') return "She's inside.";
  if (n === 1 && g?.category === 'man') return "He's inside.";
  return "They're inside.";
}

