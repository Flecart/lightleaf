/** What the toolbar buttons do: headings, lists, quotes, math and other insertions in all three languages. */
import { EditorSelection, type ChangeSpec, type EditorState, type TransactionSpec } from '@codemirror/state';
import { placeAt } from './context';
import type { Dialect } from './dialect';

/** Anything with a state and a dispatch function: an EditorView, or a stand-in for one in tests. */
export interface Target {
  state: EditorState;
  dispatch(spec: TransactionSpec): void;
}

/** Marks where the cursor goes in a piece of text to insert. */
export const CURSOR = '\u0000';

function placed(text: string): { text: string; cursor: number } {
  const i = text.indexOf(CURSOR);
  return i < 0 ? { text, cursor: text.length } : { text: text.replace(CURSOR, ''), cursor: i };
}

/** Replaces the selection. `CURSOR` in the text is where the cursor ends up. */
export function insertInline(view: Target, text: string) {
  const { from, to } = view.state.selection.main;
  const p = placed(text);
  view.dispatch({ changes: { from, to, insert: p.text }, selection: { anchor: from + p.cursor }, scrollIntoView: true, userEvent: 'input' });
}

/** Where a block goes: the blank line at `pos`, or a new line below the line of `pos`. */
export function blockAt(state: EditorState, pos: number): { from: number; to: number; before: string; indent: string } {
  const line = state.doc.lineAt(pos);
  const indent = /^\s*/.exec(line.text)![0];
  return line.text.trim() === '' ? { from: line.from, to: line.to, before: indent, indent } : { from: line.to, to: line.to, before: `\n${indent}`, indent };
}

/** Inserts lines of their own at `pos` (default: the cursor), indented like the line there. */
export function insertBlock(view: Target, text: string, pos = view.state.selection.main.head) {
  const at = blockAt(view.state, pos);
  const p = placed(at.before + text.split('\n').join(`\n${at.indent}`));
  view.dispatch({ changes: { from: at.from, to: at.to, insert: p.text }, selection: { anchor: at.from + p.cursor }, scrollIntoView: true, userEvent: 'input' });
}

export interface HeadingLevel {
  /** LaTeX command or number of `#`/`=`, as a string; empty for normal text. */
  key: string;
  label: string;
}

const LATEX_HEADINGS: HeadingLevel[] = [
  { key: 'part', label: 'Part' },
  { key: 'chapter', label: 'Chapter' },
  { key: 'section', label: 'Section' },
  { key: 'subsection', label: 'Subsection' },
  { key: 'subsubsection', label: 'Subsubsection' },
  { key: 'paragraph', label: 'Paragraph heading' },
];

export function headingLevels(dialect: Dialect): HeadingLevel[] {
  const normal = { key: '', label: 'Normal text' };
  if (dialect === 'latex') return [normal, ...LATEX_HEADINGS];
  return [normal, ...[1, 2, 3, 4].map((n) => ({ key: String(n), label: `Heading ${n}` }))];
}

interface HeadingLine {
  key: string;
  indent: string;
  /** LaTeX: `*` and the short title in brackets. */
  options: string;
  title: string;
  rest: string;
}

