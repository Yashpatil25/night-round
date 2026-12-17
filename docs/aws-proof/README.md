# AWS proof (R8)

Console screenshots showing each AWS service **running on production** (Yash's account, region ap-southeast-2, Amplify app `d83elra2iwnpt`, branch `main`). Never screenshot the `yashdev` sandbox for this folder: check that the resource name contains `d83elra2iwnpt`, not `yashdev`.

Before saving, blur: the AppSync API key, Cognito user emails/phone numbers, and any token. The account ID may stay.

File names: `NN-service-what.png` (e.g. `01-amplify-app-deployed.png`). Tick a row only when the screenshot is in this folder. A service we can't show here gets removed from every claim (R8).

## Live now

| # | Service | Console page | What must be visible | Done |
|---|---|---|---|---|
| 01 | Amplify Hosting | Amplify → app `night-round` → branch `main` | "Deployed" status, the production URL, the last commit | ☐ |
| 02 | Amplify Hosting | Same app → build history / a build's log | Build + deploy succeeded; the log line `npx ampx pipeline-deploy` (backend deployed by the same pipeline) | ☐ |
| 03 | Amplify Hosting | The live site in a browser | `https://main.d83elra2iwnpt.amplifyapp.com` with the address bar visible | ☐ |
| 04 | CloudFormation | Stacks → `amplify-d83elra2iwnpt-main-branch-…` | Status `*_COMPLETE`, Tags tab with `project=winter-hacks` | ☐ |
| 05 | AppSync | APIs → the production API → Schema | `acceptOffer`, `recordOutcome`, `onChange` (and `simulateNight` once #14 is merged) | ☐ |
| 06 | DynamoDB | Tables (filter `d83elra2iwnpt`) | Spot, Van, Shelter, Event, Report tables; capacity mode **On-demand** | ☐ |
| 07 | Lambda | Functions → `…mutationslambda…` → Configuration | Runtime, memory, no VPC; Monitor tab with an invocation | ☐ |
| 08 | CloudWatch Logs | Log groups (filter `d83elra2iwnpt`) | Every group at **1 day** retention (R1 cost guard) | ☐ |

## After the next merges

| # | Service | When | Console page | What must be visible | Done |
|---|---|---|---|---|---|
| 09 | Lambda | #14 merged | `…simulatelambda…` → Monitor → View CloudWatch logs | One `simulateNight` invocation (the judge's "Replay a real night" click) | ☐ |
| 10 | DynamoDB | #14 merged + shelters seeded + /core engine swapped in (not the stub) | SimCache → Explore items | 120 precomputed results (`sim#…` keys); item count | ☐ |
| 11 | DynamoDB | Shelters seeded | Shelter → Explore items | Real DUSIB NS codes, capacities, `occupancyDate` | ☐ |
| 12 | AppSync | #14 merged + /core engine swapped in (not the stub) | Queries editor (API key auth) | `simulateNight` returning `cached: true` with metrics | ☐ |
| 13 | DynamoDB | First Live run | Spot → an item, before and after a van accepts | `status` offered → assigned, `version` +1 (the conditional write) | ☐ |
| 14 | Cognito | Demo accounts created | User pools → the pool → Groups | `desk` and `van` groups with the demo users (emails blurred) | ☐ |

## Not built yet

| # | Service | Console page | What must be visible | Done |
|---|---|---|---|---|
| 15 | Step Functions | State machines → the case lifecycle → an execution → Graph view | **Offer → Remind (amber) → Reassign** path highlighted (the video's escalation shot) | ☐ |
| 16 | Step Functions | The same execution → Events | Timestamps of the reminder and the reassignment (`TIME_SCALE`) | ☐ |
| 17 | Amazon Location | Route calculators / the app's route on the map | One real Delhi route (Jama Masjid → shelter) | ☐ |
| 18 | Polly + S3 | S3 → the audio bucket | Cached `.mp3` objects named by text hash | ☐ |
| 19 | EventBridge Scheduler | Schedules → the Tonight refresh | Schedule expression + last run; the Lambda log of that run | ☐ |
