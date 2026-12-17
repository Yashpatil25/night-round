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
| `simulateNight` | `date, seed, strategy, edits?` | `{ timeline, metrics }`. Lambda running `/core`, cached in DynamoDB. Public via an API key with rate limiting. |
| `compareNights` | `date, seeds[]` | Metrics table. |

## Subscriptions
- Spot, van and shelter updates.
- Events (so the desk updates live).
- Every mutation caller, Step Functions included, must request the full Change selection, or subscribers get nulls.
