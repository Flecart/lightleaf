import type { ComponentChildren } from 'preact';
import { lazy, Suspense } from 'preact/compat';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { EditorView } from '@codemirror/view';
import type { EditorHandle } from '../editor/CodeEditor';
import type { FigureHost } from '../editor/dropFigures';
import type { RefSource } from './ReferencePicker';
import { toast } from '../ui';
import { dialectOf } from './dialect';
import { FocusOptions } from './EditorSettingsForm';
import { packageEdit, packageStatus } from './packages';
import { anchorOf, Popover, type Anchor } from './Popover';
import { registerCommands } from '../commands/registry';
import { focusStore, setPrefs, useEditorPrefs, useStore } from './store';
import { Toolbar } from './Toolbar';
import './writing.css';

const SymbolPalette = lazy(() => import('./SymbolPalette'));
const TableDialog = lazy(() => import('./TableDialog'));
const FigureDialog = lazy(() => import('./FigureDialog'));

interface Props {
  projectId: string;
  path: string;
  canWrite: boolean;
  handle: { current: EditorHandle | null };
  refs: RefSource;
  figures: FigureHost;
  dark: boolean;
  onDark: (dark: boolean) => void;
  children: ComponentChildren;
}

interface PackageNotice {
  pkg: string;
  what: string;
  /** The document to add it to, when that is known to lack it. */
  file: string | null;
  here: boolean;
}

/** The writing tools around the code editor: formatting toolbar, symbol palette, dialogs and focus mode. */
export function WritingShell(props: Props) {
  const prefs = useEditorPrefs();
  const focus = useStore(focusStore);
  const dialect = dialectOf(props.path);
  const [symbols, setSymbols] = useState(false);
  const [dialog, setDialog] = useState<{ kind: 'table' | 'figure'; view: EditorView } | null>(null);
  const [notice, setNotice] = useState<PackageNotice | null>(null);
  const asked = useRef(new Set<string>());
  const view = () => props.handle.current?.view ?? null;
  const [, mounted] = useState(false);
  useEffect(() => mounted(true), []);
  useEffect(() => () => focusStore.set(false), []);

  const tools = props.canWrite && dialect !== null;
  useEffect(() => {
    if (!tools) return;
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.altKey && e.code === 'KeyY') {
        e.preventDefault();
        setSymbols((s) => !s);
      }
    };
    window.addEventListener('keydown', key);
    const group = 'Edit';
    const off = registerCommands([
      { id: 'write.symbols', title: 'Symbol palette', group, icon: 'edit', keys: 'Mod-Alt-y', bound: true, keywords: 'greek math characters', run: () => setSymbols((s) => !s) },
      { id: 'write.table', title: 'Insert or edit a table…', group, icon: 'layout', keywords: 'tabular grid', run: () => openDialog('table')() },
      { id: 'write.figure', title: 'Insert a figure…', group, icon: 'image', keywords: 'image picture graphics', run: () => openDialog('figure')() },
    ]);
    return () => {
      window.removeEventListener('keydown', key);
      off();
    };
  }, [tools]);

  const needPackage = async (pkg: string, what: string) => {
    if (dialect !== 'latex' || asked.current.has(pkg)) return;
    const v = view();
    if (!v) return;
    const main = props.figures.mainFile();
    const here = packageStatus(v.state.doc.toString(), pkg);
    let status = here;
    let file = here === 'missing' ? props.path : null;
    if (here === 'unknown' && main && main !== props.path) {
      const r = await fetch(`/api/projects/${props.projectId}/file?path=${encodeURIComponent(main)}`).catch(() => null);
      status = r?.ok ? packageStatus(await r.text(), pkg) : 'unknown';
      if (status === 'missing') file = main;
    }
    if (status === 'loaded') return;
    asked.current.add(pkg);
    setNotice({ pkg, what, file, here: here === 'missing' });
  };
  const addPackage = () => {
    const v = view();
    const edit = v && notice ? packageEdit(v.state.doc.toString(), notice.pkg) : null;
    if (v && edit) v.dispatch({ changes: { from: edit.pos, insert: edit.insert }, userEvent: 'input' });
    else toast('No place for \\usepackage found in this file', 'error');
    setNotice(null);
    v?.focus();
  };

  const openDialog = (kind: 'table' | 'figure') => () => {
    const v = view();
    if (v) setDialog({ kind, view: v });
  };
  const pages = () => props.figures.entries().filter((e) => /\.(md|markdown)$/i.test(e.path) && e.path !== props.path).map((e) => e.path);

  return (
    <div class={`writing-shell ${focus ? 'focus' : ''}`} style={focus ? { '--focus-width': `${prefs.focusWidth}ch` } : undefined}>
      {focus && <FocusBar path={props.path} fullscreen={prefs.focusFullscreen} view={view} />}
      {tools && prefs.toolbar && !focus && (
        <Toolbar
          dialect={dialect} view={view} refs={props.refs} pages={pages} dark={props.dark} onDark={props.onDark} needPackage={needPackage}
          symbolsOpen={symbols} onSymbols={() => setSymbols(!symbols)} onFigure={openDialog('figure')} onTable={openDialog('table')}
        />
      )}
      {props.children}
      {notice && (
        <div class="wt-notice" role="status">
          <span>
            {notice.what} {notice.file ? <>needs the package <code>{notice.pkg}</code>, which <code>{notice.file}</code> does not load.</> : <>needs the package <code>{notice.pkg}</code>.</>}
          </span>
          <div class="spacer" />
          {notice.here ? (
            <button class="btn small primary" onClick={addPackage}>Add \usepackage</button>
          ) : (
            <button class="btn small" onClick={() => { navigator.clipboard.writeText(`\\usepackage{${notice.pkg}}`); toast('Copied; paste it into the preamble', 'success'); setNotice(null); }}>Copy \usepackage line</button>
          )}
          <button class="wt-btn" aria-label="Dismiss" title="Dismiss" onClick={() => setNotice(null)}>×</button>
        </div>
      )}
      <Suspense fallback={null}>
        {tools && symbols && <SymbolPalette dialect={dialect} view={view} needPackage={needPackage} onClose={() => setSymbols(false)} />}
        {tools && dialog?.kind === 'table' && <TableDialog dialect={dialect} view={dialog.view} needPackage={needPackage} onClose={() => setDialog(null)} />}
        {tools && dialog?.kind === 'figure' && (
          <FigureDialog dialect={dialect} view={dialog.view} path={props.path} projectId={props.projectId} figures={props.figures} needPackage={needPackage} onClose={() => setDialog(null)} />
        )}
      </Suspense>
    </div>
  );
}

