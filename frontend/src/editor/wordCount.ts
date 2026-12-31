/**
 * Word counts for the open file, live in the status bar. This is the scanner of `src/wordcount.rs`
 * without sections and included files; both are checked against `e2e/fixtures/wordcount.json`,
 * so change them together.
 */
export interface WordCounts {
  text: number;
  headers: number;
  captions: number;
  notes: number;
  inlineMath: number;
  displayMath: number;
}

export type CountFormat = 'latex' | 'typst' | 'markdown';

export function countFormat(path: string): CountFormat | null {
  if (/\.(tex|ltx)$/i.test(path)) return 'latex';
  if (/\.typ$/i.test(path)) return 'typst';
  if (/\.(md|markdown)$/i.test(path)) return 'markdown';
  return null;
}

type Ctx = 'text' | 'headers' | 'captions' | 'notes' | 'float';

const words = (s: string) => new Set(s.split(' '));
const SKIP: Record<string, number> = {};
for (const n of words(
  'label ref eqref autoref cref Cref pageref nameref vref includegraphics usepackage RequirePackage documentclass bibliography bibliographystyle addbibresource vspace hspace pagestyle thispagestyle pagenumbering hypersetup graphicspath url nolinkurl path index glossary includeonly color textcolor colorbox href raisebox parbox scalebox rotatebox phantom hphantom vphantom tag todo missingfigure AI AIdel AInote ANG author date affil institute email address theoremstyle bibitem cmidrule cline includepdf lstinputlisting verbatiminput lstset tikzset pgfplotsset usetikzlibrary usetheme captionsetup ensuremath bibinfo stepcounter refstepcounter newcounter',
))
  SKIP[n] = 1;
for (const n of words('setlength addtolength setcounter addtocounter fcolorbox multicolumn multirow resizebox rule AIdelmoved newtheorem inputminted DeclareMathOperator')) SKIP[n] = 2;
SKIP.definecolor = 3;
const skippedArgs = (name: string): number | undefined => (Object.hasOwn(SKIP, name) ? SKIP[name] : /cite/i.test(name) ? 1 : undefined);

const SECTIONS = words('part chapter section subsection subsubsection paragraph subparagraph title subtitle frametitle framesubtitle');
const CAPTIONS = words('caption captionof subcaption captionbox');
const NOTES = words('footnote footnotetext endnote thanks marginpar sidenote');
const INPUTS = words('input include subfile import subimport');
const DEFINITIONS = words('newcommand renewcommand providecommand DeclareRobustCommand newenvironment renewenvironment NewDocumentCommand RenewDocumentCommand NewDocumentEnvironment');
const LETTERS = words('ss ae oe AE OE o O l L aa AA i j');
const ACCENTS = words('c v u H k r b d t');
const LOGOS = words('LaTeX TeX LaTeXe BibTeX');
const GLOSSARY = words('gls Gls glspl Glspl ac acs acl acp');
const LITERAL_ENVS = words('verbatim Verbatim lstlisting minted alltt comment filecontents');
const SKIPPED_ENVS = words('tikzpicture pgfpicture thebibliography algorithmic algorithm2e tabular tabularx tabulary tabbing array asy CCSXML forest');
const FLOAT_ENVS = words('figure table wrapfigure wraptable sidewaysfigure sidewaystable longtable SCfigure algorithm listing teaserfigure');
const MATH_ENVS = words('equation align alignat flalign gather multline eqnarray displaymath dmath IEEEeqnarray');
const ENV_ARGS: Record<string, number> = { minipage: 1, multicols: 1, column: 1, spacing: 1, otherlanguage: 1, textblock: 1, adjustwidth: 2, list: 2 };

const MAX_DEPTH = 40;
/** Unbalanced brackets make every lookahead run to the end; typing must stay smooth regardless. */
const TIME_LIMIT_MS = 250;

const SPACE = /\s/;
const LETTER = /[A-Za-z]/;
const ALNUM = /[\p{L}\p{N}]/u;
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

const isSpace = (c: string | undefined) => c !== undefined && SPACE.test(c);
const isLetter = (c: string | undefined) => c !== undefined && LETTER.test(c);
const isAlnum = (c: string | undefined) => c !== undefined && ALNUM.test(c);

