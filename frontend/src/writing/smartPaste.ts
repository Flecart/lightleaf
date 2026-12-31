/**
 * Pasting into a document: formatted text becomes LaTeX, Typst or Markdown, and a URL pasted over a selection
 * makes the selection a link. A small notice offers the plain text instead; Ctrl+Shift+V always pastes plain.
 */
import { EditorState, StateEffect, StateField, type Extension } from '@codemirror/state';
import { EditorView, showTooltip, type Tooltip } from '@codemirror/view';
import { placeAt } from './context';
import { linkMarkup, type Dialect } from './dialect';
import { breakUndo } from './host';
import { readHtml } from './htmlToRich';
import { isRich, renderBlocks } from './richText';

interface Pasted {
  from: number;
  to: number;
  plain: string;
}

const setPasted = StateEffect.define<Pasted | null>();

const pastedField = StateField.define<Pasted | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setPasted)) return e.value;
    if (!value) return null;
    // keep: the user went on writing, so the offer is over; a collaborator's edit only moves it.
    if (tr.isUserEvent('input') || tr.isUserEvent('delete') || tr.isUserEvent('undo')) return null;
    return tr.docChanged ? { ...value, from: tr.changes.mapPos(value.from, 1), to: tr.changes.mapPos(value.to, -1) } : value;
  },
  provide: (f) => showTooltip.from(f, (p) => (p ? notice(p) : null)),
});

function notice(p: Pasted): Tooltip {
  return {
    pos: p.to,
    above: false,
    create(view) {
      const dom = document.createElement('div');
      dom.className = 'cm-paste-notice';
      const plain = document.createElement('button');
      plain.textContent = 'Use plain text';
      plain.onmousedown = (e) => {
        e.preventDefault();
        const now = view.state.field(pastedField);
        if (!now) return;
        view.dispatch({
          changes: { from: now.from, to: now.to, insert: now.plain },
          selection: { anchor: now.from + view.state.toText(now.plain).length },
          effects: setPasted.of(null),
          userEvent: 'input.paste',
        });
      };
      const close = document.createElement('button');
      close.textContent = '×';
      close.setAttribute('aria-label', 'Dismiss');
      close.onmousedown = (e) => {
        e.preventDefault();
        view.dispatch({ effects: setPasted.of(null) });
      };
      const timer = setTimeout(() => view.dom.isConnected && view.dispatch({ effects: setPasted.of(null) }), 15_000);
      dom.append('Pasted with formatting', plain, close);
      return { dom, destroy: () => clearTimeout(timer) };
    },
  };
}

const URL_ONLY = /^(https?:\/\/|mailto:)[^\s"<>\\{}]+$/i;

function insert(view: EditorView, text: string, plain: string) {
  const { from, to } = view.state.selection.main;
  const length = view.state.toText(text).length;
  breakUndo(view);
  view.dispatch({
    changes: { from, to, insert: text },
    selection: { anchor: from + length },
    effects: setPasted.of({ from, to: from + length, plain }),
    scrollIntoView: true,
    userEvent: 'input.paste',
  });
  breakUndo(view);
}

/** What a paste turns into, or null to leave it to the editor. */
function convert(state: EditorState, dialect: Dialect, data: DataTransfer): string | null {
  const plain = data.getData('text/plain');
  const { from, to } = state.selection.main;
  if (state.selection.ranges.length !== 1 || !plain.trim() || placeAt(state, from, dialect) !== 'text') return null;
  const url = plain.trim();
  if (URL_ONLY.test(url)) {
    const selected = state.sliceDoc(from, to);
    if (!selected.trim() || selected.includes('\n') || URL_ONLY.test(selected.trim())) return null;
    return linkMarkup(dialect, url, selected);
  }
  const html = data.getData('text/html');
  // keep: code editors put syntax colours on the clipboard, and source text must arrive as it is.
  if (!html || data.types.includes('vscode-editor-data') || /\\(begin|section|documentclass|cite|ref)\b/.test(plain)) return null;
  const blocks = readHtml(html);
  if (blocks.length === 0 || !isRich(blocks)) return null;
  const text = renderBlocks(dialect, blocks);
  const line = state.doc.lineAt(from);
  const midLine = line.text.slice(0, from - line.from).trim() !== '' && blocks[0]!.type !== 'para';
  return (midLine ? '\n\n' : '') + text + (blocks.length > 1 || blocks[0]!.type !== 'para' ? '\n' : '');
}

export function smartPaste(dialect: Dialect): Extension {
  return [
    pastedField,
    EditorView.domEventHandlers({
      paste(e, view) {
        if (!e.clipboardData || view.state.readOnly) return false;
        const text = convert(view.state, dialect, e.clipboardData);
        if (text === null) return false;
        e.preventDefault();
        insert(view, text, e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n'));
        return true;
      },
    }),
  ];
}
