// Editor UI for review markup (AI edits and comments; which macros is per-account, see markupRules.ts):
// highlights each mark, puts accept/reject buttons in front of it, and shows a panel with a count,
// navigation and accept all / reject all. Edits go through normal transactions, so they sync and undo.
import { EditorState, Extension, Facet, RangeSetBuilder, StateField } from '@codemirror/state';
import { Decoration, EditorView, Panel, showPanel, WidgetType } from '@codemirror/view';
import { AIMark, findAIMarks, resolveAll, resolveMark } from './aiMarkup';
import { DEFAULT_RULES, MarkRule } from './markupRules';

/** Whether the document is LaTeX (where `%` starts a comment) rather than Markdown. */
const latexSource = Facet.define<boolean, boolean>({ combine: (v) => v[0] ?? true });

/** The active markup rules (the last one provided wins, so a reconfigure replaces them). */
const markRules = Facet.define<MarkRule[], MarkRule[]>({ combine: (v) => v[v.length - 1] ?? DEFAULT_RULES });

const scan = (s: EditorState) => findAIMarks(s.doc.toString(), s.facet(latexSource), s.facet(markRules));

const marksField = StateField.define<AIMark[]>({
  create: scan,
  update: (marks, tr) =>
    tr.docChanged || tr.startState.facet(markRules) !== tr.state.facet(markRules) ? scan(tr.state) : marks,
});

/** Resolve the mark that starts at `from` (looked up again, since the document may have changed). */
function resolveAt(view: EditorView, from: number, accept: boolean): boolean {
  const mark = view.state.field(marksField).find((m) => m.from === from);
  if (!mark || view.state.readOnly) return false;
  const change = resolveMark(view.state.doc.toString(), mark, accept);
  view.dispatch({ changes: change, userEvent: accept ? 'input.ai.accept' : 'delete.ai.reject' });
  return true;
}

/** Resolve every mark, repeating for marks that were nested inside others (bounded, in case of surprises). */
function resolveEverything(view: EditorView, accept: boolean) {
  if (view.state.readOnly) return;
  for (let pass = 0; pass < 20; pass++) {
    const changes = resolveAll(view.state.doc.toString(), accept, view.state.facet(latexSource), view.state.facet(markRules));
    if (!changes.length) return;
    view.dispatch({ changes, userEvent: accept ? 'input.ai.accept' : 'delete.ai.reject' });
  }
}

