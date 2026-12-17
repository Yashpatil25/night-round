// Builds data/shelters.json from a saved copy of DUSIB's occupancy report page.
//
//   node data/scripts/build-shelters.mts <saved occupancy-report.html> [--table]
//
// The saved page is NOT committed: it lists caretakers' names and phone numbers. Fetch it once,
// politely, from https://delhishelterboard.in/occupancy-report/ and pass the local path.
// Coordinates come from data/scripts/coordinates.json (OpenStreetMap, landmark-level).
// See data/SOURCES.md for every rule used here.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

type ShelterType = 'men' | 'women' | 'family' | 'special';
type Shelter = {
  id: string; name: string; lat: number; lng: number; capacity: number; type: ShelterType;
  typeSource: 'name' | 'default'; lastNightOccupied: number; occupancyDate: string;
  held: number; checkedIn: number; coordSource: 'location-service' | 'manual'; version: number;
};

// The district (CLAUDE.md §4 scope, §5 candidates) plus the nearest real women's shelters.
// NS code → the landmark its coordinates come from.
const SELECTED: Record<string, string> = {
  '007': 'lahori-gate',
  '011': 'old-delhi-railway-station',
  '066': 'fatehpuri',
  '099': 'jama-masjid',
  '101': 'jama-masjid',
  '113': 'jama-masjid',
  '114': 'jama-masjid',
  '116': 'yamuna-bazar',
  '027': 'kashmere-gate',
  '054': 'delhi-gate',
  '032': 'paharganj',
  '013': 'jhandewalan',
  '191': 'kabir-basti', // women; left out while DUSIB has no night counts for it
  '202': 'usmanpur', // women
  '178': 'daryaganj', // special: Parda Bagh, women's drug rehabilitation
  '001': 'delhi-gate', // special: disabled people / children's drug rehabilitation
};

const JAMA_MASJID = { lat: 28.65068, lng: 77.23296 };
const MAX_KM_FROM_JAMA_MASJID = 8;

const here = dirname(fileURLToPath(import.meta.url));
const htmlPath = process.argv[2];
if (!htmlPath) throw new Error('usage: node data/scripts/build-shelters.mts <saved occupancy-report.html> [--table]');
const html = readFileSync(htmlPath, 'utf8');
const coords = JSON.parse(readFileSync(join(here, 'coordinates.json'), 'utf8')).landmarks as Record<
  string,
  { lat: number; lng: number; note: string; osm: string }
>;

// ---- parse the page ------------------------------------------------------------------------------
const decode = (s: string) =>
  s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