function find(s: string, from: number, end: number, pat: string): number {
  const i = s.indexOf(pat, from);
  return i < 0 || i >= end ? -1 : i;
}
/** The first index in `[from, end)` whose character passes `ok`, or -1. */
function findChar(s: string, from: number, end: number, ok: (c: string) => boolean): number {
  for (let i = from; i < end; i++) if (ok(s[i]!)) return i;
  return -1;
}
const or = (i: number, fallback: number) => (i < 0 ? fallback : i);
const lineEnd = (s: string, i: number, end: number) => or(find(s, i, end, '\n'), end);
function skipSpace(s: string, i: number, end: number): number {
  while (i < end && isSpace(s[i])) i++;
  return i;
}
function run(s: string, i: number, end: number, c: string): number {
  let k = i;
  while (k < end && s[k] === c) k++;
  return k - i;
}

function matching(s: string, i: number, end: number): number {
  const open = s[i]!;
  const close = open === '{' ? '}' : open === '[' ? ']' : ')';
  let depth = 0;
  for (let k = i; k < end; k++) {
    if (s[k] === '\\') k++;
    else if (s[k] === open) depth++;
    else if (s[k] === close && --depth === 0) return k;
  }
  return -1;
}

function lineStart(s: string, i: number): boolean {
  while (i > 0 && s[i - 1] !== '\n') if (!isSpace(s[--i])) return false;
  return true;
}

function skipArgs(s: string, i: number, end: number, n: number): number {
  for (;;) {
    const k = skipSpace(s, i, end);
    if (k >= end) return i;
    if (s[k] === '[' || (s[k] === '{' && n > 0)) {
      const e = matching(s, k, end);
      if (e < 0) return i;
      if (s[k] === '{') n--;
      i = e + 1;
    } else return i;
  }
}

function mathEnd(s: string, i: number, end: number, pat: string): number {
  while (i < end) {
    if (s.startsWith(pat, i)) return i;
    if (s[i] === '\\') {
      i += 2;
      continue;
    }
    if (s[i] === '\n') {
      const e = lineEnd(s, i + 1, end);
      if (e < end && !s.slice(i + 1, e).trim()) return -1;
    }
    i++;
  }
  return -1;
}

class Counter {
  counts: WordCounts = { text: 0, headers: 0, captions: 0, notes: 0, inlineMath: 0, displayMath: 0 };
  private word = false;
  private ticks = 0;
  private until = performance.now() + TIME_LIMIT_MS;

  constructor(private s: string) {}

  private expired() {
    return (++this.ticks & 63) === 0 && performance.now() > this.until;
  }

  private add(ctx: Ctx) {
    if (ctx !== 'float') this.counts[ctx]++;
  }

  private char(c: string, ctx: Ctx) {
    if (isSpace(c) || c === '~' || c === '–' || c === '—') this.word = false;
    else if (CJK.test(c)) {
      this.add(ctx);
      this.word = false;
    } else if (!this.word && isAlnum(c)) {
      this.add(ctx);
      this.word = true;
    }
  }

  private dashes(i: number, end: number): number {
    const n = run(this.s, i, end, '-');
    if (n > 1) this.word = false;
    return i + n;
  }

  private math(display: boolean) {
    this.word = false;
    if (display) this.counts.displayMath++;
    else this.counts.inlineMath++;
  }

  // ---- LaTeX ------------------------------------------------------------------------------
  latexFile() {
    const s = this.s;
    const doc = '\\begin{document}';
    for (let i = s.indexOf(doc); i >= 0; i = s.indexOf(doc, i + 1)) {
      if (s.slice(s.lastIndexOf('\n', i) + 1, i).includes('%')) continue;
      for (let k = find(s, 0, i, '\\title'); k >= 0; k = find(s, k + 6, i, '\\title')) {
        if (!isLetter(s[k + 6])) this.latex(k, Math.min(skipArgs(s, k + 6, i, 1) + 1, i), 'text', 0);
      }
      this.word = false;
      this.latex(i + doc.length, s.length, 'text', 0);
      return;
    }
    this.latex(0, s.length, 'text', 0);
  }

  latex(i: number, end: number, ctx: Ctx, depth: number) {
    const s = this.s;
    while (i < end && !this.expired()) {
      const c = s[i]!;
      if (c === '%') {
        if (s.startsWith('%TC:ignore', i)) i = or(find(s, i, end, '%TC:endignore'), end);
        i = Math.min(lineEnd(s, i, end) + 1, end);
        while (i < end && (s[i] === ' ' || s[i] === '\t')) i++;
      } else if (c === '\\') {
        i = this.command(i, end, ctx, depth);
        if (i < 0) return;
      } else if (c === '$') {
        const pat = s.startsWith('$$', i) ? '$$' : '$';
        const e = mathEnd(s, i + pat.length, end, pat);
        if (e >= 0) {
          this.math(pat === '$$');
          i = e + pat.length;
        } else i++;
      } else if (c === '&') {
        this.word = false;
        i++;
      } else if (c === '-') i = this.dashes(i, end);
      else {
        this.char(c, ctx);
        i++;
      }
    }
  }

