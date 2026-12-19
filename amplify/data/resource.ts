import { a, defineData, type ClientSchema } from '@aws-amplify/backend';
import { dispatch } from '../functions/dispatch/resource';
import { lifecycle } from '../functions/lifecycle/resource';
import { mutations } from '../functions/mutations/resource';
import { replay } from '../functions/replay/resource';
import { simulate } from '../functions/simulate/resource';
import { voice } from '../functions/voice/resource';

// Mirrors shared/types.ts. Clients only READ these tables: every write goes through B's
// custom mutations (Lambda, DynamoDB conditional writes on `version`), so model mutations are off.

// Fields shared by each model and its *Row custom type (a custom type can't reference a model,
// and the onChange subscription payload must be a custom type).
const spotFields = {
  night: a.string().required(), // night key, e.g. "2026-01-06"; spot ids are night-scoped ("2026-01-06:spot-1")
  lat: a.float().required(),
  lng: a.float().required(),
  place: a.string().required(),
  groups: a.ref('Group').required().array().required(),
  risk: a.ref('Risk').required(),
  status: a.ref('SpotStatus').required(),
  alert: a.ref('Alert').required(),
  vanId: a.id(),
  offeredAt: a.datetime(),
  reofferCount: a.integer().required(),
  statusLine: a.string().required(),
  createdAt: a.datetime().required(),
  lastReportAt: a.datetime().required(),
  version: a.integer().required(),
  synthetic: a.boolean().required(),
};
const shelterFields = {
  // id is the DUSIB NS code, e.g. "NS011"
  name: a.string().required(),
  lat: a.float().required(),
  lng: a.float().required(),
  capacity: a.integer().required(),
  type: a.ref('ShelterType').required(),
  typeSource: a.ref('TypeSource').required(),
  lastNightOccupied: a.integer().required(),
  occupancyDate: a.date().required(),
  held: a.integer().required(),
  checkedIn: a.integer().required(),
  coordSource: a.string().required(), // 'location-service' | 'manual' (a hyphen isn't a valid GraphQL enum value)
  version: a.integer().required(),
};
const vanFields = {
  lat: a.float().required(),
  lng: a.float().required(),
  seats: a.integer().required(),
  onboard: a.integer().required(),
  status: a.ref('VanStatus').required(),
  spotId: a.id(),
  version: a.integer().required(),
};
const eventFields = {
  night: a.string().required(), // replay/live night key, e.g. "2026-01-06"
  t: a.datetime().required(),
  kind: a.string().required(),
  service: a.string().required(),
  text: a.string().required(),
  spotId: a.id(),
  vanId: a.id(),
  shelterId: a.id(),
  synthetic: a.boolean().required(),
};
const row = { id: a.id().required(), createdAt: a.datetime().required(), updatedAt: a.datetime().required() };

