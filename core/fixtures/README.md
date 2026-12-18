# /core fixtures (for /app)

Real `simulate()` output, saved as files, so `/replay` can be built and tested without AWS. **Each file has exactly
the shape the AppSync API returns** (`shared/api.md`), so swapping a fixture for the real call changes nothing else.
The submitted demo still calls the `simulateNight` Lambda (R8); these are for dev and tests only.

| File | What it is | Use it for |
|---|---|---|
| `simulateNight-2026-01-06-s1-nr.json` | `simulateNight(date: "2026-01-06", seed: 1, strategy: "nr")`: Night Round on the reference night | the player: map, queue, vans, shelter bars, event log |
| `simulateNight-2026-01-06-s1-base.json` | the same night with the "nearest van" baseline | the side-by-side / "what would have happened" view |
| `compareNights-<date>.json` | `compareNights(date)` for each fixed night: 20 seeds × both strategies, plus mean/min/max per metric | the "Compare the whole night" tab |
| `keyMoments-2026-01-06-s1.json` | `keyMoments(timeline)` for both strategies: the events to pause on, each with a title and a plain-language "why" | "pause at key moments" |

Reading them:
- **`timeline` is a JSON string** (AWSJSON), as from the API: `JSON.parse(result.timeline)`.
- **Frames are deltas:** each frame has only the spots, vans and shelters that changed since the previous one (the
  first frame has every van and shelter). Keep the latest row per id to know the state at any time.
- Every event has a `service` (`"Lambda: simulateNight"`); `LIVE_SERVICE[event.kind]` (from `/core`) names the AWS
  service that does that step in Live mode, for the "How this runs on AWS" panel.
- `engine` is `"core-fixture"` and `computedAt` is fixed; the Lambda's answers say `core-<hash>` and the real time.
- `keyMoments()` is exported from `/core`, so `/replay` can run it on the Lambda's timeline for any night or seed.

**Never edit these by hand.** They are written and checked by `core/test/fixtures.test.ts` (which also writes
`docs/results.md`). A normal test run fails if they no longer match the engine; to rewrite them after an engine change:

```sh
cd core && npx vitest run test/fixtures.test.ts -u
```
