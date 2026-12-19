# Night Round

**A night-desk dispatcher that gets homeless people off Delhi's streets and into shelters with a free bed of the right type, on cold-wave nights.**

Built for WeMakeDevs **Winter Hacks 2026** (theme: *make winter easier for someone*), on AWS.

> **DRAFT (A, 18 Dec).** Lines marked **TODO** need a fact we don't have yet (live demo logins, video link, services still being built). Before submission: every TODO is filled in or its line is deleted, and every AWS service named here is shown running in the video (R8).

**Try it:** **[main.d83elra2iwnpt.amplifyapp.com/replay](https://main.d83elra2iwnpt.amplifyapp.com/replay)** (no login: one click, "Replay a real night"). · **Video:** TODO (YouTube, under 3 min).

---

## The problem

In 56 days of last winter (15 Nov 2024 – 10 Jan 2025), an **NGO count recorded 474 homeless deaths in Delhi**; the National Human Rights Commission took it up on 30 Jan 2025 *(Centre for Holistic Development / NFHHR count; NHRC press release)*. Between 1 Dec 2025 and 6 Jan 2026, **204 unidentified bodies** were found on Delhi's streets *(The Patriot, 12 Jan 2026)*.

Delhi does run night shelters: **197 permanent shelters with 7,092 beds**, plus about **400 tents for ~4,000 more** this winter *(DUSIB Winter Action Plan 2026-27, via PTI, 16 Nov 2026)*. A civil-society headcount **counted 154,369 people** on the streets and estimated 300,000+ in all *(Shahri Adhikar Manch, Aug 2024)*. **15 rescue teams** cover the whole city from 10 PM to 4 AM.

Reporting already exists: the 14461 helpline, WhatsApp, the Rain Basera app. **The gap is the decision that comes after a report:** which van, which shelter, and whether that shelter can actually take this person tonight. Most shelters are for men (153 of 197; 17 are for women, 19 for families and children *(The Tribune, 2025)*), so "the nearest shelter" is often the wrong one.

## Who it's for, and the moment

**11:40 PM. The night-desk operator has 23 open reports and 3 vans in Old Delhi. One woman on her own, near Jama Masjid. The nearest shelter is full, and it's men-only anyway.**

Night Round is the operator's desk. It groups the reports into spots, scores who is most at risk, **holds a bed of the right type before any van moves**, offers the job to a van, and never drops a case if a van goes quiet.

The second person is **the passer-by who reported someone**. They see one status line and nothing else: *"Reported. Finding a van and a bed."* → *"Van A is on the way."* → *"She's inside."*

## What it does

1. **Groups reports into spots, carefully.** A repeat report about the same person counts once; a different person adds up. A report joins a spot within 150 m and 30 min, and matches an existing group only if the category, count, elderly flag and injured / intoxicated / no-blanket flags all match, it is within 75 m of that group's own reports, and the group's latest report is within 30 min. *A wrong merge leaves someone behind; a missed merge only wastes a seat. When in doubt, it doesn't merge.* The operator can split a group back ("These are different people").
2. **Scores risk with fixed, visible rules** (below). No AI decides anything.
3. **Holds beds first.** For each group, the nearest shelter whose type fits and whose estimated free beds are enough. If none is left: the operator is alerted, and **no van is sent to a shelter that can't take the person**.
4. **Offers the job** to the nearest free van with enough seats (6 per van), highest risk first.
5. **Escalation ladder, so no case is dropped:** amber at 3 min without an answer; automatic reassignment at 5 min (risk ≥ 50) or 10 min, **keeping the case's place in the queue and its held bed**; the silent van gets no new jobs until its crew taps "I'm available"; red when no van can come, with the operator's options (call the crew, borrow a van, or 112).
6. **The crew confirms who is there.** Beds are held for the highest likely count. Fewer people → the extra beds are released at once; more → extra beds are booked, or the operator is told.
7. **Refusals are respected:** a blanket now and a re-check at 2 AM (or 60 min later if it's past 2 AM). A second refusal is final.

### The risk score (shown on every case card)

| Part | Points |
|---|---|
| **Who** (the highest in the spot) | child 35 · elderly 30 · family 28 · woman alone 25 · man 12 |
| **Cold** | +3 per °C below 10°C (hourly temperature, Open-Meteo) |
| **Waiting** | +5 per 30 min since the first report, up to +30 |
| **Extra people** | +4 for each additional person |
| **Injured** | +20 (and the "call 112" option is shown) |
| **High risk** | **50 or more** |

A missing or invalid temperature or time is an error, never a silent 0. Shelter types fit like this: a woman → women's or family shelter · a child → family or women's · a family → family · a man → men's. "Special" shelters (rehabilitation centres) are never auto-assigned.

## Results: Night Round vs "nearest van"

The same replayed night, simulated twice: once with Night Round, once with the way it is often done (handle reports in arrival order, send the closest free van to the nearest shelter **without checking its type or its beds**; no automatic escalation). **3 real cold nights × 20 seeds** of synthetic reports, on 15 real DUSIB shelters. Mean over 20 seeds (min–max):

| Night | People turned away at shelters: Night Round | Nearest van | Wasted trips: Night Round | Nearest van |
|---|---|---|---|---|
| 6 Jan 2026 | **0** (0–0) | 37.3 (20–54) | **9.6** (6–16) | 28.4 (22–34) |
| 8 Jan 2026 | **0** (0–0) | 27.3 (16–49) | **13.2** (5–18) | 28.4 (20–37) |
| 12 Jan 2026 | **0** (0–0) | 26.6 (17–45) | **13.7** (8–20) | 29.9 (22–38) |

**Where Night Round is not better, said plainly:**
- *High-risk people inside by 1 AM* is the same for both on these nights: few people reach a score of 50, and those who do are reached about as fast either way.
- *Still outside at 4 AM* is slightly worse for Night Round on 6 Jan (7.0 vs 6.3) and 12 Jan (1.0 vs 0.9). The district has one family shelter (50 beds): Night Round waits for a fitting bed rather than drive a family to a men's shelter.

Every metric, every night: **[docs/results.md](docs/results.md)**. It is generated from the engine's own output by a test, which fails if the table and the engine ever disagree. Nothing is rounded except for display.

## How it runs on AWS

Every user-facing path runs through AWS; the browser only shows what AWS returns.

| Service | What it does here | Why we picked it |
|---|---|---|
| **AWS Amplify (Gen 2) Hosting** | Serves every page, built from `main` | One deploy for the app and its backend |
| **AWS AppSync** | The API: reports, accepts, outcomes, the replay; a live subscription pushes every change to the desk and the vans | Subscriptions without running a server |
| **Amazon DynamoDB** | Spots, groups, vans, shelters, reports, the event log, the replay cache | **Conditional writes:** when two vans accept the same job, exactly one wins (tested: 10 simultaneous accepts → 1 winner). Bed counts can never go over capacity. |
| **AWS Lambda** | Runs the `/core` engine: the night simulation (`simulateNight`, `compareNights`), the dispatcher, the mutations | The same tested TypeScript, in the cloud |
| **AWS Step Functions** | One execution per case: offer → amber → reassign → red → outcome | The escalation ladder is a state machine with timeouts (task tokens), so a case can't be forgotten; its graph shows exactly what happened |
| **DynamoDB Streams** | A new spot starts its case; a new spot or a free van triggers the dispatcher | Event-driven, with filters, so nothing polls |
| **Amazon Cognito** | Sign-in for the desk and the vans; judges' demo accounts may act only on synthetic (replayed) cases | |
| **Amazon Location Service** | TODO (P1, not built yet): real route times between spots and shelters, cached. Until then: straight-line distance × 1.4 at 20 km/h. | |
| **Amazon Polly** (+ S3 cache) | Reads each new job out to the van crew in Hindi (neural voice Kajal, hi-IN). Each clip is stored in S3 under a hash of its text and voice settings, so a line is made once and replayed from the cache after that. | A crew at the wheel hears the job without reading a screen |
| **Amazon EventBridge** | TODO (P2, not built yet): a daily refresh of shelter occupancy for "Tonight" mode. | |

TODO: architecture diagram (C) → `docs/architecture.png`.

**Cost:** everything runs on one AWS Free-plan account. The public replay serves only precomputed nights from a DynamoDB cache, so a judge's click costs nothing; fresh public runs are capped per day. Every log group keeps logs for 1 day; every resource is tagged.

## Design decisions

- **No AI decides anything.** Plain rules that fit on a card: who gets a van, which bed, when to escalate. An operator can explain every decision to a crew, a family or an auditor.
- **Hold the bed before the van moves.** The baseline's 27–37 turn-aways a night (on average) are people driven to a shelter that couldn't take them.
- **"When in doubt, don't merge."** Merging two people into one leaves someone outside. We measured wrong merges against the generator's truth instead of tuning them away: **3 wrong merges in 780 groups** over 20 reference nights (8 missed). Zero isn't reachable from reports alone (look-alike strangers at one gate); the crew count on arrival is the safety net.
- **Step Functions + task tokens** for the ladder, because a timer that lives in a browser tab dies with the tab.
- **Conditional writes** for anything two people can do at once (accepting a job, the last bed).
- **One engine, tested.** `/core` is pure TypeScript with no AWS inside: over 250 unit and property tests (merging, risk, holds, dispatch, the ladder, refusals, the simulator). The same code runs in Lambda.

## Dignity and safety

- **No photos, no faces, no names.** A spot is a place plus groups (category and count).
- **Refusing a shelter is respected.**
- **Free beds are estimates** "from DUSIB's last nightly report", with its date. Never shown as live.
- **Not a medical tool.** Injured or not responding → 112 / 102 / 108.
- The reporter sees one status line: no location, no other people.

## What's real and what isn't

- **Real:** the 15 shelters (DUSIB's occupancy report, 16 Dec 2026) and the hourly temperatures of the replayed nights (Open-Meteo archive). Sources and rules: [data/SOURCES.md](data/SOURCES.md).
- **Synthetic, and labelled so:** every report in a replay comes from a seeded generator, weighted towards the areas where the NGO recorded deaths (area level only).
- **Inferred by us:** shelter types (from their names; DUSIB publishes no type) and coordinates (the landmark each shelter is named after, OpenStreetMap; landmark-level precision).
- **Assumed:** travel times (straight-line × 1.4 at 20 km/h); a van that isn't silent accepts within 1 min; **the baseline's operator notices a silent van after 30 min**.
- **Not matched in time:** the replay nights are January 2026, but DUSIB shows only the last 7 nights, so occupancy is from 16 Dec 2026.
- None of the replayed nights reached 3°C: 6 Jan went from 10.6°C to 8.0°C; 8 and 12 Jan, the coldest of the winter, reached 6.1°C and 5.6°C. The "3°C" in our story is illustrative.
- **The death count is an NGO count**, taken up by the NHRC; not an official figure. The homeless population is a headcount plus an estimate.

## Run it

```sh
git clone https://github.com/Yashpatil25/night-round && cd night-round
npm ci
cd core && npm ci && npx vitest run   # the engine: 250+ tests
```

- Backend tests: `npm test` (root). Integration tests run only against a dev sandbox, never production.
- **Demo logins** for `/desk` and `/van`: `desk-demo@example.com` and `van-demo@example.com`. Judges get the passwords through the submission form; they are never in this repo. Demo accounts act only on replayed, synthetic cases, and can't start or stop a Live replay.
- TODO: deploying your own copy (`npx ampx sandbox` on your own AWS account; it creates paid-tier-capable resources, so check the cost first).

## Credits and licences

- **Shelter data:** Delhi Urban Shelter Improvement Board (DUSIB), [occupancy report](https://delhishelterboard.in/occupancy-report/). Types and coordinates are our inference.
- **Weather data by [Open-Meteo.com](https://open-meteo.com/)** (Historical Weather API), licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- **Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright)**, available under the Open Database Licence (ODbL).
- **Sources for every number:** CHD / NFHHR count and the NHRC press release (30 Jan 2025); The Tribune (12 Jan 2025; shelter types, 2025); The Patriot (12 Jan 2026); DUSIB Winter Action Plan 2026-27 via PTI (16 Nov 2026); Shahri Adhikar Manch headcount (Aug 2024, via HLRN and Down To Earth).
- **The team's prototype** (a single-file browser version of the replay and comparison) TODO: confirm it was started after 17 Dec, 8:00 AM IST (R6), and link it was the reference for the rules and the UX.
- **Open-source libraries:** Next.js (MIT), React (MIT), Tailwind CSS (MIT), AWS Amplify libraries and AWS CDK (Apache-2.0), AWS SDK for JavaScript (Apache-2.0), TypeScript (Apache-2.0), Vitest (MIT), fast-check (MIT), tsx (MIT), esbuild (MIT), PostCSS (MIT).
- TODO: fonts, if any are added (e.g. Figtree, SIL OFL).

## Licence

Night Round's own code and docs are released under the **[MIT Licence](LICENSE)**. The data and libraries above keep their own licences (DUSIB's published data; Open-Meteo CC BY 4.0; OpenStreetMap ODbL).

## AI tools used

- **Claude Code** (Anthropic): used by all three of us as a coding assistant for writing and reviewing code, tests and docs. Every change went through a pull request reviewed by a teammate.
- **Claude** (Anthropic): TODO confirm: used to build the early prototype.
- TODO: anything else used (e.g. for the video or images).

## Team

- **Vedansh Vaidya** ([@VV5456](https://github.com/VV5456)): engine (`/core`), data, simulator, story.
- **Yash Patil** ([@Yashpatil25](https://github.com/Yashpatil25)): cloud and backend on AWS.
- **Vinayak** ([@vinayak-jajoo](https://github.com/vinayak-jajoo)): frontend, design, video.