function readHeading(dialect: Dialect, text: string): HeadingLine | null {
  if (dialect !== 'latex') {
    const m = (dialect === 'typst' ? /^(\s*)(=+)\s+(.*)$/ : /^( {0,3})(#{1,6})\s+(.*)$/).exec(text);
    return m ? { key: String(m[2]!.length), indent: m[1]!, options: '', title: m[3]!, rest: '' } : null;
  }
  const m = /^(\s*)\\(part|chapter|section|subsection|subsubsection|paragraph)(\*?\s*(?:\[[^\]]*\])?)\s*\{/.exec(text);
  if (!m) return null;
  let depth = 1;
  for (let i = m[0].length; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) {
      return { key: m[2]!, indent: m[1]!, options: m[3]!, title: text.slice(m[0].length, i), rest: text.slice(i + 1) };
    }
  }
  return null;
}

/** The heading level of the cursor's line; empty for normal text. */
export function headingAt(state: EditorState, dialect: Dialect): string {
  return readHeading(dialect, state.doc.lineAt(state.selection.main.head).text)?.key ?? '';
}

/** Turns the cursor's line into a heading of another level, or back into normal text. */
export function setHeading(view: Target, dialect: Dialect, key: string) {
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const old = readHeading(dialect, line.text);
  if ((old?.key ?? '') === key) return;
  const indent = old?.indent ?? /^\s*/.exec(line.text)![0];
  let title = old ? old.title : line.text.trim();
  let rest = old?.rest ?? '';
  if (!old && dialect === 'latex') {
    const comment = /(?<!\\)(?:\\\\)*%/.exec(title);
    if (comment) {
      rest = ` ${title.slice(comment.index)}`;
      title = title.slice(0, comment.index).trimEnd();
    }
  }
  let head = indent;
  if (key) head += dialect === 'latex' ? `\\${key}${old?.options ?? ''}{` : `${(dialect === 'typst' ? '=' : '#').repeat(Number(key))} `;
  const text = head + title + (key && dialect === 'latex' ? '}' : '') + rest;
  view.dispatch({
    changes: { from: line.from, to: line.to, insert: text },
    selection: { anchor: line.from + head.length + title.length },
    scrollIntoView: true,
    userEvent: 'input',
  });
}

export type ListKind = 'bullet' | 'number';

const ITEM: Record<'typst' | 'markdown', Record<ListKind, RegExp>> = {
  markdown: { bullet: /^(\s*)[-*+]\s+/, number: /^(\s*)\d+[.)]\s+/ },
  typst: { bullet: /^(\s*)-\s+/, number: /^(\s*)(?:\+|\d+\.)\s+/ },
};
const LIST_ENV: Record<ListKind, string> = { bullet: 'itemize', number: 'enumerate' };

interface Env {
  name: string;
  /** The environment names in `\begin{…}` and `\end{…}`. */
  names: { from: number; to: number }[];
}

/** The innermost `itemize` or `enumerate` around `pos`. */
function listAround(state: EditorState, pos: number): Env | null {
  const text = state.doc.toString();
  const open: { name: string; from: number; at: number }[] = [];
  for (const m of text.matchAll(/((?<!\\)%.*)|\\(begin|end)\{(itemize|enumerate|description)\}/g)) {
    if (m[1]) continue;
    const from = m.index + m[0].indexOf('{') + 1;
    if (m[2] === 'begin') open.push({ name: m[3]!, from, at: m.index });
    else {
      const b = open.pop();
      if (b && b.at <= pos && pos <= m.index + m[0].length) {
        return { name: b.name, names: [{ from: b.from, to: b.from + b.name.length }, { from, to: from + m[3]!.length }] };
      }
    }
  }
  return null;
}

function selectedLines(state: EditorState) {
  const { from, to } = state.selection.main;
  const first = state.doc.lineAt(from).number;
  // keep: a selection that ends at the start of a line does not include that line.
  const end = state.doc.lineAt(to);
  const last = to > from && to === end.from ? end.number - 1 : end.number;
  return Array.from({ length: last - first + 1 }, (_, i) => state.doc.line(first + i));
}

function wrapLines(view: Target, open: string, close: string, item: string) {
  const lines = selectedLines(view.state);
  const full = lines.filter((l) => l.text.trim());
  if (full.length === 0) return insertBlock(view, `${open}\n  ${item}${CURSOR}\n${close}`);
  const indent = /^\s*/.exec(full[0]!.text)![0];
  const body = lines.map((l) => (l.text.trim() ? `${indent}  ${item}${l.text.slice(indent.length)}` : l.text));
  const insert = [indent + open, ...body, indent + close].join('\n');
  const from = lines[0]!.from;
  view.dispatch({
    changes: { from, to: lines[lines.length - 1]!.to, insert },
    selection: { anchor: from + insert.length - indent.length - close.length - 1 },
    scrollIntoView: true,
    userEvent: 'input',
  });
}

