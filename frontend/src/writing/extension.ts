/**
 * The writing tools as one CodeMirror extension. It follows the preferences and focus mode on its own: a plugin
 * watches both stores and reconfigures the parts below, so the editor component only has to include it.
 */
import { Compartment, type Extension, Prec } from '@codemirror/state';
import { EditorView, gutter, GutterMarker, keymap, lineNumbers, scrollPastEnd, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { focusMode } from './focusExt';
import { type WritingHost, writingHost } from './host';
import { loadKeymap } from './keymaps';
import { fontStack, type KeymapName } from './prefs';
import { smartPaste } from './smartPaste';
import { stickyHeader } from './sticky';
import { focusStore, prefsStore } from './store';
import { themeExtension } from './themes';
import { trackedRanges } from './tracked';

const keymapSlot = new Compartment();
const optionSlot = new Compartment();
const numberSlot = new Compartment();
const focusSlot = new Compartment();

class NumberMarker extends GutterMarker {
  constructor(readonly text: string) {
    super();
  }
  eq(other: NumberMarker) {
    return other.text === this.text;
  }
  toDOM() {
    return document.createTextNode(this.text);
  }
}

/** Distance to the cursor's line, whose own number stays absolute. The stock gutter never redraws on cursor moves. */
const relativeNumbers = gutter({
  class: 'cm-lineNumbers',
  lineMarker(view, block) {
    const { doc, selection } = view.state;
    const n = doc.lineAt(block.from).number;
    const cur = doc.lineAt(selection.main.head).number;
    return new NumberMarker(String(n === cur ? n : Math.abs(n - cur)));
  },
  lineMarkerChange: (u) => u.selectionSet || u.docChanged,
  initialSpacer: (view) => new NumberMarker('9'.repeat(Math.max(2, String(view.state.doc.lines).length))),
});

const numbers = () => (prefsStore.get().relativeNumbers ? relativeNumbers : lineNumbers());

/** Line numbers, in the place of the gutter order where the editor puts them. */
export const numberGutter = (): Extension => numberSlot.of(numbers());

/** The colour theme and highlight style for the light or dark editor. */
export function editorTheme(dark: boolean): Extension {
  const p = prefsStore.get();
  return themeExtension(dark ? p.darkTheme : p.lightTheme, dark);
}

function options(host: WritingHost): Extension {
  const p = prefsStore.get();
  const stack = fontStack(p.fontFamily);
  const attributes: Record<string, string> = { spellcheck: String(p.spellcheck), autocorrect: 'off', autocapitalize: 'off' };
  if (p.spellLang) attributes.lang = p.spellLang;
  return [
    p.wrap ? EditorView.lineWrapping : [],
    p.scrollPastEnd ? scrollPastEnd() : [],
    EditorView.contentAttributes.of(attributes),
    EditorView.theme({ '&': { '--ed-line-height': String(p.lineHeight), ...(stack ? { '--mono': stack } : {}) } }),
    p.stickyHeader ? stickyHeader(host.path) : [],
    p.smartPaste && host.dialect ? smartPaste(host.dialect) : [],
  ];
}

function focus(): Extension {
  const p = prefsStore.get();
  return focusStore.get() ? focusMode({ typewriter: p.focusTypewriter, dim: p.focusDim }) : [];
}

const updateListeners = new Set<(view: EditorView) => void>();

/** Calls back after edits and cursor moves, at most once per frame. */
export function onEditorUpdate(listener: (view: EditorView) => void): () => void {
  updateListeners.add(listener);
  return () => updateListeners.delete(listener);
}

const follower = ViewPlugin.fromClass(
  class {
    keymap: KeymapName = 'default';
    frame = 0;
    off: (() => void)[];
    alive = true;
    constructor(readonly view: EditorView) {
      let seen = prefsStore.get();
      this.off = [
        prefsStore.subscribe(() => {
          const p = prefsStore.get();
          const effects = [optionSlot.reconfigure(options(view.state.facet(writingHost)!)), focusSlot.reconfigure(focus())];
          if (p.relativeNumbers !== seen.relativeNumbers) effects.push(numberSlot.reconfigure(numbers()));
          seen = p;
          view.dispatch({ effects });
          this.useKeymap();
        }),
        focusStore.subscribe(() => view.dispatch({ effects: focusSlot.reconfigure(focus()) })),
      ];
      this.useKeymap();
    }
    useKeymap() {
      const name = prefsStore.get().keymap;
      if (name === this.keymap) return;
      this.keymap = name;
      loadKeymap(name)
        .then((ext) => {
          if (this.alive && this.keymap === name) this.view.dispatch({ effects: keymapSlot.reconfigure(ext) });
        })
        .catch(() => {
          this.keymap = 'default';
        });
    }
    update(u: ViewUpdate) {
      if (this.frame || !(u.docChanged || u.selectionSet)) return;
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        for (const l of updateListeners) l(this.view);
      });
    }
    destroy() {
      this.alive = false;
      cancelAnimationFrame(this.frame);
      for (const f of this.off) f();
    }
  },
);

/** Everything but the line numbers and the theme. Goes first, so that Vim and Emacs see keys before other bindings. */
export function writingTools(host: WritingHost): Extension {
  return [
    keymapSlot.of([]),
    writingHost.of(host),
    trackedRanges,
    optionSlot.of(options(host)),
    focusSlot.of(focus()),
    Prec.high(keymap.of([{ key: 'Mod-Alt-z', run: () => (focusStore.set(!focusStore.get()), true), preventDefault: true }])),
    follower,
  ];
}
