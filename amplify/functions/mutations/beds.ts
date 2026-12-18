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
