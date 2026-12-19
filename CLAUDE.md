# Night Round: Team Context (Winter Hacks 2026) · v2.3.4, 19 Dec

The single source of truth for the **whole team and every team member's AI coding assistant**.
It lives in the repo root as `CLAUDE.md`. Read ALL of it before doing anything. If you're an AI assistant, follow every rule in §0 (R1–R9) strictly.

**Goal: a top-10 finish, meaning Amazon fast-track interviews and a prize. Every decision serves that.**
**Event clock:** started **Thu Dec 17, 2026, 8:00 AM IST**. Submissions close **Sun Dec 20, midnight IST**. **Team target: submit by Sun 6 PM.**

---

## 0. HARD RULES: every person and every AI, always

### R1. No AWS charges, ever (applies to EVERY AWS account the team uses)
- **Never upgrade any AWS plan** or activate "advanced features", other regions, or a paid plan.
- **Before ANY command that creates or changes AWS resources** (`ampx sandbox`, `ampx deploy`, `cdk deploy`, `aws ... create-*`, console actions):
  1. List exactly what it will create.
  2. Say whether each item is free, free-tier, or uses credits, and roughly how much.
  3. **Stop and wait for the account owner's explicit OK.**
- **Banned unless the account owner approves in writing for that specific action:** NAT Gateway, EC2, RDS/Aurora, OpenSearch, SageMaker endpoints, ElastiCache, Load Balancers, Elastic IPs, Kinesis, provisioned DynamoDB capacity (use **on-demand** only), **SNS SMS**, **Lambda inside a VPC** (needs a NAT), anything "always-on".
- **Amazon Location costs per route.** Dev and tests use the **straight-line fallback** by default. Real Location calls only happen in the deployed demo, with cached travel times (see §6.6).
- **Polly:** cache every generated audio clip in S3 by text hash. Never synthesise the same line twice.
- Set a **CloudWatch log retention of 1 day** on every log group. Tag every resource `project=winter-hacks`.

### R2. Watch credits, never leave things running
- Check credits and live resources at the **start and end of every work session**:
  - Credits: `aws freetier get-account-plan-state`. Never use the Cost Explorer API (`aws ce ...`), which charges per call.
  - Live resources: `aws resourcegroupstaggingapi get-resources --region ap-southeast-2`
- **Yash's account baseline: $140 on Dec 16.** For every account, **if credits drop more than $5 in a day, stop and tell the team.**
- At the end of every session, delete your dev sandbox (`npx ampx sandbox delete`) unless you'll need it again within the next few hours.
- **After submission:** list everything deployed and ask Yash what to keep until judging ends.

### R3. Yash's machine only: nothing on the C: drive
- On Yash's Windows laptop, the repo, installs, caches, configs and build files all go on **D: or E:**. If a tool insists on C:, stop and tell Yash.
- Already set as user env vars: `NPM_CONFIG_CACHE=E:\Tools\npm-cache`, `NPM_CONFIG_PREFIX=E:\Tools\npm-global`, `AWS_CONFIG_FILE=E:\Tools\aws\config`, `AWS_SHARED_CREDENTIALS_FILE=E:\Tools\aws\credentials`, `AWS_LOGIN_CACHE_DIRECTORY=E:\Tools\aws\login-cache`, `CDK_HOME=E:\Tools\cdk`. AWS CLI v2 is at `E:\Tools\AWSCLIV2\Amazon\AWSCLIV2`.
- **Accepted C: exceptions. Don't report these again; only report anything NEW on C::** `C:\Users\hp\.aws\cli\cache\session.db`, `C:\Users\hp\.cdk\cache\fingerprints\`, `C:\Users\hp\AppData\Roaming\amplify\Config\`. Git is installed at `C:\Program Files\Git` (pre-existing, fine).
- Teammates: use your own machines however you like.

### R4. No AI in the GitHub contributor list (BOTH people, ALL their AI assistants, EVERY commit and PR)
The repo's contributors must be **only Yash and Vedansh**. GitHub builds that list from commit authors and `Co-authored-by` lines, so:
- **Never** add a `Co-Authored-By:` line for Claude or any AI to a commit message. **Never** write "Generated with Claude Code" (or similar) in commits, PR titles or descriptions, or the README.
- **Never** make a commit whose author or committer is an AI (e.g. `Claude <noreply@anthropic.com>`). Don't install AI GitHub apps or bots on this repo.
- `.claude/settings.json` in the repo root contains `{"includeCoAuthoredBy": false}`. If your Claude Code version uses the `attribution` setting instead, set its commit and pr values to empty strings. **This file exists before the first commit**, and every person's Claude Code uses it.
- **Enforced by a hook:** the repo has `.githooks/commit-msg`, which rejects any commit message containing `Co-authored-by` or `Generated with`. **Every person runs `git config core.hooksPath .githooks` once, right after cloning.** The hook file (LF line endings, works on Windows through Git Bash):
  ```sh
  #!/bin/sh
  if grep -qiE 'co-authored-by|generated with' "$1"; then
    echo "R4: AI attribution is not allowed in commit messages. Remove it and commit again." >&2
    exit 1
  fi
  ```
- **When merging PRs on GitHub, use "Create a merge commit" or "Rebase"** and check the message before confirming. Never leave AI co-author trailers in a squash message.
- Each person commits under **their own** GitHub name and email (`git config user.name` / `user.email`).
- **Check after every push:** `git log --format='%an <%ae>%n%b' -10` shows only the two of you and no AI trailers. Check the repo's Contributors page on GitHub at each checkpoint.
- This is NOT hiding AI use. The **writeup must list the AI tools used** (Claude Code, and any others). That's required by the hackathon rules.

