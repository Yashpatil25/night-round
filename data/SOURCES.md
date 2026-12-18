# Data sources

Every number Night Round shows about shelters comes from here. Free beds are always **"estimated from DUSIB's last nightly report"**, never live (CLAUDE.md §4.7).

## Shelters: `data/shelters.json`

**Source:** Delhi Urban Shelter Improvement Board (DUSIB), *Occupancy report of shelter homes*: https://delhishelterboard.in/occupancy-report/
- Fetched once on **17 Dec 2026, 17:41 IST**. The page said "Last Updated on Thu, 17 Dec, 2026 at 05:40:59 pm".
- It lists all 384 shelters with NS code, name, capacity, and Day/Night head-counts for the 7 nights 10–16 Dec 2026. We use the **Night** count of **16 Dec 2026** as `lastNightOccupied`.
- The saved page is **not** in the repo: it also lists caretakers' names and phone numbers. Nothing about any person is stored here.

**Selection (15 shelters):** the Central/Old Delhi district (CLAUDE.md §4 scope, §5 candidates), plus the nearest real women-only shelters.
- Left out: NS058 811/1 Kashmere Gate (no counts on the page at all), NS191 Kabir Basti (Women) (no night count on any of the 7 nights; see the rule below), NS104 Gurudwara Bangla Sahib and NS236/NS251 Sarai Kale Khan (outside the district; the prototype used them).

