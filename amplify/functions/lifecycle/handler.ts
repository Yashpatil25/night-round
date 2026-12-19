import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { getAmplifyDataClientConfig } from '@aws-amplify/backend/function/runtime';
import { Amplify } from 'aws-amplify';
import { generateClient } from 'aws-amplify/data';

// §4.4 / §6.5 ladder, in real seconds; every wait is multiplied by the execution's timeScale (1 live, 1/60 Live replay).
export const MIN_NO_VAN_S = 10;
export const LADDER_S = { offer: 180, remindHighRisk: 120, remindOther: 420, noVan: 120, outcome: 6 * 3600 };

/** Task timeouts for this round of the ladder (Step Functions needs whole seconds, at least 1). */
export function plan(riskTotal: number, timeScale: number) {
  if (!(timeScale > 0 && timeScale <= 1)) throw new Error(`timeScale must be in (0, 1], got ${timeScale}`);
  const s = (sec: number) => Math.max(1, Math.round(sec * timeScale));
  return {
    offer: s(LADDER_S.offer), // amber 3 min after the offer
    remind: s(riskTotal >= 50 ? LADDER_S.remindHighRisk : LADDER_S.remindOther), // reassigned at 5 min (risk ≥ 50) or 10 min
    // No van offered within 2 min → red (§4.4). Never under 10 s: at TIME_SCALE 1/60 (2 s) a cold dispatcher run
    // (~5 s) would lose the race and the desk would flash a false red. Real time (120 s) is unaffected.
    noVan: Math.max(MIN_NO_VAN_S, s(LADDER_S.noVan)),
    outcome: s(LADDER_S.outcome),
  };
}

// Live replay "human van": a person plays that van, so each offer to it waits at least HUMAN_MIN_S real seconds before
// amber, and again before reassignment, whatever the timeScale. Only offers to a run's humanVan use it; every other case
// keeps plan() unchanged.
export const HUMAN_MIN_S = 20;
export function humanWaits(riskTotal: number, timeScale: number) {
  const t = plan(riskTotal, timeScale);
  return { offer: Math.max(HUMAN_MIN_S, t.offer), remind: Math.max(HUMAN_MIN_S, t.remind) };
}

// Every field of Change: AppSync pushes only the fields the mutation selected, so subscribers would get nulls otherwise.
export const CHANGE = `ok code
  spot { id night lat lng place groups { category count elderly reportIds holdShelterId heldBeds } risk { total who cold wait extra injured }
    status alert vanId offeredAt reofferCount statusLine createdAt lastReportAt version synthetic updatedAt }
  van { id lat lng seats onboard status spotId version createdAt updatedAt }
  shelters { id name lat lng capacity type typeSource lastNightOccupied occupancyDate held checkedIn coordSource version createdAt updatedAt }
  event { id night t kind service text spotId vanId shelterId synthetic createdAt updatedAt }`;
const CASE_STEP = `mutation CaseStep($spotId: ID!, $step: String!, $taskToken: String) { caseStep(spotId: $spotId, step: $step, taskToken: $taskToken) { ${CHANGE} } }`;

type Input = { spotId: string; step: string; timeScale: number; token?: string };

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
// Only .graphql is used; the generated client type is too deep for the compiler without the Schema.
type Gql = { graphql(o: { query: string; variables: Record<string, unknown> }): Promise<unknown> };
let client: Gql | undefined;

/** AppSync as this Lambda's IAM role (schema-level allow.resource). Also used by the dispatch Lambda. */
export async function appsync(): Promise<Gql> {
  if (!client) {
    const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(process.env as never);
    Amplify.configure(resourceConfig, libraryOptions);
    client = generateClient() as unknown as Gql;
  }
  return client;
}

export const handler = async (e: Input) => {
  if (e.step === 'plan') {
    const spot = (await db.send(new GetCommand({ TableName: process.env.SPOT_TABLE!, Key: { id: e.spotId } }))).Item;
    if (!spot) throw new Error(`spot ${e.spotId} not found`);
    return plan((spot.risk as { total: number }).total, e.timeScale);
  }
  const res = (await (await appsync()).graphql({ query: CASE_STEP, variables: { spotId: e.spotId, step: e.step, taskToken: e.token ?? null } })) as {
    data: { caseStep: { ok: boolean; code: string } };
  };
  return { ok: res.data.caseStep.ok, code: res.data.caseStep.code }; // the full rows went to onChange; Step Functions needs only the code
};
