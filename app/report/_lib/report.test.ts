import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyKeywords, EMPTY_FORM, explain, looksLikeToken, problems, summary, toInput, type ReportForm } from './report';

const ok: ReportForm = { ...EMPTY_FORM, lat: 28.6507, lng: 77.2334, place: 'Jama Masjid gate 1', category: 'woman', count: 1 };

test('keyword fill suggests, never overrides: category only when none chosen; flags only ticked, never unticked', () => {
  const a = applyKeywords({ ...EMPTY_FORM, note: 'ek budhi aurat, kambal nahi hai' });
  assert.equal(a.form.category, 'woman');
  assert.deepEqual(a.form.flags, { elderly: true, injured: false, intoxicated: false, noBlanket: true });
  assert.deepEqual(a.filled, ['a woman', 'elderly', 'no blanket / very cold']);

  const chosen = applyKeywords({ ...EMPTY_FORM, category: 'man', note: 'aurat aur bachcha' });
  assert.equal(chosen.form.category, 'man', "the reporter's own choice stays");
  assert.deepEqual(chosen.filled, []);

  const ticked = applyKeywords({ ...EMPTY_FORM, flags: { ...EMPTY_FORM.flags, injured: true }, note: 'chota bachcha' });
  assert.equal(ticked.form.flags.injured, true, 'never unticked');
  assert.equal(ticked.form.category, 'child', '"chota" is small, not injured (whole-word chot)');
  assert.deepEqual(applyKeywords({ ...EMPTY_FORM, note: 'aurat aur bachcha' }).form.category, 'family');
});

test('problems: the same limits the server enforces', () => {
  assert.deepEqual(problems(ok), {});
  assert.ok(problems({ ...ok, lat: null }).location);
  assert.match(problems({ ...ok, lat: 19.07, lng: 72.87 }).location!, /outside Delhi/);
  assert.ok(problems({ ...ok, lng: Number.NaN }).location);
  assert.ok(problems({ ...ok, place: '   ' }).place);
  assert.ok(problems({ ...ok, place: 'x'.repeat(121) }).place);
  assert.equal(problems({ ...ok, place: 'x'.repeat(120) }).place, undefined);
  assert.ok(problems({ ...ok, category: null }).category);
  for (const count of [0, 21, 1.5, Number.NaN]) assert.ok(problems({ ...ok, count }).count, String(count));
  assert.equal(problems({ ...ok, count: 20 }).count, undefined);
  assert.ok(problems({ ...ok, note: 'x'.repeat(501) }).note);
});

test('toInput: trimmed, an empty note left out, flags copied', () => {
  assert.deepEqual(toInput({ ...ok, place: '  Jama Masjid gate 1 ', note: '  ' }),
    { lat: 28.6507, lng: 77.2334, place: 'Jama Masjid gate 1', category: 'woman', count: 1, flags: EMPTY_FORM.flags });
  assert.equal(toInput({ ...ok, note: ' thand ' }).note, 'thand');
});

test('summary: one plain line for the confirm step', () => {
  assert.equal(summary({ ...ok, flags: { ...ok.flags, elderly: true, injured: true } }), '1 woman, elderly, injured or not responding');
  assert.equal(summary({ ...ok, category: 'man', count: 2 }), '2 men');
  assert.equal(summary({ ...ok, category: 'family', count: 3 }), 'a family of 3');
  assert.equal(summary({ ...ok, category: 'child', count: 2 }), '2 children');
});

test('explain: every server answer in plain words, 14461 when online reporting is closed', () => {
  assert.match(explain('DAILY_LIMIT'), /14461/);
  assert.match(explain('CONFLICT'), /Send again/);
  assert.match(explain('BAD_REPORT: count must be 1–20'), /count must be 1–20/);
  assert.match(explain('Network error'), /connection/);
});

test('looksLikeToken: 22 base64url characters', () => {
  assert.equal(looksLikeToken('abcdefghijklmnopqrstuv'), true);
  assert.equal(looksLikeToken('abc-_EFGHIJKLMNOPQRSTU'), true);
  assert.equal(looksLikeToken('short'), false);
  assert.equal(looksLikeToken('abcdefghijklmnopqrstu!'), false);
});
