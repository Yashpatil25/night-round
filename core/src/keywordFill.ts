import type { Category, Report, ReportFlags } from '../../shared/types';

// Deterministic keyword fill for report notes (CLAUDE.md §4.10). Never AI.
// The reporter confirms the filled fields before sending.

type FlagName = keyof ReportFlags;
type CategoryKey = Exclude<Category, 'man'>;

const CATEGORY_KEYWORDS: Record<CategoryKey, string[]> = {
  woman: ['aurat', 'mahila', 'ladki akeli', 'akeli ladki'],
  child: ['bachcha', 'baccha', 'bachchi', 'chhota', 'chhote', 'chhoti', 'choti ladki'],
  family: ['parivar', 'family', 'bal-bachche'],
};

const FLAG_KEYWORDS: Record<FlagName, string[]> = {
  elderly: ['budhi', 'budha', 'amma', 'buzurg', 'dadi', 'dada'],
  injured: ['chot', 'khoon', 'behosh'],
  intoxicated: ['nasha', 'sharab'],
  noBlanket: ['kambal nahi', 'thand'],
};

// Keywords that must match as a whole word, not as a word start.
// "chot" (injury) would otherwise match "chota / choti / chote" (small).
const WHOLE_WORD = new Set(['chot']);

// "small girl" phrases mean one child. Their "ladki" must not also count towards a woman
// ("choti ladki akeli" is a girl on her own, not "ladki akeli" + child = family).
const SMALL_GIRL = ['choti ladki', 'chhoti ladki'];

// When several categories match, family > child > woman.
// Exception: woman + child together (without a family keyword) means a family.
const CATEGORY_PRECEDENCE: CategoryKey[] = ['family', 'child', 'woman'];

/** Lowercase, turn anything that isn't a letter or digit into a space, collapse spaces. */
export function normalise(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * Keywords match at a word start, so suffixed forms ("ammaji", "budhiya") still count.
 * Keywords in WHOLE_WORD must match the whole word.
 */
function hasKeyword(text: string, keyword: string): boolean {
  const k = normalise(keyword);
  const padded = ' ' + text + ' ';
  return WHOLE_WORD.has(keyword) ? padded.includes(' ' + k + ' ') : padded.includes(' ' + k);
}

export function keywordFill(note: string): Partial<Report> {
  const text = normalise(note ?? '');
  const any = (keywords: string[]) => keywords.some((k) => hasKeyword(text, k));

  const flags: ReportFlags = { elderly: false, injured: false, intoxicated: false, noBlanket: false };
  for (const name of Object.keys(FLAG_KEYWORDS) as FlagName[]) {
    flags[name] = any(FLAG_KEYWORDS[name]);
  }

  // For the woman check only, blank out the small-girl phrases.
  const womanText = SMALL_GIRL.reduce((t, p) => (' ' + t + ' ').split(' ' + p + ' ').join(' _ ').trim(), text);
  const womanMatched = CATEGORY_KEYWORDS.woman.some((k) => hasKeyword(womanText, k));
  const matched = CATEGORY_PRECEDENCE.filter((c) =>
    c === 'woman' ? womanMatched : any(CATEGORY_KEYWORDS[c]),
  );
  const category: CategoryKey | undefined =
    matched.includes('woman') && matched.includes('child') ? 'family' : matched[0];
  return category ? { category, flags } : { flags };
}
