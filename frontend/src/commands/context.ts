// What the editor page offers to commands, quick open and search.
import { EditorView } from '@codemirror/view';
import type { CompileResult, Entry, Project } from '../api';
import type { EditorHandle } from '../editor/CodeEditor';
import type { TreeActions } from '../editor/FileTree';
import type { ProjectSocket } from '../editor/socket';
import type { CommentStore } from '../comments/store';
import type { Intel } from '../intel/store';

export interface EditorContext {
  project: Project;
  entries: Entry[];
  openPath: string | null;
  canWrite: boolean;
  isMd: boolean;
  pdfUrl: string | null;
  result: CompileResult | null;
  socket: { current: ProjectSocket | null };
  editor: { current: EditorHandle | null };
  actions: TreeActions;
  openFile: (path: string) => void;
  compile: () => void;
  syncToPdf: () => void;
  syncToCode: () => void;
  layout: 'split' | 'editor' | 'pdf';
  setLayout: (l: 'split' | 'editor' | 'pdf') => void;
  historyOpen: boolean;
  setHistory: (open: boolean) => void;
  toggleChat: () => void;
  toggleLogs: () => void;
  prompt: (p: { title: string; value: string; action: string; onSubmit: (v: string) => Promise<void> }) => void;
  openModal: (m: 'git' | 'share' | 'menu' | 'wordcount' | 'arxiv' | 'outputs' | 'template') => void;
  stopCompile: (all: boolean) => void;
  intel: Intel;
  comments: CommentStore | null;
  toggleAuthors: () => void;
  autoCompile: boolean;
  setAutoCompile: (on: boolean) => void;
  editorDark: boolean;
  setEditorDark: (on: boolean) => void;
  fontSize: number;
  setFontSize: (px: number) => void;
}

const frame = () => new Promise<void>((r) => setTimeout(r, 16));
let latest = 0;

/** Opens a file at a 1-based line and a 0-based UTF-16 column, selecting `len` characters. */
export async function reveal(ctx: EditorContext, path: string, line: number, col = 0, len = 0): Promise<void> {
  const call = ++latest;
  if (ctx.historyOpen) ctx.setHistory(false);
  if (ctx.layout === 'pdf') ctx.setLayout('split');
  const old = path === ctx.openPath ? null : ctx.editor.current?.view;
  if (path !== ctx.openPath) ctx.openFile(path);
  for (let i = 0; i < 600 && call === latest; i++) {
    const view = ctx.editor.current?.view;
    if (view && view !== old && view.dom.isConnected && ctx.socket.current?.get(path)?.synced) {
      const l = view.state.doc.line(Math.max(1, Math.min(line, view.state.doc.lines)));
      const from = Math.min(l.from + Math.max(0, col), l.to);
      view.dispatch({
        selection: { anchor: from, head: Math.min(from + len, l.to) },
        effects: EditorView.scrollIntoView(from, { y: 'center' }),
      });
      view.focus();
      return;
    }
    await frame();
  }
}