/** Makes the selected lines a list (or undoes it); inside a LaTeX list it adds an item or switches the kind. */
export function toggleList(view: Target, dialect: Dialect, kind: ListKind) {
  const { state } = view;
  if (dialect === 'latex') {
    const pos = state.selection.main.head;
    const env = listAround(state, pos);
    if (env && env.name !== LIST_ENV[kind]) {
      view.dispatch({ changes: env.names.map((n) => ({ ...n, insert: LIST_ENV[kind] })), userEvent: 'input' });
    } else if (env) {
      const line = state.doc.lineAt(pos);
      const onEnd = /^\s*\\end\{/.test(line.text);
      const at = onEnd ? line.from : line.to;
      const indent = /^\s*/.exec(line.text)![0] + (/^\s*\\(begin|end)\{/.test(line.text) ? '  ' : '');
      const insert = onEnd ? `${indent}\\item \n` : `\n${indent}\\item `;
      view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length - (onEnd ? 1 : 0) }, scrollIntoView: true, userEvent: 'input' });
    } else wrapLines(view, `\\begin{${LIST_ENV[kind]}}`, `\\end{${LIST_ENV[kind]}}`, '\\item ');
    return;
  }
  const re = ITEM[dialect];
  const lines = selectedLines(state);
  const full = lines.length === 1 ? lines : lines.filter((l) => l.text.trim());
  const undo = full.every((l) => re[kind].test(l.text));
  const changes: ChangeSpec[] = full.map((l, i) => {
    const m = re.bullet.exec(l.text) ?? re.number.exec(l.text);
    const indent = m?.[1] ?? /^\s*/.exec(l.text)![0];
    const mark = undo ? '' : kind === 'bullet' ? '- ' : dialect === 'typst' ? '+ ' : `${i + 1}. `;
    return { from: l.from, to: l.from + (m ? m[0].length : indent.length), insert: indent + mark };
  });
  const set = state.changes(changes);
  view.dispatch({ changes: set, selection: state.selection.map(set, 1), scrollIntoView: true, userEvent: 'input' });
}

export function toggleQuote(view: Target, dialect: Dialect) {
  if (dialect === 'latex') return wrapLines(view, '\\begin{quote}', '\\end{quote}', '');
  if (dialect === 'typst') return wrapLines(view, '#quote(block: true)[', ']', '');
  const lines = selectedLines(view.state);
  const undo = lines.every((l) => /^\s*>/.test(l.text));
  const set = view.state.changes(
    lines.map((l) => (undo ? { from: l.from, to: l.from + /^\s*> ?/.exec(l.text)![0].length } : { from: l.from, insert: '> ' })),
  );
  view.dispatch({ changes: set, selection: view.state.selection.map(set, 1), userEvent: 'input' });
}

export function toggleInlineMath(view: Target, dialect: Dialect) {
  const { state } = view;
  const { from, to } = state.selection.main;
  const text = state.sliceDoc(from, to);
  if (/^\$[^$]+\$$/.test(text)) {
    view.dispatch({ changes: { from, to, insert: text.slice(1, -1) }, selection: { anchor: from, head: to - 2 }, userEvent: 'input' });
    return;
  }
  if (from < to && state.sliceDoc(from - 1, from) === '$' && state.sliceDoc(to, to + 1) === '$') {
    view.dispatch({ changes: [{ from: from - 1, to: from }, { from: to, to: to + 1 }], userEvent: 'input' });
    return;
  }
  if (placeAt(state, from, dialect) === 'math') return;
  view.dispatch({
    changes: [{ from, insert: '$' }, { from: to, insert: '$' }],
    selection: EditorSelection.single(from + 1, to + 1),
    scrollIntoView: true,
    userEvent: 'input',
  });
}