### R5. AWS access and accounts
- **Yash's AWS account (894574092396) is the PRODUCTION account.** Free plan, **locked to `ap-southeast-2` (Sydney)**. Only Yash deploys to it.
- **Never share Yash's AWS sign-in, MFA, or credentials.** No access keys get created in Yash's account.
- **This team (two people since 19 Dec): all AWS runs on Yash's account (he is role B).** A (Vedansh) needs no AWS: `/core` runs in Lambda on Yash's account after merge. For the screens, A connects through the **`amplify_outputs.json` Yash sends him privately**. It holds endpoint URLs, Cognito IDs and a public API key, no passwords. **Never commit it** (it's gitignored). Credits can't be transferred between accounts.
- Yash's dev sandbox is `yashdev` (a separate stack from production).
- **Yash's CLI sign-in:** `aws login` (browser → Builder ID with Google → choose "New Project" → MFA). `npx ampx ...` reads the login profile directly, and the SDK refreshes the 15-minute token by itself (tested Dec 16). If the CLI says credentials expired, run `aws login` again.
- If a teammate ever needs their own sandbox later: a new account needs the same sign-up as Yash's (payment method, Aadhaar KYC via DigiLocker, phone, MFA), is Sydney-only with Bedrock blocked, and R1/R2 apply to it.

### R6. Originality (disqualification risk)
- All project code is written **after Dec 17, 8:00 AM IST** and lives in this repo's history. **Don't copy code from any earlier project** (including the Dec 16 scratch tests, which were deleted). Open-source libraries and starter templates are allowed, with credit and licences.

### R7. Team discipline
- **Stay in your lane.** Each person owns the folders in §8. Changes to another person's folder go through a PR they approve.
- **Two-person team (since 19 Dec): the other person's approval is enough for every PR, `shared/` (types and API contract) included.** Never change a shared type silently.
- **`main` must always build and deploy.** Merge small and often, at least every few hours.
- **Two-person merge when the other is away:** If the other person has declared they're away or is unreachable > 2 h, the author may merge after the review chat passes the PR, with a comment saying so; the other reviews on return. Not during the last hour before code freeze.

### R8. AWS IS MANDATORY AND MUST BE VISIBLE (hackathon rule; breaking it = no prize)
The rules: the project **has to use AWS**, and **the demo video has to show it**. Naming AWS only in the writeup doesn't count. Using AWS services is **mandatory to win a prize**. So:
- **Every user-facing path runs through AWS.** No feature may be "browser-only" in the submitted product.
  - **Hosting:** Amplify Hosting (Yash's account) serves every page, including `/replay`.
  - **Data:** shelters, vans, spots, reports and events live in **DynamoDB** via **AppSync** (Amplify Data).
  - **Logic:** the night simulation and every dispatch decision run in **Lambda** (the `/core` code wrapped by B).
  - **Workflow:** every Live case runs as a **Step Functions** execution (offer → escalation → outcome).
  - **Plus:** **Cognito** (desk/van sign-in), **Amazon Location** (routes), **Polly** (Hindi voice), **EventBridge** (Tonight refresh), **S3** (audio cache).
- **`/replay` calls AWS.** The judge's "Replay a real night" click calls the **`simulateNight` Lambda** (through AppSync), which reads real shelters from DynamoDB and returns the night's timeline + metrics. The browser only *plays back* that result. Results are cached per (date, seed, strategy) in DynamoDB, so repeat clicks cost nothing. Running `/core` locally in the browser is allowed **only in dev and tests**, never as the submitted demo path.
- **Show AWS in the product:** a **"How this runs on AWS"** panel on `/replay` and `/desk`. Each event in the log is tagged with the service that did it (e.g. "Step Functions: escalation", "DynamoDB conditional write: only one van wins", "Polly: Hindi voice"). Plus an architecture diagram page.
- **Show AWS in the video (at least 30 s):** the Amplify console with the live app, a Step Functions execution graph showing an escalation, DynamoDB items changing, a Lambda log, the Location route, and a Polly clip playing.
- **Writeup and README:** a "Where AWS fits" section listing each service and why we picked it, plus the architecture diagram.
- **Before submitting:** B checks that each service above actually ran on **Yash's production account** (console screenshots in `docs/aws-proof/`). Any service we can't show working gets **removed from all claims**.

### R9. Official rules compliance (rules page, last updated 16 Dec 2026; check each item)
- **Eligibility:** every member is a university student in India, aged 18+, registered for the tour with **their own** WeMakeDevs account, has an AWS Builder Center profile, and is **checked in** to Winter Hacks. One team per person.
- **Student verification:** mandatory for everyone. For taking part, it can be done before or after submitting. **For the Amazon fast track, the registration details and Builder Center profile must be correct and student status verified *before* the hackathon you enter** (it opened 17 Dec, 8 AM). Each member checks their status **now**. Anyone verified late can still win prizes but may not be eligible for the interview.
- **Registration details correct:** prizes and interview offers go to the registered details. Every member is **named on the team** on the event page (the interview is non-transferable and goes only to named members).
- **Clock (R6):** everything built after Thu 17 Dec, 8:00 AM IST. The repo history must match the event dates. Planning docs (this file) and practice beforehand are allowed.
- **AWS (R8):** used, and **shown in the video**. The writeup alone doesn't count.
- **AI tools:** list every one in the writeup (Claude Code, Claude, plus anything else used, e.g. for the prototype). This is separate from R4 (no AI in git contributors).
- **The work is ours; credit and licences for everything we didn't write.** The README has a **Credits & licences** section listing:
  - open-source libraries (from package.json)
  - **DUSIB / delhishelterboard.in** (shelter data, cited as the source)
  - **Open-Meteo** weather data: **CC BY 4.0**. Credit "Weather data by Open-Meteo.com" with a link to open-meteo.com.
  - **OpenStreetMap** map data / tiles: **ODbL**. Credit "© OpenStreetMap contributors" with a link to openstreetmap.org/copyright (also on the map itself). Amazon Location / HERE if used.
  - fonts (e.g. Figtree, SIL OFL)
  - the team's prototype
  - news and NGO sources for every number
- **Submission (once per team, on the Winter Hacks form, before the deadline):**
  - a **public** GitHub repo
  - a **YouTube** video **under 3:00** (aim for 2:55), public or unlisted, **checked in a signed-out browser**
  - a short writeup covering **the problem, the build, and where AWS fits**
- **Named submitter:** Yash submits. Vedansh checks the form before it's sent.
- **Judges score only what's submitted.** Every feature we mention must **appear in the video**. Anything only in the writeup or README doesn't count.
- **Conduct:** follow the WeMakeDevs Code of Conduct in every channel.
- **Deployment:** live or local are judged the same, but we deploy (R8). Keep the app up until results are announced, within R1/R2.

---

## 1. The event

- **Name:** WeMakeDevs Winter Hacks (Event 03, Bharat Builds Tour), with AWS Builder Center. Online across India.
- **Theme (mandatory):** *Winter and the festive season.* "Make winter easier for someone, or bring a little festive cheer." **There are no tracks.** It's one pool. The six example ideas on the page are only suggestions, and your own idea is allowed.
- **Team:** 1–4 people. **Each member registers, verifies their student status on AWS Builder Center (before the hackathon, for fast-track eligibility; see R9), and checks in individually** on wemakedevs.org/aws/winter (the old "Register" button is now "Check in"). One team per person, one submission per team.
- **Registered:** about 20,000 (the event page showed 19,923 on 17 Dec). Previous stops: First Commit had 1,180 submissions, Environmental Hacks 900+, judged by a 32-person panel.
- **The Amazon fast track:** up to **10 students** from top projects get an interview that skips the screening round, for a 6-month internship or a full-time role. **Only 2027 and 2028 graduates are eligible.** It's chosen by the judges, organisers and Amazon, **separately from prizes**, and counts **individual students**. Every eligible member of a top team can be picked.
- **Prizes (AWS credits):** 1st place $3,000; 2nd–8th place $1,000 each. Everyone who submits gets a certificate.

### Judging (judges see ONLY the submission; no live demo, no call)
1. **Idea and impact:** who it's for, and why they'd use it **this season**
2. **Built on AWS:** mandatory to win a prize. **The video must show AWS**; mentioning it only in the writeup doesn't count.
3. **Design and usability:** a stranger knows what to do with it
4. **Execution:** it works. "One feature that runs beats five that almost do."
5. **Demo video:** under 3 minutes, on YouTube (public or unlisted). Local and deployed projects are judged the same.

### Submission (on the Winter Hacks form, once per team)
- [ ] Public GitHub repo
- [ ] Demo video under 3:00, link checked in a signed-out browser
- [ ] Short writeup: the problem, what was built, where AWS fits, **the AI tools used**
- [ ] README **Credits & licences** section (R9)
- [ ] Every member checked in, named on the team, and verified (R9)
- [ ] (Strongly recommended) an AWS Builder Center article. Every past winner published one.

Links: wemakedevs.org/aws/winter · wemakedevs.org/aws/rules · Discord: discord.gg/wemakedevs · contact@wemakedevs.org

---

## 2. What wins here (research from Dec 16; copy this pattern)

| Past winner | The person and the moment | Trust design | AWS |
|---|---|---|---|
| **Suraksha** (First Commit 1st) | "Amma", 72, Bengaluru, speaking Hindi/Hinglish | Quiet by default. Cedar policy check before every tool call. The LLM never writes policy. | Amplify, Cognito, API Gateway, Lambda, Transcribe, Polly, DynamoDB, EventBridge, Step Functions |
| **Beacon Night Shift** (2nd, solo, **got the Amazon fast track**) | An on-call engineer at 3 AM | Never acts the first time: proposes one allowlisted fix, dry-runs it, waits for approval. | Bedrock, Step Functions, Transcribe, Polly, DynamoDB, Lambda, CloudWatch |
| **The Vayu Project** (Env Hacks Air track, solo) | A parent at 8 AM: "do we walk to school?" | Fixed rules decide, and the model only rewords. Every number shows its source, distance and age. Real Diwali-morning replay. | CDK, CloudFront, API Gateway, Lambda, DynamoDB, EventBridge, Polly |
| **WristHeat** (Heat track) | A wearer and their supervisor | Says plainly it isn't a medical device. Estimates, not measurements. | API Gateway, Lambda, DynamoDB, Step Functions, EventBridge, SNS, Polly, Cognito, one CDK stack |

**The pattern:**
1. One named person at one specific moment.
2. Narrow scope, done deeply. The judges praised Vayu as "a small problem solved well."
3. Trust engineering: fixed code decides, and humans approve anything risky.
4. Real data replayed.
5. A serious event-driven AWS setup.
6. **One clear number in the video.** Beacon's was "people woken: 0".
7. A deployed live link and an honest Builder Center write-up.
8. **Test from a fresh clone the way a judge would.** That caught two bugs for Beacon.

**Avoid:** the six suggested ideas and copies of past winners (elder-care check-ins, AQI apps, fog alerts). Thousands will build those.

---

## 3. Yash's account: Free-plan check results (Dec 16, ap-southeast-2)

| Service | Works? | Notes |
|---|---|---|
| Amplify Gen 2 sandbox (Cognito, AppSync, DynamoDB) | ✅ | CDK already bootstrapped. The `CDKToolkit` stack is kept on purpose. |
| Step Functions (Standard) | ✅ | |
| Amazon Location route matrix (HERE data) | ✅ | |
| Polly (Kajal neural, hi-IN) | ✅ | |
| **Bedrock (Nova direct, Nova via the apac profile, Mistral 7B)** | ❌ | "ValidationException: Operation not allowed." **Bedrock isn't used anywhere in this project.** |
| EventBridge | not tested yet | Test it before saying "all tested". Use "core services tested on our Free plan (16 Dec)" until then. |
| Transcribe | not needed | |

Teammates: your own accounts may behave differently, but production is what counts. Design for the table above.

---

## 4. THE PROJECT: Night Round (v2, 17 Dec)

### One line
A night-desk dispatcher that gets homeless people off Delhi's streets and into shelters with free beds on cold-wave nights: 15 rescue teams for the whole city, reports arriving all night, shelters filling up.

### Why (numbers we use; each one is sourced and checked, §15)
- **474 homeless deaths in Delhi in 56 days of winter (15 Nov 2024 – 10 Jan 2025).** This is an **NGO count** (Centre for Holistic Development / NFHHR). The **NHRC took suo motu cognisance of it on 30 Jan 2025** and sent notices to Delhi's Chief Secretary and Police Commissioner. Always label it "NGO count, taken up by the NHRC". Never call it an official figure.
- **204 unidentified bodies found on Delhi's streets, 1 Dec 2025 – 6 Jan 2026** (The Patriot, 12 Jan 2026).
- **DUSIB runs 197 permanent shelters with 7,092 beds** (Winter Action Plan 2026-27, PTI, 16 Nov 2026). **This winter it is adding ~400 tents for ~4,000 more**, taking capacity to **over 11,000**. Always mention the tents so the bed gap is stated honestly.
- **Homeless population:** a civil-society headcount (Shahri Adhikar Manch, Aug 2024) **counted 154,369 people on the streets** and **estimated 300,000+** in total. Always say "estimated" or "counted".
- **15 rescue teams** (a vehicle, a driver and 2 attendants each) work **10 PM – 4 AM**, per the **Winter Action Plan 2026-27** (PTI, 16 Nov 2026).
- Shelter types citywide (Tribune, 2025): **153 for men, 17 for women, 19 for families and children, 8 special**.
- Reporting already exists: helpline **14461**, WhatsApp, and the **"Rain Basera" app** (photo + GPS). **Don't build another reporting app.** The gap is **the dispatch decision**.

### The person and the moment
**11:40 PM, 3°C. The night-desk operator has 23 open reports and 3 vans in Old Delhi. One woman on her own, near Jama Masjid. The nearest shelter is full, and it's men-only anyway.** The second person is **the passer-by who reported someone**, who sees one status line: *"She's inside."*

### Originality (how we describe it; never claim "nobody else will build it")
"Not one of the suggested ideas. The nearest, *Blanket Run*, moves donations; Night Round moves people to beds."

### Scope: one district, done deeply
Central/Old Delhi (Jama Masjid, Meena Bazaar, Chandni Chowk, Kashmere Gate, Lahori Gate, Fatehpuri, Yamuna Bazar, Delhi Gate, Paharganj side of NDLS). About **10–15 real shelters**, **3 vans**, one replayed night, plus a live "Tonight" mode.

### Features (the rules the system runs on)

**1. Group reports into spots (merging, v2).** *A wrong merge is dangerous; a missed merge only wastes a seat. When in doubt, don't merge.*
- A report says **where**, **who** (category: `man` / `woman` / `child` / `family`; plus an `elderly` flag), **how many**, and optional flags `injured`, `intoxicated`, `noBlanket`. No names, no photos.
- Invalid reports (a bad timestamp or coordinates) are **rejected with a clear error**, never merged.
- A report joins the nearest **active spot within 150 m and 30 min** of the spot's latest report. Otherwise it starts a new spot.
- Inside a spot, a report **matches an existing group only if the category, count and elderly flag are all the same, that group's own latest report is within 30 min, the report is within 75 m of one of that group's own reports, AND its injured / intoxicated / noBlanket flags match the group's first report**. Then it counts once (that group's report count goes up). A busy spot never extends the window for an older group, and a look-alike stranger elsewhere in the same 150 m spot is a new group.
- **Anything different adds a new group,** and the spot's estimated head-count goes up.
- **Beds and seats are held for the highest likely count.** The van crew confirms who is actually there:
  - **Fewer people than expected:** release the extra holds straight away.
  - **More people than expected:** book extra beds on the spot.
- The operator has a **"These are different people"** button that splits a group back into separate reports.
- **Simulator target: as few wrong merges as reports allow, measured and never tuned away.** Measured (#23): **3 wrong merges in 780 groups** over the 20 reference nights (8 missed). 0 isn't reachable from reports alone (look-alike strangers); the crew count on arrival is the safety net.

**2. Risk score, from fixed rules only.** Write this formula in the README and show it on every case card:
- **Who** (take the highest in the spot): child 35 · elderly 30 · family 28 · woman alone 25 · man 12.
- **Cold:** +3 per °C below 10°C (hourly temperature from Open-Meteo; rounded to whole points).
- **Waiting:** +5 per 30 min since the first report, up to +30.
- **Extra people:** +4 for each additional person.
- **Injured:** +20. Also shows the "call 112" option.
- **High risk = 50 or more.**
- Missing or invalid temperature/time → a clear error, never NaN.
- **Risk is derived data:** recalculating it never bumps a spot's `version`. Only real state changes (offer, accept, pickup, outcome) do, so `acceptOffer` checks status + vanId, which guarantees exactly one winner (a stale tap can only win for the same van). The dispatcher recalculates risk itself, so a new spot never sits at 0.

**3. Dispatcher (the hard part; v2 scope).**
- Runs on these triggers only: a new spot, a van becoming free, a reassignment, a refusal re-check, or a crew count change.
- Steps, for open spots sorted **highest risk first**:
  1. **Hold beds first:** for each group, the nearest shelter whose **type fits** and whose **estimated free beds** are enough.
  2. **If no bed of the right type is left, alert the operator.** Never send a van to a shelter that can't take the person.
  3. **Offer the job** to the nearest available van that isn't blocked, with enough seats (if none has enough, the nearest one).
- **Type fits:**
  - `woman` → women, family
  - `child` → family, women
  - `family` → family
  - `man` → men
  - `elderly` keeps the fit of their category
  - `special` shelters are never auto-assigned
- **Seats per van: 6.** A van visits its shelter stops in nearest-first order.
- **Stretch (only if the core is done by Fri 11 PM):** batching several spots per van, and local search.
- **SCOPE RULE:** if the core isn't done by **Fri 11 PM**, drop re-planning and ship a single-pass dispatcher. This was decided in advance; no arguing about it at 2 AM.

**4. Escalation ladder: never drop a case.**

| Time since offered | What happens |
|---|---|
| 0 min | Job goes to Van A with an alert sound and a Hindi voice message (Polly). |
| 3 min | A second, louder alert. The case turns **amber** on the desk: "not accepted yet". |
| 5 min (risk ≥ 50) / 10 min (others) | **Automatic reassignment** to the next best van. The case **keeps its place in the queue and its held bed**. |
| No other van can reach in time | The case turns **red**. The operator gets three options: call the crew, borrow a van from another zone, or call **112** if the person is injured or not responding. |

- **The bed stays with the person, not the van,** so changing vans never releases it.
- **Only one acceptance can win.** This is a conditional write. A late acceptance sees "already taken" and gets the next case.
- **A van that doesn't answer gets no new jobs** until its crew taps **"I'm available"**.
- **Crews without internet can accept by phone;** the operator marks it in one tap.
- *P2 extras:* if the van hasn't arrived by the ETA + 15 min, a check-in alert goes to the crew, then the operator. If someone has been picked up but isn't marked inside after 30 min, an alert goes to the crew and the shelter caretaker.

**5. Refusals are respected.** The person gets a blanket now and a re-check at **2 AM**, or **+60 min** if it's already past 2 AM. **No re-check after the 04:00 shift end:** a refusal after 03:00 is final, and the line says so ("No re-check tonight: the rescue teams' shift ends at 04:00"). A second refusal is final for the night.

**6. Closes the loop.** The reporter sees **one status line**, nothing else: "Reported. Finding a van and a bed." → "Van A is on the way." → "Picked up." → **"She's inside."** / "Chose to stay; blanket given." No personal data.

**7. Free beds are always "estimated from DUSIB's last nightly report", never shown as live.**
- `estimatedFree = capacity − lastNightOccupied − heldTonight − checkedInTonight`
- Show the date the report is from.

**8. Screens (Amplify Gen 2 + Next.js):**
- **`/replay`: public, no login, one click: "Replay a real night".** Judges must be able to try it in 10 seconds.
  - **It runs on AWS (R8):** hosted on Amplify; the click calls the `simulateNight` Lambda through AppSync. Real shelters come from DynamoDB, and results are cached in DynamoDB. The browser plays back the timeline.
  - Includes: play/pause/speed, "pause at key moments" with a plain-language explanation of each one, the **"How this runs on AWS"** panel, and a **"Compare the whole night"** tab (nearest van vs Night Round, also computed by Lambda).
  - **Interactive changes** ("add a report", "make a van go silent") are sent to `simulateNight` with the edits and re-run there.
- **`/desk`: the Night Desk, Live mode on AWS** (Cognito; demo login in the README). Map, queue sorted by risk with the score breakdown, van cards, shelter bars (held / in / estimated free), event log, alerts.
- **`/van/[id]`: the van view** (mobile-first). Next stop, Hindi voice instruction (Polly), and big buttons: Accept / Picked up (with an actual count) / Outcome / "I'm available".
- **`/s/[token]`: the reporter's status line.**
- **`/report`: the report form** (category, count, flags, and a note with the keyword fill).

**9. Two modes:**
- **Replay:** a real cold night (default **2026-01-06**) with real shelters and that night's real temperatures, plus **synthetic reports from a seeded generator, labelled synthetic**. Either simulated in Lambda and played back (`/replay`), or run through the full live pipeline with Step Functions (`/desk`, `TIME_SCALE` 1/60).
- **Tonight:** a daily EventBridge job fetches the current per-shelter occupancy from delhishelterboard.in (once a day, politely, with caching and a last-known fallback) and today's forecast.

**10. Keyword fill for notes (deterministic, never AI):**
- budhi / budha / amma / buzurg / dadi / dada → `elderly`
- aurat / mahila / akeli ladki → `woman`
- bachcha / baccha / bachchi / chhota / chhote / chhoti / choti ladki → `child`
- parivar / family / bal-bachche → `family`
- chot (whole word only, so "chota/choti/chote" don't count) / khoon / behosh → `injured`
- nasha / sharab → `intoxicated`
- kambal nahi / thand → `noBlanket`

Precedence: family > child > woman. If a note matches both woman and child → `family`. The reporter confirms the fields before sending.

### Dignity and safety rules (show these in the README and the video)
- **No photos, no faces, no names.** A spot is a location plus groups (category + count).
- **No AI decides anything.** Plain, explainable rules do. There's no LLM in the system (Bedrock is blocked on our plan anyway).
- **Refusing a shelter is respected.**
- **Free beds are estimates** from DUSIB's last nightly report, with their date.
- Not a medical tool. Injured or not responding → 112 / 102 / 108.
- **The shelters and temperatures are real and sourced. The demo reports are synthetic and labelled.** Any shelter we couldn't find in the district (e.g. a women's shelter) is **labelled "demo"**, or replaced with the nearest real one.

### The headline number (one clear number in the video)
The same replayed night, run twice in the simulator: **"nearest van"** vs **Night Round**.
- **Baseline ("nearest van"):** handles reports in arrival order, sends the closest free van, and goes to the nearest shelter **without checking its type or beds**. **No automatic escalation:** it assumes the operator notices a silent van after 30 min. Label that assumption.
- **Metrics:**
  - **high-risk people inside by 1 AM** (headline)
  - **people turned away at shelters** (headline)
  - average wait for high-risk people
  - wasted trips
  - still outside at 4 AM
  - under-counts fixed on arrival
- **Real output only.** Report the results over several seeds (e.g. 20), not one lucky night. **Never invent or round in our favour.**

### Prototype (reference, not the product)
A teammate built a single-file browser prototype of the replay and comparison: https://claude.ai/artifact/PYhSoUVjf8iPEfzEa2co5H
- **Use it as the reference** for the rules, the UX ("what just happened" panel, pause at key moments, silence a van, compare tab) and the wording.
- **Port its logic into `/core`** (TypeScript + tests) and its UX into `/app/replay`. **Credit it in the README.**
- **The submission must be built in this repo during the event (R6).** Confirm the prototype itself was started after Thu 8:00 AM IST.
- Its map is schematic, and its women's/families shelters are demo entries. **Replace them with real DUSIB shelters and coordinates.**

---

## 5. Data

### Shelters (DUSIB, delhishelterboard.in)
- **List page `/occupancy-report/`:** for each shelter, the NS code, name (linked to `ns-detail.php?nsid=<code>`), cluster, capacity, and daily Day/Night occupancy, grouped under "RCC BUILDING" / "PORTA CABIN". There's no district column; it uses clusters and division codes (C01–C12).
- **Detail page `/occupancy-report/ns-detail.php?nsid=<code>`:** capacity, revenue district, division, cluster, structure type, and **30 days of nightly occupancy %** (updated on 16 Dec 2026 when we checked).
  - **No street address**, and the map section was **empty** on the page we checked.
  - **The shelter type is only in the name** ("(Male)", "Family").
  - Don't claim DUSIB publishes locations or types; we geocode and infer them.
- **Candidates near Central/Old Delhi:** NS011 Fatehpuri, Old Delhi Railway Station (450) · NS007 Lahori Gate (350) · NS066 Hall No. 4, Fatehpuri (150) · NS099 Jama Masjid-1 (50) · NS101 Jama Masjid (ii) Male (50) · NS113 Jama Masjid (iii) **Family** (50) · NS114 Jama Masjid-IV (50) · NS116 Hanuman Mandir, Yamuna Bazar (50) · NS027 Ganda Nallah, Kashmere Gate (100) · NS058 811/1 Kashmere Gate (20; no data). The prototype also used Delhi Gate (NS054), Pahar Ganj (NS032), Jhandewalan (NS013), Bangla Sahib (NS104) and Sarai Kale Khan (NS236, NS251). Verify each on the site.
- **Women's shelters:** there are 17 citywide. **Find the nearest real ones on the list;** if none is in range, label any we add "demo".
- **Coordinates:** geocode once (Amazon Location place search; tiny cost, needs R1 approval) or pick them by hand. Store them with `coordSource`.
- **Type:** from the name; default `men`, with `typeSource: 'name' | 'default'`.
- Record every source in `data/SOURCES.md`.

### Weather
- **Open-Meteo** (no key needed): the historical hourly archive for Delhi (28.65, 77.23) on the replay night, and the hourly forecast for Tonight mode.

### Synthetic reports (realistic, never personal)
- A **seeded** generator (same seed → same night). Arrivals spread between 22:00 and 03:30, peaking at 23:00–01:00.
- **Locations are weighted towards the areas where CHD recorded deaths** (Jama Masjid, Kashmere Gate, Lahori Gate and nearby). **Area level only:** CHD's annexure lists police stations and found-places. Never use any person's details.
- Category mix roughly: man 40% · woman 18% · elderly 17% · family 15% · child 10%. About 45% of people get 1–2 repeat reports.
- Include **scripted moments** in the reference night:
  - the woman at Jama Masjid reported twice
  - an elderly man 90 m away
  - a family of 3 who turns out to be 2
  - two different women at Kashmere Gate
  - **Van B going silent at ~23:25**
- Every generated item has `synthetic: true`.

---

## 6. Architecture and shared contracts (agree on these first; changes need PRs per R7)

### 6.1 Repo layout and owners
```
/CLAUDE.md                 (Yash) this file: only Yash edits it; others propose changes
/package.json, package-lock.json, tsconfig.json, next.config.*, amplify/backend.ts   (B)  root setup
/.claude/settings.json     (all)  R4
/.githooks/commit-msg      (all)  R4
/shared/types.ts           (all)  domain types: changes need the other person's approval
/shared/api.md             (all)  queries, mutations, events
/core/                     (A)    pure TypeScript, no AWS SDK inside (B wraps it in Lambda for production; local runs are for dev/tests only): keyword fill, merging, risk, bed holds, dispatcher + baseline, escalation clock, simulator, generator, metrics, travel-time interface + straight-line fallback
/core/test/                (A)    unit and property tests
/core/fixtures/            (A)    reference nights + JSON snapshots for the UI
/data/                     (A)    shelters.json, SOURCES.md, replay night config
/amplify/                  (B)    auth, data schema, functions (wrapping /core), Step Functions, Location, Polly, EventBridge, tags and retention
/app/replay/, /app/report/, /app/s/[token]/   (A)   public screens
/app/login/, /app/desk/, /app/van/            (B)   signed-in screens
/app/layout.tsx, /app/components/             (B)   shell: nav, Amplify config, shared map, footer credits
/docs/                     (A+B)  architecture diagram, screenshots, NOTES.md, writeup, article drafts
```

### 6.2 Core types (`shared/types.ts`, starting point)
**The repo's `shared/types.ts` is the source of truth; this block is only the starting point.** Agreed since: the shared type `Event` is named **`DeskEvent`** (the Amplify model stays `Event`), `Spot` and `Report` have **`night: string`** (e.g. `"2026-01-06"`; spot ids are night-scoped, e.g. `2026-01-06:spot-1`), and `Spot.vanId` is an ID.
```ts
export type Category = 'man' | 'woman' | 'child' | 'family';
export type ShelterType = 'men' | 'women' | 'family' | 'special';
export const FITS: Record<Category, ShelterType[]> =
  { man: ['men'], woman: ['women', 'family'], child: ['family', 'women'], family: ['family'] };
export type ReportFlags = { elderly: boolean; injured: boolean; intoxicated: boolean; noBlanket: boolean };
export type Report = { id: string; t: string; lat: number; lng: number; place: string; category: Category;
  count: number; flags: ReportFlags; note?: string; spotId?: string; statusToken: string; synthetic: boolean };
export type Group = { category: Category; count: number; elderly: boolean; reportIds: string[];
  holdShelterId?: string; heldBeds: number };
export type SpotStatus = 'open' | 'offered' | 'assigned' | 'picked' | 'inside' | 'empty' | 'declined';
export type Alert = 'none' | 'amber' | 'red_no_van' | 'red_no_bed';
export type Risk = { total: number; who: number; cold: number; wait: number; extra: number; injured: number };
export type Spot = { id: string; lat: number; lng: number; place: string; groups: Group[]; risk: Risk;
  status: SpotStatus; alert: Alert; vanId?: string; offeredAt?: string; reofferCount: number;
  statusLine: string; createdAt: string; lastReportAt: string; version: number; synthetic: boolean };
export type Shelter = { id: string /* NS code */; name: string; lat: number; lng: number; capacity: number;
  type: ShelterType; typeSource: 'name' | 'default'; lastNightOccupied: number; occupancyDate: string;
  held: number; checkedIn: number; coordSource: 'location-service' | 'manual'; version: number };
export type VanStatus = 'idle' | 'offered' | 'toSpot' | 'toShelter' | 'blocked';  // blocked = silent until "I'm available"
export type Van = { id: string; lat: number; lng: number; seats: number; onboard: number; status: VanStatus;
  spotId?: string; version: number };
export type Outcome = 'inside' | 'refused' | 'hospital' | 'not_found';
export type Metrics = { highRiskInsideBy1am: number; highRiskReportedBy1am: number; turnedAway: number;
  avgWaitHighRiskMin: number; wastedTrips: number; stillOutside4am: number; underCountsFixed: number;
  wrongMerges: number; escalations: number };
export interface TravelTimes { minutes(from: [number, number], to: [number, number][]): Promise<number[]> }
```

### 6.3 Core functions (`/core`, owned by A, pure and deterministic, no I/O)
`keywordFill(note) → Partial<Report>` · `addReport(state, report) → {state, spotId, merged: 'same'|'different'|'new'}` · `splitGroup(state, spotId, groupIndex?) → state` · `risk(spot, reports, tempC, now) → Risk` (rescore never changes `version`) · `holdBeds(state, spotId) → ok|no_bed` · `dispatch(state, now, travel) → Offer[]` · `baselineDispatch(...)` · `escalationTick(state, now) → DeskEvent[]` · `crewCount(state, spotId, actual) → { state, released, extraBooked, alerted }` · `async simulate({ gen: GeneratedNight, shelters, strategy: 'nr'|'base', tempByHour, edits?, travel? }) → { timeline, metrics }` (`tempByHour`: that night's archived hourly °C) · `generateNight(seed, config) → GeneratedNight` (`{ night, date, seed, reports, truth, vans, script }`: the reports plus the generator's ground truth, vans and scripted moments)

### 6.4 API (Amplify Data / AppSync; owned by B, documented in `shared/api.md`)
- **Mutations:**
  - `submitReport(input) → { ok, code, statusToken, statusLine }`: **a receipt only, never the spot** (no location, groups or risk: a public caller could otherwise probe coordinates for vulnerable people). The server sends the full Change to `/desk` through the IAM-only `reportChange` mutation, so `onChange` still fires.
  - `splitGroup(spotId)` (operator)
  - `acceptOffer(spotId, vanId, taskToken)`: **conditional DynamoDB transaction** (spot.status = offered AND spot.vanId = vanId). A late caller gets `ALREADY_TAKEN`. Transaction conflicts are retried until DynamoDB decides (tested: 10 simultaneous accepts → exactly 1 wins).
  - `operatorAcceptByPhone(spotId, vanId)`
  - `vanAvailable(vanId)`
  - `recordPickup(spotId, vanId, actualCounts)`: releases or extra-books holds.
  - `recordOutcome(spotId, outcome)`: **conditional write** on the bed count (`held`/`checkedIn` never exceed capacity).
  - `startReplay(date, seed, timeScale?) → ReplayRun` (fixed nights, seed 1–20, timeScale 1/120–1, default 1/60), `stopReplay() → ReplayRun`, `getReplay() → ReplayRun | null` (shared/api.md). **Team desk accounts only: demo accounts get `DEMO_NOT_ALLOWED` on `startReplay` and `stopReplay`**, because a replay resets every shelter's held/checkedIn (demo data only, never production shelter data with real cases). `getReplay` is open to every desk account.
- **Demo (judge) accounts** (Cognito group `demo`): spot actions (`acceptOffer`, `operatorAcceptByPhone`, `recordOutcome`, and `recordPickup` / `splitGroup` when they land) on a non-synthetic spot get `DEMO_SYNTHETIC_ONLY`; `vanAvailable` works only for the running Live replay's vans.
- **Queries:** `listSpots`, `listVans`, `listShelters`, `listEvents` (Amplify generates `listEventByNightAndT`), `getStatus(token) → { statusLine, done, updatedAt } | null` (null for an unknown token; public + desk; nothing else: no location, people, van or shelter), **`simulateNight(date, seed, strategy, edits?) → {timeline, metrics}`**, **`compareNights(date, seeds[]) → metrics table`**
- **Public `simulateNight` cost cap (no WAF):** it accepts only a **fixed set of nights and seeds** (e.g. 3 nights × 20 seeds), all **precomputed and served from the DynamoDB cache**. Interactive edits are size-capped. Repeat clicks cost nothing.
- **Subscriptions:** all writes go through AppSync mutations, and an `onChange` subscription pushes changed spot/van/shelter/event rows live to `/desk` and `/van` (direct Lambda→DynamoDB writes would not trigger subscriptions). Events are readable by the desk and van groups (no personal data in them).

### 6.5 Case lifecycle (Step Functions Standard, owned by B)
```
Offer(van) [waitForTaskToken, timeout 3 min × TIME_SCALE]
  → on timeout: Remind (louder alert + amber) → Wait for token [timeout 2 min (risk ≥ 50) or 7 min × TIME_SCALE]
     → on timeout: Reassign (van → blocked, keep the hold) → Dispatch picks the next van → Offer …
     → if no van can come: Red (operator options) → wait for operator/van
  → Accepted → watch ETA (+15 min check-in, P2) → Picked up (crew count) → To shelter
  → Inside → status line "inside" → Close
  → Refused → blanket → Wait until 02:00 (or +60 min; none after 04:00) × TIME_SCALE → Re-check (2nd refusal = final)
```
- `TIME_SCALE` env var: 1 in real use, 1/60 in Live replay.
- Free tier: 4,000 transitions a month. One Live replay with ~30 spots uses roughly 300–500, so **run full Live replays sparingly** and use `simulateNight` (Lambda, cached) for everything else.

### 6.6 Travel-time adapter (interface in /core by A; Location implementation in /amplify by B)
- **Built: one route on /desk, for display only.** `getRoute(spotId)` → Amazon Location `CalculateRoute` (HERE, Car) draws van → spot → held shelter on the map, with distance and time (attribution "Routing © HERE" on the line, and in the footer). It's capped at 200 real routes a day (atomic counter, like the report cap) on top of a cache keyed on points rounded to ~100 m, with a straight-line sketch past the cap or on an error. Show this route in the video.
- **The dispatcher stays on straight-line distance × 1.4** (`DETOUR_FACTOR`, /core `travel.ts`), in Live mode and in `simulateNight`: free, deterministic and the same in both. A route never changes a plan.
- Not built: `CalculateRouteMatrix` for dispatch (tested inside Delhi, Jama Masjid ↔ Kashmere Gate ↔ Chandni Chowk ↔ Lahori Gate, 2×2, on 16 Dec ✅) and the daily shelter ↔ hotspot precompute.

### 6.7 Other AWS pieces (B)
- **Polly:** Kajal neural, hi-IN. "Naya kaam: Jama Masjid gate 1. Ek mahila, akeli. Bed booked: Kashmere Gate." Audio is cached in S3 by text hash.
- **EventBridge Scheduler:** a daily Tonight-mode refresh (shelter occupancy + forecast).
- **Cognito:** `/desk` and `/van` need sign-in (demo accounts in the README). `/replay`, `/report` and `/s/[token]` are public.
- **Hosting:** Amplify Hosting in **Yash's account**, connected to `main`. **P0, not optional (R8).** Needs R1 approval before connecting.
- **`simulateNight` Lambda:** wraps `/core`, reads shelters from DynamoDB, caches results. Memory 512 MB, timeout 30 s, log retention 1 day.

---

## 7. Roles: A = Vedansh, B = Yash (see §11)

C (Vinayak) left on 19 Dec. His lane is split between A and B. The frontend spec is `docs/handover-frontend-vinayak.md` (§2 for `/desk` and `/van`).

**Yash** owns the GitHub repo and the **production AWS account**: he makes the first commit (§8), **merges every PR**, and runs every production deploy (R5). As role B he develops in his `yashdev` sandbox under R1/R2.

### A. Engine and story
- **Owns** `/core` + tests + the simulator + metrics + the `data/` pipeline.
- **Screens (from 19 Dec):** `/app/replay` (public, one click, plays back the `simulateNight` Lambda result; the "How this runs on AWS" panel; UX from the prototype), `/app/report` and `/app/s/[token]`.
- **Deliverables:** port the prototype's rules (§4) into `/core`: keyword fill, spot/group merging with crew-count correction, risk, bed holds, dispatcher + baseline, escalation clock, refusal re-checks, seeded generator (with the scripted moments), `simulate()` + metrics over many seeds, the tests (§9), and the final README/writeup/article text.
- **Also:** final call on scope (§10), and reviewing PRs (Yash merges).

### B. Cloud and backend
- **Owns** `/amplify`: data schema, functions wrapping `/core`, conditional-write mutations (`acceptOffer` single winner, bed counts), the Step Functions lifecycle with the **escalation ladder** (§4.4, §6.5) + `TIME_SCALE`, van blocking / "I'm available" / operator phone-accept, **the `simulateNight` + `compareNights` Lambdas**, **Amplify Hosting (R8)**, the `docs/aws-proof/` screenshots, Location adapter + cache, Polly + S3 cache, EventBridge Tonight refresh, Cognito demo accounts, tags and retention.
- **Also:** **R1/R2 cost guard for the team**, a fresh-clone "judge test" at each checkpoint, and the console screenshots and clips showing AWS for the video.
- **Screens (from 19 Dec):** the app shell (layout, nav, Amplify config, the shared Leaflet + OSM map, footer credits), `/app/login`, `/app/desk` (Live, amber/red alerts, "These are different people" button, estimated-beds labels) and `/app/van` (mobile, Polly audio, crew count).
- Yash holds this role: develops in the `yashdev` sandbox; production is the same account, as a separate stack.
- **Lockfile:** regenerate with npm 10.9.2; if package.json has overrides, keep them, or npm ci (and Amplify Hosting) fails. Integration tests (INTEGRATION=1) run ONLY against the yashdev sandbox outputs, never production.

### Shared (C's lane until 19 Dec)
- **Both:** the **demo video** (edit + voiceover), screenshots, the architecture diagram and the visual parts of the Builder Center article. Design and accessibility: each person in their own screens.

---

## 8. How we work

- **Git:** the repo is owned by Yash (public at submission). Teammates are collaborators. Branches: `a/*`, `b/*`. Short PRs into `main`, merged at least every few hours. `main` always builds. R4 holds on every commit.
- **First commit (Yash):** this `CLAUDE.md` + `.claude/settings.json` + `.githooks/commit-msg` (R4) + `shared/types.ts` (§6.2) + an empty folder skeleton + `.gitignore` (`amplify_outputs.json`, `.amplify/`, `node_modules/`, `.env*`).
- **Every person, right after cloning:** `git config core.hooksPath .githooks`, then set your own `git config user.name` / `user.email`.
- **Merge-conflict owners:** `CLAUDE.md` → Yash only · `shared/` → PR approved by the other person (R7) · root setup files → B (anyone needing a dependency asks for a tiny PR) · **on a lockfile conflict, take `main`'s version and re-run `npm install`; never hand-merge it.**
- **Stay in sync:** `git pull --rebase origin main` every few hours and before every PR. Keep PRs small (under ~300 lines). Yash merges with **"Create a merge commit"**, never Squash (R4).
- **No secrets in the repo.** Nothing needs an API key (no Bedrock, and Open-Meteo is keyless).
- **Every AI assistant** reads this file first, stays in its owner's folders, asks before touching `shared/`, and follows R1–R9.
- **Problem log:** everyone adds timestamped lines **in IST, in time order,** to `docs/NOTES.md` ("14:20 Location matrix throttled → added cache"). It becomes the video script and the article's "what broke" section.
- **Sleep in shifts.** Never both exhausted at the same time on Saturday night.

---

## 9. Tests (must pass before any merge to main)
- **Merging (A):**
  - same category + count + elderly, within 150 m of the spot, **within 75 m of that group's own reports**, matching injured / intoxicated / noBlanket flags, and that **group's own latest report within 30 min** → counted once
  - a different person → adds up
  - outside 150 m or 30 min of the spot → new spot
  - woman at 23:00 + woman at 00:40 with men reported in between → **2 women**, not one
  - invalid timestamp or coordinates (incl. NaN) → clear error, never merged
  - the worked example in §16 reproduces exactly
  - **wrong merges are pinned at exactly 3 of 780 groups (8 missed)** over the 20 reference nights in `core/test/generate.test.ts` (the generator knows the true people). Any change, up or down, fails the test and has to be explained.
- **Crew count (A):** fewer people found → the extra holds are released; more people → extra beds are booked or the operator is alerted. Holds never go negative or over capacity.
- **Dispatcher (A):**
  - never an incompatible shelter (woman → women/family; child → family/women; family → family; man → men)
  - never over 6 seats
  - beds are held before any van moves
  - a case with no fitting bed raises `red_no_bed` and no van is sent
  - highest risk is offered first
- **Escalation (A in the simulator, B in Step Functions):**
  - amber at 3 min
  - reassignment at 5 min (risk ≥ 50) / 10 min, **keeping the queue place and the held bed**
  - the silent van is blocked until "I'm available"
  - red when no van can come
- **Concurrency (B):** two simultaneous `acceptOffer` calls → exactly one wins and the other gets `ALREADY_TAKEN`. Two check-ins competing for the last bed → exactly one succeeds.
- **Refusals:** re-check at 02:00 (or +60 min); no re-check after the 04:00 shift end (a refusal after 03:00 is final); a second refusal is final. The live lifecycle and `simulate()` use the same rule.
- **Risk (A):** every §4 weight; NaN or missing temperature/time → error; rescore never changes `version`.
- **Keyword fill:** a table of Hinglish phrases → the expected fields (incl. 'chota bachcha' → NOT injured, 'aurat aur bachcha' → family).
- **Simulator:**
  - same seed → identical metrics
  - report Night Round vs baseline **over 20 seeds** (mean and range)
  - if Night Round isn't better on a metric, **tell the team and report it honestly**

---

## 10. Plan and cut list

### Checkpoints (both, 10 minutes each)
| When (IST) | What must be true |
|---|---|
| **Thu 2 PM** | Everyone checked in + team formed on the site · repo created with the first commit (§8) · `shared/types.ts` agreed · B's sandbox deploys · C has shelter data underway |
| **Thu 11 PM** | **Thin slice:** `/core` merging + risk + holds + dispatcher pass their tests, and `/replay` (hosted on Amplify) plays a night returned by the `simulateNight` Lambda. Also on AWS: one report → spot → offer → accept → inside, visible on `/desk`. |
| **Fri 11 PM** | **All P0 done and connected.** **SCOPE RULE:** if the core isn't done, drop re-planning/batching and ship the single-pass dispatcher. |
| **Sat 2 PM** | P1 done + Tonight mode |
| **Sat 9 PM** | **FEATURE FREEZE.** B runs a fresh-clone judge test **and the R8 AWS check** (every claimed service shown running on production), then bug fixes only. |
| **Sun 12 PM** | Video recorded, README + writeup drafted |
| **Sun 6 PM** | **SUBMITTED.** Check the YouTube link signed out, check the repo is public, then do the teardown plan (R2). |

### Priorities
| Pri | Item | Owner |
|---|---|---|
| **P0** | Shelter data (real, sourced) + generator with scripted moments + keyword fill + merging + crew count + risk + bed holds + dispatcher + baseline + escalation clock + simulator + tests | A |
| **P0** | `/replay` (public, one click, **calls the `simulateNight` Lambda**, "what just happened", compare tab, "How this runs on AWS" panel) | A (+B) |
| **P0** | **Amplify Hosting live on Yash's account** + data schema + **`simulateNight`/`compareNights` Lambdas** + `acceptOffer` single-winner + bed conditional writes + Step Functions lifecycle with the escalation ladder + `TIME_SCALE` | B |
| **P0** | `/desk` Live mode (map, queue with risk breakdown, amber/red, vans, estimated-bed bars, event log) | B |
| **P1** | Metrics over 20 seeds + the comparison table for the video/README | A |
| **P1** | `/van/[id]` + crew count + refusal → re-check + "I'm available" + operator phone-accept | B |
| **P1** | One Amazon Location route drawn on /desk for display (`getRoute`, HERE, 200 a day + cache); the dispatcher stays on straight-line distance × 1.4 | B |
| **P1** | `docs/aws-proof/` screenshots of every service running on production + the "Where AWS fits" README section + the architecture diagram | B |
| **P2** | Polly Hindi voice for new jobs (cached) | B |
| **P2** | `/s/[token]` status line + `/report` with keyword fill | A (+B) |
| **P2** | Tonight mode (daily real occupancy + forecast) + EventBridge tested | B + A |
| **P2** | After-accept watchdogs (ETA + 15 min, not inside after 30 min) | B |
| **P3** | Batching / local search in the dispatcher (only if P0–P1 are done) · polish · accessibility | A · both |

No new features beyond this list. Depth and polish beat breadth.

---

## 11. Team roster
| Role | Name | GitHub | Grad year (eligible for the Amazon interview if 2027/2028) | Checked in? | AWS account used for dev |
|---|---|---|---|---|---|
| A | Vedansh Vaidya | VV5456 | ? (confirm) | ? (confirm) | none needed |
| B | Yash Patil | Yashpatil25 | 2027 | ✅ | Yash's account (sandbox `yashdev` + production) |
| C | Vinayak | n/a | n/a | n/a | left the team on 19 Dec; his lane is split between A and B (§7) |

Fixed: **Yash Patil** (GitHub `Yashpatil25`, grad 2027) owns the repo and the production AWS account `894574092396`, whatever role he takes.

---

## 12. Demo video (≤ 2:55; both make it and review it)
1. **0:00–0:15:** "In 56 days last winter, an NGO counted 474 homeless deaths in Delhi; the NHRC took it up." Then: 11:40 PM, 3°C, the night desk, 15 rescue teams for the whole city.
2. **0:15–1:45:** The replayed night at 60×:
   - A repeat report is counted once, and a different person at the same spot adds up.
   - **A bed of the right type is held before any van moves.** A woman on her own goes to a women's/family shelter.
   - A new job arrives with a Hindi voice instruction.
   - **Van B goes silent → amber at 3 min → reassigned at 5 min, keeping the bed.**
   - The crew finds 2, not 3 → 1 bed is released.
   - Someone refuses → blanket + a 2 AM re-check.
   - The reporter's status line says **"She's inside."**
3. **1:45–2:15:** **The number:** nearest van vs Night Round over 20 nights: **high-risk people inside by 1 AM** and **people turned away at shelters**. Then show `/replay` is one click, no login.
4. **2:15–2:45 (R8: at least 30 s of AWS on screen):** the architecture diagram, then the console: the Amplify app, **a Step Functions execution graph showing the escalation**, DynamoDB items changing, a `simulateNight` Lambda log, a Location route, a Polly clip. Then the dignity rules.
5. **2:45–2:55:** Who it's for (DUSIB night desk, NGO rescue teams), what's real (shelters, temperatures) and what's synthetic (reports). Live link.

## 13. README / writeup / Builder Center article (A writes, B reviews)
The problem with sources → the person and the moment → the architecture diagram → **design decisions and trade-offs** (why no AI decides, why Step Functions + task tokens, why conditional writes, why straight-line fallback + cache) → the dispatcher algorithm + risk formula → results table (real output) → dignity rules → limits and honesty (synthetic reports, beds are estimates from DUSIB's last nightly report, travel-time approximations, shelter types and coordinates inferred by us, the 474 is an NGO count, the baseline's 30-min assumption, not a medical tool) → credit to the prototype → how to run it (sandbox + demo accounts) → **AI tools used** → team.

---

## 14. Kickoff prompts (paste into your own Claude Code after cloning; replace <NAME>)

**Repo owner, one time only (Yash, before anyone clones):**
```
Read CLAUDE.md fully and follow R1–R9. Make the FIRST COMMIT per §8: CLAUDE.md, .claude/settings.json (R4), .githooks/commit-msg (exact script in R4, LF line endings), shared/types.ts (§6.2), shared/api.md (from §6.4), empty folders /core /amplify /app /data /docs with .gitkeep, docs/NOTES.md, and .gitignore. Run `git config core.hooksPath .githooks`. Before committing, test the hook: a message containing "Co-authored-by: test" must be REJECTED. Then commit and push, and show `git log --format='%an <%ae>%n%b' -3`. Do NOT add any AI co-author or "Generated with" line. Don't create AWS resources.
```

**Role A (Engine and story):**
```
Read CLAUDE.md fully (v2). I am <NAME>, role A (Engine and story). Follow R1–R9, and especially R4: no AI co-author lines or "Generated with" text in any commit or PR. First run `git config core.hooksPath .githooks` and check my git user.name/email. Work only in /core, /data, /docs and /app/replay, /app/report, /app/s/[token] on branches a/*. Port the rules in §4 (the prototype linked there is the reference) into pure TypeScript with no AWS SDK inside (B runs it in Lambda for production, per R8), with the tests from §9 alongside each piece, in this order: types from shared/types.ts → keyword fill → spot/group merging + crew-count correction → risk → bed holds with FITS → dispatcher (risk-first, holds before offers) + baseline → escalation clock + refusal re-checks → seeded generator with the scripted moments (§5) → simulate() + metrics over 20 seeds. Straight-line travel times only. Export fixtures to /core/fixtures for the screens. Then build /app/replay (public, no login, one click "Replay a real night" that calls the simulateNight Lambda via AppSync and plays back the result; the "How this runs on AWS" panel per R8; the prototype linked in §4 is the UX reference), then /app/report and /app/s/[token], inside the shared shell (app/layout.tsx, app/components/). Free beds are always labelled "estimated from DUSIB's last nightly report". Respect the SCOPE RULE in §4.3. Show me the plan for each step before writing code. Propose any shared/ change as a PR for the other person to approve.
```

**Role B (Cloud and backend):**
```
Read CLAUDE.md fully (v2). I am <NAME>, role B (Cloud and backend). Follow R1–R9, and especially R1 (list resources + costs and WAIT for my OK before every deploy) and R4 (no AI co-author or "Generated with" text in commits or PRs). First run `git config core.hooksPath .githooks` and check my git user.name/email. Use ONLY my own AWS account in ap-southeast-2 (for this team, B is Yash, so that is his account: sandbox `yashdev`, production separate). Work only in /amplify, the app shell (app/layout.tsx, app/components/), /app/login, /app/desk and /app/van on branches b/*. Build in order: Amplify Gen 2 scaffold with tags + 1-day log retention → data schema matching shared/types.ts → mutations from §6.4 with conditional writes (acceptOffer has exactly one winner, ALREADY_TAKEN for the loser; bed counts never exceed capacity) + concurrency tests → Step Functions lifecycle with the escalation ladder (§4 item 4, §6.5) and TIME_SCALE → van blocking / "I'm available" / operator phone-accept → Lambdas wrapping /core, including simulateNight/compareNights with a DynamoDB result cache → Amplify Hosting on Yash's account (Yash deploys) → the app shell (layout, nav, Amplify config, the shared Leaflet + OSM map, footer credits) → /app/login (sign-in only, no sign-up), /app/desk and /app/van, with docs/handover-frontend-vinayak.md §2 as the spec. R8 is a hard rule: every user path must run on AWS, and you keep docs/aws-proof/ screenshots of each service running on production. Straight-line travel times until P1, then Location with a cache. Test EventBridge on my account and report. Run the R2 credit check at the start and end of every session. Propose any shared/ change as a PR.
```

**Role C:** retired on 19 Dec (the team is two people). Its screens moved to A and B (§7).

---

## 15. Sources (checked 17 Dec)
- Event: wemakedevs.org/aws/winter, /aws/rules; blogs: first-commit-hackathon-recap-and-whats-next, environmental-hacks-recap-what-india-built-for-the-planet, announcing-winter-hacks
- Winners' write-ups on builder.aws.com: Beacon Night Shift (Prashant Thakur), Suraksha (StarBugs), The Vayu Project, WristHeat
- **474 deaths (NGO count):** CHD / NFHHR annexure + letter to the NHRC (11 Jan 2025, via IDR Online); The Tribune (12 Jan 2025); **NHRC press release, 30 Jan 2025** (nhrc.nic.in), suo motu cognisance and notices to the Chief Secretary and Police Commissioner.
- **204 bodies:** The Patriot (12 Jan 2026).
- **197 shelters / 7,092 beds / ~400 tents (+4,000) / 15 rescue teams 10 PM–4 AM:** DUSIB Winter Action Plan 2026-27 via PTI (ThePrint, Deccan Chronicle, Daily Pioneer, 16 Nov 2026).
- **Shelter types (153 men / 17 women / 19 families and children / 8 special):** The Tribune (2025).
- **154,369 counted / ~300,000 estimated homeless:** Shahri Adhikar Manch: Begharon Ke Saath headcount, 27–31 Aug 2024 (HLRN press note; Down To Earth).
- Rescue system: helpline 14461, WhatsApp, Rain Basera app (delhishelterboard.in; Winter Action Plan reports).
- Data: delhishelterboard.in/occupancy-report/ · Open-Meteo (archive + forecast)

---

## 16. Changelog
- **v2.3.4 (19 Dec):** refusal re-check: a first blanket refusal is re-checked at 02:00, or 60 min later when refused after 02:00, never after the 04:00 shift end (the same RECHECK_MIN / END_MIN rule /core's simulator uses); a second refusal is final; `getStatus` is `done` only once no re-check is due (§4.5, §6.5, §9). One Amazon Location route is drawn on /desk for display (`getRoute`, HERE, 200 a day + cache, "Routing © HERE" on the line and in the footer); the dispatcher stays on straight-line distance × 1.4 (§6.6, P1).
- **v2.3.3 (19 Dec):** two-person team: C (Vinayak) left, and his lane moved to A (`/app/replay`, `/app/report`, `/app/s/[token]`) and B (the shell, `/app/login`, `/app/desk`, `/app/van`); the frontend spec is `docs/handover-frontend-vinayak.md` (§7, §6.1); R7: the other person's approval is enough for every PR, `shared/` included (also §6.1, §8), and when the other person is away (declared, or unreachable > 2 h) the author may merge after the review chat passes the PR, with a comment, never in the last hour before code freeze (this replaces the older absence and declared-absence rules); R4, R5, R9, §8, §10–§14 updated for two people; the video is shared; §14 kickoff prompts give A and B their /app lanes.
- **v2.3.2 (18 Dec):** merge rule tightened to 75 m + matching flags (§4.1, §9), wrong-merge target = the measured 3 in 780 groups (#23); `generateNight` returns `GeneratedNight` and `simulate()` is async and takes one (§6.3); Open-Meteo (CC BY 4.0) and OpenStreetMap (ODbL) credits (R9); wrong merges pinned at exactly 3 of 780 (8 missed) in core/test/generate.test.ts (§9); `crewCount` → `{ state, released, extraBooked, alerted }` and `splitGroup(state, spotId, groupIndex?)` (§6.3); `submitReport` returns a receipt only, the full Change goes through the IAM-only `reportChange`; `startReplay` / `stopReplay` / `getReplay` per shared/api.md, team desk accounts only (demo → `DEMO_NOT_ALLOWED`) (§6.4); demo accounts get `DEMO_SYNTHETIC_ONLY` on spot actions on non-synthetic spots (§6.4); `getStatus` returns `{ statusLine, done, updatedAt } | null` (§6.4); R7 declared absence: a teammate who says they're out is absent from that message (no 2-hour wait), the available non-author's approval is enough (`shared/` included), each such merge says so in a PR comment, and the absent teammate reviews those PRs when back; §8's merge-conflict owners line now says the same.
- **v2.3.1 (17 Dec, 17:00):** `acceptOffer` checks status + vanId (matches the code); `risk(spot, reports, tempC, now)`; a single non-author approval is enough when only one teammate is available (R7); lockfile + integration-test note (§7 B).
- **v2.3 (17 Dec, 16:45):** roles and roster filled in (A = Vedansh, B = Yash, C = Vinayak); the absence rule (R7); keyword list v2 + precedence (§4.10); group-level 30-min merge window + rejecting invalid reports (§4.1); risk is derived data (no version bump, no NaN) (§4.2); `Event` → `DeskEvent`, the `night` field, `listEvents` (§6.2–6.4); `acceptOffer` as a DynamoDB transaction with retry; writes through AppSync + an `onChange` subscription; replay is Lambda-only (§6.5); public `simulateNight` limited to precomputed seeds (no WAF); root files owned by B + the lockfile overrides; this team's AWS setup (R5); Vinayak away until Fri morning (§7).
- **v2.2 (17 Dec, 12:50):** added **R9: official rules compliance** (from the rules page dated 16 Dec): verification timing for the fast track, naming every member, credits & licences, the submission checklist, a named submitter.
- **v2.1 (17 Dec, 12:45):** added **R8: AWS is mandatory and visible.** `/replay` now calls the `simulateNight` Lambda (no browser-only demo path), Amplify Hosting is P0, there's a "How this runs on AWS" panel, `docs/aws-proof/`, and at least 30 s of AWS in the video.

### v1 → v2 (17 Dec, from the teammate's review; all checked)
- **Adopted:**
  - The 474 is labelled an NGO count taken up by the NHRC.
  - The bed gap (7,092 + tents) replaces the van stat.
  - The originality line now names Blanket Run.
  - Count-aware merging ("when in doubt, don't merge", 0 wrong merges, crew confirms).
  - The dispatcher scope is cut to risk-first greedy with the Fri 11 PM scope rule.
  - The full escalation ladder (bed stays with the person, one acceptance wins, a silent van is blocked, phone accept).
  - A one-status-line reporter.
  - A one-click public `/replay` for judges.
  - Beds are labelled as estimates.
  - Synthetic reports are clustered by CHD death areas.
  - Risk weights from the prototype.
- **Corrected from the review:**
  - "15 vans is from an earlier winter": wrong. **Winter Action Plan 2026-27 (16 Nov 2026) says 15 rescue teams**, so that open item is closed.
  - "7,092 beds (2024)": the same figure is in the **2026-27** plan, which also adds ~400 tents (+~4,000 beds). Say both.
  - "DUSIB publishes each shelter's type and location": **not on the pages we checked** (no address, empty map, type only in the name). We infer the type and geocode the location ourselves.
  - "~300,000 homeless" is an **extrapolation** from 154,369 counted. Say "estimated".
  - "All tested on our Free plan": true for Amplify (Cognito, AppSync, DynamoDB, Lambda), Step Functions, Location and Polly on 16 Dec. **EventBridge is still to be tested.**
  - "Test Amazon Location inside Delhi on day 1": **already done on 16 Dec** (a 2×2 matrix between Jama Masjid, Kashmere Gate, Chandni Chowk and Lahori Gate).
- **Merging worked example (must reproduce in tests):**
  - 11:30 woman alone, Jama Masjid Gate 1 → new spot: 1 woman
  - 11:38 woman alone, 60 m away → same → still 1 woman (2 reports)
  - 11:41 elderly man, 90 m away → different → 1 woman + 1 elderly man
  - 11:50 family of 3, same gate → up to 5 people; beds held in a women's, a men's and a family shelter
  - 12:05 the van finds the woman, the man and a family of 2 → 4 picked up, 1 family bed released
