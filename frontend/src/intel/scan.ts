/** Reads one LaTeX file into a `FileScan`: a single pass over the masked source (see mask.ts). */
import { parseBib, plain } from './bib';
import { isConditional, mask } from './mask';
import { ArgSpec, emptyScan, EnvRegion, FileScan, Include, IncludeKind, Label, LabelKind, MathRegion, Span, Use } from './types';

export const REF_COMMANDS = new Set([
  'ref', 'eqref', 'autoref', 'Autoref', 'cref', 'Cref', 'pageref', 'autopageref', 'nameref', 'Nameref', 'vref', 'Vref', 'vpageref',
  'fref', 'Fref', 'cpageref', 'Cpageref', 'labelcref', 'labelcpageref', 'namecref', 'nameCref', 'lcnamecref', 'namecrefs', 'nameCrefs',
  'subref', 'crefrange', 'Crefrange', 'cpagerefrange', 'thref', 'refeq', 'againframe', 'fullref', 'sref',
]);
/** These take a comma-separated list. */
const MULTI_REF = /^(?:[a-zA-Z]*cref|[Cc]pageref|lcnamecref|labelcpageref|name[cC]refs?|vref|Vref|thref)$/;
const RANGE_REF = /range$/;

const CITE_BASE = [
  'cite', 'citep', 'citet', 'citealp', 'citealt', 'citeauthor', 'citeyear', 'citeyearpar', 'citefullauthor', 'citetitle', 'citedate',
  'citeurl', 'citenum', 'citeonline', 'nocite', 'parencite', 'textcite', 'autocite', 'footcite', 'footcitetext', 'smartcite',
  'supercite', 'fullcite', 'footfullcite', 'bibentry', 'onlinecite', 'shortcite', 'shortciteA', 'shortciteN', 'citeA', 'citeN', 'citeNP',
  'citeauthoryear', 'citeaffixed', 'citeasnoun', 'possessivecite', 'fullciteA', 'fullciteNP', 'notecite', 'pnotecite', 'fnotecite',
  'citetalias', 'citepalias', 'defcitealias', 'cites', 'parencites', 'textcites', 'autocites', 'footcites', 'footcitetexts',
  'smartcites', 'supercites', 'citeyearNP', 'citeauthorNP', 'citeposs',
];
export const CITE_COMMANDS = new Set(CITE_BASE.flatMap((c) => [c, c[0]!.toUpperCase() + c.slice(1)]));
const MULTI_CITE = /cites$|citetexts$/i;

/** `\label` and the line labels of algorithm packages. */
const LABEL_COMMANDS = new Set(['label', 'nllabel', 'alglinelabel', 'lnlabel', 'phantomlabel']);

const LEVELS: Record<string, number> = { part: 0, chapter: 1, section: 2, subsection: 3, subsubsection: 4, paragraph: 5, subparagraph: 6 };

export const MATH_ENVS = new Set(
  ['equation', 'align', 'gather', 'multline', 'flalign', 'alignat', 'eqnarray', 'dmath', 'dgroup', 'darray', 'IEEEeqnarray', 'xalignat', 'empheq', 'subequations']
    .flatMap((e) => [e, `${e}*`])
    .concat(['displaymath', 'math']),
);
const THEOREMS = new Set([
  'theorem', 'lemma', 'proposition', 'corollary', 'definition', 'remark', 'example', 'conjecture', 'claim', 'assumption', 'fact',
  'observation', 'property', 'axiom', 'problem', 'exercise', 'question', 'hypothesis', 'thm', 'lem', 'prop', 'cor', 'defn', 'rem',
]);
/** Environments whose contents are drawings or data, not prose. */
const DRAWINGS = new Set(['tikzpicture', 'tikzcd', 'axis', 'forest', 'pspicture', 'picture', 'circuitikz', 'pgfpicture', 'prooftree', 'algorithmic', 'algorithm2e', 'tabbing', 'alltt', 'Highlighting']);

function envKind(name: string): LabelKind | null {
  const n = name.replace(/\*$/, '');
  if (/^(figure|sidewaysfigure|wrapfigure|marginfigure|subfigure|SCfigure|teaserfigure|floatingfigure)$/.test(n)) return 'figure';
  if (/^(table|sidewaystable|wraptable|margintable|subtable|longtable|supertabular|threeparttable|longtblr|talltblr)$/.test(n)) return 'table';
  if (MATH_ENVS.has(name)) return 'equation';
  if (/^(algorithm|algorithm2e)$/.test(n)) return 'algorithm';
  if (/^(listing|lstlisting|codelisting)$/.test(n)) return 'listing';
  if (THEOREMS.has(n)) return 'theorem';
  if (/^(enumerate|itemize|description|compactenum)$/.test(n)) return 'item';
  return null;
}

