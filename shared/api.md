# API contract (Amplify Data / AppSync)

Owner: B. Types are in `shared/types.ts`. Any change here needs a PR approved by all three (R7).

**Status:** **live** = deployed on the `yashdev` sandbox (production gets it when its PR merges to `main`). **coming** = contract agreed here, not built yet: build screens against it, and expect the exact shape below. Exact inputs and outputs of every **coming** operation are in [Coming: exact contracts](#coming-exact-contracts).

## Mutations
| Name | Status | Input | Result / rule |
|---|---|---|---|
| `submitReport` | live | see below | A receipt only: `{ ok, code, statusToken, statusLine }`, never the spot. Public (API key, capped) + desk. |
| `splitGroup` | live | `spotId, groupIndex?` | Desk only. "These are different people": splits merged groups back into one group per report. |
| `acceptOffer` | live | `spotId, vanId, taskToken` | **Conditional write:** `spot.status = offered` AND `spot.vanId = vanId`. A late caller gets `ALREADY_TAKEN`. |
| `operatorAcceptByPhone` | live | `spotId, vanId` | Operator marks a phone acceptance. |
| `vanAvailable` | live | `vanId` | The crew taps "I'm available"; unblocks the van. |
| `recordPickup` | live | `spotId, vanId, actualCounts` | The crew's real count, one number per group. Releases extra holds, or extra-books beds. |
| `recordOutcome` | live | `spotId, outcome` | **Conditional write** on the bed count: `held` / `checkedIn` never exceed capacity. Applies only to the groups the van took (all beds held). If others at the spot had no fitting bed, the spot goes back to `open` with `red_no_bed` and only those groups, and its case is queued again. `inside` with nobody on board (no group has all its beds) answers `NOBODY_ON_BOARD` and changes nothing. **`refused`** (§4.5): beds released, van free, spot `declined`. A first refusal gets one re-check at 02:00, or 60 min later if it's already past 02:00, unless that is after the 04:00 shift end (the rule in `/core` simulate(), its constants): the line says "Chose to stay; blanket given. A van checks again at 02:00." and the lifecycle reopens the spot then (a `recheck` event; status line "Re-check: a van is coming back to ask again."), so the dispatcher offers it like a new case. With no re-check before 04:00 the line says "… No re-check tonight: the rescue teams' shift ends at 04:00." A second refusal is final. |
| `startReplay` | live | `date, seed, timeScale?` | Desk only. Starts a Live replay of a fixed night through the full pipeline (Step Functions, `TIME_SCALE`). Passes that night's archived hourly temperatures to the dispatcher. Its `timeScale` replaces today's rule in case-start (synthetic spot → 1/60). |
| `stopReplay` | live | — | Desk only. Stops the running Live replay. |
| `caseStep` | live | `spotId, step, taskToken?` | Not for the app: IAM only, called by the Step Functions case lifecycle. `step`: `queue` \| `red` \| `await_accept` \| `remind` \| `reassign` \| `await_outcome` \| `recheck`. Returns a Change, so `onChange` pushes amber, reassignments and red to `/desk` and `/van`. |
| `deskNotice` | live | `night, text` | Not for the app: IAM only, from the dispatcher and replay Lambdas. Adds a `notice` event to the desk log, e.g. "Temperature unavailable: assuming 5°C" (once per night while the weather service is down and there is no earlier reading). |
| `freeVan` | live | `vanId, night` | Not for the app: IAM only, from the replay Lambda when a Live replay stops or ends. Frees one of the run's vans (idle, 0 on board, no `spotId`) and logs a `van_freed` event, so `onChange` pushes it to `/van` and `/desk`. Only a van whose job or block belongs to the run's night is freed: a van holding another night's spot, or **blocked by another night's escalation** (a real case; the block records its night), is left alone (`CONFLICT`) until its crew or the desk taps "I'm available"; an already free van answers `ALREADY_DONE`. |
| `reportChange` | live | `spotId, eventId` | Not for the app: IAM only, called by the mutations Lambda right after `submitReport`'s write, so `onChange` pushes the report's Change (spot, shelters, event kind `report`) to `/desk`. |
| `dispatchSpot` | live | `spotId, plan` (AWSJSON) | Not for the app: IAM only, called by the dispatcher Lambda (`/core` `dispatch()`) when a spot opens or a van becomes free. One spot's fresh risk, bed holds, `red_no_bed` alert and van offer, in one conditional transaction. Returns a Change (event kinds `offered`, `beds_held`, `red_no_bed`). A partial offer (the van takes only the groups with beds) keeps `alert: red_no_bed` on the offered spot for the people left there. |

`caseStep`, `deskNotice`, `dispatchSpot`, `freeVan` and `reportChange` are refused (an error, not a code) for every caller except the lifecycle, dispatcher, mutations and replay Lambdas' own IAM roles: no signed-in user, API key or other IAM caller.

Every mutation returns a Change with `ok` and `code`. Codes: `OK`, `ALREADY_TAKEN`, `NOT_BLOCKED`, `NOT_FOUND`, `ALREADY_DONE`, `NO_BED`, `CONFLICT`, `NOT_OPEN` (the case was already offered or handled), `NOT_OFFERED` (amber/reassign came too late: the offer was already accepted), `BAD_STEP` (unknown step), `NO_ROUTE` / `ROUTE_FAILED` (`getRoute` only), `NOT_ASSIGNED` / `BAD_COUNTS` (`recordPickup`), `NOBODY_ON_BOARD` (`recordOutcome` `inside` with no group riding), `NOTHING_TO_SPLIT` / `BAD_GROUP` (`splitGroup`); `caseStep` also answers `OFFERED` / `ACCEPTED` when the case already moved on, and `REOPENED` when an outcome left people at the spot who still need a bed. **Demo accounts** (Cognito group `demo`, also in `desk` or `van`; for judges): `acceptOffer`, `operatorAcceptByPhone`, `recordOutcome` (and every later spot mutation) answer `DEMO_SYNTHETIC_ONLY` unless the spot is synthetic (a Live replay); `vanAvailable` only for the running replay's vans; their `submitReport` is capped like a public one; `startReplay` and `stopReplay` answer `DEMO_NOT_ALLOWED` (a replay resets shelter counts; a judge must not end the team's run). Real users keep full access. There is no `NO_VAN` code: with no free van the spot gets `alert: red_no_van` and waits: the dispatcher offers it as soon as a van becomes free.