export const schema = a.schema({
  Category: a.enum(['man', 'woman', 'child', 'family']),
  ShelterType: a.enum(['men', 'women', 'family', 'special']),
  TypeSource: a.enum(['name', 'default']),
  SpotStatus: a.enum(['open', 'offered', 'assigned', 'picked', 'inside', 'empty', 'declined']),
  Alert: a.enum(['none', 'amber', 'red_no_van', 'red_no_bed']),
  VanStatus: a.enum(['idle', 'offered', 'toSpot', 'toShelter', 'blocked']),
  Outcome: a.enum(['inside', 'refused', 'hospital', 'not_found']),

  ReportFlags: a.customType({
    elderly: a.boolean().required(),
    injured: a.boolean().required(),
    intoxicated: a.boolean().required(),
    noBlanket: a.boolean().required(),
  }),
  Group: a.customType({
    category: a.ref('Category').required(),
    count: a.integer().required(),
    elderly: a.boolean().required(),
    reportIds: a.string().required().array().required(),
    holdShelterId: a.string(),
    heldBeds: a.integer().required(),
  }),
  Risk: a.customType({
    total: a.float().required(),
    who: a.float().required(),
    cold: a.float().required(),
    wait: a.float().required(),
    extra: a.float().required(),
    injured: a.float().required(),
  }),

  Report: a
    .model({
      night: a.string().required(), // the spot's night, e.g. "2026-12-18" (shared/types.ts)
      t: a.datetime().required(),
      lat: a.float().required(),
      lng: a.float().required(),
      place: a.string().required(),
      category: a.ref('Category').required(),
      count: a.integer().required(),
      flags: a.ref('ReportFlags').required(),
      note: a.string(),
      spotId: a.id(),
      statusToken: a.string().required(),
      synthetic: a.boolean().required(),
    })
    .secondaryIndexes((index) => [index('statusToken'), index('spotId')])
    .disableOperations(['mutations', 'subscriptions'])
    // Reports carry the reporter's status token and free-text note: desk only.
    .authorization((allow) => [allow.groups(['desk']).to(['read'])]),

  Spot: a
    .model(spotFields)
    .disableOperations(['mutations', 'subscriptions'])
    .authorization((allow) => [allow.groups(['desk', 'van']).to(['read'])]),

  Shelter: a
    .model(shelterFields)
    .disableOperations(['mutations', 'subscriptions'])
    // Shelter capacities are public DUSIB data.
    .authorization((allow) => [allow.groups(['desk', 'van']).to(['read']), allow.publicApiKey().to(['read'])]),

  Van: a
    .model(vanFields)
    .disableOperations(['mutations', 'subscriptions'])
    .authorization((allow) => [allow.groups(['desk', 'van']).to(['read'])]),

  // Event log for /desk. `service` names the AWS service that did it (R8 "How this runs on AWS").
  // Mirrors `Event` in shared/types.ts (PR #4).
  Event: a
    .model(eventFields)
    .secondaryIndexes((index) => [index('night').sortKeys(['t'])])
    .disableOperations(['mutations', 'subscriptions'])
    .authorization((allow) => [allow.groups(['desk', 'van']).to(['read'])]),

  SpotRow: a.customType({ ...spotFields, ...row }),
  ShelterRow: a.customType({ ...shelterFields, ...row }),
  VanRow: a.customType({ ...vanFields, ...row }),
  EventRow: a.customType({ ...eventFields, ...row }),

  // ---- Mutations (shared/api.md). One Lambda; every write is a conditional DynamoDB transaction.
  // Each returns the rows it wrote; onChange pushes them live to /desk and /van.
  // Server-side writes (Step Functions) must also go through AppSync mutations so they reach onChange.
  // Nullable on purpose: onChange inherits this type and is null when a client first subscribes.
  // code: OK | ALREADY_TAKEN | NOT_BLOCKED | NOT_FOUND | ALREADY_DONE | NO_BED | CONFLICT | NOT_OPEN | NOT_OFFERED | BAD_STEP
  //   (caseStep also answers OFFERED | ACCEPTED: the case already moved on, the waiting task resumes with it)
  Change: a.customType({
    ok: a.boolean().required(),
    code: a.string().required(),
    spot: a.ref('SpotRow'),
    van: a.ref('VanRow'),
    shelters: a.ref('ShelterRow').required().array(),
    event: a.ref('EventRow'),
  }),

  acceptOffer: a
    .mutation()
    // taskToken: optional and ignored. The Step Functions token is kept server-side, so the van never needs it.
    .arguments({ spotId: a.id().required(), vanId: a.id().required(), taskToken: a.string() })
    .returns(a.ref('Change'))
    .handler(a.handler.function(mutations))
    .authorization((allow) => [allow.groups(['van'])]),
  operatorAcceptByPhone: a
    .mutation()
    .arguments({ spotId: a.id().required(), vanId: a.id().required() })
    .returns(a.ref('Change'))
    .handler(a.handler.function(mutations))
    .authorization((allow) => [allow.groups(['desk'])]),
  vanAvailable: a
    .mutation()
    .arguments({ vanId: a.id().required() })
    .returns(a.ref('Change'))
    .handler(a.handler.function(mutations))
    .authorization((allow) => [allow.groups(['van', 'desk'])]),
  recordOutcome: a
    .mutation()
    .arguments({ spotId: a.id().required(), outcome: a.ref('Outcome').required() })
    .returns(a.ref('Change'))
    .handler(a.handler.function(mutations))
    .authorization((allow) => [allow.groups(['van', 'desk'])]),
  // The crew's real count, one number (0–20) per group in spot.groups order (shared/api.md recordPickup).
  recordPickup: a
    .mutation()
    .arguments({ spotId: a.id().required(), vanId: a.id().required(), actualCounts: a.integer().required().array().required() })
    .returns(a.ref('Change'))
    .handler(a.handler.function(mutations))
    .authorization((allow) => [allow.groups(['van', 'desk'])]),
  // "These are different people": the group at groupIndex, or every merged group, back to one group per report (open spots only).
  splitGroup: a
    .mutation()
    .arguments({ spotId: a.id().required(), groupIndex: a.integer() })
    .returns(a.ref('Change'))
    .handler(a.handler.function(mutations))
    .authorization((allow) => [allow.groups(['desk'])]),

  // Case lifecycle step (queue | red | await_accept | remind | reassign | await_outcome), called only by the Step Functions task Lambda.
  // The real caller is the lifecycle Lambda's IAM role (schema-level allow.resource below). Amplify requires an op-level
  // rule too, so it names a Cognito group that no user is ever put in: no person can call caseStep.
  caseStep: a
    .mutation()
    .arguments({ spotId: a.id().required(), step: a.string().required(), taskToken: a.string() })
    .returns(a.ref('Change'))
    .handler(a.handler.function(mutations))
    .authorization((allow) => [allow.group('step-functions-only')]),

  // One spot's result from the dispatcher Lambda (/core dispatch()): risk, bed holds, no-bed alert, van offer. IAM only,
  // same trick as caseStep. `plan` is AWSJSON: { version, risk, groups, alert, offer?: { vanId, vanVersion, etaMin } }.
  dispatchSpot: a
    .mutation()
    .arguments({ spotId: a.id().required(), plan: a.json().required() })
    .returns(a.ref('Change'))
    .handler(a.handler.function(mutations))
    .authorization((allow) => [allow.group('step-functions-only')]),

  // A notice on the desk's event log from the dispatcher Lambda (e.g. "Temperature unavailable: assuming 5°C"). IAM only.
  // Not for the app: the mutations Lambda calls it after submitReport's write, so onChange pushes the report's Change.
  reportChange: a
    .mutation()
    .arguments({ spotId: a.id().required(), eventId: a.id().required() })
    .returns(a.ref('Change'))
    .handler(a.handler.function(mutations))
    .authorization((allow) => [allow.group('step-functions-only')]),

  // Not for the app: the replay Lambda frees each of a stopped run's vans, so onChange pushes the idle van to /van and /desk.
  freeVan: a
    .mutation()
    .arguments({ vanId: a.id().required(), night: a.string().required() })
    .returns(a.ref('Change'))
    .handler(a.handler.function(mutations))
    .authorization((allow) => [allow.group('step-functions-only')]),
  deskNotice: a
    .mutation()
    .arguments({ night: a.string().required(), text: a.string().required() })
    .returns(a.ref('Change'))
    .handler(a.handler.function(mutations))
    .authorization((allow) => [allow.group('step-functions-only')]),

  // ---- Night simulation (§6.4). Public via the API key, but only for the fixed nights × seeds,
  // served from the DynamoDB cache; public fresh runs (misses, edits) are capped per IST day; edits are size-capped. The timeline is AWSJSON (shape owned by /core).
  Strategy: a.enum(['nr', 'base']),
  SimMetrics: a.customType({
    highRiskInsideBy1am: a.integer().required(),
    highRiskReportedBy1am: a.integer().required(),
    turnedAway: a.integer().required(),
    avgWaitHighRiskMin: a.float().required(),
    wastedTrips: a.integer().required(),
    stillOutside4am: a.integer().required(),
    underCountsFixed: a.integer().required(),
    wrongMerges: a.integer().required(),
    escalations: a.integer().required(),
  }),
  SimResult: a.customType({
    date: a.string().required(),
    seed: a.integer().required(),
    strategy: a.ref('Strategy').required(),
    night: a.string().required(),
    engine: a.string().required(), // "core-<hash of /core + replay weather>"
    cached: a.boolean().required(),
    computedAt: a.datetime().required(),
    metrics: a.ref('SimMetrics').required(),
    timeline: a.json().required(),
  }),
  CompareRow: a.customType({
    seed: a.integer().required(),
    nr: a.ref('SimMetrics').required(),
    base: a.ref('SimMetrics').required(),
  }),
  MetricSummary: a.customType({
    metric: a.string().required(),
    nrMean: a.float().required(),
    nrMin: a.float().required(),
    nrMax: a.float().required(),
    baseMean: a.float().required(),
    baseMin: a.float().required(),
    baseMax: a.float().required(),
  }),
  CompareResult: a.customType({
    date: a.string().required(),
    engine: a.string().required(),
    rows: a.ref('CompareRow').required().array().required(),
    summary: a.ref('MetricSummary').required().array().required(),
  }),
  simulateNight: a
    .query()
    .arguments({ date: a.string().required(), seed: a.integer().required(), strategy: a.ref('Strategy').required(), edits: a.json() })
    .returns(a.ref('SimResult'))
    .handler(a.handler.function(simulate))
    .authorization((allow) => [allow.publicApiKey(), allow.groups(['desk', 'van'])]),
  compareNights: a
    .query()
    .arguments({ date: a.string().required(), seeds: a.integer().array() }) // omit seeds = all 20
    .returns(a.ref('CompareResult'))
    .handler(a.handler.function(simulate))
    .authorization((allow) => [allow.publicApiKey(), allow.groups(['desk', 'van'])]),

  // A report from /report (public API key, capped per IST day) or the desk (phone calls). The caller gets only a receipt:
  // returning the spot (location, groups, risk) would let anyone probe coordinates for vulnerable people. The full
  // Change reaches /desk through reportChange (backend only) → onChange.
  ReportReceipt: a.customType({ ok: a.boolean().required(), code: a.string().required(), statusToken: a.string(), statusLine: a.string() }),
  submitReport: a
    .mutation()
    .arguments({ lat: a.float().required(), lng: a.float().required(), place: a.string().required(), category: a.ref('Category').required(),
      count: a.integer().required(), flags: a.ref('ReportFlags').required(), note: a.string() })
    .returns(a.ref('ReportReceipt'))
    .handler(a.handler.function(mutations))
    .authorization((allow) => [allow.publicApiKey(), allow.groups(['desk'])]),

  // /s/[token]: the reporter's status line, nothing else (no place, people, van or shelter). Null for an unknown token.
  ReporterStatus: a.customType({ statusLine: a.string().required(), done: a.boolean().required(), updatedAt: a.datetime().required() }),
  getStatus: a
    .query()
    .arguments({ token: a.string().required() })
    .returns(a.ref('ReporterStatus'))
    .handler(a.handler.function(mutations))
    .authorization((allow) => [allow.publicApiKey(), allow.groups(['desk'])]),

  // ---- Live replay (§4.9, shared/api.md): a fixed night through the full pipeline, on its own replay clock. Desk only.
  ReplayRun: a.customType({
    ok: a.boolean().required(), code: a.string().required(), night: a.string(), date: a.date(), seed: a.integer(), timeScale: a.float(),
    reports: a.integer(), startedAt: a.datetime(), endsAt: a.datetime(), stoppedAt: a.datetime(),
    humanVan: a.id(), // a van played by a person in this run (shared/api.md), or null
  }),
  startReplay: a
    .mutation()
    .arguments({ date: a.date().required(), seed: a.integer().required(), timeScale: a.float(), humanVan: a.id() })
    .returns(a.ref('ReplayRun'))
    .handler(a.handler.function(replay))
    .authorization((allow) => [allow.groups(['desk'])]),
  stopReplay: a
    .mutation()
    .returns(a.ref('ReplayRun'))
    .handler(a.handler.function(replay))
    .authorization((allow) => [allow.groups(['desk'])]),
  getReplay: a
    .query()
    .returns(a.ref('ReplayRun'))
    .handler(a.handler.function(replay))
    .authorization((allow) => [allow.groups(['desk'])]),

  // /desk: the drive van → spot → shelter for a case with a van and a held bed (Amazon Location, HERE, Car). `path` is
  // [[lat, lng], ...]. Straight lines (source 'straight-line') past 200 real routes a day (DAILY_LIMIT) or on an error (ROUTE_FAILED).
  Route: a.customType({ ok: a.boolean().required(), code: a.string().required(), source: a.string(), path: a.json(), distanceKm: a.float(),
    durationMin: a.float(), vanId: a.id(), shelterId: a.id(), cached: a.boolean() }),
  getRoute: a
    .query()
    .arguments({ spotId: a.id().required() })
    .returns(a.ref('Route'))
    .handler(a.handler.function(mutations))
    .authorization((allow) => [allow.groups(['desk'])]),

  // /van/[id]: the job's Hindi voice line (Polly Kajal neural, cached in S3 by text hash). Null without an offer or assignment.
  OfferVoice: a.customType({ url: a.url().required(), text: a.string().required(), expiresAt: a.datetime().required(), cached: a.boolean().required() }),
  getOfferVoice: a
    .query()
    .arguments({ spotId: a.id().required() })
    .returns(a.ref('OfferVoice'))
    .handler(a.handler.function(voice))
    .authorization((allow) => [allow.groups(['van', 'desk'])]),

  onChange: a
    .subscription()
    .for([a.ref('reportChange'), a.ref('acceptOffer'), a.ref('operatorAcceptByPhone'), a.ref('vanAvailable'), a.ref('recordOutcome'), a.ref('recordPickup'), a.ref('splitGroup'), a.ref('caseStep'), a.ref('dispatchSpot'), a.ref('deskNotice'), a.ref('freeVan')])
    .handler(a.handler.custom({ entry: './onChange.js' }))
    .authorization((allow) => [allow.groups(['desk', 'van'])]),
}).authorization((allow) => [allow.resource(lifecycle).to(['mutate']), allow.resource(dispatch).to(['mutate']), allow.resource(mutations).to(['mutate']), allow.resource(replay).to(['mutate'])]);

export type Schema = ClientSchema<typeof schema>;

export const data = defineData({
  schema,
  authorizationModes: {
    defaultAuthorizationMode: 'userPool',
    // Public /replay, /report and /s/[token]. 30 days: covers judging after 20 Dec; every deploy moves the expiry forward.
    apiKeyAuthorizationMode: { expiresInDays: 30 },
  },
});
