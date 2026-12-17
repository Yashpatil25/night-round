import { a, defineData, type ClientSchema } from '@aws-amplify/backend';

// Mirrors shared/types.ts. Clients only READ these tables: every write goes through B's
// custom mutations (Lambda, DynamoDB conditional writes on `version`), so model mutations are off.
const schema = a.schema({
  Category: a.enum(['man', 'woman', 'child', 'family']),
  ShelterType: a.enum(['men', 'women', 'family', 'special']),
  TypeSource: a.enum(['name', 'default']),
  SpotStatus: a.enum(['open', 'offered', 'assigned', 'picked', 'inside', 'empty', 'declined']),
  Alert: a.enum(['none', 'amber', 'red_no_van', 'red_no_bed']),
  VanStatus: a.enum(['idle', 'offered', 'toSpot', 'toShelter', 'blocked']),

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
    .model({
      lat: a.float().required(),
      lng: a.float().required(),
      place: a.string().required(),
      groups: a.ref('Group').required().array().required(),
      risk: a.ref('Risk').required(),
      status: a.ref('SpotStatus').required(),
      alert: a.ref('Alert').required(),
      vanId: a.string(),
      offeredAt: a.datetime(),
      reofferCount: a.integer().required(),
      statusLine: a.string().required(),
      createdAt: a.datetime().required(),
      lastReportAt: a.datetime().required(),
      version: a.integer().required(),
      synthetic: a.boolean().required(),
    })
    .disableOperations(['mutations', 'subscriptions'])
    .authorization((allow) => [allow.groups(['desk', 'van']).to(['read'])]),

  Shelter: a
    .model({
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
    })
    .disableOperations(['mutations', 'subscriptions'])
    // Shelter capacities are public DUSIB data.
    .authorization((allow) => [allow.groups(['desk', 'van']).to(['read']), allow.publicApiKey().to(['read'])]),

  Van: a
    .model({
      lat: a.float().required(),
      lng: a.float().required(),
      seats: a.integer().required(),
      onboard: a.integer().required(),
      status: a.ref('VanStatus').required(),
      spotId: a.id(),
      version: a.integer().required(),
    })
    .disableOperations(['mutations', 'subscriptions'])
    .authorization((allow) => [allow.groups(['desk', 'van']).to(['read'])]),

  // Event log for /desk. `service` names the AWS service that did it (R8 "How this runs on AWS").
  // Not in shared/types.ts yet: to be proposed there in a separate PR (R7).
  Event: a
    .model({
      night: a.string().required(), // replay/live night key, e.g. "2026-01-06"
      t: a.datetime().required(),
      kind: a.string().required(),
      service: a.string().required(),
      text: a.string().required(),
      spotId: a.id(),
      vanId: a.id(),
      shelterId: a.id(),
      synthetic: a.boolean().required(),
    })
    .secondaryIndexes((index) => [index('night').sortKeys(['t'])])
    .disableOperations(['mutations', 'subscriptions'])
    .authorization((allow) => [allow.groups(['desk']).to(['read'])]),
});

export type Schema = ClientSchema<typeof schema>;

export const data = defineData({
  schema,
  authorizationModes: {
    defaultAuthorizationMode: 'userPool',
    // Public /replay, /report and /s/[token]. 30 days: covers judging after 20 Dec; every deploy moves the expiry forward.
    apiKeyAuthorizationMode: { expiresInDays: 30 },
  },
});
