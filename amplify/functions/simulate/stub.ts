import type { DeskEvent, Metrics, Spot, Van } from '../../../shared/types';
import { replayNight, type Frame, type SimInput, type SimOutput, type Simulator } from './contract';

// Stand-in until @core's simulate() lands. A tiny, valid, deterministic timeline with every
// metric at 0 and every text marked "[stub]", so its output can never pass for real results (§4: never invent).

const ZERO: Metrics = {
  highRiskInsideBy1am: 0, highRiskReportedBy1am: 0, turnedAway: 0, avgWaitHighRiskMin: 0,
  wastedTrips: 0, stillOutside4am: 0, underCountsFixed: 0, wrongMerges: 0, escalations: 0,
};

export const stubSimulator: Simulator = {
  version: 'stub-1',
  run({ date, seed, strategy, shelters }: SimInput): SimOutput {
    const night = replayNight(date, seed);
    const at = (hhmm: string) => `${date}T${hhmm}:00+05:30`;
    const shelter = [...shelters].sort((a, b) => a.id.localeCompare(b.id))[0];
    const spotId = `${night}:spot-1`;

    const spot = (t: string, status: Spot['status'], statusLine: string, vanId?: string): Spot => ({
      id: spotId, night, lat: 28.6507, lng: 77.2334, place: 'Jama Masjid Gate 1 [stub]',
      groups: [{ category: 'woman', count: 1, elderly: false, reportIds: [`${night}:report-1`],
        holdShelterId: shelter?.id, heldBeds: shelter && status !== 'inside' ? 1 : 0 }],
      risk: { total: 0, who: 0, cold: 0, wait: 0, extra: 0, injured: 0 },
      status, alert: 'none', vanId, offeredAt: vanId ? at('22:11') : undefined, reofferCount: 0,
      statusLine, createdAt: at('22:10'), lastReportAt: at('22:10'), version: 0, synthetic: true,
    });
    const van = (status: Van['status'], lat: number, lng: number, onboard = 0): Van => ({
      id: 'van-A', lat, lng, seats: 6, onboard, status, spotId: status === 'idle' ? undefined : spotId, version: 0,
    });
    const beds = (held: number, checkedIn: number) => (shelter ? [{ id: shelter.id, held, checkedIn }] : []);

    const steps: [string, string, string, Frame][] = [
      ['22:10', 'report', `[stub] Report at Jama Masjid Gate 1 (seed ${seed}, ${strategy})`,
        { t: at('22:10'), spots: [spot(at('22:10'), 'open', 'Reported. Finding a van and a bed.')], vans: [van('idle', 28.6669, 77.2283)], shelters: beds(1, 0) }],
      ['22:11', 'offer', '[stub] Offered to Van A',
        { t: at('22:11'), spots: [spot(at('22:11'), 'offered', 'Finding a van and a bed.', 'van-A')], vans: [van('offered', 28.6669, 77.2283)], shelters: beds(1, 0) }],
      ['22:12', 'accept', '[stub] Van A accepted',
        { t: at('22:12'), spots: [spot(at('22:12'), 'assigned', 'Van A is on the way.', 'van-A')], vans: [van('toSpot', 28.6669, 77.2283)], shelters: beds(1, 0) }],
      ['22:40', 'outcome', shelter ? `[stub] Inside at ${shelter.name}` : '[stub] No shelters loaded',
        { t: at('22:40'), spots: [spot(at('22:40'), shelter ? 'inside' : 'empty', shelter ? "She's inside." : 'No shelter data.', 'van-A')],
          vans: [van('idle', shelter?.lat ?? 28.6507, shelter?.lng ?? 77.2334)], shelters: beds(0, shelter ? 1 : 0) }],
    ];
    const events: DeskEvent[] = steps.map(([hhmm, kind, text], i) => ({
      id: `${night}:e${i + 1}`, night, t: at(hhmm), kind, service: 'Lambda: simulateNight', text,
      spotId, vanId: kind === 'report' ? undefined : 'van-A', shelterId: kind === 'outcome' ? shelter?.id : undefined, synthetic: true,
    }));
    return { timeline: { night, events, frames: steps.map((s) => s[3]) }, metrics: { ...ZERO } };
  },
};
