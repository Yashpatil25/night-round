# API contract (Amplify Data / AppSync)

Owner: B. Types are in `shared/types.ts`. Any change here needs a PR approved by all three (R7).

## Mutations
| Name | Input | Result / rule |
|---|---|---|
| `submitReport` | report input | `{ spotId, statusToken }` |
| `splitGroup` | `spotId` | Operator only. Splits a group back into separate reports ("These are different people"). |
| `acceptOffer` | `spotId, vanId, taskToken` | **Conditional write:** `spot.status = offered` AND `spot.vanId = vanId`. A late caller gets `ALREADY_TAKEN`. |
| `operatorAcceptByPhone` | `spotId, vanId` | Operator marks a phone acceptance. |
| `vanAvailable` | `vanId` | The crew taps "I'm available"; unblocks the van. |
| `recordPickup` | `spotId, vanId, actualCounts` | Releases extra holds, or extra-books beds. |
| `recordOutcome` | `spotId, outcome` | **Conditional write** on the bed count: `held` / `checkedIn` never exceed capacity. Applies only to the groups the van took (all beds held). If others at the spot had no fitting bed, the spot goes back to `open` with `red_no_bed` and only those groups, and its case is queued again. |
| `startReplay` | `date, seed, timeScale` | Starts a Live replay. **Must pass that night's archived hourly temperatures (Open-Meteo archive) to the dispatcher**; until it does, the dispatcher scores risk with Delhi's current temperature. Its `timeScale` will also replace today's rule in case-start (synthetic spot → 1/60). |
| `stopReplay` | — | Stops a Live replay. |
| `caseStep` | `spotId, step, taskToken?` | Not for the app: IAM only, called by the Step Functions case lifecycle. `step`: `queue` \| `red` \| `await_accept` \| `remind` \| `reassign` \| `await_outcome`. Returns a Change, so `onChange` pushes amber, reassignments and red to `/desk` and `/van`. |
| `deskNotice` | `night, text` | Not for the app: IAM only, from the dispatcher Lambda. Adds a `notice` event to the desk log, e.g. "Temperature unavailable: assuming 5°C" (once per night while the weather service is down and there is no earlier reading). |
| `dispatchSpot` | `spotId, plan` (AWSJSON) | Not for the app: IAM only, called by the dispatcher Lambda (`/core` `dispatch()`) when a spot opens or a van becomes free. One spot's fresh risk, bed holds, `red_no_bed` alert and van offer, in one conditional transaction. Returns a Change (event kinds `offered`, `beds_held`, `red_no_bed`). A partial offer (the van takes only the groups with beds) keeps `alert: red_no_bed` on the offered spot for the people left there. |

`caseStep`, `deskNotice` and `dispatchSpot` are refused (an error, not a code) for every caller except the lifecycle and dispatcher Lambdas' own IAM roles: no signed-in user, API key or other IAM caller.

Every mutation returns a Change with `ok` and `code`. Codes: `OK`, `ALREADY_TAKEN`, `NOT_BLOCKED`, `NOT_FOUND`, `ALREADY_DONE`, `NO_BED`, `CONFLICT`, `NOT_OPEN` (the case was already offered or handled), `NOT_OFFERED` (amber/reassign came too late: the offer was already accepted), `BAD_STEP` (unknown step); `caseStep` also answers `OFFERED` / `ACCEPTED` when the case already moved on, and `REOPENED` when an outcome left people at the spot who still need a bed. There is no `NO_VAN` code: with no free van the spot gets `alert: red_no_van` and waits: the dispatcher offers it as soon as a van becomes free.

## Queries
| Name | Input | Result / rule |
|---|---|---|
| `listSpots` | — | Spots |
| `listVans` | — | Vans |
| `listShelters` | — | Shelters |
| `listEvents` | — | Event log (`DeskEvent` in `shared/types.ts`; the Amplify model is `Event`). Amplify also generates `listEventByNightAndT(night, t?)` for one night, sorted by time. |
| `getStatus` | `token` | The reporter's status line only. |
| `simulateNight` | `date, seed, strategy ('nr' \| 'base'), edits?` | `{ date, seed, strategy, night, engine, cached, computedAt, metrics, timeline }`. Lambda running `/core`, cached in DynamoDB. Only the fixed set: nights `2026-01-06` (default), `2026-01-08`, `2026-01-12` (each with its archived hourly temperatures) × seeds 1–20. `engine` is `core-<hash>`: it changes whenever `/core` or the replay weather changes, and the cache recomputes. **Cache hits are free for everyone.** **Public (API key):** each fresh run (a cache miss, with or without `edits`) takes one of **200 slots per IST day**; after that, `DAILY_LIMIT` until midnight IST (cached replays keep working). Signed-in users are not capped. `edits`: at most 5, kinds `addReport` / `silenceVan`; edited results are cached for 1 day. |
| `compareNights` | `date, seeds[]?` | `{ date, engine, rows: [{ seed, nr, base }], summary: [{ metric, nrMean, nrMin, nrMax, baseMean, baseMin, baseMax }] }`. Omit `seeds` for all 20. Same rule: cache hits free; each public fresh run takes a slot. |

**`timeline` is an AWSJSON string: call `JSON.parse(result.timeline)` before using it.** Shape: `/core`'s `SimTimeline` (`core/src/simulate.ts`). **Frames are deltas:** each frame holds only the rows that changed since the previous one (the first has every van and shelter); keep the latest row per id for the full picture at a time.
```ts
type Timeline = { night: string; frameMode: 'delta'; events: DeskEvent[]; frames: { t: string; spots: Spot[]; vans: Van[]; shelters: { id: string; held: number; checkedIn: number }[] }[] };
```

## Subscriptions
- Spot, van and shelter updates.
- Events (so the desk updates live).
- Every mutation caller, Step Functions included, must request the full Change selection, or subscribers get nulls.
- `onChange` can deliver a Change whose `spot`, `van` and `event` are all null (e.g. a lifecycle step that only parked its task token). `/desk` and `/van` ignore those.
