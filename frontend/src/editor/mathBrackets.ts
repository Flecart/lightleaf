/**
 * Auto-closing for the math delimiters that CodeMirror's `closeBrackets` does not know: `$…$`
 * (LaTeX, Markdown, Typst) and the backslash pairs of LaTeX, `\(…\)`, `\[…\]`, `\{…\}` and
 * `\left( … \right)`. Without this, `\(` came out as `\()` and `$` was never closed.
 *
 * Typing `$` inside an empty `$|$` turns it into display math `$$|$$`; typing a `$` in front of
 * a `$` steps over it. Backspace inside an empty pair removes both halves.
 */
import { EditorSelection, EditorState, Extension, Prec } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { latexContext } from './latexSuite/context';

type Dialect = 'latex' | 'markdown' | 'typst';

/** Backslash openers and what closes them; `\left(` is matched before `\(`. */
const PAIRS: [string, string][] = [
  ['\\left(', ' \\right)'],
  ['\\left[', ' \\right]'],
  ['\\(', '\\)'],
  ['\\[', '\\]'],
  ['\\{', '\\}'],
];

function dialectOf(path: string): Dialect | null {
  if (/\.(tex|ltx)$/i.test(path)) return 'latex';
  if (/\.(md|markdown)$/i.test(path)) return 'markdown';
  if (/\.typ$/i.test(path)) return 'typst';
  return null;
}

/** Whether a character at `pos` would be escaped: an odd run of backslashes ends at `pos`. */
function escaped(state: EditorState, pos: number): boolean {
  const before = state.sliceDoc(Math.max(0, pos - 32), pos);
  return (/\\+$/.exec(before)?.[0].length ?? 0) % 2 === 1;
}

function inCode(state: EditorState, dialect: Dialect, pos: number): boolean {
  return dialect !== 'typst' && latexContext(state, pos, dialect === 'markdown').code;
}

function typedDollar(view: EditorView, state: EditorState, dialect: Dialect, from: number, to: number): boolean {
  if (escaped(state, from)) return false;
  if (from !== to) {
    view.dispatch({
      changes: [
        { from, insert: '$' },
        { from: to, insert: '$' },
      ],
      selection: EditorSelection.range(from + 1, to + 1),
      userEvent: 'input.type',
    });
    return true;
  }
  const prev = state.sliceDoc(from - 1, from);
  const next = state.sliceDoc(from, from + 1);
  if (dialect !== 'typst' && prev === '$' && next === '$' && state.sliceDoc(from - 2, from - 1) !== '$') {
    view.dispatch({ changes: { from, insert: '$$' }, selection: EditorSelection.cursor(from + 1), userEvent: 'input.type' });
    return true;
  }
  if (next === '$') {
    view.dispatch({ selection: EditorSelection.cursor(from + 1), userEvent: 'select' });
    return true;
  }
  if (/[\p{L}\p{N}]/u.test(next)) return false;
  view.dispatch({ changes: { from, insert: '$$' }, selection: EditorSelection.cursor(from + 1), userEvent: 'input.type' });
  return true;
}

function typedBracket(view: EditorView, state: EditorState, from: number, text: string): boolean {
  const before = state.sliceDoc(Math.max(0, from - 6), from) + text;
  for (const [open, close] of PAIRS) {
    if (!before.endsWith(open) || !escaped(state, from - open.length + 2)) continue;
    const insert = open.startsWith('\\left') ? text + '  ' + close.trimStart() : text + close;
    const cursor = from + (open.startsWith('\\left') ? 2 : 1);
    view.dispatch({ changes: { from, insert }, selection: EditorSelection.cursor(cursor), userEvent: 'input.type' });
    return true;
  }
  return false;
}

function backspacePair(view: EditorView): boolean {
  const state = view.state;
  if (state.readOnly || state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
  const pos = state.selection.main.head;
  for (const [open, close] of [['$', '$'], ...PAIRS.slice(2)] as [string, string][]) {
    if (state.sliceDoc(pos - open.length, pos) === open && state.sliceDoc(pos, pos + close.length) === close) {
      if (open === '$' && escaped(state, pos - 1)) continue;
      view.dispatch({ changes: { from: pos - open.length, to: pos + close.length }, userEvent: 'delete.backward' });
      return true;
    }
  }
  return false;
}

/** Math delimiter pairing for the file at `path`; empty for files without `$` math. */
export function mathBrackets(path: string): Extension {
  const dialect = dialectOf(path);
  if (!dialect) return [];
  const handler = EditorView.inputHandler.of((view, from, to, text) => {
    const state = view.state;
    if (view.composing || state.readOnly || state.selection.ranges.length !== 1) return false;
    if (text === '$') {
      return !inCode(state, dialect, from) && typedDollar(view, state, dialect, from, to);
    }
    if (dialect === 'typst' || from !== to || !'([{'.includes(text) || text.length !== 1) return false;
    return !inCode(state, dialect, from) && typedBracket(view, state, from, text);
  });
  /** Highest precedence and placed before Latex Suite: its math `{` snippet would turn `\{` into `\{}`. */
  return [Prec.highest(handler), Prec.high(keymap.of([{ key: 'Backspace', run: backspacePair }]))];
}
