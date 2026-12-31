// Document sections: `\section{…}` and friends in LaTeX, `#` headings in Markdown, `=` headings in Typst.
// A section runs from its heading to the next heading of the same or a higher level. This module makes each
// section foldable (fold gutter, Ctrl-Shift-[ and fold-all work through `foldService`) and puts small
// Fold / Copy / Cut buttons on heading lines, so a whole section can be collapsed or moved in one go.
import { EditorSelection, EditorState, Extension, RangeSetBuilder, Text } from '@codemirror/state';
import { foldEffect, foldService, foldedRanges, unfoldEffect } from '@codemirror/language';
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from '@codemirror/view';

type Flavor = 'latex' | 'markdown' | 'typst';

/** A heading line. `level` 0 is the outermost; -1 marks a boundary that ends every section (`\end{document}`). */
export interface Heading {
  line: number;
  level: number;
}

export interface Section {
  /** Start of the heading line. */
  from: number;
  /** End of the heading line (where a fold starts). */
  headEnd: number;
  /** End of the last non-blank line of the section (where a fold ends). */
  bodyEnd: number;
  /** Start of the next section's heading, or the document end: everything a cut removes. */
  to: number;
}

export function flavorOf(path: string): Flavor | null {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (ext === 'typ') return 'typst';
  if (ext === 'tex' || ext === 'ltx') return 'latex';
  return null;
}

const LATEX_LEVELS: Record<string, number> = {
  part: 0, chapter: 1, section: 2, subsection: 3, subsubsection: 4, paragraph: 5, subparagraph: 6,
};
const LATEX_HEADING = /^\s*\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?\s*[[{]/;
const LATEX_BOUNDARY = /^\s*\\(?:end\{document\}|appendix\b|bibliography\{|printbibliography\b)/;
const MD_HEADING = /^ {0,3}(#{1,6})(?:\s|$)/;
const MD_FENCE = /^ {0,3}(`{3,}|~{3,})/;
const TYPST_HEADING = /^\s*(={1,6})\s/;

/** Every heading of the document, in order. Skips code fences, front matter and comments. */
export function findHeadings(doc: Text, flavor: Flavor): Heading[] {
  const out: Heading[] = [];
  let fence: string | null = null;
  let comment = false;
  for (let n = 1; n <= doc.lines; n++) {
    const text = doc.line(n).text;
    if (flavor === 'latex') {
      const m = LATEX_HEADING.exec(text);
      if (m) out.push({ line: n, level: LATEX_LEVELS[m[1]!]! });
      else if (LATEX_BOUNDARY.test(text)) out.push({ line: n, level: -1 });
      continue;
    }
    if (fence) {
      if (text.trimStart().startsWith(fence)) fence = null;
      continue;
    }
    if (flavor === 'markdown') {
      if (comment) {
        if (text.includes('-->')) comment = false;
        continue;
      }
      if (n === 1 && /^---\s*$/.test(text)) {
        fence = '---';
        continue;
      }
      if (/^\s*<!--/.test(text) && !text.includes('-->')) {
        comment = true;
        continue;
      }
      const f = MD_FENCE.exec(text);
      if (f) {
        fence = f[1]!;
        continue;
      }
      const m = MD_HEADING.exec(text);
      if (m) out.push({ line: n, level: m[1]!.length });
    } else {
      const f = /^\s*(`{3,})/.exec(text);
      if (f) {
        fence = f[1]!;
        continue;
      }
      const m = TYPST_HEADING.exec(text);
      if (m) out.push({ line: n, level: m[1]!.length });
    }
  }
  return out;
}

const cache = new WeakMap<Text, Heading[]>();

function headings(doc: Text, flavor: Flavor): Heading[] {
  let hs = cache.get(doc);
  if (!hs) {
    hs = findHeadings(doc, flavor);
    cache.set(doc, hs);
  }
  return hs;
}

/** The section whose heading is on line `n`, or null when that line is no heading. */
export function sectionAt(doc: Text, flavor: Flavor, n: number): Section | null {
  const hs = headings(doc, flavor);
  const i = hs.findIndex((h) => h.line === n);
  if (i < 0 || hs[i]!.level < 0) return null;
  const level = hs[i]!.level;
  let endLine = doc.lines + 1;
  for (let j = i + 1; j < hs.length; j++) {
    if (hs[j]!.level <= level) {
      endLine = hs[j]!.line;
      break;
    }
  }
  const head = doc.line(n);
  const to = endLine > doc.lines ? doc.length : doc.line(endLine).from;
  let last = endLine - 1;
  while (last > n && !doc.line(last).text.trim()) last--;
  return { from: head.from, headEnd: head.to, bodyEnd: doc.line(last).to, to };
}

function sectionOfPos(state: EditorState, flavor: Flavor, pos: number): Section | null {
  return sectionAt(state.doc, flavor, state.doc.lineAt(pos).number);
}

function foldedAt(state: EditorState, s: Section): boolean {
  let found = false;
  foldedRanges(state).between(s.headEnd, s.headEnd, (from) => {
    if (from === s.headEnd) found = true;
  });
  return found;
}

/** Writes `text` to the clipboard. Falls back to a hidden textarea where the async API is missing (plain HTTP). */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // keep: fall through to the legacy path (permission denied, document not focused, …).
  }
  const focused = document.activeElement;
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } finally {
    area.remove();
    // keep: selecting the textarea took the focus; without this, typing goes nowhere after a copy.
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
  return ok;
}

