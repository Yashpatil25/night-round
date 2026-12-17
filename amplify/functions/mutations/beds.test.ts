import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planOutcome, type ShelterBeds } from './beds';

const shelter = (over: Partial<ShelterBeds> = {}): ShelterBeds =>
  ({ id: 'NS099', capacity: 50, lastNightOccupied: 40, held: 3, checkedIn: 2, ...over });
const map = (...s: ShelterBeds[]) => new Map(s.map((x) => [x.id, x]));

test('inside: holds become check-ins', () => {
  const out = planOutcome([{ count: 3, heldBeds: 3, holdShelterId: 'NS099' }], map(shelter()), true);
  assert.deepEqual(out, [shelter({ held: 0, checkedIn: 5 })]);
});

test('crew found fewer: the extra hold is released, only the actual count checks in', () => {
  const out = planOutcome([{ count: 2, heldBeds: 3, holdShelterId: 'NS099' }], map(shelter()), true);
  assert.deepEqual(out, [shelter({ held: 0, checkedIn: 4 })]);
});

test('refused / not found: holds are released, nobody checks in', () => {
  const out = planOutcome([{ count: 3, heldBeds: 3, holdShelterId: 'NS099' }], map(shelter()), false);
  assert.deepEqual(out, [shelter({ held: 0, checkedIn: 2 })]);
});

test('more people than held: allowed while estimated free beds remain', () => {
  // estimated free = 50 − 40 − 3 − 2 = 5; 3 held + 1 extra
  const out = planOutcome([{ count: 4, heldBeds: 3, holdShelterId: 'NS099' }], map(shelter()), true);
  assert.deepEqual(out, [shelter({ held: 0, checkedIn: 6 })]);
});

test('more people than estimated free beds → NO_BED, nothing changes', () => {
  const full = shelter({ held: 3, checkedIn: 7 }); // estimated free = 0
  assert.equal(planOutcome([{ count: 4, heldBeds: 3, holdShelterId: 'NS099' }], map(full), true), 'NO_BED');
});

test('last bed: one person without a hold fits exactly, a second does not', () => {
  const one = shelter({ held: 0, checkedIn: 9 }); // estimated free = 1
  assert.deepEqual(planOutcome([{ count: 1, heldBeds: 0, holdShelterId: 'NS099' }], map(one), true), [
    shelter({ held: 0, checkedIn: 10 }),
  ]);
  const none = shelter({ held: 0, checkedIn: 10 });
  assert.equal(planOutcome([{ count: 1, heldBeds: 0, holdShelterId: 'NS099' }], map(none), true), 'NO_BED');
});

test('converting holds never fails, even if a newer occupancy report shrank the estimate', () => {
  const shrunk = shelter({ lastNightOccupied: 50, held: 3, checkedIn: 2 }); // estimated free already < 0
  assert.deepEqual(planOutcome([{ count: 3, heldBeds: 3, holdShelterId: 'NS099' }], map(shrunk), true), [
    shelter({ lastNightOccupied: 50, held: 0, checkedIn: 5 }),
  ]);
});

test('two groups in one spot, two shelters', () => {
  const a = shelter({ id: 'A' });
  const b = shelter({ id: 'B', held: 1, checkedIn: 0 });
  const out = planOutcome(
    [
      { count: 1, heldBeds: 1, holdShelterId: 'A' },
      { count: 1, heldBeds: 1, holdShelterId: 'B' },
    ],
    map(a, b),
    true,
  );
  assert.deepEqual(out, [shelter({ id: 'A', held: 2, checkedIn: 3 }), shelter({ id: 'B', held: 0, checkedIn: 1 })]);
});

test('inside with no hold shelter → NO_BED', () => {
  assert.equal(planOutcome([{ count: 1, heldBeds: 0 }], map(shelter()), true), 'NO_BED');
});

test('held never goes negative', () => {
  assert.throws(() => planOutcome([{ count: 1, heldBeds: 5, holdShelterId: 'NS099' }], map(shelter()), true));
});
