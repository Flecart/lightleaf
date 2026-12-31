// Editor side of comments: highlights the commented ranges, keeps the active thread in step with
// the cursor and offers a button to comment on the selection. Ranges come from the server as Yjs
// relative positions and are then mapped through every change, so they never need the network.
import { EditorSelection, EditorState, Extension, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, keymap, PluginValue, showTooltip, Tooltip, ViewPlugin, ViewUpdate } from '@codemirror/view';
import * as Y from 'yjs';
import type { DocBinding } from '../editor/socket';
import { toast } from '../ui';
import { CommentStore, EditorLink, Location, Place, WireAnchor } from './store';

interface Range {
  id: number;
  from: number;
  to: number;
}

interface Marks {
  ranges: Range[];
  /** Threads to highlight, out of `ranges`. */
  shown: Set<number>;
  active: number | null;
  /** The text a new comment is being written for. */
  draft: { from: number; to: number } | null;
}

const MAX_SELECTION = 10_000;
const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘⌥M' : 'Ctrl+Alt+M';

const setMarks = StateEffect.define<Partial<Marks>>();
const setDragging = StateEffect.define<boolean>();

const marksField = StateField.define<Marks>({
  create: () => ({ ranges: [], shown: new Set(), active: null, draft: null }),
  update(m, tr) {
    if (tr.docChanged) {
      // Inner sides, so text typed right before or after a range does not join it.
      const map = <R extends { from: number; to: number }>(r: R): R => ({ ...r, from: tr.changes.mapPos(r.from, 1), to: tr.changes.mapPos(r.to, -1) });
      const draft = m.draft && map(m.draft);
      m = { ...m, ranges: m.ranges.map(map).filter((r) => r.from < r.to), draft: draft && draft.from < draft.to ? draft : null };
    }
    for (const e of tr.effects) if (e.is(setMarks)) m = { ...m, ...e.value };
    return m;
  },
});

const highlight = Decoration.mark({ class: 'cm-comment' });
const highlightActive = Decoration.mark({ class: 'cm-comment cm-comment-active' });
const highlightDraft = Decoration.mark({ class: 'cm-comment cm-comment-active cm-comment-draft' });

const decorations = EditorView.decorations.compute([marksField], (state) => {
  const m = state.field(marksField);
  const out = m.ranges.filter((r) => m.shown.has(r.id)).map((r) => (r.id === m.active ? highlightActive : highlight).range(r.from, r.to));
  if (m.draft) out.push(highlightDraft.range(m.draft.from, m.draft.to));
  return Decoration.set(out, true);
});

/** The selection, if a comment can be placed on it. */
function commentable(state: EditorState): { from: number; to: number } | null {
  const { from, to } = state.selection.main;
  if (from === to || to - from > MAX_SELECTION || !/\S/.test(state.sliceDoc(from, to))) return null;
  return { from, to };
}

function selectionButton(state: EditorState, start: (view: EditorView) => boolean): Tooltip | null {
  if (!commentable(state) || state.field(marksField).draft) return null;
  return {
    pos: state.selection.main.head,
    above: true,
    create(view) {
      const dom = document.createElement('div');
      dom.className = 'cm-comment-add';
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = 'Comment';
      b.title = `Comment on the selection (${MOD})`;
      // mousedown, not click: keeps the selection.
      b.onmousedown = (e) => {
        e.preventDefault();
        start(view);
      };
      dom.append(b);
      return { dom };
    },
  };
}

const b64 = {
  encode: (u: Uint8Array) => btoa(String.fromCharCode(...u)),
  decode: (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)),
};

class CommentsPlugin implements PluginValue, EditorLink {
  readonly path: string;
  private unsubscribe: () => void;
  private scheduled = false;
  private destroyed = false;
  private seen: WireAnchor[] | undefined;
  /** Some position refers to an edit that has not arrived yet. */
  private incomplete = false;

  constructor(private view: EditorView, private store: CommentStore, private text: Y.Text, path: string) {
    this.path = path;
    this.unsubscribe = store.subscribe(this.schedule);
    window.addEventListener('mouseup', this.dragEnd);
    queueMicrotask(() => !this.destroyed && store.setEditor(this));
    this.schedule();
  }

  private dragEnd = () => {
    if (this.view.state.field(dragging)) this.view.dispatch({ effects: setDragging.of(false) });
  };