## Queries
| Name | Status | Input | Result / rule |
|---|---|---|---|
| `listSpots` | live | — | Spots |
| `listVans` | live | — | Vans |
| `listShelters` | live | — | Shelters |
| `listEvents` | live | — | Event log (`DeskEvent` in `shared/types.ts`; the Amplify model is `Event`). Amplify also generates `listEventByNightAndT(night, t?)` for one night, sorted by time. |
| `getStatus` | live | `token` | Public (API key) + desk. The reporter's status line + `done` + `updatedAt`, nothing else. |
| `getReplay` | live | — | Desk only. The running Live replay, or null. |
| `getOfferVoice` | live (P1) | `spotId` | Van + desk. A short-lived URL to the Hindi voice line for that job (Polly, cached in S3). |
| `getRoute` | live | `spotId` | Desk only. `Route { ok, code, source, path, distanceKm, durationMin, vanId, shelterId, cached }`: the drive van → spot → the case's first held shelter (Amazon Location, HERE, Car), for a case with a van and a held bed (else `NO_ROUTE`). `path` is AWSJSON `[[lat, lng], ...]`. Repeat clicks for the same van position (~100 m), spot and shelter are cached. **At most 200 real routes per IST day**; past that (`DAILY_LIMIT`) or on a Location error (`ROUTE_FAILED`) the reply is still `ok` with `source: 'straight-line'` (/core's detour × 1.4, 20 km/h), so the desk can say it's a sketch. Credit "routing © HERE" wherever a Location route is shown. |
| `simulateNight` | live | `date, seed, strategy ('nr' \| 'base'), edits?` | `{ date, seed, strategy, night, engine, cached, computedAt, metrics, timeline }`. Lambda running `/core`, cached in DynamoDB. Uses only DUSIB shelters (ids `NS<digits>`), so sandbox test rows never change a replay or its cache key. Only the fixed set: nights `2026-01-06` (default), `2026-01-08`, `2026-01-12` (each with its archived hourly temperatures) × seeds 1–20. `engine` is `core-<hash>`: it changes whenever `/core` or the replay weather changes, and the cache recomputes. **Cache hits are free for everyone.** **Public (API key):** each fresh run (a cache miss, with or without `edits`) takes one of **200 slots per IST day**; after that, `DAILY_LIMIT` until midnight IST (cached replays keep working). Signed-in users are not capped. `edits`: at most 5, kinds `addReport` / `silenceVan`; edited results are cached for 1 day. |
| `compareNights` | live | `date, seeds[]?` | `{ date, engine, rows: [{ seed, nr, base }], summary: [{ metric, nrMean, nrMin, nrMax, baseMean, baseMin, baseMax }] }`. Omit `seeds` for all 20. Same rule: cache hits free; each public fresh run takes a slot. |

