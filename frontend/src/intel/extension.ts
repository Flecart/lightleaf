/**
 * The editor side of the project index: completion, hover cards, go to definition, references,
 * rename, marks for static checks and the preview of the equation at the cursor.
 */
import { EditorSelection, EditorState, Extension, Prec, StateEffect, StateField } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, hoverTooltip, keymap, showTooltip, Tooltip, ViewPlugin, ViewUpdate } from '@codemirror/view';
import { bibSource, latexSource, markdownSource, typstSource } from './complete';
import type { Problem } from './lint';
import { definitionOf, locations, renamable, resolveTarget, Target, targetAt } from './nav';
import { citeCard, commandCard, fileCard, h, labelCard, mathBox } from './previews';
import { mathAt } from './scan';
import type { Intel } from './store';
import './intel.css';

// ---- marks of static checks -------------------------------------------------------------------

const setProblems = StateEffect.define<Problem[]>();

interface Mark {
  from: number;
  to: number;
  problem: Problem;
}

const problemField = StateField.define<{ marks: Mark[]; deco: DecorationSet }>({
  create: () => ({ marks: [], deco: Decoration.none }),
  update(value, tr) {
    for (const e of tr.effects) {
      if (!e.is(setProblems)) continue;
      const size = tr.newDoc.length;
      const marks = e.value.filter((p) => !p.quiet && p.from < p.to && p.to <= size).map((problem) => ({ from: problem.from, to: problem.to, problem }));
      const deco = Decoration.set(marks.map((m) => Decoration.mark({ class: `cm-intel cm-intel-${m.problem.severity}` }).range(m.from, m.to)), true);
      return { marks, deco };
    }
    if (!tr.docChanged) return value;
    return {
      marks: value.marks.map((m) => ({ ...m, from: tr.changes.mapPos(m.from, 1), to: tr.changes.mapPos(m.to, -1) })).filter((m) => m.from < m.to),
      deco: value.deco.map(tr.changes),
    };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

// ---- commands ---------------------------------------------------------------------------------

function at(intel: Intel, path: string, state: EditorState, pos = state.selection.main.head): Target | null {
  intel.sync();
  return targetAt(intel.index, path, pos);
}

export function goToDefinition(intel: Intel, t: Target): boolean {
  if (t.kind === 'file') {
    const file = resolveTarget(intel.index, t);
    if (file) intel.goto({ path: file, from: 0, to: 0 });
    return !!file;
  }
  if (t.definition) return findReferences(intel, t);
  const def = definitionOf(intel.index, t);
  if (def) intel.goto(def);
  return !!def;
}

export function findReferences(intel: Intel, target: Target): boolean {
  intel.set({ results: { target, locations: locations(intel.index, target) }, dock: 'references' });
  return true;
}

function startRename(intel: Intel, t: Target): boolean {
  if (!intel.host.canWrite || !renamable(intel.index, t)) return false;
  intel.set({ renaming: t });
  return true;
}

// ---- hover ------------------------------------------------------------------------------------

function button(label: string, run: () => void): HTMLElement {
  const b = h('button', 'intel-btn', label) as HTMLButtonElement;
  b.type = 'button';
  b.onmousedown = (e) => {
    e.preventDefault();
    run();
  };
  return b;
}

function targetCard(intel: Intel, path: string, t: Target): HTMLElement | null {
  const { index } = intel;
  if (t.kind === 'label') {
    const label = index.labels(path).find((l) => l.name === t.name);
    return label ? labelCard(intel, label) : null;
  }
  if (t.kind === 'cite') {
    const e = index.entries(path).find((x) => x.entry.key === t.name) ?? index.allEntries().find((x) => x.entry.key === t.name);
    if (e) return citeCard(e.entry, e.path);
    const item = index.bibItems(path).find((b) => b.name === t.name);
    return item ? h('div', 'intel-card', h('div', 'intel-text', item.text || item.name)) : null;
  }
  if (t.kind === 'file') {
    const file = resolveTarget(index, t);
    return file ? fileCard(intel, file, path) : null;
  }
  return commandCard(intel, path, t.name, t.kind === 'env');
}

function hover(intel: Intel, path: string) {
  return (view: EditorView, pos: number): Tooltip | null => {
    const problems = view.state.field(problemField).marks.filter((m) => pos >= m.from && pos <= m.to);
    const t = at(intel, path, view.state, pos);
    const scan = intel.index.get(path);
    const region = !t && scan?.kind === 'latex' ? mathAt(scan, pos) : null;
    const card = t ? targetCard(intel, path, t) : null;
    // keep: the equation under the cursor already has its preview.
    const math = region && !(intel.prefs.preview && cursorIn(view.state, region)) ? mathBox(intel, path, scan!, region) : null;
    if (problems.length === 0 && !card && !math) return null;
    const from = t?.from ?? (math ? region!.from : problems[0]!.from);
    const to = t?.to ?? (math ? region!.to : problems[0]!.to);
    return {
      pos: math ? Math.max(from, view.state.doc.lineAt(pos).from) : from, end: math ? pos : to, above: true,
      create: () => {
        const dom = h('div', 'intel-hover');
        for (const { problem, from: a, to: b } of problems) {
          const row = h('div', `intel-problem ${problem.severity}`, h('span', '', problem.message));
          const fix = problem.fix;
          if (fix && !view.state.readOnly) {
            row.append(button(fix.title, () => {
              // keep: the marks moved with the text since the check ran; so must the fix.
              const shift = a - problem.from;
              if (b - a !== problem.to - problem.from) return;
              view.dispatch({ changes: fix.edits.map((e) => ({ ...e, from: e.from + shift, to: e.to + shift })), userEvent: 'input.complete' });
            }));
          }
          dom.append(row);
        }
        if (math) dom.append(math);
        if (card) dom.append(card);
        if (t && card) {
          const actions = h('div', 'intel-actions');
          if (!t.definition || t.kind === 'file') actions.append(button(t.kind === 'file' ? 'Open' : 'Go to definition', () => goToDefinition(intel, t)));
          if (t.kind !== 'file') actions.append(button('Find references', () => findReferences(intel, t)));
          if (intel.host.canWrite && renamable(intel.index, t)) actions.append(button('Rename', () => startRename(intel, t)));
          dom.append(actions);
        }
        return { dom };
      },
    };
  };
}

// ---- equation at the cursor -------------------------------------------------------------------

const setPreview = StateEffect.define<Tooltip | null>();
const previewField = StateField.define<Tooltip | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setPreview)) return e.value;
    return value && tr.docChanged ? { ...value, pos: tr.changes.mapPos(value.pos) } : value;
  },
  provide: (f) => showTooltip.from(f),
});