  /** Applies the store's state soon: it may change while the editor is updating. */
  private schedule = () => {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (!this.destroyed) this.sync();
    });
  };

  private resolve(anchors: WireAnchor[]): Range[] {
    const doc = this.text.doc!;
    const out: Range[] = [];
    this.incomplete = false;
    const index = (s: string) => {
      const p = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(b64.decode(s)), doc);
      if (!p) this.incomplete = true;
      return p?.type === this.text ? p.index : -1;
    };
    for (const a of anchors) {
      if (!a.start || !a.end) continue;
      const from = index(a.start);
      const to = index(a.end);
      if (from >= 0 && from < to && to <= this.view.state.doc.length) out.push({ id: a.id, from, to });
    }
    return out;
  }

  private sync() {
    const { store, view } = this;
    const m = view.state.field(marksField);
    const change: Partial<Marks> = {};
    const anchors = store.anchors.get(this.path);
    if (anchors && (anchors !== this.seen || this.incomplete)) {
      this.seen = anchors;
      change.ranges = this.resolve(anchors);
    }
    if (m.active !== store.active) change.active = store.active;
    const ranges = change.ranges ?? m.ranges;
    const shown = ranges.filter((r) => store.highlighted(r.id)).map((r) => r.id);
    if (shown.length !== m.shown.size || shown.some((id) => !m.shown.has(id))) change.shown = new Set(shown);
    if (Object.keys(change).length) view.dispatch({ effects: setMarks.of(change) });
    // keep: with threads but no usable positions yet, "not known" must not show as "text deleted".
    const known = anchors ? !this.incomplete : ![...store.threads.values()].some((t) => t.path === this.path);
    if (store.editor === this && known && (change.ranges || !store.locations)) this.report();
  }

  private report() {
    const { doc } = this.view.state;
    const l = new Map<number, Location>();
    for (const r of this.view.state.field(marksField).ranges) l.set(r.id, { from: r.from, line: doc.lineAt(r.from).number });
    this.store.setLocations(l);
  }

  update(u: ViewUpdate) {
    if (u.docChanged) {
      if (this.incomplete) this.schedule();
      // The store redraws the panel and may call back into the editor: not during an update.
      queueMicrotask(() => !this.destroyed && this.store.editor === this && this.store.locations && this.report());
    }
    if (u.selectionSet && u.view.hasFocus && !u.transactions.some((t) => t.effects.some((e) => e.is(setMarks)))) {
      const id = this.threadAt(u.state.selection.main.head);
      queueMicrotask(() => !this.destroyed && this.store.cursorIn(id));
    }
  }

  /** The innermost highlighted thread at a position. */
  threadAt(pos: number): number | null {
    const m = this.view.state.field(marksField);
    let best: Range | null = null;
    for (const r of m.ranges) {
      if (m.shown.has(r.id) && r.from <= pos && pos <= r.to && (!best || r.to - r.from < best.to - best.from)) best = r;
    }
    return best?.id ?? null;
  }

  startDraft(): boolean {
    const { view } = this;
    let r = commentable(view.state);
    if (!r && view.state.selection.main.empty) {
      const word = view.state.wordAt(view.state.selection.main.head);
      if (word) r = { from: word.from, to: word.to };
    }
    if (!r) {
      toast('Select the text you want to comment on (at most 10 000 characters)', 'info');
      return true;
    }
    view.dispatch({ selection: EditorSelection.cursor(r.to), effects: setMarks.of({ draft: r }) });
    this.store.startDraft(view.state.sliceDoc(r.from, r.to));
    return true;
  }

  private place(r: { from: number; to: number } | null): Place | null {
    if (!r || this.text.length !== this.view.state.doc.length) return null;
    const rel = (i: number, assoc: number) => b64.encode(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(this.text, i, assoc)));
    return { path: this.path, quote: this.view.state.sliceDoc(r.from, r.to), start: r.from, relStart: rel(r.from, 0), relEnd: rel(r.to, -1) };
  }

  draftPlace() {
    return this.place(this.view.state.field(marksField).draft);
  }

  selectionPlace() {
    return this.place(commentable(this.view.state));
  }

  clearDraft() {
    if (this.view.state.field(marksField).draft) this.view.dispatch({ effects: setMarks.of({ draft: null }) });
  }

  reveal(id: number) {
    const r = this.view.state.field(marksField).ranges.find((x) => x.id === id);
    if (!r) return false;
    this.view.dispatch({ selection: EditorSelection.cursor(r.from), effects: EditorView.scrollIntoView(r.from, { y: 'center' }) });
    return true;
  }

  destroy() {
    this.destroyed = true;
    this.unsubscribe();
    window.removeEventListener('mouseup', this.dragEnd);
    // Not synchronously: the page may be rendering.
    queueMicrotask(() => this.store.clearEditor(this));
  }
}

/** Whether the mouse button is down: the button for the selection waits until it is released. */
const dragging = StateField.define<boolean>({
  create: () => false,
  update: (v, tr) => tr.effects.reduce((x, e) => (e.is(setDragging) ? e.value : x), v),
});

const theme = EditorView.baseTheme({
  '.cm-comment': { backgroundColor: 'rgba(255, 196, 0, 0.24)', borderBottom: '2px solid rgba(230, 160, 0, 0.75)' },
  '.cm-comment-active': { backgroundColor: 'rgba(255, 179, 0, 0.46)' },
  '.cm-comment-draft': { borderBottomStyle: 'dashed' },
  '.cm-tooltip.cm-comment-add': { border: 'none', background: 'none', paddingBottom: '4px' },
  '.cm-comment-add button': {
    font: '500 12px system-ui, sans-serif', padding: '4px 10px', borderRadius: '5px', border: '1px solid rgba(128,128,128,0.4)',
    background: 'var(--panel)', color: 'var(--text)', cursor: 'pointer', boxShadow: '0 2px 8px rgba(0,0,0,0.18)',
  },
  '.cm-comment-add button:hover': { background: 'var(--hover)' },
});

/** Comments for the document of `binding`. */
export function comments(store: CommentStore, binding: DocBinding): Extension {
  const plugin = ViewPlugin.define((view) => new CommentsPlugin(view, store, binding.text, binding.path));
  const start = (view: EditorView) => view.plugin(plugin)?.startDraft() ?? false;
  return [
    marksField,
    dragging,
    plugin,
    decorations,
    showTooltip.compute(['selection', marksField, dragging], (s) => (s.field(dragging) ? null : selectionButton(s, start))),
    EditorView.domEventHandlers({
      mousedown(e, view) {
        if (e.button === 0) view.dispatch({ effects: setDragging.of(true) });
      },
      click(e, view) {
        // A plain click on commented text opens its thread.
        const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
        const id = view.state.selection.main.empty && (e.target as HTMLElement).closest?.('.cm-comment') && pos !== null ? view.plugin(plugin)?.threadAt(pos) : null;
        if (id && !store.panelOpen) store.set({ panelOpen: true });
      },
    }),
    keymap.of([{ key: 'Mod-Alt-m', run: start, preventDefault: true }]),
    theme,
  ];
}