const text = (cell: string) => decode(cell.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

// Each row carries a small nested contact table (names, phone numbers): drop those first.
let page = html;
for (let prev = ''; prev !== page; ) {
  prev = page;
  page = page.replace(/<table(?:(?!<table)[\s\S])*?Contact Person(?:(?!<table)[\s\S])*?<\/table>/g, '');
}

const updated = /Last Updated on\s*([^<]+)/.exec(page)?.[1]?.replace(/\s+/g, ' ').trim() ?? 'unknown';
const header = /S\.No\.[\s\S]*?<\/tr>/.exec(page)?.[0] ?? '';
const dates = [...header.matchAll(/(\d{2})\/(\d{2})\/(\d{4})/g)].map((m) => `${m[3]}-${m[2]}-${m[1]}`);
if (dates.length !== 7) throw new Error(`expected 7 report dates in the header, found ${dates.length}`);

type Row = { code: string; name: string; capacity: number; nights: (number | null)[] };
const rows = new Map<string, Row>();
for (const tr of page.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
  const raw = [...tr[1]!.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map((m) => m[1]!);
  const cells = raw.map(text);
  if (cells.length < 18 || !/^\d{3}$/.test(cells[1] ?? '')) continue;
  // The location cell: the name is the link text; DUSIB's remark (e.g. "Drug Addicts (Women)") is in a red span.
  const linkText = text(/<a[^>]*>([\s\S]*?)<\/a>/.exec(raw[2] ?? '')?.[1] ?? '');
  const remark = text(/<span[^>]*color:#ff0000[^>]*>([\s\S]*?)<\/span>/.exec(raw[2] ?? '')?.[1] ?? '');
  if (!linkText) throw new Error(`NS${cells[1]}: no shelter name found`);
  const name = remark ? `${linkText} — ${remark}` : linkText;
  // 7 days × (Day, Night): the Night count is every second number.
  const counts = cells.slice(4, 18);
  const nights = dates.map((_, i) => {
    const v = counts[i * 2 + 1] ?? '';
    return /^\d+$/.test(v) ? Number(v) : null;
  });
  rows.set(cells[1]!, { code: cells[1]!, name, capacity: Number(cells[3]), nights });
}
if (rows.size < 300) throw new Error(`only ${rows.size} shelter rows parsed; has the page layout changed?`);

// ---- build the shelters ----------------------------------------------------------------------------
function typeFromName(name: string): { type: ShelterType; typeSource: 'name' | 'default' } {
  if (/drug|addict|rehab|handicap|children/i.test(name)) return { type: 'special', typeSource: 'name' };
  if (/\bfamily\b/i.test(name)) return { type: 'family', typeSource: 'name' };
  if (/\b(women|female|mahila)\b/i.test(name)) return { type: 'women', typeSource: 'name' };
  if (/\bmale\b/i.test(name)) return { type: 'men', typeSource: 'name' };
  return { type: 'men', typeSource: 'default' };
}

function km(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const r = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

const notes: string[] = [];
const shelters: Shelter[] = Object.entries(SELECTED).flatMap(([code, landmark]): Shelter[] => {
  const row = rows.get(code);
  if (!row) throw new Error(`NS${code} is not on the page`);
  const at = coords[landmark];
  if (!at) throw new Error(`no coordinates for landmark ${landmark}`);
  const dist = km(JAMA_MASJID, at);
  if (!(dist <= MAX_KM_FROM_JAMA_MASJID)) throw new Error(`NS${code}: ${landmark} is ${dist.toFixed(1)} km from Jama Masjid`);

  // Last night = the most recent night with a number. No number in 7 nights → left out: the shared
  // Shelter type can't say "no data", and any occupancyDate we wrote would claim a report DUSIB never made.
  let i = row.nights.length - 1;
  while (i >= 0 && row.nights[i] === null) i--;
  if (i < 0) {
    notes.push(`NS${code}: no night count in the 7 days → left out`);
    return [];
  }
  const lastNightOccupied = row.nights[i]!;
  const occupancyDate = dates[i]!;
  if (i < row.nights.length - 1) notes.push(`NS${code}: ${dates.at(-1)} was NA → used ${occupancyDate}`);
  if (lastNightOccupied > row.capacity) notes.push(`NS${code}: ${lastNightOccupied} people in ${row.capacity} beds (overcrowded → 0 free)`);

  return [{
    id: `NS${code}`,
    name: row.name,
    lat: at.lat,
    lng: at.lng,
    capacity: row.capacity,
    ...typeFromName(row.name),
    lastNightOccupied,
    occupancyDate,
    held: 0,
    checkedIn: 0,
    coordSource: 'manual', // OpenStreetMap lookup (see coordinates.json); the shared type has no 'osm' value
    version: 0,
  }];
}).sort((a, b) => (a.id < b.id ? -1 : 1));

// ---- check every entry (same rules as /core's validateShelter) ------------------------------------
const ids = new Set<string>();
for (const s of shelters) {
  const whole = (v: number) => Number.isInteger(v) && v >= 0;
  if (ids.has(s.id)) throw new Error(`${s.id} listed twice`);
  ids.add(s.id);
  if (!s.name) throw new Error(`${s.id}: empty name`);
  if (!Number.isFinite(s.lat) || !Number.isFinite(s.lng)) throw new Error(`${s.id}: bad coordinates`);
  for (const k of ['capacity', 'lastNightOccupied', 'held', 'checkedIn', 'version'] as const) {
    if (!whole(s[k])) throw new Error(`${s.id}: ${k} ${s[k]} is not a whole number ≥ 0`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s.occupancyDate)) throw new Error(`${s.id}: bad occupancyDate`);
}

writeFileSync(join(here, '..', 'shelters.json'), JSON.stringify(shelters, null, 2) + '\n');
console.log(`wrote data/shelters.json: ${shelters.length} shelters · page "Last Updated on ${updated}" · nights ${dates[0]}..${dates.at(-1)}`);
for (const n of notes) console.log('  note:', n);

if (process.argv.includes('--table')) {
  console.log('\n| NS | Name (as DUSIB lists it) | Type (source) | Beds | Last night (date) | Est. free | Landmark (OSM) | km from Jama Masjid |');
  console.log('|---|---|---|---|---|---|---|---|');
  for (const s of shelters) {
    const lm = coords[SELECTED[s.id.slice(2)]!]!;
    const free = Math.max(0, s.capacity - s.lastNightOccupied);
    console.log(
      `| ${s.id} | ${s.name} | ${s.type} (${s.typeSource}) | ${s.capacity} | ${s.lastNightOccupied} (${s.occupancyDate}) | ${free} | ${lm.note} (\`${lm.osm}\`) | ${km(JAMA_MASJID, s).toFixed(1)} |`,
    );
  }
}