export function toggleSectionFold(view: EditorView, flavor: Flavor, pos: number): boolean {
  const s = sectionOfPos(view.state, flavor, pos);
  if (!s || s.bodyEnd <= s.headEnd) return false;
  const range = { from: s.headEnd, to: s.bodyEnd };
  view.dispatch({ effects: foldedAt(view.state, s) ? unfoldEffect.of(range) : foldEffect.of(range) });
  return true;
}

export async function copySection(view: EditorView, flavor: Flavor, pos: number, cut: boolean): Promise<boolean> {
  const s = sectionOfPos(view.state, flavor, pos);
  if (!s) return false;
  const text = view.state.sliceDoc(s.from, s.to);
  if (!(await copyText(text))) return false;
  if (!cut || view.state.readOnly) return true;
  // keep: the document may have changed while the clipboard write was pending; only cut what was copied.
  if (view.state.sliceDoc(s.from, s.to) !== text) return false;
  view.dispatch({
    changes: { from: s.from, to: s.to },
    selection: EditorSelection.cursor(s.from),
    userEvent: 'delete.cut',
    scrollIntoView: true,
  });
  return true;
}

class ToolsWidget extends WidgetType {
  constructor(readonly flavor: Flavor, readonly line: number, readonly folded: boolean, readonly readOnly: boolean) {
    super();
  }
  eq(o: ToolsWidget) {
    return o.line === this.line && o.folded === this.folded && o.readOnly === this.readOnly;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('span');
    wrap.className = 'cm-section-tools';
    const button = (text: string, title: string, cls: string, run: (pos: number) => void) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `cm-section-btn ${cls}`;
      b.textContent = text;
      b.title = title;
      // keep: mousedown, not click: keeps the editor's focus and selection where they were.
      b.onmousedown = (e) => {
        e.preventDefault();
        const pos = view.posAtDOM(wrap);
        run(pos);
      };
      wrap.append(b);
    };
    button(this.folded ? '▸ Unfold' : '▾ Fold', this.folded ? 'Show this section' : 'Collapse this section', 'cm-section-fold', (pos) =>
      toggleSectionFold(view, this.flavor, pos),
    );
    button('Copy', 'Copy the whole section, heading included', 'cm-section-copy', (pos) => void copySection(view, this.flavor, pos, false));
    if (!this.readOnly) {
      button('Cut', 'Cut the whole section, heading included', 'cm-section-cut', (pos) => void copySection(view, this.flavor, pos, true));
    }
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

function buildTools(view: EditorView, flavor: Flavor): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  const { state } = view;
  const hs = headings(state.doc, flavor);
  for (const { from, to } of view.visibleRanges) {
    const first = state.doc.lineAt(from).number;
    const last = state.doc.lineAt(to).number;
    for (const h of hs) {
      if (h.line < first || h.line > last || h.level < 0) continue;
      const s = sectionAt(state.doc, flavor, h.line)!;
      const widget = new ToolsWidget(flavor, h.line, foldedAt(state, s), state.readOnly);
      b.add(s.headEnd, s.headEnd, Decoration.widget({ widget, side: -1 }));
    }
  }
  return b.finish();
}

const theme = EditorView.baseTheme({
  '.cm-section-tools': {
    display: 'inline-flex', gap: '2px', marginLeft: '10px', verticalAlign: 'baseline',
    fontFamily: 'system-ui, sans-serif', fontSize: '0.75em', fontStyle: 'normal', fontWeight: 'normal',
    opacity: '0', transition: 'opacity 0.12s',
  },
  '.cm-line:hover .cm-section-tools, .cm-activeLine .cm-section-tools, .cm-section-tools:focus-within': { opacity: '0.85' },
  '.cm-section-btn': {
    border: '1px solid rgba(128,128,128,0.35)', background: 'transparent', color: 'inherit', cursor: 'pointer',
    padding: '0 5px', borderRadius: '3px', font: 'inherit', lineHeight: '1.4',
  },
  '.cm-section-btn:hover': { backgroundColor: 'rgba(128,128,128,0.2)' },
});

/** Section folding and the heading-line Fold / Copy / Cut buttons, for LaTeX, Markdown and Typst files. */
export function sections(path: string): Extension {
  const found = flavorOf(path);
  if (!found) return [];
  const flavor: Flavor = found;
  const fold = foldService.of((state, lineStart) => {
    const s = sectionOfPos(state, flavor, lineStart);
    return s && s.bodyEnd > s.headEnd ? { from: s.headEnd, to: s.bodyEnd } : null;
  });
  const tools = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildTools(view, flavor);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged || u.transactions.some((t) => t.effects.length > 0)) {
          this.decorations = buildTools(u.view, flavor);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
  return [fold, tools, theme];
}
