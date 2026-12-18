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
| `recordOutcome` | `spotId, outcome` | **Conditional write** on the bed count: `held` / `checkedIn` never exceed capacity. |
| `startReplay` | `date, seed, timeScale` | Starts a Live replay. |
| `stopReplay` | — | Stops a Live replay. |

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