**`timeline` is an AWSJSON string: call `JSON.parse(result.timeline)` before using it.** Shape: `/core`'s `SimTimeline` (`core/src/simulate.ts`). **Frames are deltas:** each frame holds only the rows that changed since the previous one (the first has every van and shelter); keep the latest row per id for the full picture at a time.
```ts
type Timeline = { night: string; frameMode: 'delta'; events: DeskEvent[]; frames: { t: string; spots: Spot[]; vans: Van[]; shelters: { id: string; held: number; checkedIn: number }[] }[] };
```

## Subscriptions
- Spot, van and shelter updates.
- Events (so the desk updates live).
- Every mutation caller, Step Functions included, must request the full Change selection, or subscribers get nulls.
- `onChange` can deliver a Change whose `spot`, `van` and `event` are all null (e.g. a lifecycle step that only parked its task token). `/desk` and `/van` ignore those.

## Coming: exact contracts

GraphQL as AppSync will expose it. Every **coming** mutation that returns a Change is added to `onChange` (`submitReport` returns a receipt instead; its Change goes out through `reportChange`), so the caller must request the full Change selection (see Subscriptions). Invalid input is a GraphQL error whose message starts with the code (e.g. `BAD_REPORT: count must be 1–20`); everything else answers with `ok` + `code`.

### submitReport (live): `/report`
```graphql
submitReport(
  lat: Float!, lng: Float!,        # inside Delhi: lat 28.4–28.9, lng 76.8–77.4
  place: String!,                  # 1–120 characters, e.g. "Jama Masjid gate 1"
  category: Category!,             # man | woman | child | family
  count: Int!,                     # 1–20
  flags: ReportFlagsInput!,        # { elderly, injured, intoxicated, noBlanket }: all Boolean!
  note: String                     # optional, at most 500 characters
): ReportReceipt
type ReportReceipt { ok: Boolean!, code: String!, statusToken: String, statusLine: String }   # token and line only when ok
```
- **The fields are the reporter's confirmed ones.** `/report` runs the keyword fill (`/core` `keywordFill`) in the browser and the reporter confirms the fields before sending (§4.10). The server **validates only**: it never re-runs the keyword fill or changes `category`, `count` or `flags`. `note` is stored as sent (desk only; never shown to other reporters).
- **The server sets** `id`, `t` (now), `night` (the IST evening the report belongs to: before noon IST counts as the previous evening), `statusToken` (16 random bytes, base64url: 22 characters) and `synthetic: false`.
- It merges the report into a spot (`/core` `addReport`: 150 m / 30 min, group rule in §4.1) in one conditional transaction; a new spot starts its case and the dispatcher runs.
- **Result: a receipt only, for every caller (desk included):** `statusToken` (for the link `/s/<statusToken>`) and the first `statusLine`. **Never the spot, its place, groups or risk**: a public caller could otherwise send reports at chosen coordinates to find out where vulnerable people are. `/desk` gets the full Change through `onChange` (the server calls `reportChange` after the write; event kind `report`: new spot, same person, or a different person added).
- **Codes:** `OK` · `DAILY_LIMIT`: the public cap is used up for today; the page shows "Please call 14461" · `CONFLICT`: too many simultaneous writes (5 tries); safe to send again.
- **Public rate limit:** API-key callers share **30 accepted reports per IST day** (one shared cap, since an API-key call carries no caller identity: one abuser can use up the day; accepted for now) (every report can start a case, a Step Functions execution). Validation runs first, so a rejected report takes no slot. Signed-in desk users are not capped (the operator enters phoned-in reports).
- **Auth:** API key (public) + `desk` group.

### getStatus (live): `/s/[token]`
```graphql
getStatus(token: String!): ReporterStatus   # null for an unknown token
type ReporterStatus { statusLine: String!, done: Boolean!, updatedAt: AWSDateTime! }
```
- `statusLine` is the spot's one line (§4.6): "Reported. Finding a van and a bed." → "Van A is on the way." → "Picked up." → "She's inside." / "Chose to stay; blanket given."
- `done` is true once the case is closed for the night (`inside`, `empty`, or a final refusal): stop polling. A refusal with a re-check still due is not done.
- Nothing else: no location, no other people, no van or shelter ids.
- **Polling every 30 s is fine** (one index query + one read; not capped). `onChange` is desk/van only, so `/s/[token]` polls.
- **Auth:** API key (public) + `desk` group.

