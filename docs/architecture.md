# Architecture (production)

What runs in production: Amplify app `main` in ap-southeast-2, built from `main` (53f8359, after #47 and #49). It's drawn from the CDK synth of `amplify/backend.ts`. Only resources that exist are shown.

```mermaid
flowchart LR
  subgraph Browser
    pub["Public pages<br/>/replay · /report · /s/[token]"]
    desk["/desk<br/>(desk group)"]
    crew["/van<br/>(van group)"]
  end

  osm["OpenStreetMap tiles<br/>(Leaflet, loaded by the browser)"]
  host["Amplify Hosting<br/>Next.js app, branch main"]
  cog["Cognito user pool<br/>groups: desk · van · demo<br/>no self sign-up"]
  api["AppSync GraphQL API<br/>auth: Cognito groups · API key · IAM<br/>onChange subscription"]

  subgraph Lambdas
    mut["mutations"]
    rep["replay"]
    sim["simulate"]
    voice["voice"]
    disp["dispatch"]
    start["case-start"]
    life["lifecycle"]
  end

  subgraph DynamoDB
    spot[("Spot")]
    report[("Report")]
    van[("Van")]
    shelter[("Shelter")]
    event[("Event")]
    cache[("SimCache<br/>replay results · live run · counters")]
  end

  subgraph StepFunctions["Step Functions"]
    sfn["CaseLifecycle<br/>(Standard): offer → amber → reassign → outcome → re-check"]
    waiter["AmplifyTableWaiter<br/>(Amplify's own, deploy time)"]
  end

  polly["Amazon Polly<br/>Kajal, hi-IN"]
  s3[("S3 VoiceCache<br/>audio by text hash")]
  loc["Amazon Location<br/>route calculator (HERE, Car)"]
  meteo["Open-Meteo<br/>forecast API (tonight)"]
  archive["data/weather/replay-nights.json<br/>Open-Meteo archive, bundled"]

  pub & desk & crew --> host
  pub & desk & crew -.-> osm
  desk & crew -- sign in --> cog
  pub -- API key --> api
  desk & crew -- Cognito token --> api

  api -- model reads --> spot & report & van & shelter & event
  api --> mut & rep & sim & voice

  mut --> spot & report & van & shelter & event
  mut -- report and route caps --> cache
  mut -- getRoute --> loc
  mut -- IAM: reportChange --> api

  spot -- stream: new spot --> start
  start -- StartExecution --> sfn
  sfn --> life
  life -- IAM: caseStep --> api

  spot & van & report -- streams --> disp
  disp -- temperature now --> meteo
  disp -- IAM: dispatchSpot --> api

  rep -- run, night counter --> cache
  rep -- synthetic reports, van and shelter reset --> spot & van & shelter
  rep -- stop the run's cases --> sfn
  rep -- IAM: freeVan, reportChange --> api

  sim --> cache
  sim -- reads --> shelter
  voice --> polly
  voice --> s3
  crew -. presigned audio URL .-> s3
  archive -. replay nights .-> sim & disp
```

| Piece | What it is |
|---|---|
| Amplify Hosting | The Next.js app, built from `main` on every merge |
| Cognito | One user pool; groups `desk`, `van`, `demo` (demo = judge accounts); admin-created users only |
| AppSync | One GraphQL API. Desk and crew pages use Cognito groups; public pages use the API key (`submitReport`, `getStatus`, `simulateNight`, `compareNights`, Shelter reads). `caseStep`, `dispatchSpot`, `freeVan`, `reportChange` and `deskNotice` accept only the Lambdas' own IAM roles |
| Lambdas (7) | `mutations` (case writes, reports, routes), `replay` (Live replay feeder and stand-in crews), `simulate` (`simulateNight` / `compareNights` around /core), `voice` (Hindi offer line), `dispatch` (/core `dispatch()` on stream events), `case-start` (one lifecycle per new spot), `lifecycle` (the state machine's steps) |
| Step Functions | `CaseLifecycle`, one Standard execution per case. `AmplifyTableWaiter` is Amplify's own deploy-time machine for the model tables |
| DynamoDB | Spot, Report, Van, Shelter, Event (AppSync models, on-demand) and SimCache (replay cache, the live run, daily caps). Streams on Spot, Van and Report |
| Polly + S3 | The crew's Hindi offer line, cached in S3 by text hash and played through a presigned URL |
| Amazon Location | One HERE route calculator. `/desk` draws one route per click, for display only; the dispatcher stays on straight-line distance × 1.4 |
| Open-Meteo | The live dispatcher reads tonight's temperature from the forecast API. Replay nights use archived hourly temperatures, bundled in the repo |
| OpenStreetMap | Map tiles, loaded by the browser from OSM's tile server |

Not drawn: CDK and Amplify helper Lambdas (custom resources, bucket deployment, table manager), the deploy-time precompute of the 3 fixed nights (custom resources that call `simulate`), and the codegen asset buckets. EventBridge is not used.
