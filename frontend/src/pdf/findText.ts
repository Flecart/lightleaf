/**
 * Text search over PDF pages. A PDF stores positioned runs of glyphs, not prose, so text and query are
 * folded to a common form first: ligatures and math letters expanded, accents dropped (TeX fonts often
 * store them as separate glyphs), typographic quotes and dashes made plain, line breaks turned into
 * spaces, and a hyphen at a line end turned into `SOFT`, which matches both "" and "-".
 */

export interface TextRun {
  str: string;
  hasEOL: boolean;
}

export interface FindOptions {
  matchCase: boolean;
  wholeWord: boolean;
}

/** Folded text of a page; character `i` comes from `str.slice(from[i], to[i])` of run `run[i]`. */
export interface FoldedText {
  text: string;
  run: Uint32Array;
  from: Uint32Array;
  to: Uint32Array;
}

export interface Match {
  page: number;
  start: number;
  end: number;
}

const SOFT = '\u0001';
const HYPHENS = '-\u2010\u00ad';
const MAP: Record<string, string> = {
  '\u2018': "'", '\u2019': "'", '\u201a': "'", '\u2032': "'", '\u201c': '"', '\u201d': '"', '\u201e': '"',
  '\u2010': '-', '\u2011': '-', '\u2012': '-', '\u2013': '-', '\u2014': '-', '\u2212': '-', '\u00ad': '-',
  '\u0131': 'i', '\u0237': 'j',
};
/** Accents as TeX's OT1 fonts store them: a spacing glyph next to the letter. */
const LOOSE_ACCENTS = /^[\u00b4\u00a8\u00af\u00b8\u02c6\u02c7\u02d8-\u02dd]$/;
const isLetter = (c: string) => /\p{L}/u.test(c);

function fold(c: string): string {
  if (c > ' ' && c < '\u007f') return c;
  if (c <= ' ') return ' ';
  if (LOOSE_ACCENTS.test(c)) return '';
  return MAP[c] ?? c.normalize('NFKD').replace(/\p{M}/gu, '').replace(/\s/gu, ' ');
}

export function foldPage(runs: TextRun[]): FoldedText {
  const out: string[] = [];
  const run: number[] = [];
  const from: number[] = [];
  const to: number[] = [];
  let eol = false;
  let lastRaw = '';
  const push = (c: string, r: number, a: number, b: number) => {
    if (c === ' ' && (out.length === 0 || out[out.length - 1] === ' ')) return;
    out.push(c);
    run.push(r);
    from.push(a);
    to.push(b);
  };
  runs.forEach((item, r) => {
    let at = 0;
    for (const c of item.str) {
      const start = at;
      at += c.length;
      const folded = fold(c);
      if (!folded) continue;
      if (eol && folded !== ' ') {
        const n = out.length;
        if (n > 1 && lastRaw && HYPHENS.includes(lastRaw) && isLetter(out[n - 2]!) && isLetter(folded[0]!)) out[n - 1] = SOFT;
        else push(' ', r, start, start);
        eol = false;
      }
      for (const f of folded) push(f, r, start, at);
      if (folded !== ' ') lastRaw = c;
    }
    if (item.hasEOL) eol = true;
  });
  return { text: out.join(''), run: Uint32Array.from(run), from: Uint32Array.from(from), to: Uint32Array.from(to) };
}

export function queryPattern(query: string, opts: FindOptions): RegExp | null {
  const folded = [...query].map(fold).join('').replace(/ +/g, ' ').trim();
  if (!folded) return null;
  const body = [...folded]
    .map((c) => (c === ' ' ? ' ' : c === '-' ? `[-${SOFT}] ?` : c.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')))
    .join(`${SOFT}?`);
  const word = `[\\p{L}\\p{N}_${SOFT}]`;
  return new RegExp(opts.wholeWord ? `(?<!${word})${body}(?!${word})` : body, opts.matchCase ? 'gu' : 'giu');
}

export function findInPage(page: number, text: FoldedText, re: RegExp): Match[] {
  return Array.from(text.text.matchAll(re), (m) => ({ page, start: m.index, end: m.index + m[0].length }));
}

/** The pieces of the original runs a match covers. */
export function matchPieces(text: FoldedText, m: { start: number; end: number }): { run: number; from: number; to: number }[] {
  const out: { run: number; from: number; to: number }[] = [];
  for (let i = m.start; i < m.end; i++) {
    const last = out[out.length - 1];
    if (last && last.run === text.run[i]) {
      last.to = Math.max(last.to, text.to[i]!);
    } else out.push({ run: text.run[i]!, from: text.from[i]!, to: text.to[i]! });
  }
  return out.filter((p) => p.to > p.from);
}