function cursorIn(state: EditorState, r: { from: number; to: number }): boolean {
  const { head } = state.selection.main;
  return head > r.from && head < r.to;
}

const PREVIEW_DELAY = 250;

// ---- the plugin that ties the editor to the store -----------------------------------------------

function connection(intel: Intel, path: string) {
  return ViewPlugin.fromClass(
    class {
      private off: () => void;
      private timer: number | undefined;
      private shown = '';
      private known: Problem[] | null = null;

      constructor(readonly view: EditorView) {
        intel.attach(path, () => this.view.state.doc.toString());
        this.off = intel.subscribe(() => this.publish());
        this.timer = window.setTimeout(() => this.publish(), 0);
      }

      update(u: ViewUpdate) {
        if (u.docChanged) intel.touch();
        if (u.docChanged || u.selectionSet || u.focusChanged) {
          clearTimeout(this.timer);
          this.timer = window.setTimeout(() => this.preview(), PREVIEW_DELAY);
        }
      }

      /** Shows the latest problems, unless typing went on since they were computed. */
      private publish() {
        if (intel.problems !== this.known && !intel.stale) {
          this.known = intel.problems;
          this.view.dispatch({ effects: setProblems.of(intel.problems.filter((p) => p.path === path)) });
        }
        if (!intel.prefs.preview && this.shown) this.preview();
      }

      private preview() {
        const { state } = this.view;
        const show = intel.prefs.preview && this.view.hasFocus && state.selection.main.empty && /\.(tex|ltx)$/i.test(path);
        if (show) intel.sync();
        const scan = show ? intel.index.get(path) : undefined;
        const region = scan ? mathAt(scan, state.selection.main.head) : null;
        const inside = region && cursorIn(state, region) && region.innerTo - region.innerFrom > 1 ? region : null;
        const key = inside ? `${inside.from}:${scan!.text.slice(inside.from, inside.to)}` : '';
        if (key === this.shown) return;
        const box = inside && mathBox(intel, path, scan!, inside);
        this.shown = box ? key : '';
        if (!box && !state.field(previewField)) return;
        const dom = box && h('div', 'intel-cursor-math', box);
        this.view.dispatch({ effects: setPreview.of(dom ? { pos: inside!.from, above: true, create: () => ({ dom }) } : null) });
      }

      destroy() {
        clearTimeout(this.timer);
        this.off();
        intel.detach(path);
      }
    },
  );
}

