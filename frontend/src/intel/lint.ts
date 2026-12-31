/**
 * Static checks: problems the sources show before (and besides) a compile. Every rule errs on the
 * side of silence. Cross-file rules need the whole document: they stay quiet when one of its files
 * is missing or named by a macro, and for files that no document includes.
 */
import { dirname, Doc, lineOf, ProjectIndex, relativeTo } from './project';
import { field } from './bib';
import { FileScan, Span } from './types';

export interface TextEdit extends Span {
  insert: string;
}

export interface Problem extends Span {
  path: string;
  line: number;
  severity: 'error' | 'warning' | 'info';
  code: string;
  message: string;
  fix?: { title: string; edits: TextEdit[] };
  /** Listed in the Problems panel only, not marked in the editor. */
  quiet?: boolean;
}

export interface CheckOptions {
  style: boolean;
  unused: boolean;
}

/** Labels that packages define. */
const PACKAGE_LABELS = /^(LastPage|TotPages|VeryLastPage|lastpage|NAT@.*)$/;
/** At most this many style remarks of one kind per file. */
const MAX_STYLE = 200;

export function checkFile(index: ProjectIndex, path: string, opts: CheckOptions): Problem[] {
  const scan = index.get(path);
  if (!scan) return [];
  const out: Problem[] = [];
  const add = (p: Omit<Problem, 'path' | 'line'>) => out.push({ ...p, path, line: lineOf(scan, p.from) });
  if (scan.kind === 'latex') {
    for (const p of scan.problems) if (!looseEnvironment(index, path, p.code, scan, p)) add(p);
    crossFile(index, scan, add, opts);
    if (opts.style) out.push(...styleOf(index, scan));
  }
  if (scan.bib) {
    for (const e of scan.bib.errors) add({ from: e.from, to: e.to, severity: 'error', code: 'bibtex', message: e.message });
    bibliography(index, scan, add, opts);
  }
  return out.sort((a, b) => a.from - b.from);
}

export function checkProject(index: ProjectIndex, opts: CheckOptions): Problem[] {
  return index.cached(`problems:${opts.style}:${opts.unused}`, () => index.paths().sort().flatMap((p) => checkFile(index, p, opts)));
}

