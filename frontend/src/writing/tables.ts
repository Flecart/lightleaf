/**
 * Tables as data: parse the table around the cursor (LaTeX `tabular`, Typst `table(…)`, Markdown pipes),
 * edit it as a grid, and write it back.
 *
 * The rule of this module is that nothing is ever lost. The parser only accepts constructs the model holds, and
 * then proves it: the parsed table is rendered again and must equal the original apart from white space.
 * Anything else (`\multicolumn`, `\cline`, comments, nested environments, `table.cell`, …) is refused with a
 * reason. Saving replaces only the tabular, the caption and the label; the rest of a float stays as it is.
 */
import type { Dialect } from './dialect';

export type Align = 'left' | 'center' | 'right';
export type RuleStyle = 'booktabs' | 'grid' | 'plain' | 'custom';

export interface Column {
  /** Null when the column's alignment is something else than the three plain ones. */
  align: Align | null;
  /** LaTeX: the column specifier (`l`, `>{…}p{3cm}`). Typst: the width (`auto`, `1fr`). */
  spec: string;
}

export interface Table {
  dialect: Dialect;
  /** Cell contents, as source text. */
  rows: string[][];
  cols: Column[];
  /** LaTeX: what stands around the column specifiers (`|`, `@{}`); one more than there are columns. */
  seps: string[];
  /** Rules before each row and after the last one, as source. */
  gaps: string[][];
  /** LaTeX: how each row ends (`\\`, `\\[2pt]`, or nothing for the last one). */
  ends: string[];
  header: boolean;
  /** LaTeX: environment name. */
  env: string;
  /** LaTeX: arguments in front of the column specifiers (`[t]`, `{\textwidth}`). */
  args: string;
  /** Typst: named arguments in source order. */
  named: { name: string; value: string }[];
  /** Typst: the columns as parsed; while they are unchanged, `columns:` and `align:` keep their source text. */
  colsKey: string;
}

export interface Span {
  from: number;
  to: number;
  text: string;
}

export interface FoundTable {
  kind: 'table';
  from: number;
  to: number;
  /** The part that holds the grid itself. */
  grid: Span;
  table: Table;
  /** The table sits in a float or figure, so it can have a caption and a label. */
  floating: boolean;
  caption: Span | null;
  /** Where to add a caption or a label that is not there yet, and what to put around it. */
  captionAt: { pos: number; before: string; after: string } | null;
  label: Span | null;
  labelAt: { pos: number; before: string; after: string } | null;
}

export interface RefusedTable {
  kind: 'refused';
  from: number;
  to: number;
  reason: string;
}

export interface Change {
  from: number;
  to: number;
  insert: string;
}

class Refusal extends Error {}
const refuse = (reason: string): never => {
  throw new Refusal(reason);
};

const LATEX_LETTER: Record<Align, string> = { left: 'l', center: 'c', right: 'r' };
const LATEX_PREFIX: Record<Align, string> = {
  left: '>{\\raggedright\\arraybackslash}',
  center: '>{\\centering\\arraybackslash}',
  right: '>{\\raggedleft\\arraybackslash}',
};
const ALIGNS: Align[] = ['left', 'center', 'right'];

export function newTable(dialect: Dialect, rows: number, cols: number): Table {
  const t: Table = {
    dialect,
    rows: Array.from({ length: rows }, () => Array<string>(cols).fill('')),
    cols: Array.from({ length: cols }, () => freshColumn(dialect)),
    seps: Array<string>(cols + 1).fill(''),
    gaps: Array.from({ length: rows + 1 }, () => []),
    ends: Array<string>(rows).fill('\\\\'),
    header: true,
    env: 'tabular',
    args: '',
    named: [],
    colsKey: '',
  };
  return setStyle(t, 'booktabs');
}

const freshColumn = (dialect: Dialect): Column => ({ align: 'left', spec: dialect === 'typst' ? 'auto' : 'l' });

const clone = (t: Table): Table => structuredClone(t);

const ruleOf = (t: Table) => (t.dialect === 'typst' ? 'table.hline()' : '\\hline');

export function styleOf(t: Table): RuleStyle {
  if (t.dialect === 'markdown') return 'plain';
  const inner = t.gaps.slice(1, -1);
  const first = t.gaps[0]!.join('');
  const last = t.gaps[t.gaps.length - 1]!.join('');
  const none = t.gaps.every((g) => g.length === 0);
  if (t.dialect === 'typst') {
    const stroke = t.named.find((n) => n.name === 'stroke')?.value;
    if (stroke === undefined) return none ? 'grid' : 'custom';
    if (stroke !== 'none') return 'custom';
    if (none) return 'plain';
    const rule = ruleOf(t);
    const body = t.header ? inner.slice(1) : inner;
    const head = !t.header || inner.length === 0 || inner[0]!.join('') === rule;
    return first === rule && last === rule && head && body.every((g) => g.length === 0) ? 'booktabs' : 'custom';
  }
  const bars = t.seps.some((s) => s.includes('|'));
  if (none && !bars) return 'plain';
  const body = t.header ? inner.slice(1) : inner;
  const head = !t.header || inner.length === 0 || inner[0]!.join('') === '\\midrule';
  if (first === '\\toprule' && last === '\\bottomrule' && !bars && head && body.every((g) => g.length === 0)) return 'booktabs';
  if (t.seps.every((s) => s === '|') && first === '\\hline' && last === '\\hline' && inner.every((g) => /^(\\hline)+$/.test(g.join('')))) {
    return 'grid';
  }
  return 'custom';
}

