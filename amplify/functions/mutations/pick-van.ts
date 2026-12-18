import { distanceM } from '../../../core/src/geo';

type Item = Record<string, unknown>;

// Own file, free of table env, so tests can import it before setting *_TABLE.
// shortcut: nearest idle van by straight line (enough free seats first), swap for /core dispatch() once #17 lands.
export function pickVan(spot: Item, vans: Item[]): Item | undefined {
  const people = (spot.groups as { count: number }[]).reduce((n, g) => n + g.count, 0);
  const here = { lat: spot.lat as number, lng: spot.lng as number };
  const idle = vans
    .filter((v) => v.status === 'idle')
    .sort((a, b) => distanceM(here, { lat: a.lat as number, lng: a.lng as number }) - distanceM(here, { lat: b.lat as number, lng: b.lng as number }));
  return idle.find((v) => (v.seats as number) - (v.onboard as number) >= people) ?? idle[0];
}
