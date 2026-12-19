# Frontend handover from Vinayak (role C), 18 Dec 2026

For whoever builds `/app` next. I'm out sick. This lists only what I did that **you don't have** and **will need**.

## 1. My code is not on GitHub
- I built `/replay` (finished), `/login` and `/desk` (built, not yet tested signed in), about 1,000 lines in `/app`.
- **I never pushed it.** It's on local branches `c/replay` and `c/desk` on my laptop.
- main's `/app` has only the starter `layout.tsx` and `page.tsx`, so you are starting from scratch.
- If you'd rather reuse it than rebuild, message me and I'll push it as PRs (both branches merge cleanly onto main).

## 2. What I learned about the backend (not obvious from `shared/api.md`)
These cost me time. Each one is a bug if you miss it.

**simulateNight (`/replay`)**
- `timeline` is an AWSJSON **string**: `JSON.parse` it.
- With the real engine (#24), frames are **deltas** (`frameMode: 'delta'`). Each frame holds only the rows that changed. To draw a frame, keep the latest row per id from all frames up to it.
- The nights the Lambda accepts changed in #24 to `2026-01-06`, `2026-01-08` and `2026-01-12`, with seeds 1–20. Check api.md on main before hard-coding them.
- Event `kind`s from the real engine:
  - reports: `report_new`, `report_same`, `report_different`
  - beds: `beds_held`, `red_no_bed`, `turned_away`
  - case flow: `offered`, `accepted`, `amber` (not "reminder"), `van_silent`, `reassigned`, `red_no_van`
  - van: `crew_count`, `picked`, `inside`, `empty`
  - refusals: `refused`, `recheck`
  - other: `van_available`, `end`
- All events are tagged with the service "Lambda: simulateNight".
- Public (API key) callers get **200 fresh runs per IST day**. After that the reply is `DAILY_LIMIT`; cached replays keep working. Don't loop fresh replays while testing.
- Several key moments can fall in the **same minute** (e.g. a refusal and a crew count). If "pause at key moments" stops only on the first, the others are skipped.
- When the user changes the night or seed, ignore replies to the older request. Otherwise the page shows one night under another night's label. The same goes for the Compare tab.

**What the engine actually does** (use this when writing "what just happened" and Compare text, so it's honest):
- **Merging:** a repeat report merges into a group only if it's within **75 m** of that group's own reports and the flags match. A spot gathers reports within 150 m / 30 min.
- **High risk:** judged once, at the first report, without waiting time. Only people first reported before 01:00 count.
- **"Still outside at 4 AM":** doesn't count people already on a van.
- **Baseline ("nearest van"):** the operator notices a silent van after 30 min, and no beds are held.
- **Assumptions to state on the Compare tab:**
  - a van accepts 1 min after an offer
  - travel is straight-line × 1.4 at 20 km/h
  - a person who refused accepts at the re-check

**Shelters**
- On yashdev, `listShelters` also returned a non-DUSIB test shelter. Keep only ids matching `/^NS\d+$/` until #27 merges.

**/desk (Cognito `desk` group)**
- **Night key:** the IST evening date, where a time before noon counts as the previous evening. It must match `nightOf` in `amplify/functions/mutations/handler.ts`.
- A Live replay's night key is **opaque** (e.g. `replay-2026-01-06-s7-3`, per #28). Use a text field for the night, not a date picker.
- **onChange subscription:**
  - Select the **full** `Change`.
  - Ignore Changes with `ok: false`, or where spot, van and event are all null.
  - Merge rows by `version`, so an older reply never replaces a newer pushed row.
- **Missed updates:** a push sent while the socket is down is **never redelivered**. Reload the night each time the socket becomes connected again. Get the real state from Amplify Hub (`CONNECTION_STATE_CHANGE`): only `'Connected'` means live. `ConnectedPendingNetwork` means the network is down.
- **Sign-in:** Cognito groups are in the access token's `cognito:groups`. For van accounts, the van id is the part of the email before `@`.
- **acceptOffer:** called from the app with no taskToken; the server resumes the case.
- **Testing:** any open spot created on yashdev starts a real Step Functions case and blocks real vans. Ping Yash before testing anything that writes.

**Required on the page (R9 credits)**
- "Weather data by Open-Meteo.com", linked (CC BY 4.0).
- "© OpenStreetMap contributors", linked (ODbL), wherever shelter positions are shown.

## 3. Problems I found that are still open on main

**Yash:**
- yashdev had **no vans** (checked 18 Dec), so `/desk` has nothing to show until they're seeded.
- `amplify/functions/mutations/handler.ts:130` logs `crew tapped "I'm available"`, even when the operator pressed the button from `/desk`.
- `handler.ts:36` writes every mutation event with `synthetic: false`, even for synthetic spots. The desk can't label those events as synthetic.

**Vedansh:**
- Replay seed 1, 6 Jan shows a spot with **"0 children", risk 35**. A crew count of 0 may be leaving an empty group behind.
- A refusal after 03:00 logs a re-check at 04:xx, after the vans stop at 4 AM.
- 6 Jan is **10.6 °C at 22:00**, so the cold score is 0 early in the night. That doesn't match the video's "3 °C" line.
