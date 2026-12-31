import type { EditorView } from '@codemirror/view';
import { toast } from '../ui';
import { packageInsertion } from './logHints';
import type { ProjectSocket } from './socket';

/**
 * Adds `\usepackage{pkg}` to the main document as an ordinary edit: in the open editor (so it
 * can be undone there), or through the shared document when another file is open.
 */
export async function addPackage(sock: ProjectSocket, main: string, pkg: string, openPath: string | null, view: EditorView | null) {
  const done = (text: string, at: { pos: number; insert: string }) => {
    const line = (text.slice(0, at.pos) + at.insert).split('\n').length - 1;
    toast(`Added \\usepackage{${pkg}} to ${main}, line ${line}`, 'success');
  };
  const nothing = () => toast(`${main} loads ${pkg} already, or has no \\documentclass`, 'info');

  if (openPath === main && view) {
    const text = view.state.doc.toString();
    const at = packageInsertion(text, pkg);
    if (!at) return nothing();
    view.dispatch({ changes: { from: at.pos, insert: at.insert }, userEvent: 'input' });
    return done(text, at);
  }
  if (!sock.connected) return toast('Offline: the package can be added once the connection is back', 'error');
  const doc = sock.open(main);
  await doc.whenSynced();
  const text = doc.text.toString();
  const at = packageInsertion(text, pkg);
  if (at) doc.text.insert(at.pos, at.insert);
  // The user may have opened the file while it was loading; then it stays.
  if (!doc.onChange) sock.close(main);
  if (at) done(text, at);
  else nothing();
}
