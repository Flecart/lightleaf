/** Named positions that follow edits (also those of collaborators) while a dialog is open. */
import { StateEffect, StateField } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

export interface TrackedRange {
  from: number;
  to: number;
}

const setRange = StateEffect.define<{ id: number; range: TrackedRange | null }>();

export const trackedRanges = StateField.define<ReadonlyMap<number, TrackedRange>>({
  create: () => new Map(),
  update(value, tr) {
    let v = value;
    if (tr.docChanged && v.size > 0) {
      v = new Map([...v].map(([id, r]) => {
        const from = tr.changes.mapPos(r.from, 1);
        return [id, { from, to: Math.max(from, tr.changes.mapPos(r.to, -1)) }];
      }));
    }
    for (const e of tr.effects) {
      if (!e.is(setRange)) continue;
      const next = new Map(v);
      if (e.value.range) next.set(e.value.id, e.value.range);
      else next.delete(e.value.id);
      v = next;
    }
    return v;
  },
});

let nextId = 1;

export interface Tracker {
  /** Where the range is now; null when the editor it was in is gone. */
  get(): TrackedRange | null;
  stop(): void;
}

export function track(view: EditorView, from: number, to = from): Tracker {
  const id = nextId++;
  view.dispatch({ effects: setRange.of({ id, range: { from, to } }) });
  return {
    get: () => (view.dom.isConnected ? (view.state.field(trackedRanges, false)?.get(id) ?? null) : null),
    stop: () => {
      if (view.dom.isConnected) view.dispatch({ effects: setRange.of({ id, range: null }) });
    },
  };
}
