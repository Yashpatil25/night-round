import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { dispatch, type Offer } from '../../../core/src/dispatch';
import type { NightState } from '../../../core/src/state';
import { straightLineTravel } from '../../../core/src/travel';
import { appsync, CHANGE } from '../lifecycle/handler';
import type { DispatchPlan } from '../mutations/handler';

// Triggers (§4.3), from the table streams with filters in backend.ts: a spot opens (new, or reassigned) or a van
// becomes idle. Which record fired doesn't matter: every night with an open spot gets one dispatch() pass.
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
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

// shortcut: Delhi's current temperature (Open-Meteo, keyless) for every night, Live replays included. A replay should
// use its night's archived hourly temperature once startReplay exists. On an outage the last value is kept; with none, throw.
let temp: { c: number; at: number } | undefined;
async function tempNow(): Promise<number> {
  if (temp && Date.now() - temp.at < 30 * 60e3) return temp.c;
  try {
    const r = await fetch('https://api.open-meteo.com/v1/forecast?latitude=28.65&longitude=77.23&current=temperature_2m', { signal: AbortSignal.timeout(3000) });
    const c = ((await r.json()) as { current?: { temperature_2m?: unknown } }).current?.temperature_2m;
    if (typeof c !== 'number' || !Number.isFinite(c)) throw new Error(`Open-Meteo gave ${JSON.stringify(c)}`);
    temp = { c, at: Date.now() };
  } catch (e) {
    if (!temp) throw e;
    console.warn('temperature: keeping the last value', temp.c, (e as Error).message);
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

export const handler = async () => {
  const gql = await appsync();
  // A concurrent run (the other stream) can take the same van first: then re-read and dispatch again.
  for (let round = 0; round < 3; round++) {
    const [spots, vans, shelters, reports] = await Promise.all(
      [process.env.SPOT_TABLE, process.env.VAN_TABLE, process.env.SHELTER_TABLE, process.env.REPORT_TABLE].map((t) => scan(t!)));
    const nights = [...new Set(spots.filter((s) => s.status === 'open').map((s) => s.night as string))];
    if (!nights.length) return;
    const now = new Date().toISOString();
    const tempC = await tempNow();
    let state = { vans, shelters } as unknown as Pick<NightState, 'vans' | 'shelters'>;
    let conflict = false;
    for (const night of nights) {
      const mine = spots.filter((s) => s.night === night);
      const ids = new Set(mine.map((s) => s.id));
      const before = { night, ...state, spots: mine, reports: reports.filter((r) => ids.has(r.spotId)) } as unknown as NightState;
      const r = await dispatch(before, now, straightLineTravel, tempC);
      for (const [spotId, plan] of plans(before, r.state, r.offers)) {
        const res = (await gql.graphql({ query: DISPATCH_SPOT, variables: { spotId, plan: JSON.stringify(plan) } })) as { data: { dispatchSpot: { code: string } } };
        const code = res.data.dispatchSpot.code;
        if (code !== 'OK') console.warn('dispatchSpot', spotId, code);
        if (code === 'CONFLICT' && plan.offer) conflict = true;
      }
      state = { vans: r.state.vans, shelters: r.state.shelters }; // vans offered for one night aren't free for the next
    }
    if (!conflict) return;
  }
};