export function setStyle(t0: Table, style: RuleStyle): Table {
  const t = clone(t0);
  if (style === 'custom' || t.dialect === 'markdown') return t;
  const n = t.rows.length;
  if (t.dialect === 'typst') {
    t.named = t.named.filter((a) => a.name !== 'stroke');
    if (style !== 'grid') t.named.push({ name: 'stroke', value: 'none' });
    const rule = ruleOf(t);
    t.gaps = t.gaps.map((_, i) => (style === 'booktabs' && (i === 0 || i === n || (i === 1 && t.header)) ? [rule] : []));
    return t;
  }
  t.seps = t.seps.map((s) => (style === 'grid' ? '|' : s.replaceAll('|', '')));
  t.gaps = t.gaps.map((_, i) => {
    if (style === 'plain') return [];
    if (style === 'grid') return i === 1 && t.header && n > 1 ? ['\\hline', '\\hline'] : ['\\hline'];
    if (i === 0) return ['\\toprule'];
    if (i === n) return ['\\bottomrule'];
    return i === 1 && t.header ? ['\\midrule'] : [];
  });
  if (style !== 'plain' && n > 0 && t.ends[n - 1] === '') t.ends[n - 1] = '\\\\';
  return t;
}

export function setHeader(t0: Table, header: boolean): Table {
  if (t0.dialect === 'markdown') return t0;
  const style = styleOf(t0);
  const t = clone(t0);
  t.header = header;
  return style === 'custom' ? t : setStyle(t, style);
}

/** Inserts an empty row in front of row `at` (`at` = number of rows: at the end). */
export function insertRow(t0: Table, at: number): Table {
  const t = clone(t0);
  const n = t.rows.length;
  t.rows.splice(at, 0, Array<string>(t.cols.length).fill(''));
  if (at === n && n > 0 && t.ends[n - 1] === '') t.ends[n - 1] = '\\\\';
  t.ends.splice(at, 0, '\\\\');
  const everyRow = n > 1 && t.gaps.slice(1, -1).every((g) => g.length > 0);
  const fill = styleOf(t0) === 'grid' && t.dialect === 'latex' ? ['\\hline'] : everyRow && n > 2 ? [...t.gaps[n - 1]!] : [];
  // keep: the rule under the header stays under the header, and the closing rule stays last.
  t.gaps.splice(at === n ? n : at === 0 ? Math.min(1, n) : at + 1, 0, fill);
  // keep: a lone header row has no rule below it yet; it gets one with the first row that follows.
  const style = styleOf(t0);
  return n === 1 && t.header && style !== 'custom' ? setStyle(t, style) : t;
}

export function removeRow(t0: Table, at: number): Table {
  if (t0.rows.length <= 1) return t0;
  const t = clone(t0);
  const last = at === t.rows.length - 1;
  t.rows.splice(at, 1);
  t.ends.splice(at, 1);
  t.gaps.splice(last ? at : at + 1, 1);
  return t;
}

export function moveRow(t0: Table, at: number, by: number): Table {
  const to = at + by;
  if (to < 0 || to >= t0.rows.length) return t0;
  const t = clone(t0);
  t.rows.splice(to, 0, ...t.rows.splice(at, 1));
  return t;
}

export function insertCol(t0: Table, at: number): Table {
  const t = clone(t0);
  for (const r of t.rows) r.splice(at, 0, '');
  t.cols.splice(at, 0, freshColumn(t.dialect));
  const bars = t.dialect === 'latex' && t.seps.length > 1 && t.seps.every((s) => s === '|');
  t.seps.splice(at === t.cols.length - 1 ? at : at + 1, 0, bars ? '|' : '');
  return t;
}

export function removeCol(t0: Table, at: number): Table {
  if (t0.cols.length <= 1) return t0;
  const t = clone(t0);
  for (const r of t.rows) r.splice(at, 1);
  t.seps.splice(at === t.cols.length - 1 ? at : at + 1, 1);
  t.cols.splice(at, 1);
  return t;
}

export function moveCol(t0: Table, at: number, by: number): Table {
  const to = at + by;
  if (to < 0 || to >= t0.cols.length) return t0;
  const t = clone(t0);
  for (const r of t.rows) r.splice(to, 0, ...r.splice(at, 1));
  t.cols.splice(to, 0, ...t.cols.splice(at, 1));
  return t;
}