**Rules used** (in `data/scripts/build-shelters.mts`):
- **Type is inferred from the name**, because DUSIB publishes no type field. Name plus DUSIB's red remark, checked in this order:
  1. drug / addict / rehab / handicap / children → `special` (never auto-assigned)
  2. "Family" → `family`
  3. "Women" / "Female" / "Mahila" → `women`
  4. "Male" → `men`
  5. otherwise → `men` with `typeSource: "default"` (the name doesn't say)
- **Last night:** the 16 Dec Night count. If it is "NA", the most recent night with a number is used, with that night's date. If all 7 nights are "NA", the shelter is **left out**: the shared `Shelter` type can't say "no data", and any date we put on it would claim a DUSIB report that doesn't exist (NS191). It comes back by itself on a rebuild once DUSIB reports a count for it.
- **Overcrowding is kept as reported**: NS054 Delhi Gate had 66 people in 50 beds on 16 Dec, so it has 0 estimated free beds.
- `held`, `checkedIn` and `version` start at 0.

**Coordinates:** DUSIB publishes no addresses (the map on its detail pages is empty), so each shelter gets the coordinates of **the landmark it is named after**, from **OpenStreetMap** (Nominatim search, 17 Dec 2026; landmark list with OSM ids in `data/scripts/coordinates.json`).
- **Precision is landmark-level** (roughly 100 m–1 km). Shelters named after the same place share one point (e.g. Jama Masjid I–IV).
- Stored as `coordSource: "manual"`; the shared type only allows `manual` or `location-service`, and these were looked up by hand, not by Amazon Location.
- Map data © OpenStreetMap contributors, available under the Open Database Licence (ODbL). **This credit must also appear in the README's Credits & licences (R9).**

| NS | Name (as DUSIB lists it) | Type (source) | Beds | Last night (date) | Est. free | Landmark (OSM) | km from Jama Masjid |
|---|---|---|---|---|---|---|---|
| NS001 | Delhi Gate (GF)-Handicapped, (FF & SF)-Children Drug Rehabilitation Centre | special (name) | 150 | 67 (2026-12-16) | 83 | Delhi Gate (monument), Netaji Subhash Marg (`way/973086054`) | 1.3 |
| NS007 | Lahori Gate | men (default) | 350 | 121 (2026-12-16) | 229 | Lahori Gate, Naya Bazaar / Sadar Bazar (the market gate by Khari Baoli, not Red Fort's Lahori Gate) (`node/2702748543`) | 1.6 |
| NS011 | Fatehpuri Old Delhi Railway Station | men (default) | 450 | 319 (2026-12-16) | 131 | Delhi Junction (Old Delhi Railway Station) (`node/913095905`) | 1.3 |
| NS013 | Prop. NO. 10615, Jhandewalan Road | men (default) | 90 | 18 (2026-12-16) | 72 | Jhandewalan (metro station, Link Road) (`node/6539894849`) | 3.3 |
| NS027 | Ganda Nallah (1st Floor) MCD Community Center, Kashmire Gate | men (default) | 100 | 12 (2026-12-16) | 88 | Kashmere Gate (monument) (`way/265818322`) | 1.8 |
| NS032 | 9386-87/XV, Pahar Ganj | men (default) | 50 | 12 (2026-12-16) | 38 | Paharganj (neighbourhood centre) (`node/410058536`) | 2.1 |
| NS054 | 3329-30/XI., Delhi Gate | men (default) | 50 | 66 (2026-12-16) | 0 | Delhi Gate (monument), Netaji Subhash Marg (`way/973086054`) | 1.3 |
| NS066 | Hall No. 4, Fatehpuri | men (default) | 150 | 127 (2026-12-16) | 23 | Fatehpuri Masjid (`way/44141648`) | 1.2 |
| NS099 | Jama Masjid-1 | men (default) | 50 | 24 (2026-12-16) | 26 | Jama Masjid (place of worship) (`relation/3926057`) | 0.0 |
| NS101 | Jama Masjid (ii) Male | men (name) | 50 | 30 (2026-12-16) | 20 | Jama Masjid (place of worship) (`relation/3926057`) | 0.0 |
| NS113 | Jama Masjid ( iii ) Family | family (name) | 50 | 26 (2026-12-16) | 24 | Jama Masjid (place of worship) (`relation/3926057`) | 0.0 |
| NS114 | Jama Masjid-IV | men (default) | 50 | 15 (2026-12-16) | 35 | Jama Masjid (place of worship) (`relation/3926057`) | 0.0 |
| NS116 | Hanuman Mandir Yamuna Bazar | men (default) | 50 | 14 (2026-12-16) | 36 | Yamuna Bazar, Hanuman Mandir flyover (where the Hanuman Mandir is) (`node/938534485`) | 1.4 |
| NS178 | Community center Parda Bagh (IInd Floor) — Drug Addicts (Women) | special (name) | 160 | 29 (2026-12-16) | 131 | Daryaganj (neighbourhood centre; approximate for Parda Bagh) (`relation/3579416`) | 1.1 |
| NS202 | Pushta Usmanpur Opp. Jag Pravesh Hospital (Women) | women (name) | 50 | 20 (2026-12-16) | 30 | Usmanpur village (approximate for Pushta Usmanpur, ~1 km) (`node/11183839897`) | 4.3 |

"Est. free" = capacity − last night, before any holds or check-ins.

## Important caveats (say these in the README, the video and the writeup)

- **Dates don't match the replay night.** The default replay night is **6 Jan 2026** (a real cold night), but DUSIB only shows the last 7 nights, so these occupancies are from **16 Dec 2026**. The demo must label beds as "estimated from DUSIB's report of 16 Dec 2026".
- **Shelter types and locations are inferred by us**, not published by DUSIB.
- **Women's shelters are a few km out:** the nearest women-only shelter with DUSIB counts is NS202 Pushta Usmanpur (4.3 km); NS191 Kabir Basti (3.4 km) is closer but has no counts, so it is left out. Parda Bagh (1.1 km) is a drug-rehabilitation centre for women, so it is `special` and never auto-assigned. Women and children can also go to the family shelter NS113 at Jama Masjid (CLAUDE.md FITS).
- No "demo" (made-up) shelters are needed: every entry is a real DUSIB shelter.

## How to rebuild

1. Save https://delhishelterboard.in/occupancy-report/ once (a single request) to a local file **outside the repo**.
2. Run `node data/scripts/build-shelters.mts <saved file> --table` (Node 22.6+ runs TypeScript directly).
3. Update the fetch date and the table above, and check the notes it prints.

## Weather: `data/weather/replay-nights.json`

**Source:** Open-Meteo Historical Weather API (https://open-meteo.com/en/docs/historical-weather-api), hourly `temperature_2m` for Delhi (requested at 28.65, 77.23; Open-Meteo answers with its nearest grid cell, 28.6467, 77.2748), timezone Asia/Kolkata.
- Fetched once on **18 Dec 2026** (one request, 1 Dec 2025 – 15 Feb 2026). No key, nothing about any person is sent.
- **Licence:** CC BY 4.0. Credit "Weather data by Open-Meteo.com" in the README's Credits & licences (R9).
- It is **modelled reanalysis for a grid cell**, not a street-level thermometer reading. Say "hourly temperature (Open-Meteo)", never "measured at Jama Masjid".

**Replay nights:** the three nights `simulateNight` serves, 20:00–06:00 IST:
- **6 Jan 2026:** the reference night (CLAUDE.md §9). Not the coldest: 10.6°C at 22:00, falling to 8.0°C at 04:00.
- **8 Jan 2026** and **12 Jan 2026:** the two coldest nights of winter 2025–26 by mean temperature from 22:00 to 04:00 (7.5°C and 7.0°C; lows 6.1°C and 5.6°C).

**Caveat for the story:** none of these nights reached 3°C in this data. The "11:40 PM, 3°C" moment in CLAUDE.md is illustrative. In the video and writeup, use the replayed night's real hourly temperature.