/** An environment that some macro of the project opens or closes on its own cannot be checked. */
function looseEnvironment(index: ProjectIndex, path: string, code: string, scan: FileScan, at: Span): boolean {
  if (code !== 'environment') return false;
  const loose = index.cached(`loose:${index.scopeKey(path)}`, () => {
    const names = new Set<string>();
    for (const c of index.commands(path)) {
      const count = new Map<string, number>();
      for (const m of (c.body ?? '').matchAll(/\\(begin|end)\s*\{([^{}#]*)\}/g)) count.set(m[2]!, (count.get(m[2]!) ?? 0) + (m[1] === 'begin' ? 1 : -1));
      for (const [name, n] of count) if (n !== 0) names.add(name);
    }
    return names;
  });
  if (loose.size === 0) return false;
  const names = [...scan.problems.filter((p) => p.code === 'environment'), at].map((p) => /\{([^{}]*)\}/.exec(scan.masked.slice(p.from, p.to))?.[1] ?? '');
  return names.some((n) => loose.has(n));
}

function hasPrefix(index: ProjectIndex, path: string, name: string): boolean {
  return index.scope(path).some((p) => index.get(p)!.labelPrefixes.some((x) => name.startsWith(x)));
}

type Add = (p: Omit<Problem, 'path' | 'line'>) => void;

function crossFile(index: ProjectIndex, scan: FileScan, add: Add, opts: CheckOptions) {
  const path = scan.path;
  const docs = index.docsOf(path).filter((d) => d.files.includes(path));
  if (docs.length === 0 || !/\.(tex|ltx|tikz)$/i.test(path)) return;
  const uses = index.wrapped(scan);

  for (const inc of scan.includes) {
    if (!ProjectIndex.expected(inc) || docs.some((d) => index.resolve(inc, path, d.root) !== null)) continue;
    if (inc.kind === 'bib' && index.scope(path).some((p) => index.get(p)!.embedded.length > 0)) continue;
    const what = inc.kind === 'graphics' ? 'image' : inc.kind === 'bib' ? 'bibliography' : 'file';
    add({ from: inc.from, to: inc.to, severity: 'warning', code: 'missing-file', message: `The ${what} “${inc.target}” is not in the project` });
  }

  const complete = !docs.some((d) => d.incomplete);
  const defined = index.cached(`labelNames:${index.scopeKey(path)}`, () => new Set(index.labels(path).map((l) => l.name)));
  if (complete && !index.scope(path).some((p) => index.get(p)!.externalLabels)) {
    for (const r of [...scan.refs, ...uses.filter((u) => u.kind === 'ref')]) {
      if (defined.has(r.name) || PACKAGE_LABELS.test(r.name) || hasPrefix(index, path, r.name)) continue;
      const elsewhere = index.paths().find((p) => index.get(p)!.labels.some((l) => l.name === r.name));
      add({
        from: r.from, to: r.to, severity: 'warning', code: 'undefined-label',
        message: elsewhere ? `The label “${r.name}” is in ${elsewhere}, which this document does not include` : `No label “${r.name}” in this document`,
      });
    }
  }

  for (const doc of docs) {
    const firsts = labelOwners(index, doc);
    for (const l of scan.labels) {
      const first = l.conditional ? undefined : firsts.get(l.name);
      if (!first || (first.path === path && first.from === l.from)) continue;
      const line = lineOf(index.get(first.path)!, first.from);
      add({ from: l.from, to: l.to, severity: 'warning', code: 'duplicate-label', message: `The label “${l.name}” is already defined in ${first.path}, line ${line}` });
    }
    if (docs.length > 1) break;
  }

  const known = index.cached(`keys:${index.scopeKey(path)}`, () => {
    const keys = new Set(index.bibItems(path).map((b) => b.name));
    for (const { entry } of index.entries(path)) {
      keys.add(entry.key);
      for (const id of field(entry, 'ids').split(',')) if (id.trim()) keys.add(id.trim());
    }
    return keys;
  });
  if (complete && known.size > 0 && !docs.some((d) => d.incompleteBib)) {
    const folded = index.cached(`foldedKeys:${index.scopeKey(path)}`, () => new Map([...known].map((k) => [k.toLowerCase(), k])));
    for (const c of [...scan.cites, ...uses.filter((u) => u.kind === 'cite')]) {
      if (known.has(c.name) || c.name === '*') continue;
      const near = folded.get(c.name.toLowerCase());
      add({
        from: c.from, to: c.to, severity: 'warning', code: 'undefined-citation',
        message: near ? `No bibliography entry “${c.name}”; did you mean “${near}”?` : `No bibliography entry “${c.name}”`,
        ...(near && scan.cites.includes(c) ? { fix: { title: `Change to ${near}`, edits: [{ from: c.from, to: c.to, insert: near }] } } : {}),
      });
    }
  }

  if (opts.unused && complete) {
    const used = index.cached(`usedLabels:${index.scopeKey(path)}`, () => new Set(index.refs(path).map((r) => r.name)));
    for (const l of scan.labels) {
      if (!used.has(l.name)) add({ from: l.from, to: l.to, severity: 'info', code: 'unused-label', message: `The label “${l.name}” is never referenced`, quiet: true });
    }
  }
}

/** The first unconditional definition of every label of a document. */
function labelOwners(index: ProjectIndex, doc: Doc): Map<string, { path: string; from: number }> {
  return index.cached(`owners:${doc.root}`, () => {
    const out = new Map<string, { path: string; from: number }>();
    for (const p of doc.files) {
      for (const l of index.get(p)!.labels) if (!l.conditional && !out.has(l.name)) out.set(l.name, { path: p, from: l.from });
    }
    return out;
  });
}

/** Keys cited anywhere in the project; null when `\nocite{*}` cites everything. */
export function citedKeys(index: ProjectIndex): Set<string> | null {
  return index.cached('cited', () => {
    const cited = new Set<string>();
    for (const p of index.paths()) {
      const s = index.get(p)!;
      for (const c of [...s.cites, ...index.wrapped(s).filter((w) => w.kind === 'cite'), ...(s.kind === 'typst' ? s.refs : [])]) cited.add(c.name);
    }
    if (cited.has('*')) return null;
    for (const { entry } of index.allEntries()) {
      if (!cited.has(entry.key)) continue;
      for (const f of ['crossref', 'xdata', 'xref', 'entryset']) for (const k of field(entry, f).split(',')) if (k.trim()) cited.add(k.trim());
    }
    return cited;
  });
}

function bibliography(index: ProjectIndex, scan: FileScan, add: Add, opts: CheckOptions) {
  const docs = index.docsOf(scan.path);
  const owners = index.cached('keyOwners', () => {
    const out = new Map<string, { path: string; from: number }[]>();
    for (const { entry, path } of index.allEntries()) out.set(entry.key, [...(out.get(entry.key) ?? []), { path, from: entry.keyFrom }]);
    return out;
  });
  const together = (other: string) => other === scan.path || docs.some((d) => d.bibs.includes(other));
  for (const e of scan.bib!.entries) {
    const all = owners.get(e.key)!.filter((o) => together(o.path));
    const first = all[0]!;
    if (first.path === scan.path && first.from === e.keyFrom) continue;
    const where = `${first.path === scan.path ? '' : `${first.path}, `}line ${lineOf(index.get(first.path)!, first.from)}`;
    add({ from: e.keyFrom, to: e.keyTo, severity: 'warning', code: 'duplicate-key', message: `The key “${e.key}” is already used in ${where}` });
  }
  if (!opts.unused || docs.length === 0) return;
  const cited = citedKeys(index);
  const unused = cited ? scan.bib!.entries.filter((e) => !cited.has(e.key)) : [];
  if (unused.length === 0) return;
  const names = unused.slice(0, 8).map((e) => e.key).join(', ');
  add({
    from: unused[0]!.keyFrom, to: unused[0]!.keyTo, severity: 'info', code: 'unused-entry', quiet: true,
    message: `${unused.length} of ${scan.bib!.entries.length} entries are never cited: ${names}${unused.length > 8 ? ', …' : ''}`,
  });
}

// ---- style --------------------------------------------------------------------------------------

/** Commands whose argument is code or settings, not prose. */
const NOT_PROSE = /^(texttt|code|ttfamily|lstset|hypersetup|tikzset|pgfplotsset|pgfkeys|sisetup|captionsetup|geometry|setlist|definecolor|usetikzlibrary|newcolumntype|foreach|includeonly|directlua|special|immediate|write|typeout|message|PassOptionsToPackage|setminted|usemintedstyle|DeclareUnicodeCharacter|cprotect|index|todo|tcbset|Verb|mintinline|url|href|input|include|label|ref|cite|begin|includegraphics|pdfinfo|csname)$/;
const NOUNS = 'Figures?|Figs?\\.|Tables?|Tabs?\\.|Sections?|Secs?\\.|Equations?|Eqs?\\.|Eqns?\\.|Theorems?|Thm\\.|Lemmas?|Propositions?|Prop\\.|Corollary|Definitions?|Def\\.|Algorithms?|Alg\\.|Appendix|App\\.|Chapters?|Chap\\.|Examples?|Remarks?|Assumptions?|Listings?|Lines?|Steps?|Pages?';
const SHORTHAND_LANGUAGES = /\b(n?german|austrian|naustrian|swissgerman|nswissgerman|dutch|afrikaans|danish|norsk|nynorsk|swedish|finnish|russian|ukrainian|bulgarian|catalan|italian|portuguese|portuges|brazil|brazilian|polish|czech|slovak|hungarian|icelandic|estonian|basque|galician|slovene|serbian|croatian|turkish|spanish|french)\b/;

const shorthandFiles = new WeakMap<FileScan, boolean>();
/** The file loads a language or package that gives `"` a meaning of its own. */
function hasShorthands(f: FileScan): boolean {
  let yes = shorthandFiles.get(f);
  if (yes === undefined) {
    yes = SHORTHAND_LANGUAGES.test(f.documentClass?.options ?? '')
      || /\\(?:MakeOuterQuote|MakeAutoQuote|MakeInnerQuote|useshorthands|defineshorthand)/.test(f.masked)
      || f.includes.some((i) => /^(babel|polyglossia)$/.test(i.target) && SHORTHAND_LANGUAGES.test(f.masked.slice(Math.max(0, i.from - 300), i.from).split('\\usepackage').pop()!))
      || /\\set(?:main|default|other)language(?:\[[^\]]*\])?\{(?!english)/.test(f.masked);
    shorthandFiles.set(f, yes);
  }
  return yes;
}

const styleCache = new WeakMap<FileScan, { shorthands: boolean; found: Problem[] }>();
function styleOf(index: ProjectIndex, scan: FileScan): Problem[] {
  const shorthands = index.cached(`shorthands:${index.scopeKey(scan.path)}`, () => index.scope(scan.path).some((p) => hasShorthands(index.get(p)!)));
  const hit = styleCache.get(scan);
  if (hit?.shorthands === shorthands) return hit.found;
  const found: Problem[] = [];
  style(scan, shorthands, (p) => found.push({ ...p, path: scan.path, line: lineOf(scan, p.from) }));
  styleCache.set(scan, { shorthands, found });
  return found;
}

function style(scan: FileScan, shorthands: boolean, add: Add) {
  if (!/\.(tex|ltx)$/i.test(scan.path) || (scan.documentClass && !scan.bodyFrom)) return;
  const s = scan.masked;
  const skip = [...scan.drawings, ...scan.definitions];
  const hidden = (from: number) => from < scan.bodyFrom || skip.some((r) => from >= r.from && from < r.to);
  const inMath = (pos: number) => {
    let lo = 0;
    let hi = scan.maths.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (scan.maths[mid]!.to <= pos) lo = mid + 1;
      else hi = mid;
    }
    const r = scan.maths[lo];
    return !!r && pos >= r.from;
  };
  /** The command whose `{…}` or `[…]` argument holds `pos`, or ''. */
  const enclosing = (pos: number) => {
    let depth = 0;
    for (let i = pos - 1; i > Math.max(0, pos - 600); i--) {
      const c = s[i];
      if (c === '}' || c === ']') depth++;
      else if ((c === '{' || c === '[') && --depth < 0) {
        const before = /\\([a-zA-Z@]+)\*?(?:\[[^\]]*\]|\{[^{}]*\})*\s*$/.exec(s.slice(Math.max(0, i - 200), i));
        if (c === '[') return before ? 'includegraphics' : '';
        return before?.[1] ?? '';
      }
    }
    return '';
  };
  const counts = new Map<string, number>();
  const report = (code: string, from: number, to: number, message: string, title: string, edits: TextEdit[]) => {
    // keep: masked text is blank; a match across it would let a fix delete a comment or \verb.
    if (hidden(from) || s.slice(from, to) !== scan.text.slice(from, to) || NOT_PROSE.test(enclosing(from))) return;
    const n = (counts.get(code) ?? 0) + 1;
    counts.set(code, n);
    if (n <= MAX_STYLE) add({ from, to, severity: 'info', code, message, fix: { title, edits } });
  };

  for (const m of s.matchAll(/(?<!\.)\.\.\.(?!\.)/g)) {
    const at = m.index;
    const math = inMath(at);
    if (!math && /,\s*$/.test(s.slice(Math.max(0, at - 5), at)) && /^\s*[,}]/.test(s.slice(at + 3, at + 8))) continue;
    if (math && /foreach/.test(s.slice(Math.max(0, at - 80), at))) continue;
    const next = s[at + 3] ?? '';
    const insert = math ? (/[a-zA-Z]/.test(next) ? '\\dots ' : '\\dots') : /[a-zA-Z ]/.test(next) ? '\\dots{}' : '\\dots';
    report('dots', at, at + 3, 'Three periods are set too tightly; use \\dots', 'Use \\dots', [{ from: at, to: at + 3, insert }]);
  }

  if (!shorthands) {
    for (const m of s.matchAll(/(?<=^|[\s(~])"(?=[A-Za-z])([^"\\{}=\n]{1,300}(?:\n(?!\s*\n)[^"\\{}=\n]{1,300})?)"(?=[\s.,;:!?)~]|$)/gm)) {
      const from = m.index;
      const to = from + m[0].length;
      if (inMath(from) || /\\[a-zA-Z@]+\s*$/.test(s.slice(Math.max(0, from - 30), from))) continue;
      report('quotes', from, to, 'Straight quotes print two closing quotes; use ``…\'\'', "Use ``…''", [
        { from, to: from + 1, insert: '``' },
        { from: to - 1, to, insert: "''" },
      ]);
    }
  }

  const ties: [RegExp, string][] = [
    [/(?<=[A-Za-z0-9)'’])( +)\\(?:cite|citep|parencite)\*?(?=\s*[[{])/g, 'A citation can end up alone on the next line; tie it with “~”'],
    [new RegExp(`(?<=(?<![\\\\\\w])(?:${NOUNS}))( +)\\\\(?:ref|eqref)\\*?(?=\\s*\\{)`, 'gi'), 'The number can end up alone on the next line; tie it with “~”'],
  ];
  for (const [re, message] of ties) {
    for (const m of s.matchAll(re)) {
      if (inMath(m.index) || /\\[a-zA-Z@]+$/.test(s.slice(Math.max(0, m.index - 30), m.index))) continue;
      const to = m.index + m[1]!.length;
      report('tie', m.index, to, message, 'Replace the space with ~', [{ from: m.index, to, insert: '~' }]);
    }
  }

  for (const m of s.matchAll(/(?<=[A-Za-z.,;:)])( +)\\footnote(?=\s*[[{])/g)) {
    if (/\\[a-zA-Z@]+$/.test(s.slice(Math.max(0, m.index - 30), m.index))) continue;
    const to = m.index + m[1]!.length;
    report('footnote', m.index, to, 'The space before \\footnote shows up in front of the mark', 'Remove the space', [{ from: m.index, to, insert: '' }]);
  }

  for (const m of s.matchAll(/(?<![\\\w'-])(the|an|of|to|in|and|is|for|with|we|our|be|are|on|by|as|this|from|it)([ \t]+|[ \t]*\n[ \t]*)\1(?![\w'-])/g)) {
    if (inMath(m.index)) continue;
    const to = m.index + m[0].length;
    report('repeated-word', m.index, to, `“${m[1]} ${m[1]}”: repeated word`, 'Remove one', [{ from: m.index, to: m.index + m[1]!.length + m[2]!.length, insert: '' }]);
  }
}

/** Path of a file as `\input` or `\includegraphics` writes it in the document of `from`. */
export function writtenPath(index: ProjectIndex, from: string, target: string): string {
  return relativeTo(dirname(index.docOf(from)?.root ?? index.main), target);
}