export function setAlign(t0: Table, col: number, align: Align): Table {
  const t = clone(t0);
  const c = t.cols[col]!;
  c.align = align;
  if (t.dialect === 'latex') {
    const box = /(?:[pmb]\{|X)/.exec(stripPrefix(c.spec));
    c.spec = box ? LATEX_PREFIX[align] + stripPrefix(c.spec) : LATEX_LETTER[align];
  }
  return t;
}

/** Writes a block of plain cells into the table from `row`/`col` on, growing it as needed. */
export function pasteCells(t0: Table, row: number, col: number, cells: string[][]): Table {
  let t = clone(t0);
  const width = Math.max(...cells.map((r) => r.length));
  while (t.cols.length < col + width) t = insertCol(t, t.cols.length);
  while (t.rows.length < row + cells.length) t = insertRow(t, t.rows.length);
  cells.forEach((r, i) => r.forEach((c, j) => (t.rows[row + i]![col + j] = c)));
  return t;
}

/** A table of the same kind and style with these cells instead. */
export function replaceCells(t: Table, cells: string[][]): Table {
  const style = styleOf(t);
  const fresh: Table = { ...newTable(t.dialect, 1, 1), header: t.header, env: t.env, args: t.args, named: t.named.filter((a) => a.name !== 'align') };
  return pasteCells(setStyle(fresh, style === 'custom' ? 'booktabs' : style), 0, 0, cells);
}

/** Tab-separated (spreadsheets), comma- or semicolon-separated text, with `"` quoting. */
export function parseDelimited(text: string): string[][] {
  const src = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  const line = src.slice(0, src.indexOf('\n') < 0 ? undefined : src.indexOf('\n'));
  const count = (c: string) => line.split(c).length;
  const sep = src.includes('\t') ? '\t' : count(';') > 1 && count(';') >= count(',') ? ';' : ',';
  const rows: string[][] = [[]];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (src[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === sep || c === '\n') {
      rows[rows.length - 1]!.push(cell.trim());
      cell = '';
      if (c === '\n') rows.push([]);
    } else cell += c;
  }
  rows[rows.length - 1]!.push(cell.trim());
  return rows.map((r) => r.map((c) => c.replace(/\s*\n\s*/g, ' ')));
}

/** Escapes what would otherwise split the cell or cut the row short. */
export function fixCell(dialect: Dialect, text: string): string {
  const s = text.replace(/\s*\n\s*/g, ' ').trim();
  if (dialect === 'typst') return s;
  if (dialect === 'markdown') return replaceUnescaped(s, '|', '\\|', false);
  return replaceUnescaped(replaceUnescaped(s, '%', '\\%', false), '&', '\\&', true);
}

function replaceUnescaped(s: string, char: string, by: string, topLevel: boolean): string {
  let out = '';
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '\\') {
      out += c + (s[i + 1] ?? '');
      i++;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') depth--;
    out += c === char && (!topLevel || depth <= 0) ? by : c;
  }
  return out;
}

/** Why this text cannot be a cell, or null when it can. */
export function cellProblem(dialect: Dialect, text: string): string | null {
  if (/(^|[^\\])(\\\\)*\\$/.test(text)) return 'ends with a backslash';
  if (dialect === 'markdown') return null;
  const [open, close] = dialect === 'latex' ? ['{', '}'] : ['[', ']'];
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\\') {
      if (dialect === 'latex' && text[i + 1] === '\\' && depth === 0) return 'has a line break \\\\ (put it in \\makecell{…})';
      i++;
    } else if (c === open) depth++;
    else if (c === close && --depth < 0) return `has an unmatched ${close}`;
  }
  if (depth > 0) return `has an unmatched ${open}`;
  if (dialect === 'typst' && /(?<!:)\/\/|\/\*/.test(text)) return 'contains a comment';
  return null;
}

function columnsAligned(rows: string[][], n: number): number[] {
  return Array.from({ length: n }, (_, j) => Math.min(40, Math.max(0, ...rows.map((r) => (r[j] ?? '').length))));
}

function renderLatex(t: Table, indent: string): string {
  const spec = t.seps.map((s, i) => s + (t.cols[i]?.spec ?? '')).join('');
  const widths = columnsAligned(t.rows, t.cols.length);
  const lines = [`\\begin{${t.env}}${t.args}{${spec}}`];
  const rule = (i: number) => t.gaps[i]!.length > 0 && lines.push(`${indent}  ${t.gaps[i]!.join(' ')}`);
  t.rows.forEach((r, i) => {
    rule(i);
    const cells = r.map((c, j) => (j === r.length - 1 ? c : c.padEnd(widths[j]!)));
    lines.push(`${indent}  ${cells.join(' & ')} ${t.ends[i]!}`.trimEnd());
  });
  rule(t.rows.length);
  lines.push(`${indent}\\end{${t.env}}`);
  return lines.join('\n');
}

const colsKeyOf = (t: Table) => JSON.stringify(t.cols);

function renderTypst(t: Table, indent: string): string {
  const pad = `${indent}  `;
  const lines = ['table('];
  const same = t.colsKey !== '' && t.colsKey === colsKeyOf(t);
  const named = t.named.filter((a) => same || (a.name !== 'columns' && a.name !== 'align'));
  if (!same) {
    const align = t.named.find((a) => a.name === 'align')?.value;
    if (t.cols.every((c) => c.align === null) && align !== undefined) named.unshift({ name: 'align', value: align });
    else if (t.cols.some((c) => c.align !== null && c.align !== 'left')) {
      named.unshift({ name: 'align', value: `(${t.cols.map((c) => c.align ?? 'auto').join(', ')}${t.cols.length === 1 ? ',' : ''})` });
    }
    const plain = t.cols.every((c) => c.spec === 'auto');
    named.unshift({
      name: 'columns',
      value: plain ? String(t.cols.length) : `(${t.cols.map((c) => c.spec).join(', ')}${t.cols.length === 1 ? ',' : ''})`,
    });
  }
  for (const a of named) lines.push(`${pad}${a.name}: ${a.value},`);
  const widths = columnsAligned(t.rows, t.cols.length).map((w) => w + 3);
  t.rows.forEach((r, i) => {
    for (const g of t.gaps[i]!) lines.push(`${pad}${g},`);
    if (i === 0 && t.header) lines.push(`${pad}table.header(${r.map((c) => `[${c}]`).join(', ')}),`);
    else lines.push(pad + r.map((c, j) => (j === r.length - 1 ? `[${c}],` : `[${c}],`.padEnd(widths[j]!))).join(' '));
  });
  for (const g of t.gaps[t.rows.length]!) lines.push(`${pad}${g},`);
  lines.push(`${indent})`);
  return lines.join('\n');
}