  /** Handles the command at `i`; returns where to go on, or -1 at `\end{document}`. */
  private command(i: number, end: number, ctx: Ctx, depth: number): number {
    const s = this.s;
    let j = i + 1;
    while (j < end && (isLetter(s[j]) || s[j] === '@')) j++;
    if (j === i + 1) return this.symbol(i, end);
    const name = s.slice(i + 1, j);
    if (j < end && s[j] === '*') j++;
    const group = (from: number): [number, number] | null => {
      const k = skipSpace(s, from, end);
      const e = k < end && s[k] === '{' ? matching(s, k, end) : -1;
      return e < 0 ? null : [k + 1, e];
    };
    if (name === 'begin') return this.environment(j, end, depth);
    if (name === 'end') {
      this.word = false;
      const g = group(j);
      if (g) return s.startsWith('document}', g[0]) ? -1 : g[1] + 1;
    } else if (name === 'verb' || name === 'lstinline' || name === 'mintinline') {
      if (name !== 'verb') j = skipArgs(s, j, end, name === 'mintinline' ? 1 : 0);
      if (j < end) {
        const close = s[j] === '{' ? '}' : s[j]!;
        const stop = lineEnd(s, j, end);
        return Math.min(or(find(s, j + 1, stop, close), stop) + 1, end);
      }
    } else if (name === 'iffalse') {
      this.word = false;
      let nested = 1;
      for (let k = j; k < end; k++) {
        if (s[k] !== '\\') continue;
        if (s.startsWith('\\fi', k) && !isLetter(s[k + 3])) {
          if (--nested === 0) return k + 3;
        } else if (s.startsWith('\\if', k)) nested++;
      }
      return end;
    } else if (SECTIONS.has(name)) {
      this.word = false;
      const e = this.part(skipArgs(s, j, end, 0), end, 'headers', depth);
      if (e >= 0) return e;
    } else if (CAPTIONS.has(name)) {
      const e = this.part(skipArgs(s, j, end, name === 'captionof' ? 1 : 0), end, 'captions', depth);
      if (e >= 0) return e;
    } else if (NOTES.has(name)) {
      const word = this.word;
      const e = this.part(skipArgs(s, j, end, 0), end, 'notes', depth);
      this.word = word;
      if (e >= 0) return e;
    } else if (INPUTS.has(name)) {
      this.word = false;
      let g = group(j);
      if (g) {
        const second = name.endsWith('import') ? group(g[1] + 1) : null;
        g = second ?? g;
        return g[1] + 1;
      }
      if (name === 'input') return or(findChar(s, skipSpace(s, j, end), end, isSpace), end);
      return j;
    } else if (DEFINITIONS.has(name)) {
      let k = skipSpace(s, j, end);
      if (k < end && s[k] === '\\') {
        k++;
        while (k < end && (isLetter(s[k]) || s[k] === '@')) k++;
        j = k;
      }
      return skipArgs(s, j, end, 4);
    } else if (/^[gex]?def$/.test(name)) {
      const k = find(s, j, end, '{');
      if (k >= 0) return or(matching(s, k, end), end - 1) + 1;
    } else if (name === 'let') return lineEnd(s, j, end);
    else if (LETTERS.has(name)) {
      this.char('x', ctx);
      return skipSpace(s, j, end);
    } else if (ACCENTS.has(name)) return skipSpace(s, j, end);
    else if (LOGOS.has(name)) {
      this.char('x', ctx);
      return j;
    } else if (GLOSSARY.has(name)) {
      this.char('x', ctx);
      return skipArgs(s, j, end, 1);
    } else if (name === 'item') {
      this.word = false;
      return j;
    } else {
      const n = skippedArgs(name);
      if (n !== undefined) {
        if (name === 'ensuremath') this.math(false);
        return skipArgs(s, j, end, n);
      }
    }
    while (j < end && s[j] === '[') {
      const e = matching(s, j, end);
      if (e < 0) break;
      j = e + 1;
    }
    if (j >= end || s[j] !== '{') this.word = false;
    return j;
  }

