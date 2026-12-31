import { EditorSelection, EditorState, SelectionRange, Transaction } from '@codemirror/state';
import { KeyBinding } from '@codemirror/view';

// ---------------------------------------------------------------------------------------------
// Text formatting shortcuts (Mod-b, Mod-i, Mod-u) for LaTeX, Typst and Markdown.
//
// Each command toggles: on plain text it wraps the selection (or inserts an empty pair at the
// cursor), and on text that is already wrapped (wrapper selected, or just outside the
// selection) it removes the wrapper. A bare cursor inside a non-empty wrapper of the same style
// steps out past its end, so `\textit{word|}` + Mod-i continues in upright text.
// ---------------------------------------------------------------------------------------------

interface Wrap {
  open: string;
  close: string;
}

export type Style = 'bold' | 'italic' | 'underline' | 'mono' | 'strike';
type Dialect = 'latex' | 'typst' | 'markdown';

/** Recognised wrappers per style. The first one is used when adding formatting. */
const FORMS: Record<Dialect, Record<Style, Wrap[]>> = {
  latex: {
    bold: [{ open: '\\textbf{', close: '}' }],
    italic: [
      { open: '\\textit{', close: '}' },
      { open: '\\emph{', close: '}' },
    ],
    underline: [{ open: '\\underline{', close: '}' }],
    mono: [{ open: '\\texttt{', close: '}' }],
    strike: [],
  },
  typst: {
    // `*x*` / `_x_` markup does not work inside a word or across paragraphs; the function forms do.
    bold: [
      { open: '*', close: '*' },
      { open: '#strong[', close: ']' },
    ],
    italic: [
      { open: '_', close: '_' },
      { open: '#emph[', close: ']' },
    ],
    underline: [{ open: '#underline[', close: ']' }],
    mono: [{ open: '`', close: '`' }],
    strike: [{ open: '#strike[', close: ']' }],
  },
  markdown: {
    bold: [{ open: '**', close: '**' }],
    // keep: `_x_` is preferred but does not work inside a word; `*x*` (the fallback) does.
    italic: [
      { open: '_', close: '_' },
      { open: '*', close: '*' },
    ],
    // keep: Markdown has no underline and the preview shows raw HTML such as <u> as text.
    underline: [],
    mono: [{ open: '`', close: '`' }],
    strike: [{ open: '~~', close: '~~' }],
  },
};

const OPENER: Record<string, string> = { '}': '{', ']': '[' };

/** Whether `inner` can be the whole content of `wrap`, i.e. it does not close the wrapper early. */
function fitsInside(inner: string, wrap: Wrap): boolean {
  if (wrap.open === wrap.close) return !inner.includes(wrap.close);
  const opener = OPENER[wrap.close];
  if (!opener) return true;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (c === '\\') i++; // skip escaped characters such as \{ or \]
    else if (c === opener) depth++;
    else if (c === wrap.close && --depth < 0) return false;
  }
  return depth === 0;
}

/** A symmetric markup wrap (Typst `*`/`_`) only works at word boundaries and within one paragraph. */
function markupUsable(state: EditorState, from: number, to: number, wrap: Wrap): boolean {
  if (wrap.open !== wrap.close) return true;
  const word = /[\p{L}\p{N}_]/u;
  const before = state.sliceDoc(from - 1, from);
  const after = state.sliceDoc(to, to + 1);
  const text = state.sliceDoc(from, to);
  return !word.test(before) && !word.test(after) && !text.includes('\n') && !text.includes(wrap.open);
}

/** Shrink a range so that surrounding whitespace stays outside the wrapper. */
function trimRange(state: EditorState, range: SelectionRange): { from: number; to: number } {
  const text = state.sliceDoc(range.from, range.to);
  const start = text.length - text.trimStart().length;
  const end = text.trimEnd().length;
  return end <= start ? { from: range.from, to: range.to } : { from: range.from + start, to: range.from + end };
}

/** How far the search for an enclosing wrapper looks back from the cursor. */
const ENCLOSING_WINDOW = 4000;

/**
 * The end of the innermost wrapper from `forms` that encloses `pos` (just past its closer), or
 * null. Bracketed wrappers (`\textit{…}`, `#emph[…]`) are matched by bracket depth, delimiter
 * pairs (`_…_`, `*…*`) within the line.
 */
function enclosingEnd(state: EditorState, pos: number, forms: Wrap[]): number | null {
  let best: { start: number; end: number } | null = null;
  for (const w of forms) {
    const r = w.open === w.close ? delimitedAround(state, pos, w.open) : bracketedAround(state, pos, w);
    if (r && (!best || r.start > best.start)) best = r;
  }
  return best?.end ?? null;
}

