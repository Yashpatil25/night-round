import type { Category, Report, ReportFlags } from '../../shared/types';

// Deterministic keyword fill for report notes (CLAUDE.md §4.10). Never AI.
// The reporter confirms the filled fields before sending.

type FlagName = keyof ReportFlags;

const CATEGORY_KEYWORDS: Record<Exclude<Category, 'man'>, string[]> = {
  woman: ['aurat', 'mahila', 'ladki akeli'],
  child: ['bachcha', 'baccha', 'chhota'],
  family: ['parivar', 'family', 'bal-bachche'],
};

const FLAG_KEYWORDS: Record<FlagName, string[]> = {
  elderly: ['budhi', 'budha', 'amma', 'buzurg', 'dadi', 'dada'],
  injured: ['chot', 'khoon', 'behosh'],
  intoxicated: ['nasha', 'sharab'],
  noBlanket: ['kambal nahi', 'thand'],
};

// When several categories match: a family covers the others, and a child outranks a lone woman.
const CATEGORY_PRECEDENCE: Exclude<Category, 'man'>[] = ['family', 'child', 'woman'];

/** Lowercase, turn anything that isn't a letter or digit into a space, collapse spaces. */
export function normalise(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Keyword matches at a word start, so suffixed forms ("ammaji", "budhiya") still count. */
function hasKeyword(text: string, keyword: string): boolean {
  const k = normalise(keyword);
  return (' ' + text).includes(' ' + k);
}

export function keywordFill(note: string): Partial<Report> {
  const text = normalise(note ?? '');
  const any = (keywords: string[]) => keywords.some((k) => hasKeyword(text, k));

  const flags: ReportFlags = { elderly: false, injured: false, intoxicated: false, noBlanket: false };
  for (const name of Object.keys(FLAG_KEYWORDS) as FlagName[]) {
    flags[name] = any(FLAG_KEYWORDS[name]);
  }

  const category = CATEGORY_PRECEDENCE.find((c) => any(CATEGORY_KEYWORDS[c]));
  return category ? { category, flags } : { flags };
}
