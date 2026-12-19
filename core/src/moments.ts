import type { DeskEvent } from '../../shared/types';
import type { SimTimeline } from './simulate';

/**
 * "Pause at key moments" on /replay (CLAUDE.md §4.8, §12): the first time each rule shows itself in a night, with a
 * plain-language explanation. Works on any simulate() timeline (any night, seed or strategy), so /replay can call it
 * on the simulateNight result itself. A moment the night doesn't have is simply left out.
 */
export type KeyMoment = { eventId: string; t: string; kind: string; moment: MomentId; title: string; why: string };
export type MomentId = (typeof MOMENTS)[number]['moment'];

type Rule = { moment: string; kind: string; title: string; why: string; match?: (e: DeskEvent) => boolean;
  /** Prefer the first event this picks (the story's own example), else the first that matches. */
  prefer?: (e: DeskEvent) => boolean;
  /** A different title and explanation for some events of this kind (the baseline's version of a step). */
  variant?: { when: (e: DeskEvent) => boolean; title: string; why: string } };

const MOMENTS = [
  { moment: 'repeat', kind: 'report_same', title: 'A repeat report is counted once',
    why: 'Same category, count and elderly flag, the same injured / intoxicated / no-blanket flags, within 75 m of that person\'s earlier reports and within 30 min of the latest one: the same person. They get one bed and one seat, not two.' },
  { moment: 'different', kind: 'report_different', title: 'A different person adds up',
    why: 'Anything that differs from the people already at the spot is a new group, so the head-count goes up. When in doubt, the system does not merge: a missed merge only wastes a seat, a wrong one leaves someone behind.' },
  { moment: 'bed_first', kind: 'beds_held', title: 'A bed is held before any van moves',
    why: 'The dispatcher holds a bed of the right type first (a woman alone: a women\'s or family shelter). No van is sent to a shelter that cannot take the person.',
    prefer: (e: DeskEvent) => /^a woman alone:/i.test(e.text) },
  { moment: 'van_silent', kind: 'van_silent', title: 'A van goes silent',
    why: 'Its crew stops answering. Nothing is lost yet: the case is still in the queue with its bed, and the offer timer is running.' },
  { moment: 'amber', kind: 'amber', title: 'Amber at 3 minutes',
    why: 'The offer has not been accepted in 3 minutes: a second, louder alert, and the case turns amber on the desk.' },
  { moment: 'reassigned', kind: 'reassigned', title: 'Reassigned automatically',
    why: 'After 5 minutes (high risk) or 10, the case goes to the next van. It keeps its place in the queue and its held bed; the silent van gets no new jobs until its crew taps "I\'m available".',
    variant: { when: (e: DeskEvent) => /operator noticed/.test(e.text), title: 'Reassigned after 30 minutes (nearest van)',
      why: 'The nearest-van baseline has no automatic escalation. We assume the operator notices the silent van after 30 minutes (our assumption, labelled), and only then reassigns the case.' } },
  { moment: 'red_no_van', kind: 'red_no_van', title: 'Red: no van can come',
    why: 'The case is never dropped. The operator gets three options: call the crew, borrow a van from another zone, or call 112 if someone is injured.' },
  { moment: 'van_available', kind: 'van_available', title: '"I\'m available"',
    why: 'The silent van\'s crew taps "I\'m available", and it can take jobs again.' },
  { moment: 'crew_fewer', kind: 'crew_count', title: 'The crew finds fewer people',
    why: 'Beds are held for the highest likely count. The crew confirms who is actually there, and the extra beds are released straight away for someone else.',
    // fewer people found, but not 0: "The crew counts 2 at …, not 3: 1 bed released."
    match: (e: DeskEvent) => /counts [1-9]\d* at .*, not \d+: .*released/.test(e.text) },
  { moment: 'refused', kind: 'refused', title: 'A refusal is respected',
    why: 'The person chooses to stay. They get a blanket now and a re-check at 2 AM (or 60 minutes later if it is already past 2 AM, unless that is after the teams\' shift ends at 4 AM).' },
  { moment: 'recheck', kind: 'recheck', title: 'The 2 AM re-check',
    why: 'The crew goes back to the person who chose to stay. A second refusal is final for the night.' },
  { moment: 'no_bed', kind: 'red_no_bed', title: 'No fitting bed: the operator is told',
    why: 'Every shelter that can take this person is full. Instead of sending a van to a shelter that would turn them away, the operator is alerted.' },
  { moment: 'inside', kind: 'inside', title: '"She\'s inside."',
    why: 'The reporter\'s one status line now says so. No names, no photos: just the line.' },
  { moment: 'turned_away', kind: 'turned_away', title: 'Turned away at the door (nearest van)',
    why: 'The nearest-van baseline drives to the closest shelter without checking its type or its beds. This one could not take them.' },
] as const satisfies readonly Rule[];

/** The spot ids whose status line becomes "She's inside." (delta frames: the latest row per id is enough). */
function shesInside(timeline: SimTimeline): Set<string> {
  const ids = new Set<string>();
  for (const f of timeline.frames) for (const s of f.spots) if (s.statusLine === "She's inside.") ids.add(s.id);
  return ids;
}

/** The first event of each moment, in time order (the timeline's own order for ties). */
export function keyMoments(timeline: SimTimeline): KeyMoment[] {
  const women = shesInside(timeline);
  const out: KeyMoment[] = [];
  for (const rule of MOMENTS as readonly Rule[]) {
    const of = timeline.events.filter((e) => e.kind === rule.kind && (!rule.match || rule.match(e)));
    // "She's inside." is the story's line (§4.6): prefer a woman alone; any arrival inside otherwise.
    const prefer = rule.moment === 'inside' ? (x: DeskEvent) => !!x.spotId && women.has(x.spotId) : rule.prefer;
    const e = (prefer && of.find(prefer)) || of[0];
    if (!e) continue;
    let { title, why } = rule;
    if (rule.moment === 'inside' && !prefer!(e)) title = 'Inside a shelter';
    if (rule.variant?.when(e)) ({ title, why } = rule.variant);
    out.push({ eventId: e.id, t: e.t, kind: e.kind, moment: rule.moment as MomentId, title, why });
  }
  const order = new Map(timeline.events.map((e, i) => [e.id, i]));
  return out.sort((a, b) => order.get(a.eventId)! - order.get(b.eventId)!);
}
