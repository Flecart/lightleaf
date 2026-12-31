/**
 * BibTeX files: a forgiving parser that keeps source positions (so single entries can be edited in
 * place), field values as plain text, required fields, duplicate detection and formatting.
 * The reading rules follow `src/bibtex.rs`, which serves the Markdown preview.
 */
import type { Span } from './types';

export interface BibField extends Span {
  /** Lowercase name. */
  name: string;
  /** The value as written, delimiters included (`{…}`, `"…"`, `jan # "~1"`). */
  raw: string;
  /** The value as plain text. */
  value: string;
}

export interface BibEntry extends Span {
  /** Lowercase type. */
  type: string;
  key: string;
  keyFrom: number;
  keyTo: number;
  fields: BibField[];
}

export interface BibFile {
  entries: BibEntry[];
  strings: Map<string, string>;
  errors: (Span & { message: string })[];
}

const IDENT = /[A-Za-z0-9_\-:.+/]+/y;

class Reader {
  i = 0;
  constructor(readonly s: string) {}
  space() {
    while (/\s/.test(this.s[this.i] ?? '')) this.i++;
  }
  ident(): string {
    IDENT.lastIndex = this.i;
    const m = IDENT.exec(this.s);
    if (!m) return '';
    this.i = IDENT.lastIndex;
    return m[0];
  }
  /** Skips the balanced group at the cursor; false (and at the end) when it never closes. */
  group(): boolean {
    const open = this.s[this.i];
    let depth = 0;
    for (; this.i < this.s.length; this.i++) {
      const c = this.s[this.i];
      if (c === '{' || c === open) depth++;
      else if (c === '}' || (open === '(' && c === ')')) {
        if (--depth === 0) {
          this.i++;
          return true;
        }
      }
    }
    return false;
  }
  quoted(): boolean {
    let depth = 0;
    for (this.i++; this.i < this.s.length; this.i++) {
      const c = this.s[this.i];
      if (c === '{') depth++;
      else if (c === '}') depth = Math.max(0, depth - 1);
      else if (c === '"' && depth === 0) {
        this.i++;
        return true;
      }
    }
    return false;
  }
}

/** Reads `value # value …` at the cursor. Null when there is no value or it never ends. */
function readValue(r: Reader, strings: Map<string, string>): string | null {
  let text = '';
  for (;;) {
    r.space();
    const from = r.i;
    const c = r.s[r.i];
    if (c === '{') {
      if (!r.group()) return null;
      text += r.s.slice(from + 1, r.i - 1);
    } else if (c === '"') {
      if (!r.quoted()) return null;
      text += r.s.slice(from + 1, r.i - 1);
    } else {
      const word = r.ident();
      if (!word) return null;
      text += strings.get(word.toLowerCase()) ?? word;
    }
    const end = r.i;
    r.space();
    if (r.s[r.i] !== '#') {
      r.i = end;
      return text;
    }
    r.i++;
  }
}