  /** Counts the brace group at `from` in another context. Returns the index after it, or -1. */
  private part(from: number, end: number, ctx: Ctx, depth: number): number {
    const k = skipSpace(this.s, from, end);
    if (k >= end || this.s[k] !== '{' || depth >= MAX_DEPTH) return -1;
    const e = matching(this.s, k, end);
    if (e < 0) return -1;
    this.word = false;
    this.latex(k + 1, e, ctx, depth + 1);
    this.word = false;
    return e + 1;
  }

  private symbol(i: number, end: number): number {
    const s = this.s;
    if (i + 1 >= end) return end;
    const c = s[i + 1]!;
    if (c === '(' || c === '[') {
      const e = mathEnd(s, i + 2, end, c === '(' ? '\\)' : '\\]');
      if (e >= 0) {
        this.math(c === '[');
        return e + 2;
      }
    } else if (c === '\\') {
      this.word = false;
      if (s[i + 2] === '[') return skipArgs(s, i + 2, end, 0);
    } else if (',;:!>'.includes(c) || isSpace(c)) this.word = false;
    return i + 2;
  }

  private environment(j: number, end: number, depth: number): number {
    const s = this.s;
    this.word = false;
    const k = skipSpace(s, j, end);
    const e = k < end && s[k] === '{' ? matching(s, k, end) : -1;
    if (e < 0) return j;
    const full = s.slice(k + 1, e);
    const name = full.replace(/\*+$/, '');
    const body = e + 1;
    const close = (nested: boolean): [number, number] => {
      const open = `\\begin{${full}}`;
      const shut = `\\end{${full}}`;
      let n = 1;
      for (let k = find(s, body, end, '\\'); k >= 0; k = find(s, k + 1, end, '\\')) {
        if (s.startsWith(shut, k)) {
          if (--n === 0) return [k, k + shut.length];
        } else if (nested && s.startsWith(open, k)) n++;
      }
      return [end, end];
    };
    if (LITERAL_ENVS.has(name)) return close(false)[1];
    if (SKIPPED_ENVS.has(name)) return close(true)[1];
    if (MATH_ENVS.has(name) || name === 'math') {
      this.math(name !== 'math');
      return close(false)[1];
    }
    if (FLOAT_ENVS.has(name) && depth < MAX_DEPTH) {
      const [stop, next] = close(true);
      this.latex(body, stop, 'float', depth + 1);
      this.word = false;
      return next;
    }
    if (name === 'frame') {
      const from = skipArgs(s, body, end, 0);
      return or(this.part(from, end, 'headers', depth), from);
    }
    return skipArgs(s, body, end, Object.hasOwn(ENV_ARGS, name) ? ENV_ARGS[name]! : 0);
  }

  // ---- Typst ------------------------------------------------------------------------------
  typst(i: number, end: number, ctx: Ctx, depth: number) {
    const s = this.s;
    while (i < end && !this.expired()) {
      const skip = typstSkip(s, i, end);
      if (skip >= 0) {
        i = skip;
        continue;
      }
      const c = s[i]!;
      if (c === '$') {
        const e = mathEnd(s, i + 1, end, '$');
        if (e >= 0) {
          this.math(isSpace(s[i + 1]) && isSpace(s[e - 1]));
          i = e + 1;
        } else i++;
      } else if (c === '\\') {
        if (i + 1 >= s.length || isSpace(s[i + 1])) this.word = false;
        i += 2;
      } else if (c === '@' && isAlnum(s[i + 1]) && !this.word) {
        i = labelEnd(s, i + 1, end);
        if (i < end && s[i] === '[') i = or(matching(s, i, end), end - 1) + 1;
      } else if (c === '=' && lineStart(s, i)) {
        const k = i + run(s, i, end, '=');
        if (k < end && s[k] === ' ' && depth < MAX_DEPTH) {
          const e = lineEnd(s, k, end);
          this.word = false;
          this.typst(k, e, 'headers', depth + 1);
          this.word = false;
          i = e;
        } else i = k;
      } else if (c === '#') i = this.typstCode(i + 1, end, ctx, depth);
      else if (c === '-') i = this.dashes(i, end);
      else {
        this.char(c, ctx);
        i++;
      }
    }
  }