/** Balanced group reader over the masked text. */
export interface Group extends Span {
  /** Just after the closing delimiter. */
  end: number;
}

/** `{…}` at `i` after spaces and at most one line break; null when there is none or it is not closed. */
export function readGroup(s: string, i: number, limit = 20_000): Group | null {
  let j = i;
  let breaks = 0;
  while (/\s/.test(s[j] ?? '')) if (s[j++] === '\n' && ++breaks > 1) return null;
  if (s[j] !== '{') return null;
  let depth = 0;
  const stop = Math.min(s.length, j + limit);
  for (let k = j; k < stop; k++) {
    const c = s[k];
    if (c === '\\') k++;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return { from: j + 1, to: k, end: k + 1 };
  }
  return null;
}

export function readOption(s: string, i: number, limit = 5000): Group | null {
  let j = i;
  while (s[j] === ' ' || s[j] === '\t') j++;
  if (s[j] !== '[') return null;
  let depth = 0;
  const stop = Math.min(s.length, j + limit);
  for (let k = j + 1; k < stop; k++) {
    const c = s[k];
    if (c === '\\') k++;
    else if (c === '{') depth++;
    else if (c === '}') {
      if (--depth < 0) return null;
    } else if (c === ']' && depth === 0) return { from: j + 1, to: k, end: k + 1 };
  }
  return null;
}

function skipOptions(s: string, i: number): number {
  for (let o = readOption(s, i); o; o = readOption(s, i)) i = o.end;
  return i;
}

/** Splits `a, b` into trimmed names with their positions. */
export function splitNames(s: string, from: number, to: number, commas = true): (Span & { name: string })[] {
  const out: (Span & { name: string })[] = [];
  let at = from;
  for (const piece of commas ? s.slice(from, to).split(',') : [s.slice(from, to)]) {
    const lead = piece.length - piece.trimStart().length;
    const name = piece.trim();
    if (name) out.push({ name, from: at + lead, to: at + lead + name.length });
    at += piece.length + 1;
  }
  return out;
}

