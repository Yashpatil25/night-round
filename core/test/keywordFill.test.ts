import { describe, expect, it } from 'vitest';
import type { Category, ReportFlags } from '../../shared/types';
import { keywordFill } from '../src/keywordFill';

const none: ReportFlags = { elderly: false, injured: false, intoxicated: false, noBlanket: false };
const f = (on: Partial<ReportFlags> = {}): ReportFlags => ({ ...none, ...on });

type Row = [note: string, category: Category | undefined, flags: ReportFlags];

const table: Row[] = [
  // each keyword on its own
  ['budhi', undefined, f({ elderly: true })],
  ['budha', undefined, f({ elderly: true })],
  ['amma', undefined, f({ elderly: true })],
  ['buzurg', undefined, f({ elderly: true })],
  ['dadi', undefined, f({ elderly: true })],
  ['dada', undefined, f({ elderly: true })],
  ['aurat', 'woman', f()],
  ['mahila', 'woman', f()],
  ['ladki akeli', 'woman', f()],
  ['bachcha', 'child', f()],
  ['baccha', 'child', f()],
  ['chhota', 'child', f()],
  ['parivar', 'family', f()],
  ['family', 'family', f()],
  ['bal-bachche', 'family', f()],
  ['chot', undefined, f({ injured: true })],
  ['khoon', undefined, f({ injured: true })],
  ['behosh', undefined, f({ injured: true })],
  ['nasha', undefined, f({ intoxicated: true })],
  ['sharab', undefined, f({ intoxicated: true })],
  ['kambal nahi', undefined, f({ noBlanket: true })],
  ['thand', undefined, f({ noBlanket: true })],

  // suffixes, case, punctuation
  ['ammaji baithi hai', undefined, f({ elderly: true })],
  ['ek budhiya', undefined, f({ elderly: true })],
  ['Mahila, AKELI!', 'woman', f()],
  ['bal bachche saath hain', 'family', f()],
  ['Kambal   nahi hai, bahut THAND', undefined, f({ noBlanket: true })],
  ['sir pe chot lagi, behosh', undefined, f({ injured: true })],

  // combinations
  ['budhi aurat, thand, kambal nahi', 'woman', f({ elderly: true, noBlanket: true })],
  ['buzurg aadmi nashe mein nahi, sharab pi hai', undefined, f({ elderly: true, intoxicated: true })],

  // added keywords (PR #1 review)
  ['chhote bachche', 'child', f()],
  ['chhoti', 'child', f()],
  ['bachchi ro rahi hai', 'child', f()],
  ['akeli ladki', 'woman', f()],

  // category precedence: family > child > woman
  ['parivar ke saath chhota bachcha', 'family', f()],
  ['mahila ka parivar', 'family', f()],
  ['chhota bachcha aur budha aadmi', 'child', f({ elderly: true })],
  // woman + child together means a family
  ['aurat aur bachcha', 'family', f()],
  ['mahila, chhoti bachchi ke saath', 'family', f()],
  ['akeli ladki aur baccha, thand', 'family', f({ noBlanket: true })],

  // empty / unrelated
  ['', undefined, f()],
  ['   ', undefined, f()],
  ['gate 1 ke paas', undefined, f()],

  // false-positive guards
  ['chhota ladka', 'child', f()], // "chhota" must not set injured
  ['chota bachcha', 'child', f()], // "chota" (small) is not "chot" (injury)
  ['choti ladki', 'child', f()], // small girl → child; "choti" is not "chot" (injury)
  ['choti ladki akeli hai', 'child', f()], // a girl on her own, not woman + child = family
  ['chhoti ladki akeli', 'child', f()],
  ['aurat aur choti ladki', 'family', f()], // a woman with a small girl
  ['choti ladki, pair mein chot', 'child', f({ injured: true })],
  ['chote log', undefined, f()],
  ['pair mein chot', undefined, f({ injured: true })], // "chot" as a whole word still counts
  ['chot, khoon nikal raha', undefined, f({ injured: true })],
  ['ladki', undefined, f()], // "ladki" alone is not "ladki akeli"
  ['kambal hai', undefined, f()], // blanket present
  ['adadam', undefined, f()], // "dada" only at a word start
];

describe('keywordFill', () => {
  it.each(table)('%j → %s', (note, category, flags) => {
    const out = keywordFill(note);
    expect(out.category).toBe(category);
    expect(out.flags).toEqual(flags);
    expect(Object.keys(out).sort()).toEqual(category ? ['category', 'flags'] : ['flags']);
  });

  it('is deterministic', () => {
    const note = 'budhi aurat, thand, kambal nahi';
    expect(keywordFill(note)).toEqual(keywordFill(note));
  });
});