  private typstCode(i: number, end: number, ctx: Ctx, depth: number): number {
    const s = this.s;
    if (i >= end) return end;
    if (s[i] === '{' || s[i] === '(') return or(matching(s, i, end), end - 1) + 1;
    let j = i;
    while (j < end && (isAlnum(s[j]) || '_-.'.includes(s[j]!))) j++;
    while (j > i && s[j - 1] === '.') j--;
    const name = s.slice(i, j);
    if (name === '') return i;
    if (name === 'let' || name === 'set' || name === 'show' || name === 'import') return statementEnd(s, j, end);
    if (name === 'include') {
      this.word = false;
      const q = skipSpace(s, j, end);
      return q < end && s[q] === '"' ? Math.min(or(find(s, q + 1, end, '"'), end) + 1, end) : statementEnd(s, j, end);
    }
    if (name === 'if' || name === 'for' || name === 'while') return or(findChar(s, j, end, (c) => c === '[' || c === '{' || c === '\n'), end);
    if (name === 'context') return j;
    const inner: Ctx = name === 'footnote' ? 'notes' : name === 'figure' ? 'float' : ctx;
    const skip = ['table', 'bibliography', 'cite', 'image', 'raw'].includes(name);
    const word = this.word;
    while (j < end && (s[j] === '(' || s[j] === '[')) {
      const e = matching(s, j, end);
      if (e < 0) return j + 1;
      if (!skip && depth < MAX_DEPTH) {
        if (s[j] === '[') {
          if (inner === 'notes' || inner === 'float') this.word = false;
          this.typst(j + 1, e, inner, depth + 1);
        } else this.typstArgs(j + 1, e, inner, depth);
      }
      j = e + 1;
    }
    if (name === 'footnote') this.word = word;
    return j;
  }

  private typstArgs(i: number, end: number, ctx: Ctx, depth: number) {
    const s = this.s;
    while (i < end) {
      if (s[i] === '"') i = stringEnd(s, i, end);
      else if (s[i] === '[') {
        const e = or(matching(s, i, end), end);
        const caption = s.slice(Math.max(0, i - 40), i).trimEnd().endsWith('caption:');
        this.word = false;
        this.typst(i + 1, e, caption ? 'captions' : ctx, depth + 1);
        this.word = false;
        i = e + 1;
      } else i++;
    }
  }

  // ---- Markdown ---------------------------------------------------------------------------
  markdownFile() {
    const s = this.s;
    let i = 0;
    if (s.slice(0, lineEnd(s, 0, s.length)).trimEnd() === '---') {
      let k = lineEnd(s, 0, s.length) + 1;
      while (k < s.length) {
        const e = lineEnd(s, k, s.length);
        const l = s.slice(k, e).trimEnd();
        k = e + 1;
        if (l === '---' || l === '...') {
          i = Math.min(k, s.length);
          break;
        }
      }
    }
    this.markdown(i, s.length, 'text', 0);
  }

  markdown(i: number, end: number, ctx: Ctx, depth: number) {
    const s = this.s;
    while (i < end && !this.expired()) {
      const c = s[i]!;
      if (depth === 0 && '#`~['.includes(c) && lineStart(s, i)) {
        const e = lineEnd(s, i, end);
        const n = run(s, i, e, c);
        if (c === '#' && n <= 6 && s[i + n] === ' ') {
          this.word = false;
          this.markdown(i + n, e, 'headers', 1);
          this.word = false;
          i = e;
          continue;
        }
        if ((c === '`' || c === '~') && n >= 3) {
          i = fenceEnd(s, e, end, c, n);
          continue;
        }
        const b = c === '[' ? matching(s, i, e) : -1;
        if (b >= 0 && s[b + 1] === ':') {
          if (s[i + 1] === '^') {
            this.word = false;
            this.markdown(b + 2, e, 'notes', 1);
          }
          this.word = false;
          i = e;
          continue;
        }
      }
      if (c === 'h' && (s.startsWith('http://', i) || s.startsWith('https://', i))) {
        i = or(findChar(s, i, end, (x) => x === ')' || isSpace(x)), end);
        continue;
      }
      if (c === '`') {
        const n = run(s, i, end, '`');
        i = or(mathEnd(s, i + n, end, '`'.repeat(n)), i) + n;
      } else if (c === '$') {
        const pat = s.startsWith('$$', i) ? '$$' : '$';
        const from = i + pat.length;
        const e = mathEnd(s, from, end, pat);
        const ok = e >= 0 && (pat === '$$' || (e > from && !isSpace(s[from]) && !isSpace(s[e - 1]) && !/\d/.test(s[e + 1] ?? '')));
        if (ok) {
          this.math(pat === '$$');
          i = e + pat.length;
        } else i++;
      } else if (s.startsWith('<!--', i)) i = or(find(s, i, end, '-->'), end - 3) + 3;
      else if (c === '<' && (isLetter(s[i + 1]) || s[i + 1] === '/')) i = or(find(s, i, end, '>'), i) + 1;
      else if (s.startsWith('![[', i)) i = or(find(s, i, end, ']]'), end - 2) + 2;
      else if (s.startsWith('![', i)) {
        const e = matching(s, i + 1, end);
        if (e >= 0 && depth < MAX_DEPTH) {
          this.word = false;
          this.markdown(i + 2, e, 'captions', depth + 1);
          this.word = false;
          i = e;
        } else i++;
      } else if (s.startsWith('[[', i)) i = or(find(s, i, or(find(s, i, end, ']]'), end), '|'), i + 1) + 1;
      else if (s.startsWith('[^', i)) i = or(matching(s, i, end), i) + 1;
      else if (s.startsWith('](', i) || s.startsWith('][', i)) i = or(matching(s, i + 1, end), i) + 1;
      else if (c === '\\') {
        let j = i + 1;
        while (j < end && isLetter(s[j])) j++;
        const name = s.slice(i + 1, j);
        const n = { AIadd: 0, AIdel: 1, AInote: 1, ANG: 1, AI: 1, AIdelmoved: 2 }[name];
        i = n === undefined ? i + 2 : skipArgs(s, j, end, n);
      } else if (c === '|') {
        this.word = false;
        i++;
      } else if (c === '-') i = this.dashes(i, end);
      else {
        this.char(c, ctx);
        i++;
      }
    }
  }
}

