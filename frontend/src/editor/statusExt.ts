import { EditorView, ViewPlugin, ViewUpdate } from '@codemirror/view';

type Listener = (view: EditorView | null) => void;
const listeners = new Set<Listener>();
let current: EditorView | null = null;
const tell = () => listeners.forEach((l) => l(current));

/** Tells the status bar about the open editor's cursor, selection and text. */
export const editorStatus = ViewPlugin.fromClass(
  class {
    constructor(private view: EditorView) {
      current = view;
      queueMicrotask(tell);
    }
    update(u: ViewUpdate) {
      if (u.selectionSet || u.docChanged) tell();
    }
    destroy() {
      if (current !== this.view) return;
      current = null;
      tell();
    }
  },
);

/** Calls `l` now and whenever the cursor, the selection, the text or the open file changes. */
export function onEditorStatus(l: Listener): () => void {
  listeners.add(l);
  l(current);
  return () => listeners.delete(l);
}