function FocusBar(props: { path: string; fullscreen: boolean; view: () => EditorView | null }) {
  const [options, setOptions] = useState<Anchor | null>(null);
  useEffect(() => {
    if (props.fullscreen && !document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
    else if (!props.fullscreen && document.fullscreenElement) document.exitFullscreen().catch(() => {});
  }, [props.fullscreen]);
  useEffect(() => {
    // keep: the browser takes Escape for itself in full screen, so leaving that leaves focus mode too.
    const left = () => {
      if (!document.fullscreenElement && props.fullscreen) focusStore.set(false);
    };
    document.addEventListener('fullscreenchange', left);
    return () => document.removeEventListener('fullscreenchange', left);
  }, [props.fullscreen]);
  useEffect(() => {
    setTimeout(() => props.view()?.focus());
    return () => {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      setTimeout(() => props.view()?.focus());
    };
  }, []);
  return (
    <div class="wt-focus-bar">
      <span class="muted small">{props.path}</span>
      <div class="spacer" />
      <button class="btn small" data-popover-toggle="" onClick={(e) => { const at = anchorOf(e.currentTarget); setOptions((o) => (o ? null : at)); }}>Options</button>
      <button class="btn small" onClick={() => focusStore.set(false)} title="Ctrl+Alt+Z">Exit focus mode</button>
      {options && <Popover at={options} label="Focus mode options" onClose={() => setOptions(null)}><FocusOptions /></Popover>}
    </div>
  );
}

/** Shows or hides the formatting toolbar; stays visible in the pane header when the toolbar is hidden. */
export function ToolbarToggle(props: { path: string | null }) {
  const { toolbar } = useEditorPrefs();
  if (!props.path || !dialectOf(props.path)) return null;
  const label = toolbar ? 'Hide formatting toolbar' : 'Show formatting toolbar';
  return (
    <button class={`wt-btn wt-toggle ${toolbar ? 'active' : ''}`} title={label} aria-label={label} aria-pressed={toolbar} onClick={() => setPrefs({ toolbar: !toolbar })}>
      Aa
    </button>
  );
}