function renderMarkdown(t: Table, indent: string): string {
  const widths = columnsAligned(t.rows, t.cols.length).map((w) => Math.max(3, w));
  const row = (cells: string[]) => `| ${cells.map((c, j) => c.padEnd(widths[j]!)).join(' | ')} |`;
  const bar = t.cols.map((c, j) => {
    const w = widths[j]!;
    if (c.align === 'center') return `:${'-'.repeat(w - 2)}:`;
    if (c.align === 'right') return `${'-'.repeat(w - 1)}:`;
    return c.align === 'left' ? `:${'-'.repeat(w - 1)}` : '-'.repeat(w);
  });
  return [row(t.rows[0]!), `| ${bar.join(' | ')} |`, ...t.rows.slice(1).map(row)].join(`\n${indent}`);
}

/** The grid on its own: a `tabular`, a `table(…)` call, or the pipe table. */
export function renderGrid(t: Table, indent = ''): string {
  if (t.dialect === 'latex') return renderLatex(t, indent);
  return t.dialect === 'typst' ? renderTypst(t, indent) : renderMarkdown(t, indent);
}

export interface FloatOptions {
  float: boolean;
  caption: string;
  label: string;
  placement: string;
}

/** A complete new table, with its float, caption and label. */
export function renderNew(t: Table, o: FloatOptions, indent = ''): string {
  if (t.dialect === 'markdown') return renderMarkdown(t, indent);
  if (t.dialect === 'typst') {
    if (!o.float) return `#${renderTypst(t, indent)}`;
    const lines = ['#figure(', `${indent}  ${renderTypst(t, `${indent}  `)},`];
    if (o.placement) lines.push(`${indent}  placement: ${o.placement},`);
    if (o.caption) lines.push(`${indent}  caption: [${o.caption}],`);
    lines.push(`${indent})${o.label ? ` <${o.label}>` : ''}`);
    return lines.join('\n');
  }
  if (!o.float) return renderLatex(t, indent);
  const lines = [`\\begin{table}${o.placement ? `[${o.placement}]` : ''}`, '  \\centering'];
  if (o.caption) lines.push(`  \\caption{${o.caption}}`);
  if (o.label) lines.push(`  \\label{${o.label}}`);
  lines.push(`  ${renderLatex(t, `${indent}  `)}`, '\\end{table}');
  return lines.map((l, i) => (i === 0 ? l : indent + l)).join('\n');
}

