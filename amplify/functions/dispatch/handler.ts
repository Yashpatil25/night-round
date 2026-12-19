import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { dispatch, type Offer } from '../../../core/src/dispatch';
import type { NightState } from '../../../core/src/state';
import { straightLineTravel } from '../../../core/src/travel';
import { appsync, CHANGE } from '../lifecycle/handler';
import type { DispatchPlan } from '../mutations/handler';
import { archivedTempC, currentRun, isReplayNight, running, timeFor } from '../replay/run';

// Triggers (§4.3), from the table streams with filters in backend.ts: a spot opens (new, or reassigned) or a van
// becomes idle. Which record fired doesn't matter: every night with an open spot gets one dispatch() pass.
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const DESK_NOTICE = `mutation DeskNotice($night: String!, $text: String!) { deskNotice(night: $night, text: $text) { ${CHANGE} } }`;
// With no reading at all, assume a cold Delhi night rather than none: 5°C still scores the cold (+15), so risk isn't understated.
export const FALLBACK_TEMP_C = 5;
export const TEMP_UNAVAILABLE = `Temperature unavailable: assuming ${FALLBACK_TEMP_C}°C`;
const DISPATCH_SPOT = `mutation DispatchSpot($spotId: ID!, $plan: AWSJSON!) { dispatchSpot(spotId: $spotId, plan: $plan) { ${CHANGE} } }`;
type Item = Record<string, unknown>;

// shortcut: whole-table scans; fine for one district (tens of rows). Query by night once tables grow.
async function scan(table: string): Promise<Item[]> {
  const out: Item[] = [];
  let ExclusiveStartKey: Item | undefined;
  do {
    const r = await db.send(new ScanCommand({ TableName: table, ConsistentRead: true, ExclusiveStartKey }));
    out.push(...(r.Items ?? []));
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return out;
}

// Delhi's current temperature (Open-Meteo, keyless) for real nights; a Live replay uses its night's archived hourly
// temperatures (archivedTempC). On an outage the last value is kept; with none, null: the run still dispatches at
// FALLBACK_TEMP_C, and the desk is told.
let temp: { c: number; at: number } | undefined;
export async function tempNow(): Promise<number | null> {
  if (temp && Date.now() - temp.at < 30 * 60e3) return temp.c;
  try {
    const r = await fetch('https://api.open-meteo.com/v1/forecast?latitude=28.65&longitude=77.23&current=temperature_2m', { signal: AbortSignal.timeout(3000) });
    const c = ((await r.json()) as { current?: { temperature_2m?: unknown } }).current?.temperature_2m;
    if (typeof c !== 'number' || !Number.isFinite(c)) throw new Error(`Open-Meteo gave ${JSON.stringify(c)}`);
    temp = { c, at: Date.now() };
  } catch (e) {
    console.warn('temperature unavailable:', (e as Error).message, temp ? `keeping ${temp.c}` : 'no last value, cold score off');
    if (!temp) return null;
  }
  return temp.c;
}

/** One write per spot whose risk, holds or alert changed, or that got a van. Versions are the ones dispatch() saw. */
export function plans(before: NightState, after: NightState, offers: Offer[]): [string, DispatchPlan][] {
  const was = new Map(before.spots.map((s) => [s.id, s]));
  const vans = new Map(before.vans.map((v) => [v.id, v]));
  const out: [string, DispatchPlan][] = [];
  for (const s of after.spots) {
    const b = was.get(s.id)!;
    const o = offers.find((x) => x.spotId === s.id);
    if (!o && JSON.stringify([s.risk, s.groups, s.alert]) === JSON.stringify([b.risk, b.groups, b.alert])) continue;
    out.push([s.id, { version: b.version, risk: s.risk, groups: s.groups, alert: s.alert,
      ...(o ? { offer: { vanId: o.vanId, vanVersion: vans.get(o.vanId)!.version, etaMin: o.etaMin } } : {}) }]);
  }
  return out;
}

const noticed = new Set<string>(); // nights this container already told: once each, not on every trigger

/** One INFO line per run for CONFLICTs: a concurrent dispatcher run changed the spot first, which is expected (the
 * conditional write keeps one winner) and not worth a WARN per spot. Other non-OK codes stay WARN. */
export const handler = async () => {
  const seen = { conflicts: 0 };
  try {
    await dispatchAll(seen);
  } finally {
    if (seen.conflicts) console.info(`dispatchSpot CONFLICT on ${seen.conflicts} spot(s): another dispatcher run changed them first (expected; one winner)`);
  }
};

async function dispatchAll(seen: { conflicts: number }) {
  const gql = await appsync();
  // A concurrent run (the other stream) can take the same van first: then re-read and dispatch again.
  for (let round = 0; round < 3; round++) {
    const [spots, vans, shelters, reports] = await Promise.all(
      [process.env.SPOT_TABLE, process.env.VAN_TABLE, process.env.SHELTER_TABLE, process.env.REPORT_TABLE].map((t) => scan(t!)));
    // Real nights, and the running Live replay's night (a stopped or finished replay's open spots stay as they are).
    const run = await currentRun(db, process.env.COUNTER_TABLE!, 0);
    const live = running(run) ? run : undefined;
    const nights = [...new Set(spots.filter((s) => s.status === 'open').map((s) => s.night as string))]
      .filter((n) => !isReplayNight(n) || n === live?.night);
    if (!nights.length) return;
    const measured = nights.some((n) => !isReplayNight(n)) ? await tempNow() : null;
    let state = { vans, shelters } as unknown as Pick<NightState, 'vans' | 'shelters'>;
    let conflict = false;
    for (const night of nights) {
      const now = timeFor(live, night); // the replay clock on the replay's night
      const reading = isReplayNight(night) ? archivedTempC(live!.date, now) : measured;
      const tempC = reading ?? FALLBACK_TEMP_C;
      if (reading === null && !noticed.has(night)) {
        await gql.graphql({ query: DESK_NOTICE, variables: { night, text: TEMP_UNAVAILABLE } });
        noticed.add(night);
      }
      const mine = spots.filter((s) => s.night === night);
      const ids = new Set(mine.map((s) => s.id));
      const before = { night, ...state, spots: mine, reports: reports.filter((r) => ids.has(r.spotId)) } as unknown as NightState;
      const r = await dispatch(before, now, straightLineTravel, tempC);
      for (const [spotId, plan] of plans(before, r.state, r.offers)) {
        let code: string;
        try { // one spot's failure must not cost the other spots their offers in this run
          const res = (await gql.graphql({ query: DISPATCH_SPOT, variables: { spotId, plan: JSON.stringify(plan) } })) as { data: { dispatchSpot: { code: string } } };
          code = res.data.dispatchSpot.code;
        } catch (e) {
          console.error('dispatchSpot failed', spotId, JSON.stringify(e).slice(0, 500));
          continue;
        }
        if (code === 'CONFLICT') seen.conflicts++;
        else if (code !== 'OK') console.warn('dispatchSpot', spotId, code);
        if (code === 'CONFLICT' && plan.offer) conflict = true;
      }
      state = { vans: r.state.vans, shelters: r.state.shelters }; // vans offered for one night aren't free for the next
    }
    if (!conflict) return;
  }
};