### recordPickup (live): `/van/[id]` "Picked up"
```graphql
recordPickup(spotId: ID!, vanId: ID!, actualCounts: [Int!]!): Change
```
- **`actualCounts`: one whole number (0–20) per group, in `spot.groups` order,** for every group at the spot, including any that had no bed. Example: groups `[woman ×1, man ×1 elderly, family ×3]`, the crew finds a family of 2 → `[1, 1, 2]`.
- **Fewer people:** the extra held beds are released straight away (0 releases the group's whole hold).
- **More people:** extra beds in the same shelter, or the whole group moves to the nearest fitting shelter with room (`/core` `crewCount`). If none has room, the hold is kept, the spot gets `alert: red_no_bed`, and that group does **not** ride: **a group rides only with all its beds held.** It stays at the spot, and `recordOutcome` reopens the case for it.
- **If no group rides** (no group got all its beds), the case reopens instead: the spot goes back to `open` with `red_no_bed` and only the groups with people, its status line back to "Reported. Finding a van and a bed.", the van is `idle` (free for new offers), the desk log gets a `notice` "No bed for group at <spot> — needs a manual call", and the case is queued again, so the dispatcher offers it when a bed frees up. The Change carries the notice; the `pickup` event with the counts is in `listEvents`.
- Otherwise sets the spot to `picked` and `van.onboard` to the people riding; status line "Picked up.". Event kind `pickup` (e.g. "Crew found 2, not 3: 1 family bed released").
- **Codes:** `OK` · `NOT_FOUND` · `NOT_ASSIGNED` (the spot isn't assigned to this van) · `BAD_COUNTS` (wrong number of entries, e.g. a report merged in meanwhile, or a count outside 0–20: reload the spot and send again; or every count 0: nobody there is the `not_found` outcome, not a pickup) · `CONFLICT`.
- **Auth:** `van` + `desk` groups.

### splitGroup (live): `/desk` "These are different people"
```graphql
splitGroup(spotId: ID!, groupIndex: Int): Change
```
- Splits the group at `groupIndex` (index in `spot.groups`), or every merged group if omitted, back into one group per report (`/core` `splitGroup`). The spot keeps its id and queue place; the first new group keeps the existing hold, and the dispatcher runs to find beds for the others.
- Only while the spot is `open` (an offered or assigned van would otherwise carry the wrong people).
- **Codes:** `OK` · `NOT_FOUND` · `NOT_OPEN` · `NOTHING_TO_SPLIT` (that group, or every group, has one report) · `BAD_GROUP` (no group at that index) · `CONFLICT`.
- **Auth:** `desk` group.

### startReplay / stopReplay / getReplay (live): `/desk` Live replay
```graphql
startReplay(date: AWSDate!, seed: Int!, timeScale: Float, humanVan: ID): ReplayRun
stopReplay: ReplayRun
getReplay: ReplayRun                # null when no replay is running
type ReplayRun {
  ok: Boolean!, code: String!,
  night: String,                    # opaque key for this run, e.g. "replay-2026-01-06-s7-3": use it with listEventByNightAndT
  date: AWSDate, seed: Int, timeScale: Float,
  reports: Int,                     # synthetic reports this run will send
  startedAt: AWSDateTime, endsAt: AWSDateTime, stoppedAt: AWSDateTime,
  humanVan: ID                      # the van a person plays in this run, or null
}
```
- `date`: one of the fixed nights (`2026-01-06`, `2026-01-08`, `2026-01-12`); `seed`: 1–20; `timeScale`: 1/120–1, default 1/60 (22:00–04:00 plays in 6 minutes).
- Sends that night's seeded synthetic reports (`/core` `generateNight`) **through the same path as `submitReport`**, each at its scaled time, so `/desk` sees them arrive live. Every row is `synthetic: true`. The dispatcher uses that night's archived hourly temperatures.
- **Replay clock:** every timestamp written for the run's night (reports, events, `offeredAt`) is that night's own time: 22:00 at the start, running 1/`timeScale` times faster than real time. So the 30-min merge window, risk waits and `listEventByNightAndT` order read as on the real night, and the lifecycle's waits (real seconds × `timeScale`) match it.
- **Starts clean:** vans `van-A`, `van-B`, `van-C` idle at their start points, and **every shelter's `held` and `checkedIn` back to 0** (shelter counts are shared by all nights; while a replay runs, real reports share its vans and beds). **The reset is for demo data only: it must never run against production shelter data with real cases**, so only team (non-demo) desk accounts may call `startReplay` and `stopReplay` (`getReplay` is open to every desk account), and `startReplay` refuses while any real-night spot is open, offered, assigned or picked (`REAL_CASES_ACTIVE`).
- **Crews:** scripted stand-ins accept each offer after 1 replay-minute, record the pickup (`recordPickup`) 10 replay-minutes after accepting with the counts they really find (the generator's truth, so the scripted family of 3 is 2), and report `inside` 5 replay-minutes after the pickup. Where everyone at a spot refuses (the generator's truth, e.g. the scripted refusal at 00:20), the crew records `refused` on arrival instead, once; at the re-check they accept. If no group got a bed, the pickup reopens the case and frees the van instead (see `recordPickup`). Van B is silent 23:25–00:10: it finishes the job it has but accepts no new offer, so the real ladder plays out on its next one: amber, reassignment, blocked, then "I'm available". The crews check every 0.5 s, inside the running feeder. If a van the script didn't silence ends up blocked anyway (a false escalation), its stand-in crew taps "I'm available" and the desk log shows a `notice` "Stand-in recovery: …" for it, once per block (the crew keeps tapping until it works). A signed-in van or desk user can still act first.
- **Human van (optional `humanVan`, e.g. `van-A`; the video uses `van-A`):** one of the run's vans, played by a person on a phone (`/van` signed in as that van) or by the desk. Its stand-in crew does nothing: no accept, pickup, outcome or "I'm available", and the script's silence for it is dropped (so pick `van-A` or `van-C` to keep Van B's scripted escalation). **Each offer to it waits in real seconds, whatever `timeScale`:** amber after max(3 min × `timeScale`, 20 s), reassignment a further max(5 or 10 min × `timeScale`, 20 s) later, so a person has at least 40 s to accept (or the desk to mark "accepted by phone"). On the replay clock those waits look long (20 s is 20 replay-minutes at 1/60). Every other van, and every run without `humanVan`, keeps the scaled ladder exactly as before.
- Each run gets a new `night` key, so a second run never mixes with an earlier one. Old runs' rows stay (filtered out by `night`).
- `stopReplay` stops sending reports, stops the run's open case executions, then **frees the run's vans** (idle, 0 on board, no `spotId`, through `freeVan`), so no phone or desk shows a dead job after a stop; a van holding or blocked by a real case is left alone. The run's spots and events stay for the desk to read. At 04:00 replay time (`endsAt`) the run ends by itself the same way, without `stopReplay`.
- **Codes:** `OK` · `DEMO_NOT_ALLOWED` (`startReplay` / `stopReplay` from a demo account; judges use `/replay`) · `ALREADY_RUNNING` (one replay at a time: `stopReplay` first) · `REAL_CASES_ACTIVE` (a real report's case is live; the start would reset the vans and bed counts it uses: start once it is closed) · `BAD_VAN` (`humanVan` is not one of the run's vans) · `BAD_NIGHT` (date or seed not in the fixed set; timeScale out of range) · `NOT_RUNNING` (`stopReplay` with nothing running).
- **Cost:** a full run is a few hundred Step Functions transitions (the free tier is 4,000 a month): run full replays sparingly; `/replay` (simulateNight) is the cheap path.
- **Auth:** `desk` group.

### getOfferVoice (live, P1): `/van/[id]` Hindi voice
```graphql
getOfferVoice(spotId: ID!): OfferVoice   # null if the spot has no van offer or assignment
type OfferVoice { url: AWSURL!, text: String!, expiresAt: AWSDateTime!, cached: Boolean! }
```
- `text` is the job line in Hindi (romanised), built by fixed rules from the spot and its held beds, e.g. "Naya kaam: Jama Masjid gate 1. Ek mahila, akeli. Bed booked: Kashmere Gate."
- `url`: an S3 presigned URL to the MP3, valid 15 minutes (`expiresAt`). Polly (Kajal, neural, hi-IN) synthesises each distinct `text` once; the clip is cached in S3 by the text's hash, and `cached` says whether this call reused it (R1).
- **Auth:** `van` + `desk` groups.
