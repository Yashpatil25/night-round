# Problem log

Timestamped lines, newest at the bottom (IST). Format: `HH:MM what happened → what we did`. This becomes the video script and the article's "what broke" section.

## Thu 17 Dec
- 14:20 Repo created; first commit (CLAUDE.md, R4 hook and settings, shared types and API contract, folder skeleton).
- 15:19 A: /core set up (TypeScript + vitest) and keywordFill done with a 41-case test table. Rule not in CLAUDE.md: when a note matches several categories, family > child > woman (reporter still confirms).
- 15:34 A: merging done (addReport + splitGroup, 150 m / 30 min counted from the spot's latest report, §16 example reproduces). Crew count moved to the bed-holds step (needs shelters).
- 15:45 A: PR #1 review → "chot" matched "chota/choti" (small) and flagged injured (+20 risk, call 112) → "chot" now matches as a whole word only. Added chhote/chhoti/bachchi → child, akeli ladki → woman. Woman + child in one note → family.
- 15:47 A: "choti ladki" (small girl) → child, also when followed by "akeli" (a girl on her own, not woman + child = family). Only the whole word "chot" means injured.
- 16:12 A: spot ids `spot-N` restarted every night → would collide in B's Spot table across nights/replays (#3) → NightState now carries a `night` key (same as Event.night) and ids are `<night>:spot-<n>`.
- 16:14 A: risk score done (who / cold / wait / extra / injured, high risk ≥ 50, call-112 flag, rescore). Cold part rounded to whole points. A woman alone at 3°C scores 46, then 51 after 30 min; the §16 spot at 3°C scores 67.
- 16:27 A: PR #5 review → bad times/coords (NaN) slipped past the "> 30 min" / "> 150 m" checks and merged → checks are now "skip unless within" and addReport rejects invalid reports with a clear error. A report now joins an existing group only if that group's own latest report is within 30 min (woman 23:00 … woman 00:40 = 2 women).
- 16:41 A: PR #6 review → NaN temperature/time gave total NaN, so isHighRisk was false and the highest-risk person would sink to the bottom of the queue silently → risk/rescore now throw a clear error. A+B decision: rescore never bumps `version` (risk is derived data; acceptOffer's version check stays strict). TODO step 5: the dispatcher calls rescore itself, so a new spot never sits at 0.
- 16:49 A: bed holds + crew count done. A bed of the right type is held before any van moves (nearest fitting shelter with room for the whole group; special never used; family never split). No fitting bed → red_no_bed. §16 reproduces: 5 beds held in women's/men's/family shelters, crew finds 1/1/2 → 1 family bed released.
- 17:23 A: PR #8 review → holdBeds changed holds/alert without bumping the spot's version, so B's recordOutcome (version = optimistic lock) could overwrite new holds with a stale copy and leak beds for the rest of the night → holdBeds now bumps the spot's version whenever it changes the spot.
- 18:02 A: dispatcher (single pass, risk-first): re-scores, holds beds before any offer, red_no_bed → no van, nearest idle van with enough seats, overflow flagged past 6; plus the 'nearest van' baseline and straight-line travel (×1.4 detour, 20 km/h). dispatch takes tempC as a 4th argument. 200 tests green.
