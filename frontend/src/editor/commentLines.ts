// Gives lines that hold nothing but a comment (`% …` in LaTeX, `<!-- … -->` in Markdown) a line style of
// their own, so commented-out text stands apart from the document. Uses the syntax tree, so it follows the
// language's own idea of a comment (a `\%` is not one; a Markdown comment can span lines).
import { Extension, RangeSetBuilder } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate } from '@codemirror/view';

const commentLine = Decoration.line({ class: 'cm-comment-line' });

/** Whether every non-blank character of the line is inside a comment token. */
function isCommentLine(view: EditorView, from: number, to: number, text: string): boolean {
  if (!text.trim()) return false;
  const spans: [number, number][] = [];
  syntaxTree(view.state).iterate({
    from,
    to,
    enter: (n) => {
      if (n.name === 'comment') spans.push([Math.max(n.from, from), Math.min(n.to, to)]);
    },
  });
  if (!spans.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i]!)) continue;
    const pos = from + i;
    if (!spans.some(([a, b]) => pos >= a && pos < b)) return false;
  }
  return true;
}

function build(view: EditorView): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to; ) {
      const line = view.state.doc.lineAt(pos);
      if (isCommentLine(view, line.from, line.to, line.text)) b.add(line.from, line.from, commentLine);
      pos = line.to + 1;
    }
  }
  return b.finish();
}

const plugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.decorations = build(u.view);
    }
  },
  { decorations: (p) => p.decorations },
);

const theme = EditorView.baseTheme({
  '.cm-comment-line': { fontStyle: 'italic', boxShadow: 'inset 3px 0 0 rgba(128, 128, 128, 0.45)' },
  '&light .cm-comment-line': { backgroundColor: 'rgba(120, 120, 120, 0.07)' },
  '&dark .cm-comment-line': { backgroundColor: 'rgba(200, 200, 200, 0.05)' },
});

/** Comment-line styling for LaTeX and Markdown sources. */
export function commentLines(path: string): Extension {
  return /\.(tex|sty|cls|ltx|dtx|md|markdown)$/i.test(path) ? [plugin, theme] : [];
}