export function parseBib(s: string): BibFile {
  const out: BibFile = { entries: [], strings: new Map(), errors: [] };
  const r = new Reader(s);
  let recoveries = 0;
  for (;;) {
    const at = s.indexOf('@', r.i);
    if (at < 0) return out;
    r.i = at + 1;
    const type = r.ident().toLowerCase();
    r.space();
    const close = s[r.i] === '{' ? '}' : s[r.i] === '(' ? ')' : null;
    if (!type || !close) continue;
    if (type === 'comment' || type === 'preamble') {
      if (!r.group()) return out;
      continue;
    }
    r.i++;
    if (type === 'string') {
      r.space();
      const name = r.ident().toLowerCase();
      r.space();
      if (name && s[r.i] === '=') {
        r.i++;
        const v = readValue(r, out.strings);
        if (v !== null) out.strings.set(name, v);
      }
      r.space();
      if (s[r.i] === close) r.i++;
      continue;
    }
    r.space();
    const keyFrom = r.i;
    while (r.i < s.length && s[r.i] !== ',' && s[r.i] !== close && !/\s/.test(s[r.i]!)) r.i++;
    const entry: BibEntry = { type, key: s.slice(keyFrom, r.i), keyFrom, keyTo: r.i, fields: [], from: at, to: r.i };
    const fail = (message: string) => out.errors.push({ from: at, to: entry.keyTo, message });
    let comma = false;
    for (;;) {
      r.space();
      const c = s[r.i];
      if (c === ',') {
        comma = true;
        r.i++;
        continue;
      }
      if (c === close) {
        r.i++;
        break;
      }
      if (c === '%') {
        const nl = s.indexOf('\n', r.i);
        fail(`BibTeX has no comments inside entries: remove the “%” line from “${entry.key}”`);
        r.i = nl < 0 ? s.length : nl;
        continue;
      }
      const from = r.i;
      const name = c === undefined ? '' : r.ident().toLowerCase();
      r.space();
      if (!name || s[r.i] !== '=') {
        fail(c === undefined || c === '@' ? `“${entry.key || type}” is not closed` : `Unexpected text after the fields of “${entry.key || type}”`);
        break;
      }
      if (!comma) fail(`Missing comma before “${name}” in “${entry.key}”`);
      r.i++;
      r.space();
      const valueFrom = r.i;
      const value = readValue(r, out.strings);
      if (value === null) {
        fail(r.i >= s.length ? `The value of “${name}” in “${entry.key}” is not closed` : `“${name}” in “${entry.key}” has no value`);
        // keep: resume at the next entry a few times only, or a file of open braces takes quadratic time.
        if (r.i >= s.length && recoveries++ < 20) r.i = valueFrom + 1;
        break;
      }
      entry.fields.push({ name, raw: s.slice(valueFrom, r.i), value: plain(value, name === 'author' || name === 'editor'), from, to: r.i });
      comma = false;
    }
    entry.to = r.i;
    if (entry.key) out.entries.push(entry);
    else fail(`An @${type} entry has no citation key`);
  }
}

export function field(e: BibEntry, ...names: string[]): string {
  for (const n of names) {
    const f = e.fields.find((x) => x.name === n);
    if (f?.value) return f.value;
  }
  return '';
}

const ACCENTS: Record<string, string> = {
  "'": '\u0301', '`': '\u0300', '"': '\u0308', '^': '\u0302', '~': '\u0303', '=': '\u0304', '.': '\u0307',
  c: '\u0327', v: '\u030c', u: '\u0306', H: '\u030b', k: '\u0328', r: '\u030a',
};
const LETTERS: Record<string, string> = { ss: 'ß', o: 'ø', O: 'Ø', aa: 'å', AA: 'Å', ae: 'æ', AE: 'Æ', oe: 'œ', l: 'ł', L: 'Ł', i: 'ı' };

/**
 * LaTeX as plain text: accents composed, braces and commands dropped, spaces collapsed. With
 * `names`, spaces inside braces become non-breaking, so `{The Washington Post}` stays one name.
 */
