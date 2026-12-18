// Pure bed-count maths for recordOutcome. No I/O, so it is unit-tested on its own.

export type ShelterBeds = { id: string; capacity: number; lastNightOccupied: number; held: number; checkedIn: number };
export type HoldGroup = { count: number; heldBeds: number; holdShelterId?: string | null };

/**
 * New held/checkedIn per shelter after a spot's outcome. Every hold is released; when the people
 * went inside, each group's actual count is checked in at its hold shelter.
 * 'NO_BED' if any shelter would go past its estimated free beds (capacity − lastNightOccupied)
 * because of this change; converting existing holds into check-ins never fails.
 */
export function planOutcome(
  groups: HoldGroup[],
  shelters: Map<string, ShelterBeds>,
  inside: boolean,
): ShelterBeds[] | 'NO_BED' {
  const next = new Map<string, ShelterBeds>();
  for (const g of groups) {
    if (!g.holdShelterId) {
      if (inside && g.count > 0) return 'NO_BED'; // nowhere to check them in
      continue;
    }
    const base = next.get(g.holdShelterId) ?? shelters.get(g.holdShelterId);
    if (!base) return 'NO_BED';
    const s = { ...base, held: base.held - g.heldBeds, checkedIn: base.checkedIn + (inside ? g.count : 0) };
    if (s.held < 0) throw new Error(`held would go negative at ${s.id}`);
    next.set(s.id, s);
  }
  for (const s of next.values()) {
    const before = shelters.get(s.id)!;
    const used = s.held + s.checkedIn;
    if (used > before.held + before.checkedIn && used > s.capacity - s.lastNightOccupied) return 'NO_BED';
  }
  return [...next.values()];
}

/**
 * New `held` per shelter when a spot's holds change from `before` to `after` (the dispatcher's bed holds).
 * Only shelters whose held count changes are returned. 'NO_BED' if a shelter that gains holds would go past
 * its estimated free beds (capacity − lastNightOccupied − checkedIn); releasing holds never fails.
 */
export function planHolds(before: HoldGroup[], after: HoldGroup[], shelters: Map<string, ShelterBeds>): ShelterBeds[] | 'NO_BED' {
  const delta = new Map<string, number>();
  const add = (gs: HoldGroup[], sign: number) => {
    for (const g of gs) if (g.holdShelterId && g.heldBeds) delta.set(g.holdShelterId, (delta.get(g.holdShelterId) ?? 0) + sign * g.heldBeds);
  };
  add(before, -1);
  add(after, 1);
  const out: ShelterBeds[] = [];
  for (const [id, d] of delta) {
    if (d === 0) continue;
    const s = shelters.get(id);
    if (!s) return 'NO_BED';
    const held = s.held + d;
    if (held < 0) throw new Error(`held would go negative at ${id}`);
    if (d > 0 && held + s.checkedIn > s.capacity - s.lastNightOccupied) return 'NO_BED';
    out.push({ ...s, held });
  }
  return out;
}
