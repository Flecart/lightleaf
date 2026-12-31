/** What the writing extensions need from the editor they run in. */
import { Facet } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type * as Y from 'yjs';
import { yUndoManagerKeymap } from 'y-codemirror.next';
import type { Dialect } from './dialect';

export interface WritingHost {
  path: string;
  dialect: Dialect | null;
  undo: Y.UndoManager;
  compile(): void;
}

export const writingHost = Facet.define<WritingHost, WritingHost | null>({ combine: (v) => v[0] ?? null });

/** Undo and redo through Yjs, which only takes back the user's own edits. The view has no other history. */
export const undo = yUndoManagerKeymap.find((k) => k.key === 'Mod-z')!.run!;
export const redo = yUndoManagerKeymap.find((k) => k.key === 'Mod-Shift-z')!.run!;

/** The next edit starts a new undo step. */
export const breakUndo = (view: EditorView) => view.state.facet(writingHost)?.undo.stopCapturing();