export function plain(v: string, names = false): string {
  if (names) {
    let depth = 0;
    v = v.replace(/[{} ]/g, (c) => {
      if (c === '{') depth++;
      else if (c === '}') depth--;
      else if (depth > 0) return '\u00a0';
      return c;
    });
  }
  return v
    .replace(/\\(?:(["'`^~=.])|([cvuHkr])(?![a-zA-Z]))[\s{]*(?:\\([ij])(?![a-zA-Z])|([a-zA-Z]))/g, (_, a, b, dotless, letter) =>
      ((dotless ?? letter) + ACCENTS[a ?? b]!).normalize('NFC'),
    )
    .replace(/\\([a-zA-Z]+)\*?\s?/g, (_, name) => LETTERS[name] ?? '')
    .replace(/\\\\/g, ' ')
    .replace(/\\(.)/g, '$1')
    .replace(/---/g, '—')
    .replace(/--/g, '–')
    .replace(/~/g, ' ')
    .replace(/[{}]/g, '')
    .replace(/[^\S\u00a0]+/g, ' ')
    .trim();
}

/** People of an author or editor field as `{first, last}`. */
export function people(value: string): { first: string; last: string }[] {
  return value
    .split(/ and /i)
    .map((n) => n.trim())
    .filter(Boolean)
    .map((n) => {
      const parts = n.split(',').map((p) => p.trim());
      if (parts.length > 1) return { last: parts[0]!, first: parts[parts.length - 1]! };
      const words = n.split(' ');
      let i = words.length - 1;
      while (i > 1 && /^[a-z]/.test(words[i - 1]!)) i--;
      return { last: words.slice(i).join(' '), first: words.slice(0, i).join(' ') };
    });
}

/** `Smith`, `Smith & Doe` or `Smith et al.`; the title when nobody is named. */
export function shortAuthors(e: BibEntry): string {
  const p = people(field(e, 'author', 'editor')).map((x) => x.last.replace(/\u00a0/g, ' '));
  if (p.length === 0) return '';
  if (p.length === 1) return p[0]!;
  if (p.length === 2 && p[1] !== 'others') return `${p[0]} & ${p[1]}`;
  return `${p[0]} et al.`;
}

export function year(e: BibEntry): string {
  return field(e, 'year') || /\d{4}/.exec(field(e, 'date'))?.[0] || '';
}

export function venue(e: BibEntry): string {
  return field(e, 'journal', 'journaltitle', 'booktitle', 'publisher', 'school', 'institution', 'howpublished', 'organization', 'eprint', 'archiveprefix');
}

/** Lowercase without accents or punctuation, for searching and comparing. */
export function fold(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** Every word of `query` occurs in the key, authors, title, year or venue. */
export function matches(e: BibEntry, query: string): boolean {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = haystack(e);
  return words.every((w) => hay.includes(w));
}

const hays = new WeakMap<BibEntry, string>();
export function haystack(e: BibEntry): string {
  let h = hays.get(e);
  if (h === undefined) {
    h = fold([e.key, field(e, 'author', 'editor'), field(e, 'title'), year(e), venue(e), field(e, 'keywords')].join(' ').replace(/\u00a0/g, ' '));
    hays.set(e, h);
  }
  return h;
}

/** Fields each type needs; `a|b` means either. Biblatex names count as their BibTeX equivalents. */
export const ENTRY_TYPES: Record<string, { label: string; required: string[]; optional: string[] }> = {
  article: { label: 'Journal article', required: ['author', 'title', 'journal|journaltitle', 'year|date'], optional: ['volume', 'number', 'pages', 'doi', 'url'] },
  inproceedings: { label: 'Conference paper', required: ['author', 'title', 'booktitle', 'year|date'], optional: ['editor', 'pages', 'publisher', 'series', 'doi', 'url'] },
  misc: { label: 'Preprint, web page, other', required: ['title'], optional: ['author', 'year', 'howpublished', 'eprint', 'archiveprefix', 'primaryclass', 'url', 'note'] },
  book: { label: 'Book', required: ['author|editor', 'title', 'publisher', 'year|date'], optional: ['edition', 'volume', 'series', 'address', 'isbn', 'doi', 'url'] },
  incollection: { label: 'Book chapter with its own title', required: ['author', 'title', 'booktitle', 'publisher', 'year|date'], optional: ['editor', 'chapter', 'pages', 'series', 'doi'] },
  inbook: { label: 'Part of a book', required: ['author|editor', 'title', 'chapter|pages|booktitle', 'publisher', 'year|date'], optional: ['volume', 'series', 'edition', 'doi'] },
  phdthesis: { label: 'PhD thesis', required: ['author', 'title', 'school|institution', 'year|date'], optional: ['type', 'address', 'month', 'url'] },
  mastersthesis: { label: "Master's thesis", required: ['author', 'title', 'school|institution', 'year|date'], optional: ['type', 'address', 'month', 'url'] },
  techreport: { label: 'Technical report', required: ['author', 'title', 'institution', 'year|date'], optional: ['type', 'number', 'address', 'url'] },
  online: { label: 'Web page (biblatex)', required: ['title', 'url'], optional: ['author', 'year', 'urldate', 'eprint', 'eprinttype', 'note'] },
  proceedings: { label: 'Conference proceedings', required: ['title', 'year|date'], optional: ['editor', 'publisher', 'series', 'volume', 'url'] },
  unpublished: { label: 'Unpublished', required: ['author', 'title', 'note'], optional: ['year', 'url'] },
};
const TYPE_ALIASES: Record<string, string> = { conference: 'inproceedings', electronic: 'online', www: 'online', report: 'techreport', thesis: 'phdthesis' };

/** Required fields the entry lacks. Fields may come from a `crossref` parent, so those entries pass. */
export function missingFields(e: BibEntry): string[] {
  const spec = ENTRY_TYPES[TYPE_ALIASES[e.type] ?? e.type];
  if (!spec || field(e, 'crossref', 'xdata')) return [];
  return spec.required.filter((alt) => !alt.split('|').some((n) => field(e, n))).map((alt) => alt.split('|')[0]!);
}

const normalTitle = (e: BibEntry) => fold(field(e, 'title')).replace(/[^\p{L}\p{N}]/gu, '');
const normalDoi = (e: BibEntry) => field(e, 'doi').toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '');

/** Groups of entries that look like the same work: the same key, DOI, or title and first author. */
export function duplicates<T extends { entry: BibEntry }>(all: T[]): T[][] {
  const parent = all.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const seen = new Map<string, number>();
  all.forEach(({ entry }, i) => {
    const title = normalTitle(entry);
    const first = people(field(entry, 'author', 'editor'))[0]?.last ?? '';
    const ids = [`k:${entry.key.toLowerCase()}`];
    const doi = normalDoi(entry);
    if (doi) ids.push(`d:${doi}`);
    if (title.length >= 12) ids.push(`t:${title}:${fold(first)}:${field(entry, 'volume', 'edition', 'chapter')}`);
    for (const id of ids) {
      const j = seen.get(id);
      if (j === undefined) seen.set(id, i);
      else parent[find(i)] = find(j);
    }
  });
  const groups = new Map<number, T[]>();
  all.forEach((x, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), x]));
  return [...groups.values()].filter((g) => g.length > 1);
}

/** The text between the delimiters of a simple `{…}` or `"…"` value; null for `#` expressions and macros. */
export function innerValue(raw: string): string | null {
  const t = raw.trim();
  if (/^\d+$/.test(t)) return t;
  const r = new Reader(t);
  if (t[0] === '{' && r.group() && r.i === t.length) return t.slice(1, -1);
  if (t[0] === '"' && r.quoted() && r.i === t.length) return t.slice(1, -1);
  return null;
}

/** Whether `value` can stand between braces: every `{` closes and none closes early. */
export function balanced(value: string): boolean {
  let depth = 0;
  for (const c of value) {
    if (c === '{') depth++;
    else if (c === '}' && --depth < 0) return false;
  }
  return depth === 0;
}

/** One entry in the house style: lowercase names, aligned `=`, one field a line. */
export function formatEntry(type: string, key: string, fields: { name: string; raw: string }[]): string {
  const width = Math.max(0, ...fields.map((f) => f.name.length));
  const lines = fields.map((f) => {
    const inner = innerValue(f.raw);
    const value = inner === null ? f.raw.trim() : /^\d+$/.test(f.raw.trim()) ? f.raw.trim() : `{${inner.replace(/\s*\n\s*/g, ' ').trim()}}`;
    return `  ${f.name.toLowerCase().padEnd(width)} = ${value},\n`;
  });
  return `@${type.toLowerCase()}{${key},\n${lines.join('')}}`;
}

/** Edits that format every entry and leave one blank line between neighbours. Comments stay. */
export function tidyEdits(text: string, bib: BibFile): { from: number; to: number; insert: string }[] {
  const edits: { from: number; to: number; insert: string }[] = [];
  const broken = (e: BibEntry) => bib.errors.some((x) => x.from >= e.from && x.from < e.to);
  bib.entries.forEach((e, i) => {
    if (!broken(e)) {
      const insert = formatEntry(e.type, e.key, e.fields);
      if (insert !== text.slice(e.from, e.to)) edits.push({ from: e.from, to: e.to, insert });
    }
    const next = bib.entries[i + 1];
    const gap = next ? text.slice(e.to, next.from) : '';
    if (next && gap.trim() === '' && gap !== '\n\n') edits.push({ from: e.to, to: next.from, insert: '\n\n' });
  });
  return edits;
}

const STOP_WORDS = new Set(['a', 'an', 'the', 'on', 'of', 'in', 'for', 'to', 'and', 'with', 'from', 'is', 'are', 'at', 'by', 'towards', 'toward', 'how', 'why', 'what', 'der', 'die', 'das', 'ein', 'eine']);

/** `smith2020best`, with a letter appended while the key is taken. */
export function suggestKey(author: string, yearText: string, title: string, taken: (key: string) => boolean): string {
  const clean = (s: string) => fold(s.replace(/ß/g, 'ss')).replace(/[^a-z0-9]/g, '');
  const last = clean(people(plain(author, true))[0]?.last ?? '');
  const word = plain(title).split(/[\s\-–—:]+/).map(clean).find((w) => w.length > 1 && !STOP_WORDS.has(w)) ?? '';
  const base = `${last}${/\d{4}/.exec(yearText)?.[0] ?? ''}${word}` || 'entry';
  let key = base;
  for (let n = 0; taken(key); n++) key = n < 26 ? base + String.fromCharCode(97 + n) : `${base}${n}`;
  return key;
}