/** Underlines what a click would follow while Ctrl (or ⌘) is held. */
const setLink = StateEffect.define<{ from: number; to: number } | null>();
const linkField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setLink)) return e.value ? Decoration.set(Decoration.mark({ class: 'cm-intel-link' }).range(e.value.from, e.value.to)) : Decoration.none;
    return tr.docChanged ? Decoration.none : value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

function links(intel: Intel, path: string): Extension {
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
  const held = (e: MouseEvent | KeyboardEvent) => (isMac ? e.metaKey : e.ctrlKey);
  const clear = (view: EditorView) => {
    if (view.state.field(linkField).size > 0) view.dispatch({ effects: setLink.of(null) });
  };
  const follow = (view: EditorView, e: MouseEvent): Target | null => {
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
    return pos === null ? null : at(intel, path, view.state, pos);
  };
  return EditorView.domEventHandlers({
    mousedown(e, view) {
      if (!held(e) || e.button !== 0 || e.altKey || e.shiftKey) return false;
      const t = follow(view, e);
      if (!t || t.definition) return false;
      e.preventDefault();
      clear(view);
      view.dispatch({ selection: EditorSelection.cursor(t.from) });
      return goToDefinition(intel, t);
    },
    mousemove(e, view) {
      const t = held(e) ? follow(view, e) : null;
      if (!t || t.definition) clear(view);
      else {
        let same = false;
        view.state.field(linkField).between(t.from, t.to, (from, to) => void (same ||= from === t.from && to === t.to));
        if (!same) view.dispatch({ effects: setLink.of(t) });
      }
      return false;
    },
    keyup(_, view) {
      clear(view);
      return false;
    },
    mouseleave(_, view) {
      clear(view);
      return false;
    },
  });
}

export function intelligence(path: string, intel: Intel): Extension {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const source = /^(tex|ltx|sty|cls|tikz|pgf)$/.test(ext) ? latexSource(intel, path)
    : ext === 'typ' ? typstSource(intel, path)
    : ext === 'bib' ? bibSource(intel)
    : /^(md|markdown)$/.test(ext) ? markdownSource(intel, path)
    : null;
  if (!source) return [];
  const data = [{ autocomplete: source }];
  const complete = EditorState.languageData.of(() => data);
  if (/^(md|markdown)$/.test(ext)) return complete;
  const run = (f: (t: Target) => boolean) => (view: EditorView) => {
    const t = at(intel, path, view.state);
    return t ? f(t) : false;
  };
  return [
    complete, problemField, previewField, linkField, connection(intel, path), links(intel, path),
    hoverTooltip(hover(intel, path), { hideOnChange: true, hoverTime: 350 }),
    Prec.high(keymap.of([
      // keep: F12 opens the browser's tools when the editor lets it through, even over nothing.
      { key: 'F12', run: (v) => (run((t) => goToDefinition(intel, t))(v), true), preventDefault: true },
      { key: 'Shift-F12', run: run((t) => findReferences(intel, t)), preventDefault: true },
      { key: 'F2', run: run((t) => startRename(intel, t)), preventDefault: true },
      { key: 'Alt-ArrowLeft', mac: 'Ctrl--', run: () => intel.goBack() },
    ])),
  ];
}