class ButtonsWidget extends WidgetType {
  constructor(readonly mark: AIMark, readonly readOnly: boolean) {
    super();
  }
  eq(o: ButtonsWidget) {
    return o.mark.from === this.mark.from && o.mark.rule === this.mark.rule && o.mark.tag === this.mark.tag && o.readOnly === this.readOnly;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('span');
    wrap.className = `cm-ai-btns cm-ai-btns-${this.mark.kind}`;
    const label = document.createElement('span');
    label.className = 'cm-ai-label';
    label.textContent = this.mark.tag ? `${this.mark.rule.label} · ${this.mark.tag}` : this.mark.rule.label;
    if (this.mark.where) label.title = `Moved to ${this.mark.where}`;
    wrap.append(label);
    if (this.readOnly) return wrap;
    const button = (text: string, title: string, accept: boolean, cls: string) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `cm-ai-btn ${cls}`;
      b.textContent = text;
      b.title = title;
      // mousedown, not click: keeps the editor's selection and focus where they were.
      b.onmousedown = (e) => {
        e.preventDefault();
        resolveAt(view, this.mark.from, accept);
      };
      wrap.append(b);
    };
    if (this.mark.kind === 'note' || this.mark.kind === 'comment') {
      button('✓', `Resolve: remove the ${this.mark.rule.label}`, true, 'cm-ai-accept');
    } else {
      const keeps = this.mark.kind === 'add' ? 'keep the new text' : 'remove the text';
      const undoes = this.mark.kind === 'add' ? 'drop the new text' : 'keep the text';
      button('✓', `Accept: ${keeps}`, true, 'cm-ai-accept');
      button('✗', `Reject: ${undoes}`, false, 'cm-ai-reject');
    }
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

/** Mark decorations per rule and part, cached per rule object (rules are replaced, never mutated). */
const markDecos = new WeakMap<MarkRule, { syntax: Decoration; body: Decoration }>();

function decosFor(rule: MarkRule) {
  let d = markDecos.get(rule);
  if (!d) {
    // keep: colours reach CSS only through these variables, and markupRules.ts admits only hex values.
    const style = `--cm-ai-c: ${rule.color}; --cm-ai-cd: ${rule.darkColor}`;
    d = {
      syntax: Decoration.mark({ class: `cm-ai-${rule.action} cm-ai-syntax`, attributes: { style } }),
      body: Decoration.mark({ class: `cm-ai-${rule.action} cm-ai-body`, attributes: { style } }),
    };
    markDecos.set(rule, d);
  }
  return d;
}

const decorations = EditorView.decorations.compute([marksField, EditorState.readOnly], (state) => {
  const b = new RangeSetBuilder<Decoration>();
  const ro = state.readOnly;
  for (const m of state.field(marksField)) {
    const d = decosFor(m.rule);
    b.add(m.from, m.from, Decoration.widget({ widget: new ButtonsWidget(m, ro), side: -1 }));
    // Highlight the macro name/arguments faintly and the text that the decision is about strongly.
    if (m.from < m.body.from) b.add(m.from, m.body.from, d.syntax);
    if (m.body.from < m.body.to) b.add(m.body.from, m.body.to, d.body);
    if (m.body.to < m.to) b.add(m.body.to, m.to, d.syntax);
  }
  return b.finish();
});

function jump(view: EditorView, dir: 1 | -1) {
  const marks = view.state.field(marksField);
  if (!marks.length) return;
  const head = view.state.selection.main.head;
  const next = dir === 1 ? marks.find((m) => m.from > head) ?? marks[0] : [...marks].reverse().find((m) => m.from < head) ?? marks[marks.length - 1];
  view.dispatch({ selection: { anchor: next.from }, effects: EditorView.scrollIntoView(next.from, { y: 'center' }) });
  view.focus();
}

function panel(view: EditorView): Panel {
  const dom = document.createElement('div');
  dom.className = 'cm-ai-panel';
  const count = document.createElement('span');
  const btn = (text: string, title: string, run: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.title = title;
    b.onclick = run;
    return b;
  };
  const prev = btn('‹', 'Previous AI edit', () => jump(view, -1));
  const next = btn('›', 'Next AI edit', () => jump(view, 1));
  const acceptAll = btn('Accept all', 'Keep every addition, apply every deletion, remove every note and comment in this file', () => resolveEverything(view, true));
  const rejectAll = btn('Reject all', 'Drop every addition, restore every deletion, remove every note and comment in this file', () => resolveEverything(view, false));
  acceptAll.className = 'cm-ai-accept';
  rejectAll.className = 'cm-ai-reject';
  dom.append(count, prev, next, acceptAll, rejectAll);
  const render = (s: EditorState) => {
    const marks = s.field(marksField);
    const n = (k: AIMark['kind'][]) => marks.filter((m) => k.includes(m.kind)).length;
    const ai = marks.length - n(['comment']);
    const comments = n(['comment']);
    const parts = [];
    if (ai) parts.push(`${ai} AI edit${ai === 1 ? '' : 's'} (${n(['add'])} add, ${n(['del', 'delmoved'])} delete, ${n(['note'])} note)`);
    if (comments) parts.push(`${comments} comment${comments === 1 ? '' : 's'}`);
    count.textContent = parts.join(' · ');
    acceptAll.disabled = rejectAll.disabled = s.readOnly;
  };
  render(view.state);
  return { dom, top: true, update: (u) => render(u.state) };
}

const panelExt = showPanel.compute([marksField], (s) => (s.field(marksField).length ? panel : null));

const theme = EditorView.baseTheme({
  '.cm-ai-syntax': { opacity: '0.55' },
  '&light .cm-ai-body': { color: 'var(--cm-ai-c)', backgroundColor: 'color-mix(in srgb, var(--cm-ai-c) 10%, transparent)' },
  '&dark .cm-ai-body': { color: 'var(--cm-ai-cd)', backgroundColor: 'color-mix(in srgb, var(--cm-ai-cd) 14%, transparent)' },
  '.cm-ai-del.cm-ai-body, .cm-ai-delmoved.cm-ai-body': { textDecoration: 'line-through' },
  '.cm-ai-note.cm-ai-body, .cm-ai-comment.cm-ai-body': { fontStyle: 'italic' },
  '.cm-ai-btns': {
    display: 'inline-flex', alignItems: 'center', gap: '2px', margin: '0 3px 0 1px', padding: '0 2px',
    borderRadius: '4px', fontFamily: 'system-ui, sans-serif', fontSize: '0.78em', verticalAlign: 'baseline',
    border: '1px solid rgba(128,128,128,0.35)',
  },
  '.cm-ai-label': { opacity: '0.75', padding: '0 3px' },
  '.cm-ai-btn': {
    border: 'none', background: 'transparent', cursor: 'pointer', padding: '0 4px', borderRadius: '3px',
    font: 'inherit', fontWeight: '700', color: 'inherit', lineHeight: '1.4',
  },
  '.cm-ai-btn.cm-ai-accept': { color: '#1a8f3c' },
  '.cm-ai-btn.cm-ai-reject': { color: '#c62828' },
  '.cm-ai-btn:hover': { backgroundColor: 'rgba(128,128,128,0.2)' },
  '.cm-ai-panel': {
    display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 8px', fontFamily: 'system-ui, sans-serif', fontSize: '13px',
  },
  '.cm-ai-panel > span': { marginRight: 'auto', opacity: '0.85' },
  '.cm-ai-panel button': {
    font: 'inherit', padding: '1px 8px', borderRadius: '4px', cursor: 'pointer',
    border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit',
  },
  '.cm-ai-panel button.cm-ai-accept': { color: '#1a8f3c', borderColor: 'rgba(26,143,60,0.5)' },
  '.cm-ai-panel button.cm-ai-reject': { color: '#c62828', borderColor: 'rgba(198,40,40,0.5)' },
  '.cm-ai-panel button:disabled': { opacity: '0.4', cursor: 'default' },
});

/** Review markup support, for LaTeX and Markdown sources, with the given rules (default: AI edits and \ANG). */
export function aiMarkup(path: string, rules: MarkRule[] = DEFAULT_RULES): Extension {
  const base = [markRules.of(rules), marksField, decorations, panelExt, theme];
  if (/\.(tex|ltx)$/i.test(path)) return base;
  if (/\.(md|markdown)$/i.test(path)) return [latexSource.of(false), ...base];
  return [];
}
