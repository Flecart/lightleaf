/** Focus mode inside the editor: the cursor's line stays in the middle, and other paragraphs are dimmed. */
import type { EditorState, Extension } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';

/** The block of non-blank lines around the cursor (or just the blank line it is on). */
export function paragraphAt(state: EditorState, pos: number): { first: number; last: number } {
  const doc = state.doc;
  let first = doc.lineAt(pos).number;
  let last = first;
  const blank = (n: number) => doc.line(n).text.trim() === '';
  if (blank(first)) return { first, last };
  while (first > 1 && !blank(first - 1)) first--;
  while (last < doc.lines && !blank(last + 1)) last++;
  return { first, last };
}

const near = Decoration.line({ class: 'cm-focus-near' });

const dim = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.selectionSet || u.viewportChanged) this.decorations = this.build(u.view);
    }
    build(view: EditorView): DecorationSet {
      const { state } = view;
      const { first, last } = paragraphAt(state, state.selection.main.head);
      const from = Math.max(first, state.doc.lineAt(view.viewport.from).number);
      const to = Math.min(last, state.doc.lineAt(view.viewport.to).number);
      const lines = [];
      for (let n = from; n <= to; n++) lines.push(near.range(state.doc.line(n).from));
      return Decoration.set(lines);
    }
  },
  { decorations: (v) => v.decorations },
);

const typewriter = [
  EditorView.theme({ '.cm-content': { paddingTop: '45vh !important', paddingBottom: '45vh !important' } }),
  ViewPlugin.define((view) => {
    const center = () => view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { y: 'center' }) });
    setTimeout(() => view.dom.isConnected && center());
    let queued = false;
    return {
      update(u: ViewUpdate) {
        // keep: a click must not move the text away under the pointer, and collaborators' edits must not scroll.
        const own = u.transactions.some((tr) => tr.isUserEvent('input') || tr.isUserEvent('delete') || (tr.selection && !tr.isUserEvent('select.pointer')));
        if (!own || queued || (!u.selectionSet && !u.docChanged)) return;
        queued = true;
        requestAnimationFrame(() => {
          queued = false;
          if (view.dom.isConnected) center();
        });
      },
    };
  }),
];

export function focusMode(o: { typewriter: boolean; dim: boolean }): Extension {
  return [
    EditorView.editorAttributes.of({ class: o.dim ? 'cm-focus-mode cm-focus-dim' : 'cm-focus-mode' }),
    o.dim ? dim : [],
    o.typewriter ? typewriter : [],
  ];
}