function bracketedAround(state: EditorState, pos: number, w: Wrap): { start: number; end: number } | null {
  const opener = OPENER[w.close];
  if (!opener) return null;
  const from = Math.max(0, pos - ENCLOSING_WINDOW);
  const before = state.sliceDoc(from, pos);
  let depth = 0;
  let start = -1;
  for (let i = before.length - 1; i >= 0; i--) {
    const c = before[i]!;
    if (before[i - 1] === '\\') continue;
    if (c === w.close) depth++;
    else if (c === opener && --depth < 0) {
      if (before.slice(0, i + 1).endsWith(w.open)) {
        start = from + i + 1 - w.open.length;
        break;
      }
      depth = 0;
    }
  }
  if (start < 0) return null;
  const after = state.sliceDoc(pos, pos + ENCLOSING_WINDOW);
  depth = 0;
  for (let i = 0; i < after.length; i++) {
    const c = after[i]!;
    if (c === '\\') i++;
    else if (c === opener) depth++;
    else if (c === w.close && --depth < 0) return { start, end: pos + i + 1 };
  }
  return null;
}

/** A `_…_` or `*…*` pair on the cursor's line around `pos`; doubled or escaped delimiters and `_` inside words do not count. */
function delimitedAround(state: EditorState, pos: number, d: string): { start: number; end: number } | null {
  const line = state.doc.lineAt(pos);
  const t = line.text;
  const word = /[\p{L}\p{N}]/u;
  const marks: number[] = [];
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '\\') {
      i++;
      continue;
    }
    if (!t.startsWith(d, i) || t[i - 1] === d[0] || t[i + d.length] === d[0]) continue;
    if (d === '_' && word.test(t[i - 1] ?? '') && word.test(t[i + 1] ?? '')) continue;
    marks.push(i);
  }
  const rel = pos - line.from;
  for (let k = 0; k + 1 < marks.length; k += 2) {
    const open = marks[k]!;
    const close = marks[k + 1]!;
    if (open + d.length <= rel && rel <= close) return { start: line.from + open, end: line.from + close + d.length };
  }
  return null;
}

function toggleRange(state: EditorState, range: SelectionRange, forms: Wrap[]) {
  const { from, to } = trimRange(state, range);
  const text = state.sliceDoc(from, to);

  for (const w of forms) {
    // Wrapper just outside the selection: `\textbf{|sel|}`.
    if (
      state.sliceDoc(from - w.open.length, from) === w.open &&
      state.sliceDoc(to, to + w.close.length) === w.close &&
      fitsInside(text, w)
    ) {
      return {
        changes: [
          { from: from - w.open.length, to: from },
          { from: to, to: to + w.close.length },
        ],
        range: EditorSelection.range(from - w.open.length, to - w.open.length),
      };
    }
    // Wrapper included in the selection: `|\textbf{sel}|`.
    if (text.length >= w.open.length + w.close.length && text.startsWith(w.open) && text.endsWith(w.close)) {
      const inner = text.slice(w.open.length, text.length - w.close.length);
      if (fitsInside(inner, w)) {
        return { changes: { from, to, insert: inner }, range: EditorSelection.range(from, from + inner.length) };
      }
    }
  }

  if (range.empty) {
    const end = enclosingEnd(state, range.head, forms);
    if (end !== null) return { range: EditorSelection.cursor(end) };
  }

  const w = forms.find((f) => markupUsable(state, from, to, f)) ?? forms[forms.length - 1]!;
  return {
    changes: [
      { from, insert: w.open },
      { from: to, insert: w.close },
    ],
    range: EditorSelection.range(from + w.open.length, to + w.open.length),
  };
}

export function toggleStyle(dialect: Dialect, style: Style) {
  const forms = FORMS[dialect][style];
  return ({ state, dispatch }: { state: EditorState; dispatch: (tr: Transaction) => void }): boolean => {
    if (state.readOnly) return false;
    const tr = state.update(state.changeByRange((range) => toggleRange(state, range, forms)), {
      scrollIntoView: true,
      userEvent: 'input',
    });
    dispatch(tr);
    return true;
  };
}

function dialectOf(path: string): Dialect | null {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'typ') return 'typst';
  if (ext === 'tex' || ext === 'ltx') return 'latex';
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  return null;
}

/**
 * Formatting key bindings for the file at `path` (empty for files that are not LaTeX or Typst
 * documents). They take precedence over CodeMirror's defaults for Mod-i (select parent syntax)
 * and Mod-u (undo selection). Comment toggling (Mod-/) comes from the default keymap.
 */
export function formatKeymap(path: string): KeyBinding[] {
  const dialect = dialectOf(path);
  if (!dialect) return [];
  const styles: Style[] = ['bold', 'italic', 'underline'];
  const keys: Partial<Record<Style, string>> = { bold: 'Mod-b', italic: 'Mod-i', underline: 'Mod-u' };
  return styles
    .filter((st) => FORMS[dialect][st].length > 0)
    .map((st) => ({ key: keys[st], run: toggleStyle(dialect, st), preventDefault: true }));
}