const isDynamic = (name: string) => /[\\#{}]/.test(name);

/** Titles and captions as short plain text; math keeps its source. */
export function readable(tex: string, max = 160): string {
  const maths: string[] = [];
  const text = plain(
    tex
      .replace(/\\(?:label|footnote|thanks|index|vspace|hspace)\*?\s*\{[^{}]*\}/g, '')
      .replace(/\$[^$]*\$/g, (m) => `\u0001${maths.push(m) - 1}\u0001`)
      .replace(/\\\\\s*/g, ' '),
  ).replace(/\u0001(\d+)\u0001/g, (_, i) => maths[Number(i)]!);
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function parseSpec(spec: string): ArgSpec[] {
  const args: ArgSpec[] = [];
  const re = /[+!>]?\s*([mrRvbodODsteE])/g;
  const bare = spec.replace(/\{[^{}]*\}/g, '');
  for (let m = re.exec(bare); m; m = re.exec(bare)) args.push(m[1] === 's' || m[1] === 't' ? 's' : /[oOdDeE]/.test(m[1]!) ? 'o' : 'm');
  return args;
}

interface OpenEnv {
  name: string;
  from: number;
  bodyFrom: number;
  braces: number;
  labels: Label[];
  caption: string;
  option: string;
  conditional: boolean;
}

const INCLUDES: Record<string, IncludeKind> = {
  input: 'tex', include: 'tex', subfile: 'tex', subfileinclude: 'tex', InputIfFileExists: 'tex',
  includegraphics: 'graphics', includepdf: 'graphics', includesvg: 'graphics',
  bibliography: 'bib', addbibresource: 'bib', addglobalbib: 'bib', addsectionbib: 'bib', bibliographystyle: 'bibstyle',
  lstinputlisting: 'asset', verbatiminput: 'asset', VerbatimInput: 'asset',
  usepackage: 'package', RequirePackage: 'package', documentclass: 'class', LoadClass: 'class',
};

export function scanLatex(path: string, text: string, extraVerbatim: ReadonlySet<string> = new Set()): FileScan {
  const scan = emptyScan(path, 'latex', text);
  const masked = mask(text, extraVerbatim);
  const s = (scan.masked = masked.text);
  scan.embedded = masked.embedded;
  const { labels, refs, cites, commands, envs, headings, includes, maths, problems } = scan;

  const stack: OpenEnv[] = [];
  const braces: number[] = [];
  const conditionalEnvs = new Set<string>();
  let envTrouble: { env: string; from: number; to: number; message: string }[] = [];
  let braceTrouble: Span | null = null;
  let conditional = 0;
  let heading: { title: string; at: number } | null = null;
  let math: { from: number; innerFrom: number; closer: string; depth: number; nested: boolean } | null = null;
  const ifFileExists = new Set<string>();

  const openMath = (from: number, innerFrom: number, closer: string) => {
    math = { from, innerFrom, closer, depth: braces.length, nested: false };
  };
  const closeMath = (innerTo: number, to: number, env: string | null) => {
    if (!math) return;
    maths.push({ from: math.from, to, innerFrom: math.innerFrom, innerTo, display: math.closer !== '$' && math.closer !== '\\)' && env !== 'math', env });
    math = null;
  };

  const addLabel = (name: string, from: number, to: number) => {
    const label: Label = { name, from, to, kind: 'text', context: heading?.title ?? '', conditional: conditional > 0 };
    let holder: OpenEnv | null = null;
    for (let i = stack.length - 1; i >= 0 && !holder; i--) {
      const kind = envKind(stack[i]!.name);
      if (!kind) continue;
      holder = stack[i]!;
      label.kind = kind;
    }
    if (!holder) {
      // keep: a theorem-like environment of the project's own is classified later, by its name.
      holder = [...stack].reverse().find((e) => !['document', 'center', 'minipage', 'abstract', 'appendix', 'appendices', 'frame'].includes(e.name)) ?? null;
      if (heading && !holder) label.kind = 'section';
    }
    if (holder) holder.labels.push(label);
    else if (heading) label.scope = { env: '', from: heading.at, to: heading.at };
    labels.push(label);
  };

  const closeEnv = (e: OpenEnv, end: number, endTo: number) => {
    for (const l of e.labels) {
      l.scope = { env: e.name, from: e.from, to: endTo };
      if (l.kind === 'equation') l.context = equationContext(e, l, end);
      else if (l.kind === 'item') l.context = heading?.title ?? '';
      else if (l.kind === 'text' || l.kind === 'theorem') l.context = readable(e.option) || readable(s.slice(e.bodyFrom, end), 100);
      else l.context = e.caption;
    }
    if (DRAWINGS.has(e.name)) scan.drawings.push({ from: e.from, to: endTo });
  };

  const equationContext = (e: OpenEnv, l: Label, end: number) => {
    let from = e.bodyFrom;
    let to = end;
    if (e.labels.length > 1) {
      const before = s.lastIndexOf('\\\\', l.from);
      if (before >= from) from = before + 2;
      const after = s.indexOf('\\\\', l.to);
      if (after >= 0 && after < end) to = after;
    }
    const src = s.slice(from, to).replace(/\\label\s*\{[^{}]*\}/g, '').replace(/&/g, '').replace(/\s+/g, ' ').trim();
    return src.length > 160 ? `${src.slice(0, 159)}…` : src;
  };

  const addUses = (list: Use[], cmd: string, g: Span, commas: boolean) => {
    for (const n of splitNames(s, g.from, g.to, commas)) if (!isDynamic(n.name)) list.push({ ...n, cmd });
  };

  const optionLabel = (o: Span) => {
    const m = /(?:^|[,\s])label\s*=\s*\{?([^,{}\]]+)/.exec(s.slice(o.from, o.to));
    if (!m) return;
    const name = m[1]!.trim();
    const from = o.from + m.index + m[0].lastIndexOf(m[1]!) + (m[1]!.length - m[1]!.trimStart().length);
    if (name && !isDynamic(name) && !/^\(|\*/.test(name)) addLabel(name, from, from + name.length);
  };

  const addInclude = (kind: IncludeKind, cmd: string, g: Span, commas: boolean, dir?: string) => {
    for (const n of splitNames(s, g.from, g.to, commas)) {
      const quoted = /^"(.*)"$/.exec(n.name);
      const inc: Include = { kind, cmd, target: quoted ? quoted[1]! : n.name, from: n.from, to: n.to, dynamic: /[\\#|{}]/.test(n.name) || !!dir?.includes('\\'), conditional: conditional > 0 };
      if (dir !== undefined) inc.dir = dir;
      includes.push(inc);
    }
  };

  /** Reads a definition at `i` (after the command). Returns where scanning resumes, or -1 to go on normally. */
  const define = (cmd: string, at: number, i: number): number => {
    const nameAt = (j: number): { name: string; from: number; to: number; end: number } | null => {
      const g = readGroup(s, j, 200);
      const m = g ? /^\s*\\([a-zA-Z@]+)\s*$/.exec(s.slice(g.from, g.to)) : /^\s*\\([a-zA-Z@]+)/.exec(s.slice(j, j + 100));
      if (!m) return null;
      const from = (g ? g.from : j) + m[0].indexOf('\\') + 1;
      return { name: m[1]!, from, to: from + m[1]!.length, end: g ? g.end : j + m[0].length };
    };
    const plainName = (j: number) => {
      const g = readGroup(s, j, 200);
      const n = g && splitNames(s, g.from, g.to, false)[0];
      return g && n && !isDynamic(n.name) ? { ...n, end: g.end } : null;
    };
    const finish = (end: number) => {
      scan.definitions.push({ from: at, to: end });
      return end;
    };
    const counted = (j: number): { args: ArgSpec[]; end: number; optional: boolean } => {
      const n = readOption(s, j, 20);
      if (!n || !/^\s*\d\s*$/.test(s.slice(n.from, n.to))) return { args: [], end: j, optional: false };
      const count = Number(s.slice(n.from, n.to));
      const def = readOption(s, n.end);
      return { args: Array.from({ length: count }, (_, k) => (k === 0 && def ? 'o' : 'm')), end: def ? def.end : n.end, optional: !!def };
    };

    if (s[i] === '*') i++;
    if (/^(?:new|renew|provide)command$|^(?:new|renew|provide)commandx$|^DeclareRobustCommand$/.test(cmd)) {
      const n = nameAt(i);
      if (!n) return -1;
      const c = counted(n.end);
      const body = readGroup(s, c.end);
      if (!body) return -1;
      const text = s.slice(body.from, body.to);
      commands.push({ name: n.name, from: n.from, to: n.to, args: c.args, body: text, math: !c.optional, def: { from: at, to: body.end } });
      return finish(body.end);
    }
    if (/^(?:New|Renew|Provide|Declare)(?:Expandable)?DocumentCommand$/.test(cmd)) {
      const n = nameAt(i);
      const spec = n && readGroup(s, n.end, 500);
      const body = spec && readGroup(s, spec.end);
      if (!n || !spec || !body) return -1;
      const args = parseSpec(s.slice(spec.from, spec.to));
      commands.push({ name: n.name, from: n.from, to: n.to, args, body: s.slice(body.from, body.to), math: args.every((a) => a === 'm'), def: { from: at, to: body.end } });
      return finish(body.end);
    }
    if (/^[egx]?def$/.test(cmd)) {
      const m = /^\s*\\([a-zA-Z@]+)([^{}\\\n]*)(?=\{)/.exec(s.slice(i, i + 200));
      if (!m) return -1;
      const from = i + m[0].indexOf('\\') + 1;
      const body = readGroup(s, i + m[0].length);
      if (!body) return -1;
      const params = m[2]!.trim();
      const simple = /^(?:#\d)*$/.test(params);
      commands.push({
        name: m[1]!, from, to: from + m[1]!.length, args: simple ? Array.from({ length: params.length / 2 }, () => 'm') : [],
        body: s.slice(body.from, body.to), math: simple, def: { from: at, to: body.end },
      });
      return finish(body.end);
    }
    if (cmd === 'let') {
      const m = /^\s*\\([a-zA-Z@]+)\s*=?\s*(\\[a-zA-Z@]+|\\?[^\s])/.exec(s.slice(i, i + 200));
      if (!m) return -1;
      const from = i + m[0].indexOf('\\') + 1;
      commands.push({ name: m[1]!, from, to: from + m[1]!.length, args: [], body: m[2]!, math: m[2]!.startsWith('\\'), def: { from: at, to: i + m[0].length } });
      return finish(i + m[0].length);
    }
    if (cmd === 'DeclareMathOperator' || cmd === 'DeclarePairedDelimiter' || cmd === 'DeclarePairedDelimiterX' || cmd === 'DeclarePairedDelimiterXPP') {
      const n = nameAt(i);
      if (!n) return -1;
      if (cmd === 'DeclareMathOperator') {
        const body = readGroup(s, n.end, 500);
        if (!body) return -1;
        commands.push({
          name: n.name, from: n.from, to: n.to, args: [], math: true, def: { from: at, to: body.end },
          body: `\\operatorname${s.slice(at, i).endsWith('*') ? '*' : ''}{${s.slice(body.from, body.to)}}`,
        });
        return finish(body.end);
      }
      const o = readOption(s, n.end, 20);
      const l = readGroup(s, o ? o.end : n.end, 500);
      const r = l && readGroup(s, l.end, 500);
      if (!l || !r) return -1;
      const simple = cmd === 'DeclarePairedDelimiter';
      commands.push({
        name: n.name, from: n.from, to: n.to, args: simple ? ['m'] : Array.from({ length: Number(o ? s.slice(o.from, o.to) : 1) || 1 }, () => 'm'),
        body: simple ? `\\left${s.slice(l.from, l.to).trim() || '.'} #1\\right${s.slice(r.from, r.to).trim() || '.'}` : null, math: simple, def: { from: at, to: r.end },
      });
      const rest = simple ? null : readGroup(s, r.end);
      return finish(rest ? rest.end : r.end);
    }
    if (/^(?:new|renew)environment$|^(?:New|Renew|Provide|Declare)DocumentEnvironment$|^NewEnviron$|^lstnewenvironment$/.test(cmd)) {
      const n = plainName(i);
      if (!n) return -1;
      let args: ArgSpec[] = [];
      let end = n.end;
      if (cmd.endsWith('DocumentEnvironment')) {
        const spec = readGroup(s, end, 500);
        if (!spec) return -1;
        args = parseSpec(s.slice(spec.from, spec.to));
        end = spec.end;
      } else ({ args, end } = counted(end));
      const first = readGroup(s, end);
      const last = first && cmd !== 'NewEnviron' ? readGroup(s, first.end) : first;
      if (!last) return -1;
      if (cmd === 'lstnewenvironment') scan.verbatimEnvs.push(n.name);
      envs.push({ name: n.name, from: n.from, to: n.to, args, title: null, def: { from: at, to: last.end } });
      return finish(last.end);
    }
    if (cmd === 'newtheorem' || cmd === 'newtcbtheorem' || cmd === 'spnewtheorem') {
      const n = plainName(cmd === 'newtcbtheorem' ? skipOptions(s, i) : i);
      if (!n) return -1;
      const title = readGroup(s, skipOptions(s, n.end), 500);
      if (!title) return -1;
      let end = title.end;
      if (cmd === 'newtcbtheorem') {
        const options = readGroup(s, end);
        const prefix = options && readGroup(s, options.end, 200);
        if (prefix) {
          scan.labelPrefixes.push(`${s.slice(prefix.from, prefix.to).trim()}:`);
          end = prefix.end;
        }
      } else end = skipOptions(s, end);
      envs.push({ name: n.name, from: n.from, to: n.to, args: [], title: readable(s.slice(title.from, title.to), 60), def: { from: at, to: end } });
      return finish(end);
    }
    if (cmd === 'declaretheorem') {
      const o = readOption(s, i);
      const n = plainName(o ? o.end : i);
      if (!n) return -1;
      const end = skipOptions(s, n.end);
      const title = /(?:name|title)\s*=\s*\{?([^,{}\]]+)/.exec(s.slice(at, end))?.[1]?.trim();
      for (const x of splitNames(s, n.from, n.to)) envs.push({ name: x.name, from: x.from, to: x.to, args: [], title: title ?? x.name, def: { from: at, to: end } });
      return finish(end);
    }
    if (cmd === 'DefineVerbatimEnvironment' || cmd === 'newminted') {
      const o = readOption(s, i);
      const n = plainName(o ? o.end : i);
      if (!n) return -1;
      const name = cmd === 'newminted' ? (o ? s.slice(o.from, o.to).trim() : `${n.name}code`) : n.name;
      scan.verbatimEnvs.push(name, `${name}*`);
      let end = n.end;
      for (let g = readGroup(s, end, 2000); g && end - i < 4000; g = readGroup(s, end, 2000)) end = g.end;
      envs.push({ name, from: n.from, to: n.to, args: [], title: null, def: { from: at, to: end } });
      return finish(end);
    }
    if (cmd === 'newif' || cmd === 'newlength' || cmd === 'newsavebox' || cmd === 'newdimen' || cmd === 'newcount' || cmd === 'newskip' || cmd === 'newtoks' || cmd === 'newbox') {
      const n = nameAt(i);
      if (!n) return -1;
      commands.push({ name: n.name, from: n.from, to: n.to, args: [], body: null, math: false, def: { from: at, to: n.end } });
      return finish(n.end);
    }
    if (cmd === 'newcolumntype') {
      const n = readGroup(s, i, 50);
      const body = n && readGroup(s, skipOptions(s, n.end), 2000);
      return body ? finish(body.end) : -1;
    }
    return -1;
  };

  const token = /\\(?:([a-zA-Z@]+)|[\s\S])|[{}$]|\n[ \t]*(?=\n)/g;
  for (let m = token.exec(s); m; m = token.exec(s)) {
    const at = m.index;
    const c = m[0][0];
    if (c === '{') {
      braces.push(at);
      continue;
    }
    if (c === '}') {
      const floor = stack.length > 0 ? stack[stack.length - 1]!.braces : 0;
      if (braces.length > floor) braces.pop();
      else if (!braceTrouble) braceTrouble = { from: at, to: at + 1 };
      continue;
    }
    if (c === '\n') {
      if (math && (math as { closer: string }).closer === '$') {
        const open: number = (math as { from: number }).from;
        problems.push({ code: 'math', severity: 'warning', from: open, to: open + 1, message: 'This “$” is not closed before the paragraph ends' });
        math = null;
      }
      continue;
    }
    if (c === '$') {
      const cur = math as { closer: string; depth: number; nested: boolean } | null;
      const dbl = s[at + 1] === '$';
      if (cur && braces.length > cur.depth) cur.nested = !cur.nested;
      else if (!cur) {
        openMath(at, at + (dbl ? 2 : 1), dbl ? '$$' : '$');
        if (dbl) token.lastIndex = at + 2;
      } else if (cur.closer === '$') closeMath(at, at + 1, null);
      else if (cur.closer === '$$' && dbl) {
        closeMath(at, at + 2, null);
        token.lastIndex = at + 2;
      }
      continue;
    }
    const cmd = m[1];
    if (!cmd) {
      const ch = m[0][1];
      const cur = math as { closer: string } | null;
      if (ch === '(' && !cur) openMath(at, at + 2, '\\)');
      else if (ch === '[' && !cur) openMath(at, at + 2, '\\]');
      else if (cur && cur.closer === m[0]) closeMath(at, at + 2, null);
      continue;
    }
    let i = token.lastIndex;

    if (cmd === 'begin') {
      const g = readGroup(s, i, 200);
      if (!g) continue;
      const name = s.slice(g.from, g.to).trim();
      if (isDynamic(name)) continue;
      let bodyFrom = g.end;
      const env: OpenEnv = { name, from: at, bodyFrom, braces: braces.length, labels: [], caption: '', option: '', conditional: conditional > 0 };
      if (conditional > 0) conditionalEnvs.add(name);
      stack.push(env);
      if (name === 'document') {
        scan.bodyFrom = g.end;
        braces.length = env.braces = 0;
      }
      const o = readOption(s, g.end);
      if (o) {
        env.option = s.slice(o.from, o.to);
        if (!MATH_ENVS.has(name)) optionLabel(o);
        const caption = /(?:^|[,\s])(?:caption|title)\s*=\s*(\{(?:[^{}]|\{[^{}]*\})*\}|[^,\]]+)/.exec(env.option);
        if (caption) env.caption = readable(caption[1]!);
        if (!MATH_ENVS.has(name)) bodyFrom = env.bodyFrom = o.end;
      }
      if (MATH_ENVS.has(name) && name !== 'subequations' && name !== 'subequations*' && !math) openMath(at, bodyFrom, `env:${name}`);
      token.lastIndex = bodyFrom;
      continue;
    }
    if (cmd === 'end') {
      const g = readGroup(s, i, 200);
      if (!g) continue;
      const name = s.slice(g.from, g.to).trim();
      if (isDynamic(name)) continue;
      token.lastIndex = g.end;
      if (conditional > 0) conditionalEnvs.add(name);
      const cur = math as { closer: string } | null;
      if (cur && cur.closer === `env:${name}`) closeMath(at, g.end, name);
      const k = stack.map((e) => e.name).lastIndexOf(name);
      if (k < 0) {
        envTrouble.push({ env: name, from: at, to: g.end, message: `\\end{${name}} without a matching \\begin{${name}}` });
        continue;
      }
      while (stack.length > k + 1) {
        const open = stack.pop()!;
        envTrouble.push({ env: open.name, from: open.from, to: open.bodyFrom, message: `\\begin{${open.name}} is not closed before \\end{${name}}` });
      }
      const e = stack.pop()!;
      if (braces.length > e.braces) {
        braceTrouble ??= { from: braces[e.braces]!, to: braces[e.braces]! + 1 };
        braces.length = e.braces;
      }
      closeEnv(e, at, g.end);
      continue;
    }
    if (isConditional(cmd)) {
      conditional++;
      continue;
    }
    if (cmd === 'fi') {
      conditional = Math.max(0, conditional - 1);
      continue;
    }
    if (LABEL_COMMANDS.has(cmd)) {
      const g = readGroup(s, skipOptions(s, i), 500);
      if (!g) continue;
      const n = splitNames(s, g.from, g.to, false)[0];
      if (n && !isDynamic(n.name)) addLabel(n.name, n.from, n.to);
      token.lastIndex = g.end;
      continue;
    }
    if (REF_COMMANDS.has(cmd)) {
      if (s[i] === '*') i++;
      const g = readGroup(s, skipOptions(s, i), 2000);
      if (!g) continue;
      addUses(refs, cmd, g, MULTI_REF.test(cmd));
      token.lastIndex = g.end;
      const second = RANGE_REF.test(cmd) ? readGroup(s, g.end, 500) : null;
      if (second) {
        addUses(refs, cmd, second, false);
        token.lastIndex = second.end;
      }
      continue;
    }
    if (cmd === 'hyperref') {
      const o = readOption(s, i, 500);
      if (o && s[i] === '[') {
        addUses(refs, cmd, o, false);
        token.lastIndex = o.end;
      }
      continue;
    }
    if (CITE_COMMANDS.has(cmd)) {
      if (s[i] === '*') i++;
      let g = readGroup(s, skipOptions(s, i));
      if (!g) continue;
      addUses(cites, cmd, g, true);
      token.lastIndex = g.end;
      while (MULTI_CITE.test(cmd) && (g = readGroup(s, skipOptions(s, g.end)))) {
        addUses(cites, cmd, g, true);
        token.lastIndex = g.end;
      }
      continue;
    }
    if (cmd in LEVELS) {
      if (s[i] === '*') i++;
      const g = readGroup(s, skipOptions(s, i), 5000);
      if (!g) continue;
      const title = readable(s.slice(g.from, g.to));
      heading = { title, at };
      headings.push({ level: LEVELS[cmd]!, title, from: at, to: g.end });
      continue;
    }
    if (cmd === 'caption' || cmd === 'captionof' || cmd === 'subcaption') {
      if (s[i] === '*') i++;
      if (cmd === 'captionof') i = readGroup(s, i, 100)?.end ?? i;
      const g = readGroup(s, skipOptions(s, i));
      if (!g) continue;
      const kind = (n: string) => ['figure', 'table', 'listing', 'algorithm'].includes(envKind(n) ?? '');
      const holder = [...stack].reverse().find((e) => kind(e.name)) ?? stack[stack.length - 1];
      if (holder) holder.caption = readable(s.slice(g.from, g.to));
      continue;
    }
    if (cmd === 'bibitem') {
      const g = readGroup(s, skipOptions(s, i), 500);
      if (!g) continue;
      const n = splitNames(s, g.from, g.to, false)[0];
      const stop = s.slice(g.end, g.end + 1000).search(/\\bibitem|\\end\{thebib|\n\s*\n/);
      if (n && !isDynamic(n.name)) scan.bibItems.push({ ...n, cmd, text: readable(s.slice(g.end, g.end + (stop < 0 ? 1000 : stop)).replace(/\\newblock/g, ''), 300) });
      token.lastIndex = g.end;
      continue;
    }
    if (cmd === 'entry' && /\.bbl$/i.test(path)) {
      const g = readGroup(s, i, 500);
      if (g) scan.bibItems.push({ name: s.slice(g.from, g.to), from: g.from, to: g.to, cmd, text: '' });
      continue;
    }
    if (cmd === 'IfFileExists') {
      const g = readGroup(s, i, 500);
      if (g) ifFileExists.add(s.slice(g.from, g.to).trim());
      continue;
    }
    if (cmd in INCLUDES) {
      const kind = INCLUDES[cmd]!;
      if (s[i] === '*') i++;
      const o = readOption(s, i);
      const g = readGroup(s, skipOptions(s, i), 5000);
      if (!g) {
        const bare = cmd === 'input' ? /^[ \t]+([^\s{}\\%]+)/.exec(s.slice(i, i + 300)) : null;
        if (bare) addInclude('tex', cmd, { from: i + bare[0].length - bare[1]!.length, to: i + bare[0].length }, false);
        continue;
      }
      if (cmd === 'documentclass') {
        scan.documentClass ??= { name: s.slice(g.from, g.to).trim(), options: o ? s.slice(o.from, o.to) : '' };
      }
      if (cmd === 'InputIfFileExists') ifFileExists.add(s.slice(g.from, g.to).trim());
      if (kind === 'asset' && o) optionLabel(o);
      addInclude(kind, cmd, g, kind === 'bib' || kind === 'package');
      token.lastIndex = g.end;
      continue;
    }
    if (cmd === 'import' || cmd === 'subimport' || cmd === 'includefrom' || cmd === 'subincludefrom' || cmd === 'inputminted') {
      const a = readGroup(s, skipOptions(s, i), 500);
      const b = a && readGroup(s, a.end, 500);
      if (!a || !b) continue;
      if (cmd === 'inputminted') addInclude('asset', cmd, b, false);
      else addInclude('tex', cmd, b, false, s.slice(a.from, a.to).trim());
      token.lastIndex = b.end;
      continue;
    }
    if (cmd === 'graphicspath') {
      const g = readGroup(s, i, 5000);
      if (!g) continue;
      for (const p of s.slice(g.from, g.to).matchAll(/\{([^{}]*)\}/g)) if (!isDynamic(p[1]!)) scan.graphicsPaths.push(p[1]!.trim());
      token.lastIndex = g.end;
      continue;
    }
    if (cmd === 'externaldocument') {
      scan.externalLabels = true;
      continue;
    }
    if (/^(?:new|renew|provide|New|Renew|Provide|Declare|declare|Define|lstnew|spnew)|def$|^let$/.test(cmd)) {
      const end = define(cmd, at, i);
      if (end > 0) token.lastIndex = end;
    }
  }

  while (stack.length > 0) {
    const e = stack.pop()!;
    closeEnv(e, s.length, s.length);
    envTrouble.push({ env: e.name, from: e.from, to: e.bodyFrom, message: `\\begin{${e.name}} is never closed` });
  }
  if (!braceTrouble && braces.length > 0) braceTrouble = { from: braces[0]!, to: braces[0]! + 1 };
  if (math && (math as { closer: string }).closer === '$') {
    const open: number = (math as { from: number }).from;
    problems.push({ code: 'math', severity: 'warning', from: open, to: open + 1, message: 'This “$” is not closed before the file ends' });
  }

  for (const inc of includes) if (ifFileExists.has(inc.target)) inc.conditional = true;
  if (!/\.(tex|ltx)$/i.test(path) || masked.exotic) problems.length = 0;
  else {
    const split = includes.some((x) => x.kind === 'tex');
    envTrouble = envTrouble.filter((e) => !conditionalEnvs.has(e.env) && !(e.env === 'document' && split));
    for (const e of envTrouble.slice(0, 5)) problems.push({ code: 'environment', severity: 'error', from: e.from, to: e.to, message: e.message });
    const b = braceTrouble as Span | null;
    if (b && envTrouble.length === 0) {
      problems.push({ ...b, code: 'brace', severity: 'error', message: s[b.from] === '{' ? 'This “{” is never closed' : 'This “}” has no matching “{”' });
    }
  }
  maths.sort((a, b) => a.from - b.from);
  if (scan.embedded.some((f) => /\.bib$/i.test(f.name))) {
    const bib = parseBib(text.replace(/[^\n]/g, (ch, at: number) => (scan.embedded.some((f) => /\.bib$/i.test(f.name) && at >= f.from && at < f.to) ? ch : ' ')));
    scan.bib = { ...bib, errors: [] };
  }
  return scan;
}

/** The innermost math region around `pos`, delimiters included. */
export function mathAt(scan: FileScan, pos: number): MathRegion | null {
  for (const r of scan.maths) {
    if (r.from > pos) return null;
    if (pos <= r.to) return r;
  }
  return null;
}

/** Environments open at `pos`, innermost last (used to complete `\end{`). */
export function openEnvs(masked: string, pos: number): EnvRegion[] {
  const open: EnvRegion[] = [];
  for (const m of masked.slice(0, pos).matchAll(/\\(begin|end)\s*\{([^{}\n]*)\}/g)) {
    if (m[1] === 'begin') open.push({ name: m[2]!, from: m.index, to: m.index + m[0].length });
    else {
      const i = open.map((e) => e.name).lastIndexOf(m[2]!);
      if (i >= 0) open.length = i;
    }
  }
  return open;
}