/** LaTeX packages this table needs. */
export function packagesFor(t: Table): string[] {
  if (t.dialect !== 'latex') return [];
  const out: string[] = [];
  if (t.gaps.flat().some((g) => /\\(top|mid|bottom)rule|\\addlinespace/.test(g))) out.push('booktabs');
  if (t.env === 'tabularx') out.push('tabularx');
  else if (t.cols.some((c) => /[><]\{|^m\{|^b\{/.test(c.spec))) out.push('array');
  return out;
}

const VERBATIM = /\\begin\{(verbatim\*?|Verbatim|lstlisting|minted|comment)\}[\s\S]*?\\end\{\1\}/g;

/** The text with comments and verbatim code blanked out, at unchanged offsets. */
function maskLatex(text: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  return text.replace(VERBATIM, blank).replace(/(?<!\\)((?:\\\\)*)%.*/g, (m, esc: string) => esc + blank(m.slice(esc.length)));
}

/** The index just past the group that opens at `i`, or -1. */
function groupEnd(s: string, i: number, open = '{', close = '}'): number {
  let depth = 0;
  for (let k = i; k < s.length; k++) {
    const c = s[k]!;
    if (c === '\\') k++;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return k + 1;
  }
  return -1;
}

const TABULARS = new Set(['tabular', 'tabular*', 'tabularx']);
const OTHER_TABLES = new Set(['longtable', 'longtblr', 'tblr', 'tabu', 'longtabu', 'tabulary', 'supertabular', 'xltabular', 'NiceTabular', 'array']);
const FLOATS = new Set(['table', 'table*', 'wraptable', 'sidewaystable', 'sidewaystable*', 'margintable']);
/** Constructs that a plain grid cannot hold. */
const UNSUPPORTED =
  /\\(multicolumn|multirow|cline|cmidrule|specialrule|hhline|hdashline|cdashline|rowcolor|cellcolor|noalign|endhead|endfoot|endfirsthead|endlastfoot|verb|begin|input|include|ifx?|newcommand|def|tabularnewline|cr)(?![A-Za-z])/;

function expandStars(spec: string): string {
  for (let guard = 0; guard < 20; guard++) {
    const m = /\*\s*\{(\d+)\}\s*\{/.exec(spec);
    if (!m) return spec;
    const open = m.index + m[0].length - 1;
    const end = groupEnd(spec, open);
    if (end < 0 || Number(m[1]) > 60) break;
    spec = spec.slice(0, m.index) + spec.slice(open + 1, end - 1).repeat(Number(m[1])) + spec.slice(end);
  }
  return refuse('its column specification is too complex');
}

function stripPrefix(spec: string): string {
  let s = spec;
  while (s.startsWith('>{')) s = s.slice(groupEnd(s, 1));
  return s;
}

function parseColSpec(spec: string): { cols: Column[]; seps: string[] } {
  const cols: Column[] = [];
  const seps = [''];
  let prefix = '';
  let i = 0;
  const group = () => {
    while (/\s/.test(spec[i] ?? '')) i++;
    if (spec[i] !== '{') refuse('its column specification is not understood');
    const end = groupEnd(spec, i);
    if (end < 0) refuse('its column specification is not understood');
    const g = spec.slice(i, end);
    i = end;
    return g;
  };
  while (i < spec.length) {
    const c = spec[i]!;
    i++;
    if (/\s/.test(c)) continue;
    if (c === '|') seps[seps.length - 1] += c;
    else if (c === '@' || c === '!') seps[seps.length - 1] += c + group();
    else if (c === '>') prefix += c + group();
    else if (c === '<') {
      if (cols.length === 0 || seps[seps.length - 1] !== '') refuse('its column specification is not understood');
      cols[cols.length - 1]!.spec += c + group();
      cols[cols.length - 1]!.align = null;
    } else if (/[A-Za-z]/.test(c)) {
      let s = c;
      if (spec[i] === '[') {
        const end = groupEnd(spec, i, '[', ']');
        if (end < 0) refuse('its column specification is not understood');
        s += spec.slice(i, end);
        i = end;
      }
      while (/\s/.test(spec[i] ?? '')) i++;
      while (spec[i] === '{') s += group();
      const plain = prefix === '' ? ALIGNS.find((a) => LATEX_LETTER[a] === s) : ALIGNS.find((a) => LATEX_PREFIX[a] === prefix);
      cols.push({ align: plain ?? null, spec: prefix + s });
      seps.push('');
      prefix = '';
    } else refuse('its column specification is not understood');
  }
  if (prefix || cols.length === 0) refuse('its column specification is not understood');
  return { cols, seps };
}

const squash = (s: string) => s.replace(/\s+/g, '');

function parseLatexGrid(src: string, masked: string): Table {
  const head = /^\\begin\{(tabular\*?|tabularx)\}/.exec(src)!;
  const env = head[1]!;
  const tail = `\\end{${env}}`;
  const inner = src.slice(head[0].length, src.length - tail.length);
  if (inner !== masked.slice(head[0].length, src.length - tail.length)) refuse('it contains comments');
  const bad = UNSUPPORTED.exec(inner);
  if (bad) refuse(`it uses \\${bad[1]}`);

  let i = 0;
  const skip = () => {
    while (/\s/.test(inner[i] ?? '')) i++;
  };
  let args = '';
  const take = (open: string, close: string) => {
    skip();
    if (inner[i] !== open) return;
    const end = groupEnd(inner, i, open, close);
    if (end < 0) refuse('its braces do not match');
    args += inner.slice(i, end);
    i = end;
  };
  if (env !== 'tabular') take('{', '}');
  take('[', ']');
  skip();
  const specEnd = inner[i] === '{' ? groupEnd(inner, i) : -1;
  if (specEnd < 0) refuse('its column specification is missing');
  const spec = expandStars(inner.slice(i + 1, specEnd - 1));
  const { cols, seps } = parseColSpec(spec);
  const body = inner.slice(specEnd);

  const rows: string[][] = [];
  const ends: string[] = [];
  const gaps: string[][] = [[]];
  let row: string[] = [];
  let start = 0;
  let depth = 0;
  const cell = (end: number) => {
    const raw = body.slice(start, end).trim();
    if (/\n\s*\n/.test(raw)) refuse('a cell contains a blank line');
    return raw.replace(/\s*\n\s*/g, ' ');
  };
  for (let k = 0; k < body.length; ) {
    const c = body[k]!;
    if (c === '\\') {
      if (body[k + 1] === '\\' && depth === 0) {
        row.push(cell(k));
        const m = /^\\\\\*?(\s*\[[^\]]*\])?/.exec(body.slice(k))!;
        rows.push(row);
        ends.push(squash(m[0]));
        gaps.push([]);
        row = [];
        k += m[0].length;
        start = k;
        continue;
      }
      const rule = /^\\(hline|toprule|midrule|bottomrule|addlinespace)(?![A-Za-z])(\s*\[[^\]]*\])?/.exec(body.slice(k));
      if (rule) {
        if (depth > 0 || row.length > 0 || body.slice(start, k).trim() !== '') refuse('a rule is in the middle of a row');
        gaps[gaps.length - 1]!.push(squash(rule[0]));
        k += rule[0].length;
        start = k;
        continue;
      }
      k += 2;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      if (--depth < 0) refuse('its braces do not match');
    } else if (c === '&' && depth === 0) {
      row.push(cell(k));
      start = k + 1;
    }
    k++;
  }
  if (depth !== 0) refuse('its braces do not match');
  const rest = cell(body.length);
  if (row.length > 0 || rest !== '') {
    if (gaps[gaps.length - 1]!.length > 0 && row.length === 0 && rest === '') refuse('it ends in an unusual way');
    rows.push([...row, rest]);
    ends.push('');
    gaps.push([]);
  }
  if (rows.length === 0) refuse('it has no rows');
  if (rows.some((r) => r.length > cols.length)) refuse('a row has more cells than there are columns');

  const inner1 = gaps.slice(1, -1);
  const header = inner1.length > 0 && inner1[0]!.length > 0 && (inner1.length === 1 || inner1.slice(1).some((g) => g.join('') !== inner1[0]!.join('')));
  const t: Table = { dialect: 'latex', rows, cols, seps, gaps, ends, header, env, args, named: [], colsKey: '' };
  const original = head[0] + inner.slice(0, i) + `{${spec}}` + body + tail;
  if (squash(renderLatex(t, '')) !== squash(original)) refuse('it uses a layout the visual editor does not understand');
  t.rows = rows.map((r) => [...r, ...Array<string>(cols.length - r.length).fill('')]);
  return t;
}

interface EnvRange {
  name: string;
  from: number;
  /** After `\begin{name}`. */
  body: number;
  /** Start of `\end{name}`. */
  bodyEnd: number;
  to: number;
}

function environments(masked: string): EnvRange[] {
  const out: EnvRange[] = [];
  const open: EnvRange[] = [];
  for (const m of masked.matchAll(/\\(begin|end)\{([^{}\n]*)\}/g)) {
    const at = m.index;
    if (m[1] === 'begin') open.push({ name: m[2]!, from: at, body: at + m[0].length, bodyEnd: -1, to: -1 });
    else {
      const k = open.map((e) => e.name).lastIndexOf(m[2]!);
      if (k < 0) continue;
      const e = open[k]!;
      open.length = k;
      out.push({ ...e, bodyEnd: at, to: at + m[0].length });
    }
  }
  return out;
}

const lineIndent = (text: string, pos: number) => /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', pos - 1) + 1))![0];

/** The only `\name{…}` in the given ranges, `null` when there is none and `undefined` when there are several. */
function onlyCommand(text: string, masked: string, name: string, float: EnvRange, grid: EnvRange): (Span & { end: number }) | null | undefined {
  const found: (Span & { end: number })[] = [];
  for (const m of masked.matchAll(new RegExp(`\\\\${name}(?![A-Za-z])\\*?\\s*(?:\\[[^\\]]*\\]\\s*)?\\{`, 'g'))) {
    if (m.index < float.body || m.index >= float.bodyEnd || (m.index >= grid.from && m.index < grid.to)) continue;
    const open = m.index + m[0].length - 1;
    const end = groupEnd(masked, open);
    if (end > 0) found.push({ from: open + 1, to: end - 1, text: text.slice(open + 1, end - 1), end });
  }
  return found.length > 1 ? undefined : (found[0] ?? null);
}

function findLatex(text: string, pos: number): FoundTable | RefusedTable | null {
  const masked = maskLatex(text);
  const envs = environments(masked).filter((e) => TABULARS.has(e.name) || OTHER_TABLES.has(e.name) || FLOATS.has(e.name));
  const around = envs.filter((e) => e.from <= pos && pos <= e.to).sort((a, b) => b.from - a.from);
  let grid = around.find((e) => !FLOATS.has(e.name));
  const float = around.find((e) => FLOATS.has(e.name) && (!grid || (e.from < grid.from && e.to > grid.to)));
  if (!grid && float) {
    const inside = envs.filter((e) => !FLOATS.has(e.name) && e.from > float.from && e.to < float.to);
    if (inside.length === 0) return null;
    if (inside.length > 1) return { kind: 'refused', from: float.from, to: float.to, reason: 'the float holds several tables: put the cursor inside the one to edit' };
    grid = inside[0]!;
  }
  if (!grid) return null;
  const range = { from: float?.from ?? grid.from, to: float?.to ?? grid.to };
  try {
    if (!TABULARS.has(grid.name)) refuse(`it is a ${grid.name}`);
    const src = text.slice(grid.from, grid.to);
    const table = parseLatexGrid(src, masked.slice(grid.from, grid.to));
    const found: FoundTable = {
      kind: 'table', ...range, table, grid: { from: grid.from, to: grid.to, text: src },
      floating: !!float, caption: null, captionAt: null, label: null, labelAt: null,
    };
    if (float) {
      const caption = onlyCommand(text, masked, 'caption', float, grid);
      const label = onlyCommand(text, masked, 'label', float, grid);
      const nl = `\n${lineIndent(text, grid.from)}`;
      if (caption) found.caption = caption;
      else if (caption === null) found.captionAt = { pos: grid.from, before: '\\caption{', after: `}${nl}` };
      if (label) found.label = label;
      else if (label === null) {
        found.labelAt = caption ? { pos: caption.end, before: `${nl}\\label{`, after: '}' } : { pos: grid.from, before: '\\label{', after: `}${nl}` };
      }
    }
    return found;
  } catch (e) {
    if (e instanceof Refusal) return { kind: 'refused', ...range, reason: e.message };
    throw e;
  }
}

/** The index just past the bracket pair that opens at `i`; inside `[…]` only square brackets count. */
function typstEnd(s: string, i: number): number {
  const stack: string[] = [];
  const closer: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  for (let k = i; k < s.length; k++) {
    const c = s[k]!;
    const markup = stack[stack.length - 1] === ']';
    if (c === '\\') k++;
    else if (c === '"' && !markup) {
      k++;
      while (k < s.length && s[k] !== '"') k += s[k] === '\\' ? 2 : 1;
    } else if (c === '[' || (!markup && (c === '(' || c === '{'))) stack.push(closer[c]!);
    else if (c === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return k + 1;
    } else if (!markup && (c === ')' || c === ']' || c === '}')) return -1;
  }
  return -1;
}

/** Splits an argument list at its top-level commas. */
function typstArgs(s: string): { text: string; from: number }[] {
  const out: { text: string; from: number }[] = [];
  let start = 0;
  const push = (end: number) => {
    const raw = s.slice(start, end);
    if (raw.trim()) out.push({ text: raw.trim(), from: start + raw.length - raw.trimStart().length });
  };
  for (let k = 0; k < s.length; k++) {
    const c = s[k]!;
    if (c === ',') {
      push(k);
      start = k + 1;
    } else if (c === '(' || c === '[' || c === '{') {
      const end = typstEnd(s, k);
      if (end < 0) refuse('its brackets do not match');
      k = end - 1;
    } else if (c === '"') {
      k++;
      while (k < s.length && s[k] !== '"') k += s[k] === '\\' ? 2 : 1;
    }
  }
  push(s.length);
  return out;
}

const tuple = (v: string): string[] | null => (/^\(.*\)$/s.test(v) && typstEnd(v, 0) === v.length ? typstArgs(v.slice(1, -1)).map((a) => a.text) : null);

function typstCell(arg: string): string {
  if (arg[0] !== '[' || typstEnd(arg, 0) !== arg.length) {
    refuse(/^table\.(\w+)/.test(arg) ? `it uses ${/^table\.\w+/.exec(arg)![0]}` : 'a cell is code instead of [content]');
  }
  const inner = arg.slice(1, -1).trim();
  if (/\n\s*\n|\n\s*[-+=/]/.test(inner)) refuse('a cell contains several paragraphs or a list');
  return inner.replace(/\s*\n\s*/g, ' ');
}

function parseTypstGrid(src: string): Table {
  if (/(?<!:)\/\/|\/\*/.test(src)) refuse('it contains comments');
  const args = typstArgs(src.slice('table('.length, -1)).map((a) => a.text);
  const named: { name: string; value: string }[] = [];
  const cells: string[] = [];
  const gapsAt: { cell: number; rule: string }[] = [];
  let header: string[] | null = null;
  for (const a of args) {
    const n = /^([a-z][a-z-]*)\s*:\s*([\s\S]+)$/.exec(a);
    if (n) named.push({ name: n[1]!, value: n[2]! });
    else if (/^table\.header\s*\(/.test(a)) {
      if (header || cells.length > 0) refuse('its header is not the first row');
      header = typstArgs(a.slice(a.indexOf('(') + 1, -1)).map((x) => typstCell(x.text));
      cells.push(...header);
    } else if (/^table\.hline\s*\(/.test(a)) {
      if (/\b(y|start|end)\s*:/.test(a)) refuse('it uses partial or positioned rules');
      gapsAt.push({ cell: cells.length, rule: a });
    } else cells.push(typstCell(a));
  }
  const columns = named.find((a) => a.name === 'columns')?.value ?? '1';
  const specs = /^\d+$/.test(columns)
    ? Array<string>(Number(columns)).fill('auto')
    : (tuple(columns) ?? (/^(auto|[\d.]+(fr|pt|cm|mm|em|in|%))$/.test(columns) ? [columns] : refuse('its columns are computed')));
  const n = specs.length;
  if (n === 0 || cells.length === 0) refuse('it has no cells');
  if (header && header.length !== n) refuse('its header does not have one cell per column');
  const alignArg = named.find((a) => a.name === 'align')?.value;
  const isAlign = (v: string): v is Align => (ALIGNS as string[]).includes(v);
  const list = alignArg === undefined ? null : tuple(alignArg);
  const aligns: (Align | null)[] = specs.map((_, j) => {
    if (alignArg === undefined) return 'left';
    const v = list ? list[j % Math.max(1, list.length)]! : alignArg;
    return isAlign(v) ? v : null;
  });
  const rows: string[][] = [];
  for (let i = 0; i < cells.length; i += n) rows.push(cells.slice(i, i + n));
  const gaps: string[][] = Array.from({ length: rows.length + 1 }, () => []);
  for (const g of gapsAt) {
    if (g.cell % n !== 0) refuse('a rule is in the middle of a row');
    gaps[g.cell / n]!.push(g.rule);
  }
  const t: Table = {
    dialect: 'typst', rows, cols: specs.map((spec, j) => ({ spec, align: aligns[j]! })), seps: Array<string>(n + 1).fill(''),
    gaps, ends: rows.map(() => '\\\\'), header: header !== null, env: '', args: '', named, colsKey: '',
  };
  t.colsKey = colsKeyOf(t);
  const bare = (s: string) => s.replace(/[\s,]+/g, '');
  if (bare(renderTypst(t, '')) !== bare(src)) refuse('its arguments are in an unusual order');
  const lastRow = rows[rows.length - 1]!;
  while (lastRow.length < n) lastRow.push('');
  return t;
}

function findTypst(text: string, pos: number): FoundTable | RefusedTable | null {
  let best: { from: number; to: number } | null = null;
  let figure: { from: number; to: number } | null = null;
  for (const m of text.matchAll(/(?<![\w.-])(table|figure)\(/g)) {
    if (m.index > pos) break;
    const end = typstEnd(text, m.index + m[0].length - 1);
    if (end < 0) continue;
    const labelled = m[1] === 'figure' ? end + /^\s*(<[\w:.-]+>)?/.exec(text.slice(end))![0].trimEnd().length : end;
    if (pos > labelled) continue;
    if (m[1] === 'figure') figure = { from: m.index, to: end };
    else best = { from: m.index, to: end };
  }
  if (figure && best && (best.from < figure.from || best.to > figure.to)) figure = null;
  if (figure && !best) {
    const inner = [...text.slice(figure.from, figure.to).matchAll(/(?<![\w.-])table\(/g)];
    if (inner.length !== 1) return null;
    const from = figure.from + inner[0]!.index;
    best = { from, to: typstEnd(text, from + 5) };
    if (best.to < 0) return null;
  }
  if (!best) return null;
  const range = figure ?? best;
  try {
    const src = text.slice(best.from, best.to);
    const found: FoundTable = {
      kind: 'table', ...range, table: parseTypstGrid(src), grid: { ...best, text: src },
      floating: !!figure, caption: null, captionAt: null, label: null, labelAt: null,
    };
    if (figure) {
      const offset = figure.from + 'figure('.length;
      const args = typstArgs(text.slice(offset, figure.to - 1));
      const caption = args.find((a) => /^caption\s*:/.test(a.text));
      if (caption) {
        const open = caption.text.indexOf('[');
        if (/^caption\s*:\s*$/.test(caption.text.slice(0, open)) && typstEnd(caption.text, open) === caption.text.length) {
          const from = offset + caption.from + open + 1;
          found.caption = { from, to: from + caption.text.length - open - 2, text: caption.text.slice(open + 1, -1) };
        }
      } else found.captionAt = { pos: best.to, before: `,\n${lineIndent(text, best.from)}caption: [`, after: ']' };
      const label = /^(\s*<)([\w:.-]+)>/.exec(text.slice(figure.to));
      if (label) {
        const from = figure.to + label[1]!.length;
        found.label = { from, to: from + label[2]!.length, text: label[2]! };
        found.to = from + label[2]!.length + 1;
      } else found.labelAt = { pos: figure.to, before: ' <', after: '>' };
    }
    return found;
  } catch (e) {
    if (e instanceof Refusal) return { kind: 'refused', ...range, reason: e.message };
    throw e;
  }
}

function pipeCells(line: string): string[] {
  const s = line.trim().replace(/^\|/, '');
  const out: string[] = [];
  let cell = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\') {
      cell += s[i]! + (s[i + 1] ?? '');
      i++;
    } else if (s[i] === '|') {
      out.push(cell.trim());
      cell = '';
    } else cell += s[i];
  }
  if (cell.trim() || !s.endsWith('|')) out.push(cell.trim());
  return out;
}

const DELIMITER = /^\s{0,3}\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function findMarkdown(text: string, pos: number): FoundTable | RefusedTable | null {
  const lines = text.split('\n');
  const starts: number[] = [];
  let at = 0;
  for (const l of lines) {
    starts.push(at);
    at += l.length + 1;
  }
  const cur = starts.filter((s) => s <= pos).length - 1;
  const hasPipe = (n: number) => /(?<!\\)\|/.test(lines[n] ?? '');
  if (!hasPipe(cur)) return null;
  let first = cur;
  while (first > 0 && hasPipe(first - 1)) first--;
  let last = cur;
  while (last + 1 < lines.length && hasPipe(last + 1)) last++;
  let fence: string | null = null;
  for (let i = 0; i < first; i++) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(lines[i]!);
    if (f) fence = fence === null ? f[1]! : f[1]!.startsWith(fence) ? null : fence;
  }
  if (fence !== null) return null;
  let bar = -1;
  for (let i = first + 1; i <= last; i++) {
    if (DELIMITER.test(lines[i]!) && pipeCells(lines[i]!).length === pipeCells(lines[i - 1]!).length) {
      bar = i;
      break;
    }
  }
  if (bar < 0 || cur < bar - 1) return null;
  first = bar - 1;
  const range = { from: starts[first]!, to: starts[last]! + lines[last]!.length };
  const cols: Column[] = pipeCells(lines[bar]!).map((d) => ({
    spec: '',
    align: d.startsWith(':') && d.endsWith(':') && d.length > 1 ? 'center' : d.endsWith(':') ? 'right' : d.startsWith(':') ? 'left' : null,
  }));
  const rows = [lines[first]!, ...lines.slice(bar + 1, last + 1)].map(pipeCells);
  if (rows.some((r) => r.length > cols.length)) return { kind: 'refused', ...range, reason: 'a row has more cells than there are columns' };
  if (/^\s*>/.test(lines[first]!)) return { kind: 'refused', ...range, reason: 'it is inside a quote' };
  for (const r of rows) while (r.length < cols.length) r.push('');
  const indent = /^\s*/.exec(lines[first]!)![0].length;
  const table: Table = {
    dialect: 'markdown', rows, cols, seps: Array<string>(cols.length + 1).fill(''), gaps: Array.from({ length: rows.length + 1 }, () => []),
    ends: rows.map(() => ''), header: true, env: '', args: '', named: [], colsKey: '',
  };
  return {
    kind: 'table', ...range, table, grid: { from: range.from + indent, to: range.to, text: text.slice(range.from + indent, range.to) },
    floating: false, caption: null, captionAt: null, label: null, labelAt: null,
  };
}

/** The table around `pos`: parsed, refused with a reason, or null when there is none. */
export function findTable(dialect: Dialect, text: string, pos: number): FoundTable | RefusedTable | null {
  if (dialect === 'latex') return findLatex(text, pos);
  return dialect === 'typst' ? findTypst(text, pos) : findMarkdown(text, pos);
}

/** Whether `t`, once written, reads back as the same cells. */
export function survives(t: Table): boolean {
  const src = t.dialect === 'typst' ? `#${renderGrid(t)}` : renderGrid(t);
  const back = findTable(t.dialect, src, 2);
  return back?.kind === 'table' && JSON.stringify(back.table.rows) === JSON.stringify(t.rows);
}

/**
 * The edits that turn `found` into the new table, caption and label. Parts that did not change are not touched,
 * so opening a table and saving it as it is changes nothing.
 */
export function tableChanges(text: string, found: FoundTable, t: Table, caption: string, label: string): Change[] {
  const out: Change[] = [];
  const indent = lineIndent(text, found.grid.from);
  if (JSON.stringify(t) !== JSON.stringify(found.table)) out.push({ from: found.grid.from, to: found.grid.to, insert: renderGrid(t, indent) });
  const edit = (span: Span | null, at: FoundTable['captionAt'], value: string) => {
    if (span) {
      if (span.text !== value) out.push({ from: span.from, to: span.to, insert: value });
    } else if (at && value) out.push({ from: at.pos, to: at.pos, insert: at.before + value + at.after });
  };
  edit(found.caption, found.captionAt, caption);
  edit(found.label, found.labelAt, label);
  // keep: a new caption or label goes in front of the grid it shares a position with.
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}
