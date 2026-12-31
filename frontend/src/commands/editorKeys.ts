// Names for the editor's key bindings, so the help dialog can be generated from the keymaps that
// are really active instead of a hand-written list.
import * as cmd from '@codemirror/commands';
import * as search from '@codemirror/search';
import * as lang from '@codemirror/language';
import { closeCompletion, startCompletion } from '@codemirror/autocomplete';
import { EditorView, KeyBinding, keymap } from '@codemirror/view';
import { isMac } from './keys';

const NAMES = new Map<unknown, string>([
  [startCompletion, 'Show completions'],
  [closeCompletion, 'Close completions'],
  [search.openSearchPanel, 'Find and replace in this file'],
  [search.findNext, 'Find next'],
  [search.findPrevious, 'Find previous'],
  [search.selectNextOccurrence, 'Add next occurrence to the selection'],
  [search.selectSelectionMatches, 'Select all occurrences'],
  [search.gotoLine, 'Go to line (in this file)'],
  [cmd.toggleComment, 'Toggle comment'],
  [cmd.toggleBlockComment, 'Toggle block comment'],
  [cmd.selectLine, 'Select line'],
  [cmd.selectAll, 'Select all'],
  [cmd.deleteLine, 'Delete line'],
  [cmd.moveLineUp, 'Move line up'],
  [cmd.moveLineDown, 'Move line down'],
  [cmd.copyLineUp, 'Copy line up'],
  [cmd.copyLineDown, 'Copy line down'],
  [cmd.addCursorAbove, 'Add cursor above'],
  [cmd.addCursorBelow, 'Add cursor below'],
  [cmd.simplifySelection, 'Back to a single cursor'],
  [cmd.indentMore, 'Indent'],
  [cmd.indentLess, 'Unindent'],
  [cmd.indentSelection, 'Re-indent the selection'],
  [cmd.insertBlankLine, 'Insert a blank line below'],
  [cmd.cursorMatchingBracket, 'Go to the matching bracket'],
  [cmd.cursorDocStart, 'Go to the start of the file'],
  [cmd.cursorDocEnd, 'Go to the end of the file'],
  [cmd.cursorGroupLeft, 'Move one word left'],
  [cmd.cursorGroupRight, 'Move one word right'],
  [cmd.deleteGroupBackward, 'Delete the word before the cursor'],
  [cmd.deleteGroupForward, 'Delete the word after the cursor'],
  [lang.foldCode, 'Fold'],
  [lang.unfoldCode, 'Unfold'],
  [lang.foldAll, 'Fold everything'],
  [lang.unfoldAll, 'Unfold everything'],
]);

/** Bindings made of closures, which can only be told apart by their key. */
const BY_KEY: Record<string, string> = {
  'Mod-z': 'Undo',
  'Mod-y': 'Redo',
  'Mod-Shift-z': 'Redo',
  'Mod-b': 'Bold',
  'Mod-i': 'Italic',
  'Mod-u': 'Underline',
  'Alt-ArrowLeft': 'Back to where you came from',
  'Ctrl--': 'Back to where you came from',
};

const platformKey = (b: KeyBinding) => (isMac ? b.mac : /Win/.test(navigator.platform) ? b.win : b.linux) ?? b.key;

/** The named shortcuts of an editor (or CodeMirror's defaults when no text file is open). */
export function editorShortcuts(view: EditorView | null): { title: string; keys: string[] }[] {
  const bindings = view
    ? view.state.facet(keymap).flat()
    : [...cmd.defaultKeymap, ...search.searchKeymap, ...lang.foldKeymap, cmd.indentWithTab];
  const taken = new Set<string>();
  const out = new Map<string, string[]>();
  const add = (key: string | undefined, title: string | undefined) => {
    if (!key || !title || taken.has(key)) return;
    taken.add(key);
    out.set(title, [...(out.get(title) ?? []), key]);
  };
  for (const b of bindings) {
    const key = platformKey(b);
    add(key, NAMES.get(b.run) ?? (view && key ? BY_KEY[key] : undefined));
    if (key && b.shift) add(`Shift-${key}`, NAMES.get(b.shift));
  }
  return [...out].map(([title, keys]) => ({ title, keys }));
}