function fenceEnd(s: string, e: number, end: number, c: string, n: number): number {
  while (e < end) {
    const from = Math.min(e + 1, end);
    e = lineEnd(s, from, end);
    if (run(s, skipSpace(s, from, e), e, c) >= n) return e;
  }
  return end;
}

function stringEnd(s: string, i: number, end: number): number {
  let k = i + 1;
  while (k < end && s[k] !== '"') k += s[k] === '\\' ? 2 : 1;
  return Math.min(k + 1, end);
}

function labelEnd(s: string, i: number, end: number): number {
  while (i < end && (isAlnum(s[i]) || '_-:.'.includes(s[i]!))) i++;
  return i;
}

function typstSkip(s: string, i: number, end: number): number {
  const c = s[i];
  if (c === 'h' && (s.startsWith('http://', i) || s.startsWith('https://', i))) {
    return or(findChar(s, i, end, (x) => x === ']' || x === ')' || isSpace(x)), end);
  }
  if (c === '/' && s[i + 1] === '/') return lineEnd(s, i, end);
  if (c === '/' && s[i + 1] === '*') {
    let depth = 0;
    for (let k = i; k < end; ) {
      if (s.startsWith('/*', k)) {
        depth++;
        k += 2;
      } else if (s.startsWith('*/', k)) {
        k += 2;
        if (--depth === 0) return k;
      } else k++;
    }
    return end;
  }
  if (c === '`') {
    const pat = s.startsWith('```', i) ? '```' : '`';
    const e = find(s, i + pat.length, end, pat);
    return e < 0 ? end : e + pat.length;
  }
  if (c === '<') {
    const e = labelEnd(s, i + 1, end);
    return e > i + 1 && e < end && s[e] === '>' ? e + 1 : -1;
  }
  return -1;
}

function statementEnd(s: string, i: number, end: number): number {
  while (i < end) {
    const c = s[i]!;
    if (c === '"') i = stringEnd(s, i, end);
    else if ('([{'.includes(c)) i = or(matching(s, i, end), end - 1) + 1;
    else if (c === '\n' || c === ';') return i;
    else i++;
  }
  return end;
}

/** Counts `text`, a whole file or (with `fragment`) a selection from one. */
export function countWords(text: string, format: CountFormat, fragment = false): WordCounts {
  const c = new Counter(text);
  if (format === 'typst') c.typst(0, text.length, 'text', 0);
  else if (format === 'markdown') (fragment ? c.markdown(0, text.length, 'text', 0) : c.markdownFile());
  else if (fragment) c.latex(0, text.length, 'text', 0);
  else c.latexFile();
  return c.counts;
}

export const allWords = (c: Pick<WordCounts, 'text' | 'headers' | 'captions' | 'notes'>) => c.text + c.headers + c.captions + c.notes;
