// The editor page's own actions as commands. Features that own their code should register their
// commands themselves with `registerCommand`.
import * as cmd from '@codemirror/commands';
import { foldAll, unfoldAll } from '@codemirror/language';
import { openSearchPanel, selectNextOccurrence, selectSelectionMatches } from '@codemirror/search';
import { EditorView, KeyBinding, keymap } from '@codemirror/view';
import { yUndoManagerKeymap } from 'y-codemirror.next';
import { patch, post } from '../api';
import { toast } from '../ui';
import { formatKeymap } from '../editor/formatting';
import { focusStore, prefsStore, setPrefs } from '../writing/store';
import { EditorContext } from './context';
import { Command } from './registry';

function download(url: string, name = '') {
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
}

function pickFiles(onPick: (files: FileList) => void) {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.onchange = () => input.files?.length && onPick(input.files);
  input.click();
}

function setTheme(theme: 'light' | 'dark' | 'auto') {
  localStorage.setItem('ll-theme', theme);
  (window as any).__applyTheme?.();
}

const reporting = (f: () => Promise<unknown>) => () => f().catch((e) => toast(e.message, 'error'));

/** `ctx` returns the current state of the page, so the commands never act on stale props. */
export function editorCommands(ctx: () => EditorContext): Command[] {
  const pid = () => ctx().project.id;
  const canWrite = () => ctx().canWrite;
  const owner = () => ctx().project.role === 'owner';
  const hasFile = () => !!ctx().openPath;
  const editable = () => canWrite() && hasFile();
  const view = () => ctx().editor.current?.view ?? null;
  const dir = () => {
    const p = ctx().openPath ?? '';
    return p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
  };
  const layout = (l: EditorContext['layout']) => () => {
    ctx().setHistory(false);
    ctx().setLayout(l);
  };
  const inEditor = (id: string, title: string, run: (v: EditorView) => unknown, keywords = '', writes = true): Command => ({
    id: `editor.${id}`,
    title,
    group: 'Edit',
    icon: 'edit',
    keywords,
    when: () => !!view() && (!writes || canWrite()),
    run: () => {
      const v = view();
      if (!v) return;
      v.focus();
      run(v);
    },
  });
  const binding = (keys: () => readonly KeyBinding[], key: string) => (v: EditorView) => keys().find((b) => b.key === key)?.run?.(v);
  const format = (id: string, title: string, key: string): Command => {
    const keys = () => formatKeymap(ctx().openPath ?? '');
    const c = inEditor(id, title, binding(keys, key));
    return { ...c, when: () => c.when!() && keys().some((b) => b.key === key) };
  };

  /** An action that an editor extension binds to `keys`; the palette presses them for you. */
  const bound = (id: string, title: string, keys: string, keywords: string, writes = false): Command => ({
    ...inEditor(id, title, (v) => v.state.facet(keymap).flat().find((b) => (b.key ?? b.mac) === keys)?.run?.(v), keywords, writes),
    keys,
    bound: true,
  });
  const source = () => /\.(tex|ltx|sty|cls|bib|typ|tikz)$/i.test(ctx().openPath ?? '');
  const inSource = (c: Command): Command => ({ ...c, when: () => source() && c.when!() });
  const dock = (tab: 'problems' | 'bibliography') => () => ctx().intel.set({ dock: ctx().intel.dock === tab ? null : tab });

  return [
    { id: 'build.compile', title: 'Recompile', group: 'Build', icon: 'refresh', keys: ['Mod-s', 'Mod-Enter'], bound: true, keywords: 'build typeset run', run: () => ctx().compile() },
    { id: 'build.auto', title: 'Toggle automatic recompile', group: 'Build', icon: 'refresh', keywords: 'auto compile', run: () => {
      const on = !ctx().autoCompile;
      ctx().setAutoCompile(on);
      toast(`Automatic recompile is ${on ? 'on' : 'off'}`);
    } },
    { id: 'build.stop', title: 'Stop compiling', group: 'Build', icon: 'x', keywords: 'cancel abort', run: () => ctx().stopCompile(false) },
    { id: 'build.outputs', title: 'Output files…', group: 'Build', icon: 'log', keywords: 'aux bbl log synctex download', run: () => ctx().openModal('outputs') },
    { id: 'build.logs', title: 'Toggle logs and errors', group: 'Build', icon: 'log', keywords: 'problems warnings output', run: () => {
      if (ctx().layout === 'editor') ctx().setLayout('split');
      ctx().toggleLogs();
    } },
    { id: 'build.sync-pdf', title: 'Show the cursor’s position in the preview', group: 'Build', icon: 'arrow-right', keys: 'Mod-Alt-j', bound: true, keywords: 'synctex pdf jump', when: hasFile, run: () => ctx().syncToPdf() },
    { id: 'build.sync-code', title: 'Go to the code for the preview in view', group: 'Build', icon: 'arrow-left', keywords: 'synctex pdf jump source', run: () => ctx().syncToCode() },

    { id: 'view.split', title: 'Layout: editor and preview', group: 'View', icon: 'layout', keywords: 'split pdf', run: layout('split') },
    { id: 'view.editor', title: 'Layout: editor only', group: 'View', icon: 'edit', run: layout('editor') },
    { id: 'view.pdf', title: 'Layout: preview only', group: 'View', icon: 'file', keywords: 'pdf', run: layout('pdf') },
    { id: 'view.history', title: 'Toggle history', group: 'View', icon: 'history', keywords: 'versions commits restore undo', run: () => ctx().setHistory(!ctx().historyOpen) },
    { id: 'view.chat', title: 'Toggle chat', group: 'View', icon: 'chat', keywords: 'messages', run: () => ctx().toggleChat() },
    { id: 'view.comments', title: 'Toggle comments', group: 'View', icon: 'chat', keywords: 'review threads', when: () => !!ctx().comments, run: () => ctx().comments!.set({ panelOpen: !ctx().comments!.panelOpen }) },
    { id: 'view.problems', title: 'Toggle problems found without compiling', group: 'View', icon: 'checks', keywords: 'lint check undefined labels', run: dock('problems') },
    { id: 'view.bibliography', title: 'Toggle bibliography', group: 'View', icon: 'book', keywords: 'bibtex citations references', run: dock('bibliography') },
    { id: 'view.authors', title: 'Toggle line authors', group: 'View', icon: 'users', keywords: 'blame who changed', when: () => !!view(), run: () => ctx().toggleAuthors() },
    { id: 'view.toolbar', title: 'Toggle formatting toolbar', group: 'View', icon: 'edit', keywords: 'buttons symbols table figure', when: editable, run: () => setPrefs({ toolbar: !prefsStore.get().toolbar }) },
    { id: 'view.focus', title: 'Toggle focus mode', group: 'View', icon: 'outline', keys: 'Mod-Alt-z', bound: true, keywords: 'distraction free zen', when: () => !!view(), run: () => focusStore.set(!focusStore.get()) },
    { id: 'view.theme-light', title: 'Theme: light', group: 'View', icon: 'settings', keywords: 'appearance colors', run: () => setTheme('light') },
    { id: 'view.theme-dark', title: 'Theme: dark', group: 'View', icon: 'settings', keywords: 'appearance colors night', run: () => setTheme('dark') },
    { id: 'view.theme-auto', title: 'Theme: follow the system', group: 'View', icon: 'settings', keywords: 'appearance colors auto', run: () => setTheme('auto') },
    { id: 'view.editor-theme', title: 'Toggle dark editor', group: 'View', icon: 'settings', keywords: 'theme light', run: () => ctx().setEditorDark(!ctx().editorDark) },
    { id: 'view.font-bigger', title: 'Larger editor text', group: 'View', icon: 'zoomin', keywords: 'font size zoom', run: () => ctx().setFontSize(Math.min(24, ctx().fontSize + 1)) },
    { id: 'view.font-smaller', title: 'Smaller editor text', group: 'View', icon: 'zoomout', keywords: 'font size zoom', run: () => ctx().setFontSize(Math.max(11, ctx().fontSize - 1)) },

    { id: 'file.new', title: 'New file…', group: 'File', icon: 'file-plus', keywords: 'create add', when: canWrite, run: () => ctx().actions.newFile(dir()) },
    { id: 'file.new-folder', title: 'New folder…', group: 'File', icon: 'folder-plus', keywords: 'create directory', when: canWrite, run: () => ctx().actions.newFolder(dir()) },
    { id: 'file.upload', title: 'Upload files…', group: 'File', icon: 'upload', keywords: 'import add image', when: canWrite, run: () => pickFiles((f) => ctx().actions.upload(f, dir())) },
    { id: 'file.rename', title: 'Rename or move the open file…', group: 'File', icon: 'edit', when: editable, run: () => ctx().actions.rename(ctx().openPath!) },
    { id: 'file.delete', title: 'Delete the open file…', group: 'File', icon: 'trash', keywords: 'remove', when: editable, run: () => ctx().actions.remove(ctx().openPath!) },
    { id: 'file.main', title: 'Set the open file as main document', group: 'File', icon: 'star', when: () => editable() && /\.(tex|typ|md|markdown)$/i.test(ctx().openPath!), run: () => ctx().actions.setMain(ctx().openPath!) },
    { id: 'file.open-main', title: 'Open the main document', group: 'File', icon: 'file', run: () => ctx().openFile(ctx().project.mainFile) },
    { id: 'file.download', title: 'Download the open file', group: 'File', icon: 'download', when: hasFile, run: () => {
      const p = ctx().openPath!;
      download(`/api/projects/${pid()}/file?path=${encodeURIComponent(p)}`, p.split('/').pop());
    } },
    { id: 'file.copy-path', title: 'Copy the open file’s path', group: 'File', icon: 'copy', when: hasFile, run: reporting(async () => {
      await navigator.clipboard.writeText(ctx().openPath!);
      toast('Path copied', 'success');
    }) },

    { id: 'project.share', title: 'Share project…', group: 'Project', icon: 'users', keywords: 'invite members collaborators', run: () => ctx().openModal('share') },
    { id: 'project.git', title: 'Git access and sync…', group: 'Project', icon: 'git', keywords: 'clone push pull remote github', run: () => ctx().openModal('git') },
    { id: 'project.menu', title: 'Project menu and settings…', group: 'Project', icon: 'menu', keywords: 'compiler main document', run: () => ctx().openModal('menu') },
    { id: 'project.snapshot', title: 'Save a version in the history', group: 'Project', icon: 'history', keywords: 'commit snapshot', when: canWrite, run: reporting(async () => {
      const r = await post<{ created: boolean }>(`/api/projects/${pid()}/history`, {});
      toast(r.created ? 'Version saved' : 'Nothing changed since the last version', r.created ? 'success' : 'info');
    }) },
    { id: 'project.words', title: 'Word count and goals…', group: 'Project', icon: 'outline', keywords: 'statistics length', run: () => ctx().openModal('wordcount') },
    { id: 'project.arxiv', title: 'Export for arXiv…', group: 'Project', icon: 'upload', keywords: 'submission zip', run: () => ctx().openModal('arxiv') },
    { id: 'project.template', title: 'Save as template…', group: 'Project', icon: 'layout', run: () => ctx().openModal('template') },
    { id: 'project.zip', title: 'Download the source (.zip)', group: 'Project', icon: 'download', keywords: 'export overleaf', run: () => download(`/api/projects/${pid()}/download`) },
    { id: 'project.pdf', title: 'Download the PDF', group: 'Project', icon: 'download', keywords: 'export', when: () => !!ctx().pdfUrl, run: () => download(`/api/projects/${pid()}/output/output.pdf`, `${ctx().project.name}.pdf`) },
    { id: 'project.copy', title: 'Copy project', group: 'Project', icon: 'copy', keywords: 'duplicate', run: reporting(async () => {
      const r = await post<{ id: string }>(`/api/projects/${pid()}/copy`, {});
      location.hash = `#/project/${r.id}`;
    }) },
    { id: 'project.rename', title: 'Rename project…', group: 'Project', icon: 'edit', when: owner, run: () =>
      ctx().prompt({ title: 'Rename project', value: ctx().project.name, action: 'Rename', onSubmit: (name) => patch(`/api/projects/${pid()}`, { name }) }) },
    { id: 'app.projects', title: 'Back to all projects', group: 'Project', icon: 'home', keywords: 'dashboard close', run: () => (location.hash = '#/') },
    { id: 'app.settings', title: 'Account settings', group: 'Project', icon: 'settings', keywords: 'password tokens snippets theme', run: () => (location.hash = '#/settings') },

    inEditor('find', 'Find and replace in this file', openSearchPanel, 'search', false),
    inEditor('undo', 'Undo', binding(() => yUndoManagerKeymap, 'Mod-z')),
    inEditor('redo', 'Redo', binding(() => yUndoManagerKeymap, 'Mod-y')),
    inEditor('comment', 'Toggle comment', cmd.toggleComment),
    format('bold', 'Bold', 'Mod-b'),
    format('italic', 'Italic', 'Mod-i'),
    format('underline', 'Underline', 'Mod-u'),
    bound('comment-thread', 'Comment on the selection', 'Mod-Alt-m', 'review annotate discuss'),
    inSource(bound('definition', 'Go to definition', 'F12', 'label citation command')),
    inSource(bound('references', 'Find all uses', 'Shift-F12', 'references label citation')),
    inSource(bound('rename-symbol', 'Rename label, citation or command…', 'F2', 'refactor', true)),
    inEditor('fold-all', 'Fold everything', foldAll, 'collapse sections', false),
    inEditor('unfold-all', 'Unfold everything', unfoldAll, 'expand sections', false),
    inEditor('duplicate-line', 'Duplicate line', cmd.copyLineDown, 'copy'),
    inEditor('delete-line', 'Delete line', cmd.deleteLine),
    inEditor('line-up', 'Move line up', cmd.moveLineUp),
    inEditor('line-down', 'Move line down', cmd.moveLineDown),
    inEditor('next-occurrence', 'Add next occurrence to the selection', selectNextOccurrence, 'multiple cursors', false),
    inEditor('all-occurrences', 'Select all occurrences', selectSelectionMatches, 'multiple cursors', false),
  ];
}