export interface MathBlock {
  label: string;
  hint: string;
  source: string;
  pkg?: string;
}

export function mathBlocks(dialect: Dialect): MathBlock[] {
  const c = CURSOR;
  if (dialect === 'typst') {
    return [
      { label: 'Display math', hint: '$ … $', source: `$ ${c} $` },
      { label: 'Labelled equation', hint: '$ … $ <eq:…>', source: `$ ${c} $ <eq:label>` },
      { label: 'Aligned equations', hint: 'a &= b \\', source: `$ ${c} &= \\\n  &= $` },
      { label: 'Cases', hint: 'cases(…)', source: `$ f(x) = cases(${c} "if" x > 0, 0 "otherwise") $` },
      { label: 'Matrix', hint: 'mat(…)', source: `$ mat(${c}, ; , ) $` },
    ];
  }
  const wrap = (body: string) => (dialect === 'markdown' ? `$$\n${body}\n$$` : `\\[\n${body}\n\\]`);
  const cases = `  f(x) = \\begin{cases}\n    ${c} & \\text{if } x > 0 \\\\\n    0 & \\text{otherwise}\n  \\end{cases}`;
  const matrix = `  \\begin{pmatrix}\n    ${c} &  \\\\\n     & \n  \\end{pmatrix}`;
  const amsmath = dialect === 'latex' ? 'amsmath' : undefined;
  const display = { label: 'Display math', hint: dialect === 'markdown' ? '$$ … $$' : '\\[ … \\]', source: wrap(`  ${c}`) };
  if (dialect === 'markdown') {
    return [
      display,
      { label: 'Aligned equations', hint: 'aligned', source: wrap(`  \\begin{aligned}\n    ${c} &=  \\\\\n    &= \n  \\end{aligned}`) },
      { label: 'Cases', hint: 'cases', source: wrap(cases) },
      { label: 'Matrix', hint: 'pmatrix', source: wrap(matrix) },
    ];
  }
  return [
    display,
    { label: 'Numbered equation', hint: 'equation', source: `\\begin{equation}\n  ${c}\n  \\label{eq:}\n\\end{equation}` },
    { label: 'Aligned equations', hint: 'align', source: `\\begin{align}\n  ${c} &=  \\\\\n  &= \n\\end{align}`, pkg: amsmath },
    { label: 'Cases', hint: 'cases', source: wrap(cases), pkg: amsmath },
    { label: 'Matrix', hint: 'pmatrix', source: wrap(matrix), pkg: amsmath },
  ];
}

/** Marks the slot of a template such as `\hat{□}`. */
export const SLOT = '□';

/**
 * Inserts math source at the cursor, in `$…$` when the cursor is in running text. The cursor stays inside the
 * new formula, so that several symbols in a row build one formula. A slot receives the selection.
 */
export function insertMath(view: Target, dialect: Dialect, source: string, textMode = false) {
  const { state } = view;
  const { from, to } = state.selection.main;
  const selected = state.sliceDoc(from, to);
  const place = placeAt(state, from, dialect);
  const wrap = place === 'text' && !textMode;
  const before = wrap ? '' : state.sliceDoc(from - 1, from);
  const after = wrap ? '' : state.sliceDoc(to, to + 1);
  let body = source.includes(SLOT) ? source.replace(SLOT, selected || CURSOR) : source;
  const slotEmpty = body.includes(CURSOR);
  // keep: `\alpha` followed by a letter would be read as one command, and `alpha beta` needs its space in Typst.
  if (dialect === 'typst' && /[\p{L}\p{N}.]/u.test(before) && /^[\p{L}\p{N}]/u.test(body)) body = ` ${body}`;
  if ((dialect === 'typst' || /\\[A-Za-z]+$/.test(body)) && /[\p{L}\p{N}]$/u.test(body) && /[\p{L}\p{N}(]/u.test(after)) body += ' ';
  if (!slotEmpty) body += CURSOR;
  insertInline(view, wrap ? `$${body}$` : body);
}
