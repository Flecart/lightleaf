import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { api, CompileResult, del, Entry, get, MdPage, MdRef, patch, post, Project, User } from '../api';
import { Avatar, Icon, Logo, Modal, Spinner, toast } from '../ui';
import { DocBinding, PresenceUser, ProjectSocket } from './socket';
import { CodeEditor, EditorHandle } from './CodeEditor';
import { FigureHost } from './dropFigures';
import { loadLatexSuite } from './latexSuite/load';
import { CompiledConfig } from './latexSuite/config';
import { loadMarkupRules, MarkRule } from './markupRules';
import { ToolbarToggle, WritingShell } from '../writing/WritingShell';
import { useFontSize } from '../writing/store';
import { PdfHighlight, PdfViewer, PdfViewHandle } from './PdfViewer';
import { MarkdownPreview, MarkdownViewHandle } from './MarkdownPreview';

const SYNC_KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘⌥J' : 'Ctrl+Alt+J';
import { FileTree, TreeActions } from './FileTree';
import { ChatPanel, GitModal } from './Panels';
import { ShareModal } from './ShareModal';
import { CompileControls, CompileOptions, compileRun, CompileRun, CompileTime } from './CompileControls';
import { lazy } from './lazy';
import { OutputFilesDialog } from './OutputFiles';
import { StatusBar } from './StatusBar';
import { HistoryView, SinceBanner } from './history/HistoryEntry';
import { HistoryTarget } from './history/model';
import { BlameHost } from './history/blame';
import { SaveTemplateModal } from '../pages/dashboard/Templates';
import { ReviewEntry } from '../review/ReviewEntry';
import { CommentsButton, CommentsPanel } from '../comments/CommentsPanel';
import { CommentStore } from '../comments/store';
import { NotificationBell } from '../notifications/Bell';
import { CommandCenter, CommandMenu, SearchButton } from '../commands/CommandCenter';
import { outline, OutlineItem } from './lang';
import { backward, forward, pdfWords, SourceFile } from './typstSync';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { usePdfWindow } from '../pdf/detached';
import { currentDocument } from '../pdf/store';
import { followsCursor } from '../pdf/viewState';

const ArxivDialog = lazy(() => import('./ArxivDialog').then((m) => m.ArxivDialog));
const LogsView = lazy(() => import('./LogsView').then((m) => m.LogsView));
const WordCountDialog = lazy(() => import('./WordCountDialog').then((m) => m.WordCountDialog));

const isMdPath = (p: string) => /\.(md|markdown)$/i.test(p);

const COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#46a0a0', '#f032e6', '#808000', '#9a6324', '#000075'];

type Layout = 'split' | 'editor' | 'pdf';

function usePref<T>(key: string, init: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const s = localStorage.getItem(key);
      return s === null ? init : (JSON.parse(s) as T);
    } catch {
      return init;
    }
  });
  return [
    v,
    (nv: T) => {
      setV(nv);
      localStorage.setItem(key, JSON.stringify(nv));
    },
  ];
}

interface PromptState {
  title: string;
  value: string;
  action: string;
  onSubmit: (v: string) => Promise<void> | void;
}

export function EditorPage(props: { projectId: string; user: User; reviewer?: boolean }) {
  const pid = props.projectId;
  const [project, setProject] = useState<Project | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [openPath, setOpenPath] = useState<string | null>(null);
  const [binding, setBinding] = useState<DocBinding | null>(null);
  const [synced, setSynced] = useState(false);
  const [presence, setPresence] = useState<PresenceUser[]>([]);
  const [connected, setConnected] = useState(true);
  const [compiling, setCompiling] = useState(false);
  const [result, setResult] = useState<CompileResult | null>(null);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const [highlight, setHighlight] = useState<PdfHighlight | null>(null);
  const [panel, setPanel] = useState<null | 'history'>(null);
  const [historyTarget, setHistoryTarget] = useState<HistoryTarget | null>(null);
  const openHistory = (t: HistoryTarget | null) => {
    setHistoryTarget(t);
    setPanel('history');
  };
  const [blameOn, setBlameOn] = useState(false);
  const blameHost = useMemo(() => new BlameHost(pid, (sha, path) => openHistory({ sha, path })), [pid]);
  const [chatOpen, setChatOpen] = useState(false);
  const [comments, setComments] = useState<CommentStore | null>(null);
  const [modal, setModal] = useState<null | 'git' | 'share' | 'menu' | 'wordcount' | 'arxiv' | 'outputs' | 'template'>(null);
  const [prompt, setPrompt] = useState<PromptState | null>(null);
  const [outlineItems, setOutline] = useState<OutlineItem[]>([]);
  const [cursorLine, setCursorLine] = useState(1);
  const [mdPage, setMdPage] = useState<MdPage | null>(null);
  const [mdPages, setMdPages] = useState<MdRef[]>([]);
  const [mdHighlight, setMdHighlight] = useState<{ path: string; line: number; nonce: number } | null>(null);
  const [mdAnchor, setMdAnchor] = useState<{ path: string; id: string; nonce: number } | null>(null);

  const [layout, setLayout] = usePref<Layout>('ll-layout', 'split');
  const [split, setSplit] = usePref('ll-split', 50);
  const [sideW, setSideW] = usePref('ll-side', 220);
  const [autoCompile, setAutoCompile] = usePref('ll-autocompile', true);
  const [compileOptions, setCompileOptions] = usePref<CompileOptions>(`ll-compile-${pid}`, { draft: false, halt: false });
  const compileOptionsRef = useRef(compileOptions);
  compileOptionsRef.current = compileOptions;
  const [goalSaved, setGoalSaved] = useState(0);
  const cleanNext = useRef(false);
  const stopping = useRef(false);
  const runs = useRef<CompileRun[]>([]);
  const [editorDark, setEditorDark] = usePref('ll-editor-dark', document.documentElement.dataset.theme === 'dark');
  const [fontSize, setFontSize] = useFontSize();
  const [suite, setSuite] = useState<CompiledConfig | null>(null);
  useEffect(() => {
    loadLatexSuite().then(setSuite);
  }, []);
  const [markupRules, setMarkupRules] = useState<MarkRule[] | null>(null);
  useEffect(() => {
    loadMarkupRules().then(setMarkupRules);
  }, []);
  const [outlineOpen, setOutlineOpen] = usePref('ll-outline', true);

  const editorHandle = useRef<EditorHandle | null>(null);
  const socketRef = useRef<ProjectSocket | null>(null);
  const compilingRef = useRef(false);
  const queued = useRef(false);
  const autoTimer = useRef<number | undefined>();
  const bibCache = useRef<{ keys: string[]; at: number }>({ keys: [], at: 0 });
  const entriesRef = useRef<Entry[]>([]);
  entriesRef.current = entries;
  const openPathRef = useRef<string | null>(null);
  openPathRef.current = openPath;
  const autoRef = useRef(autoCompile);
  autoRef.current = autoCompile;
  const isMd = project?.compiler === 'markdown';
  const isMdRef = useRef(false);
  isMdRef.current = isMd;
  const mdPageRef = useRef<MdPage | null>(null);
  mdPageRef.current = mdPage;

  const canWrite = project?.role === 'owner' || project?.role === 'editor';

  const loadProject = () =>
    get<Project>(`/api/projects/${pid}`).then((p) => {
      setProject(p);
      return p;
    });
  const loadTree = () => get<Entry[]>(`/api/projects/${pid}/tree`).then(setEntries);

  // ---- compile -------------------------------------------------------------------------------
  const compile = useCallback(async () => {
    if (compilingRef.current) {
      queued.current = true;
      return;
    }
    compilingRef.current = true;
    stopping.current = false;
    setCompiling(true);
    const clean = cleanNext.current;
    cleanNext.current = false;
    try {
      // The server compiles the open file if it is a standalone document, else the main file.
      const r = await post<CompileResult>(`/api/projects/${pid}/compile`, { focus: openPathRef.current ?? undefined, ...compileOptionsRef.current, clean });
      runs.current.push(compileRun(r));
      if (r.status === 'stopped') {
        toast(stopping.current ? 'Compile stopped' : `${r.stoppedBy} stopped this compile. Recompile to try again.`, 'info');
        return;
      }
      setResult(r);
      if (r.pdf) setPdfUrl(r.pdf);
      if (r.markdown) {
        setPdfUrl(null);
        setMdPages(r.markdown.pages);
        // keep: a slow build must not replace a page the user navigated to meanwhile.
        const want = openPathRef.current && isMdPath(openPathRef.current) ? openPathRef.current : r.mainFile;
        if (r.markdown.page && r.markdown.page.path === want) setMdPage(r.markdown.page);
        else if (!mdPageRef.current) setMdPage(r.markdown.page);
      }
      if (r.status === 'failure' || r.status === 'timeout') setShowLogs(true);
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      compilingRef.current = false;
      setCompiling(false);
      if (queued.current) {
        queued.current = false;
        compile();
      }
    }
  }, [pid]);

  const stopCompile = async (all: boolean) => {
    stopping.current = true;
    queued.current = false;
    clearTimeout(autoTimer.current);
    try {
      // The compile request may still be on its way: ask again until the server knows it.
      for (let i = 0; i < 10; i++) {
        const r = await post<{ stopped: number }>(`/api/projects/${pid}/compile/stop`, { all });
        if (r.stopped || !compilingRef.current) {
          if (all && !compilingRef.current) toast(r.stopped ? 'Compiles stopped' : 'Nothing is compiling', 'info');
          return;
        }
        await new Promise((ok) => setTimeout(ok, 200));
      }
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const scheduleAuto = () => {
    if (!autoRef.current) return;
    clearTimeout(autoTimer.current);
    autoTimer.current = window.setTimeout(() => compile(), 2200);
  };

  /** Shows a page of the last build in the Markdown preview (before any rebuild finishes). */
  const showPage = (path: string, anchor?: string) => {
    get<MdPage>(`/api/projects/${pid}/markdown?path=${encodeURIComponent(path)}`)
      .then((pg) => {
        setMdPage(pg);
        if (anchor) setMdAnchor({ path, id: anchor, nonce: Date.now() });
      })
      .catch(() => {});
  };

  // ---- file opening ---------------------------------------------------------------------------
  const isText = (path: string) => entriesRef.current.find((e) => e.path === path)?.text ?? false;

  const openFile = (path: string | null) => {
    const sock = socketRef.current;
    if (!sock) return;
    const prev = openPathRef.current;
    if (prev && prev !== path) sock.close(prev);
    openPathRef.current = path;
    setOpenPath(path);
    // Another source file may be another document: refresh the preview.
    if (path && isMdRef.current && isMdPath(path) && mdPageRef.current?.path !== path) showPage(path);
    if (prev && path && prev !== path && autoRef.current && /\.(typ|tex|md|markdown)$/i.test(path)) {
      clearTimeout(autoTimer.current);
      autoTimer.current = window.setTimeout(() => compile(), 300);
    }
    localStorage.setItem(`ll-open-${pid}`, path ?? '');
    if (!path || !isText(path)) {
      setBinding(null);
      return;
    }
    const b = sock.open(path);
    setSynced(b.synced);
    setBinding(b);
    b.whenSynced().then(() => {
      if (openPathRef.current === path) {
        setSynced(true);
        setOutline(outline(path, b.text.toString()));
      }
    });
    let t: number | undefined;
    b.onChange = () => {
      scheduleAuto();
      clearTimeout(t);
      t = window.setTimeout(() => setOutline(outline(path, b.text.toString())), 600);
    };
  };

  // ---- mount ---------------------------------------------------------------------------------
  useEffect(() => {
    const sock = new ProjectSocket(pid);
    sock.user = { name: props.user.name, color: COLORS[props.user.id % COLORS.length]! };
    socketRef.current = sock;
    const commentStore = new CommentStore(pid, sock);
    commentStore.openFile = openFile;
    setComments(commentStore);
    const off = sock.on((m) => {
      switch (m.type) {
        case 'connection':
          setConnected(m.connected);
          break;
        case 'presence':
          setPresence(m.users);
          break;
        case 'tree':
          loadTree();
          break;
        case 'project':
          loadProject();
          break;
        case 'renamed': {
          const cur = openPathRef.current;
          loadTree().then(() => {
            if (cur && (cur === m.from || cur.startsWith(m.from + '/'))) {
              sock.drop(cur);
              openPathRef.current = null;
              openFile(m.to + cur.slice(m.from.length));
            }
          });
          break;
        }
        case 'deleted': {
          const cur = openPathRef.current;
          if (cur && (cur === m.path || cur.startsWith(m.path + '/'))) {
            sock.drop(cur);
            openPathRef.current = null;
            setBinding(null);
            setOpenPath(null);
          }
          break;
        }
        case 'access-removed':
          toast('You no longer have access to this project');
          location.hash = '#/';
          break;
        case 'project-deleted':
          toast('This project was deleted', 'error');
          location.hash = '#/';
          break;
        case 'error':
          if (m.error === 'read-only access') toast('You have read-only access to this project', 'error');
          break;
      }
    });
    Promise.all([loadProject(), loadTree()]).then(([p]) => {
      const last = localStorage.getItem(`ll-open-${pid}`);
      const first = last && entriesRef.current.some((e) => e.path === last) ? last : p.mainFile;
      openFile(entriesRef.current.some((e) => e.path === first) ? first : null);
      commentStore.start();
      // Show the last successful PDF immediately, then compile fresh.
      if (p.compiler !== 'markdown') {
        fetch(`/api/projects/${pid}/output/output.pdf`, { method: 'HEAD' }).then((r) => {
          if (r.ok) setPdfUrl(`/api/projects/${pid}/output/output.pdf?t=${Date.now()}`);
        });
      }
      compile();
    });
    const keys = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's' && !e.defaultPrevented) {
        e.preventDefault();
        compile();
      }
    };
    window.addEventListener('keydown', keys);
    return () => {
      off();
      commentStore.destroy();
      sock.destroy();
      window.removeEventListener('keydown', keys);
      clearTimeout(autoTimer.current);
    };
  }, [pid]);

  // ---- references for autocomplete ------------------------------------------------------------
  const refs = useMemo(
    () => ({
      labels: () => {
        const t = socketRef.current?.get(openPathRef.current ?? '')?.text.toString() ?? '';
        return [...new Set([...t.matchAll(/\\label\{([^}]+)\}/g)].map((m) => m[1]!))];
      },
      citations: () => {
        const c = bibCache.current;
        if (Date.now() - c.at > 30000) {
          c.at = Date.now();
          const bibs = entriesRef.current.filter((e) => e.path.endsWith('.bib'));
          Promise.all(bibs.map((b) => fetch(`/api/projects/${pid}/file?path=${encodeURIComponent(b.path)}`).then((r) => r.text()))).then(
            (texts) => {
              c.keys = [...new Set(texts.flatMap((t) => [...t.matchAll(/@\w+\s*\{\s*([^,\s]+)\s*,/g)].map((m) => m[1]!)))];
            },
          );
        }
        return c.keys;
      },
    }),
    [pid],
  );

  // ---- tree actions --------------------------------------------------------------------------
  const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
  const actions: TreeActions = {
    open: openFile,
    history: (path) => openHistory({ path }),
    newFile: (dir) =>
      setPrompt({
        title: 'New file',
        value: project?.compiler === 'typst' ? 'chapter.typ' : project?.compiler === 'markdown' ? 'new-page.md' : 'chapter.tex',
        action: 'Create',
        onSubmit: async (name) => {
          const r = await post<{ path: string }>(`/api/projects/${pid}/files`, { path: join(dir, name), kind: 'file', content: '' });
          await loadTree();
          openFile(r.path);
        },
      }),
    newFolder: (dir) =>
      setPrompt({
        title: 'New folder',
        value: '',
        action: 'Create',
        onSubmit: async (name) => {
          await post(`/api/projects/${pid}/files`, { path: join(dir, name), kind: 'dir' });
          loadTree();
        },
      }),
    rename: (path) =>
      setPrompt({
        title: 'Rename or move',
        value: path,
        action: 'Rename',
        onSubmit: async (to) => {
          if (to !== path) await post(`/api/projects/${pid}/rename`, { from: path, to });
        },
      }),
    remove: async (path) => {
      if (!confirm(`Delete “${path}”?`)) return;
      await del(`/api/projects/${pid}/file?path=${encodeURIComponent(path)}`);
    },
    setMain: async (path) => {
      const latex = project?.compilers?.includes('folio') ? 'folio' : 'pdflatex';
      const compiler = path.endsWith('.typ')
        ? 'typst'
        : isMdPath(path)
          ? 'markdown'
          : project?.compiler === 'typst' || project?.compiler === 'markdown'
            ? latex
            : undefined;
      await patch(`/api/projects/${pid}`, { mainFile: path, compiler });
      await loadProject();
      toast(`Main document: ${path}`, 'success');
    },
    move: async (from, toDir) => {
      const name = from.split('/').pop()!;
      const to = join(toDir, name);
      if (to !== from) await post(`/api/projects/${pid}/rename`, { from, to }).catch((e) => toast(e.message, 'error'));
    },
    upload: async (files, dir) => {
      const fd = new FormData();
      fd.append('folder', dir);
      for (const f of Array.from(files)) fd.append('file', f, f.name);
      try {
        await api('POST', `/api/projects/${pid}/upload`, fd);
        toast(`Uploaded ${files.length} file(s)`, 'success');
        loadTree();
      } catch (e: any) {
        toast(e.message, 'error');
      }
    },
  };

  const mainFileRef = useRef('');
  mainFileRef.current = project?.mainFile ?? '';
  const figures = useMemo<FigureHost>(() => ({
    entries: () => entriesRef.current,
    mainFile: () => mainFileRef.current,
    upload: async (jobs) => {
      const byDir = new Map<string, { file: File; name: string }[]>();
      for (const { file, path } of jobs) {
        const i = path.lastIndexOf('/');
        const dir = i < 0 ? '' : path.slice(0, i);
        byDir.set(dir, [...(byDir.get(dir) ?? []), { file, name: path.slice(i + 1) }]);
      }
      try {
        const saved: string[] = [];
        for (const [dir, files] of byDir) {
          const fd = new FormData();
          fd.append('folder', dir);
          for (const f of files) fd.append('file', f.file, f.name);
          const r = await api<{ saved: string[] }>('POST', `/api/projects/${pid}/upload`, fd);
          saved.push(...r.saved);
        }
        loadTree();
        return saved;
      } catch (e: any) {
        toast(e.message, 'error');
        return null;
      }
    },
  }), [pid]);

  // ---- synctex -------------------------------------------------------------------------------
  const jumpTo = (file: string | null, line: number) => {
    const target = file ?? result?.mainFile ?? project?.mainFile ?? null;
    if (!target) return;
    if (target !== openPathRef.current) {
      openFile(target);
      setTimeout(() => socketRef.current?.get(target)?.whenSynced().then(() => setTimeout(() => editorHandle.current?.gotoLine(line), 50)), 0);
    } else editorHandle.current?.gotoLine(line);
  };

  // Typst writes no SyncTeX data; its output is matched against the sources by text instead.
  const typst = !!result?.mainFile.endsWith('.typ');
  const canSync = !!result?.synctex || typst;
  // Why PDF ↔ source jumps are unavailable, shown instead of failing silently.
  const syncUnavailable = canSync
    ? null
    : !result
      ? 'Compile the project to jump between source and PDF'
      : 'No SyncTeX data for this PDF (is the synctex tool installed on the server?)';
  const pdfDoc = useRef<PDFDocumentProxy | null>(null);
  const pdfView = useRef<PdfViewHandle | null>(null);
  const mdView = useRef<MarkdownViewHandle | null>(null);

  const typstSources = async (): Promise<SourceFile[]> => {
    const open = openPathRef.current;
    const view = editorHandle.current?.view;
    const paths = entriesRef.current.filter((e) => e.text && e.path.endsWith('.typ')).map((e) => e.path);
    return Promise.all(
      paths.map(async (path) => ({
        path,
        text:
          path === open && view
            ? view.state.doc.toString()
            : await fetch(`/api/projects/${pid}/file?path=${encodeURIComponent(path)}`).then((r) => (r.ok ? r.text() : '')),
      })),
    );
  };

  /** Markdown: the cursor's block in the preview (→). */
  const mdToPreview = () => {
    const path = openPathRef.current;
    if (!path || !isMdPath(path)) {
      toast('Open a Markdown page to find it in the preview', 'info');
      return;
    }
    if (layout === 'editor') setLayout('split');
    const line = editorHandle.current?.cursorLine() ?? cursorLine;
    if (mdPageRef.current?.path !== path) showPage(path);
    setMdHighlight({ path, line, nonce: Date.now() });
  };

  const mdFromPreview = () => {
    const line = mdView.current?.focusLine();
    if (mdPage && line) jumpTo(mdPage.path, line);
  };

  /** A link in the preview: open the page in the editor and show it. */
  const mdOpen = (path: string, anchor?: string) => {
    if (entriesRef.current.some((e) => e.path === path) && openPathRef.current !== path) openFile(path);
    showPage(path, anchor);
  };

  const syncToCode = async (page: number, x: number, y: number) => {
    if (typst) {
      const doc = (await currentDocument(pdfUrl)) ?? pdfDoc.current;
      if (!doc) return;
      const [words, files] = await Promise.all([pdfWords(doc), typstSources()]);
      const r = backward(page, x, y, words, files);
      if (r) jumpTo(r.file, r.line);
      else toast('No source location for this spot', 'info');
      return;
    }
    if (syncUnavailable) {
      toast(syncUnavailable, 'info');
      return;
    }
    try {
      const r = await get<{ file: string; line: number }>(`/api/projects/${pid}/synctex/pdf?page=${page}&h=${x}&v=${y}`);
      if (entriesRef.current.some((e) => e.path === r.file)) jumpTo(r.file, r.line);
      else toast(`The source of this spot (${r.file}) is not a project file`, 'info');
    } catch {
      toast('No source location for this spot', 'info');
    }
  };

  /** `quiet` (follow the cursor): no messages, no change of layout, and no box on the PDF. */
  const syncToPdf = async (opts?: { quiet?: boolean } | Event) => {
    const quiet = !!opts && 'quiet' in opts && !!opts.quiet;
    if (!openPath || (quiet && (isMdRef.current || syncUnavailable))) return;
    if (quiet) await currentDocument(pdfUrl);
    if (isMdRef.current) return mdToPreview();
    if (syncUnavailable) {
      toast(syncUnavailable, 'info');
      return;
    }
    if (layout === 'editor' && !quiet && !pdfWindow.open) setLayout('split');
    if (typst) {
      const view = editorHandle.current?.view;
      const doc = (await currentDocument(pdfUrl)) ?? pdfDoc.current;
      const r = view && doc ? forward(view.state.doc.toString(), view.state.selection.main.head, await pdfWords(doc)) : null;
      if (r) setHighlight({ ...r, nonce: Date.now(), soft: quiet });
      else if (!quiet) toast('No PDF location for this line', 'info');
      return;
    }
    try {
      const line = editorHandle.current?.cursorLine() ?? cursorLine;
      const r = await get<any>(`/api/projects/${pid}/synctex/code?file=${encodeURIComponent(openPath)}&line=${line}`);
      setHighlight({ page: r.page, h: r.h, v: r.v, w: r.width ?? 100, hh: r.height ?? 12, nonce: Date.now(), soft: quiet });
    } catch {
      if (!quiet) toast('No PDF location for this line', 'info');
    }
  };

  const pdfWindow = usePdfWindow({
    user: props.user.id, project: pid, url: pdfUrl, name: project?.name ?? '', compiling, highlight,
    onSync: syncToCode, onCompile: compile, onOpen: (open) => setLayout(open ? 'editor' : 'split'),
  });
  const compiles = useRef(0);
  useEffect(() => {
    // keep: the compile on opening a project must not move the PDF away from the remembered position.
    if (result?.pdf && ++compiles.current > 1 && followsCursor()) syncToPdf({ quiet: true });
  }, [pdfUrl]);

  /** The code behind the part of the PDF in view (the ← arrow). */
  const syncFromPdfView = () => {
    if (isMd) return mdFromPreview();
    if (syncUnavailable) {
      toast(syncUnavailable, 'info');
      return;
    }
    const p = pdfView.current?.focusPoint();
    if (p) syncToCode(p.page, p.x, p.y);
  };

  // ---- splitters -----------------------------------------------------------------------------
  const dragSplit = (e: PointerEvent, kind: 'split' | 'side') => {
    e.preventDefault();
    const container = (e.currentTarget as HTMLElement).parentElement!;
    const rect = container.getBoundingClientRect();
    document.body.classList.add('dragging');
    const move = (ev: PointerEvent) => {
      if (kind === 'side') setSideW(Math.max(140, Math.min(480, ev.clientX - rect.left)));
      else setSplit(Math.max(15, Math.min(85, ((ev.clientX - rect.left) / rect.width) * 100)));
    };
    const up = () => {
      document.body.classList.remove('dragging');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  if (!project) return <div class="splash"><div class="spinner" /></div>;

  const errors = result?.issues.filter((i) => i.level === 'error').length ?? 0;
  const warnings = result?.issues.filter((i) => i.level !== 'error').length ?? 0;
  const others = presence.filter((p) => p.clientId !== socketRef.current?.clientId);
  const uniqueOthers = [...new Map(others.map((p) => [p.userId, p])).values()];
  const presenceByPath: Record<string, string[]> = {};
  for (const p of others) if (p.path) (presenceByPath[p.path] ??= []).push(p.color);
  const mainCandidates = entries.filter((e) => e.kind === 'file' && /\.(tex|typ|md|markdown)$/i.test(e.path));
  const previewName = isMd ? 'preview' : 'PDF';
  const isImage = openPath && /\.(png|jpe?g|gif|svg|webp)$/i.test(openPath);
  const isPdf = openPath && /\.pdf$/i.test(openPath);
  const fileUrl = openPath ? `/api/projects/${pid}/file?path=${encodeURIComponent(openPath)}` : '';

  return (
    <div class="editor-page">
      <header class="ed-toolbar">
        <div class="ed-left">
          <button class="tb-btn" onClick={() => setModal('menu')} title="Menu"><Icon name="menu" /> <span class="hide-sm">Menu</span></button>
          <a class="tb-btn" href="#/" title="Back to projects"><Logo size={20} /></a>
        </div>
        <div class="ed-title" title={project.name}>
          {project.name}
          {!connected && <span class="offline">Reconnecting…</span>}
        </div>
        <div class="ed-right">
          <div class="presence">
            {uniqueOthers.slice(0, 5).map((p) => (
              <span onClick={() => p.path && openFile(p.path)} style={{ cursor: p.path ? 'pointer' : 'default' }}>
                <Avatar name={p.name} color={p.color} title={`${p.name}${p.path ? ` — ${p.path}` : ''}`} />
              </span>
            ))}
            {uniqueOthers.length > 5 && <span class="avatar more">+{uniqueOthers.length - 5}</span>}
          </div>
          <SearchButton />
          <button class="tb-btn" onClick={() => setModal('share')}><Icon name="users" /> <span class="hide-sm">Share</span></button>
          <button class={`tb-btn ${panel === 'history' ? 'active' : ''}`} onClick={() => (panel === 'history' ? setPanel(null) : openHistory(null))}><Icon name="history" /> <span class="hide-sm">History</span></button>
          <button class="tb-btn" onClick={() => setModal('git')}><Icon name="git" /> <span class="hide-sm">Git</span></button>
          {props.reviewer && canWrite && !isMd && <ReviewEntry projectId={pid} onFinished={compile} onOpenFile={openFile} />}
          <button class={`tb-btn ${chatOpen ? 'active' : ''}`} onClick={() => setChatOpen(!chatOpen)}><Icon name="chat" /> <span class="hide-sm">Chat</span></button>
          {comments && <CommentsButton store={comments} onOpen={() => setChatOpen(false)} />}
          <NotificationBell />
          <div class="segmented dark">
            <button class={layout === 'editor' ? 'active' : ''} title="Editor only" onClick={() => setLayout('editor')}><Icon name="edit" /></button>
            <button class={layout === 'split' ? 'active' : ''} title={`Editor & ${previewName}`} onClick={() => setLayout('split')}><Icon name="layout" /></button>
            <button class={layout === 'pdf' ? 'active' : ''} title={`${previewName} only`} onClick={() => setLayout('pdf')}><Icon name="file" /></button>
          </div>
        </div>
      </header>

      <div class="ed-body">
        <CommandCenter
          {...{ project, entries, openPath, canWrite, isMd, pdfUrl, result, actions, openFile, compile, syncToPdf, layout, setLayout }}
          {...{ autoCompile, setAutoCompile, editorDark, setEditorDark, fontSize, setFontSize }}
          socket={socketRef}
          editor={editorHandle}
          syncToCode={syncFromPdfView}
          historyOpen={panel === 'history'}
          setHistory={(open) => setPanel(open ? 'history' : null)}
          toggleChat={() => setChatOpen(!chatOpen)}
          toggleLogs={() => setShowLogs(!showLogs)}
          prompt={setPrompt}
          openModal={setModal}
        />
        <aside class="ed-side" style={{ width: `${sideW}px` }}>
          <FileTree projectId={pid} entries={entries} selected={openPath} mainFile={project.mainFile} canWrite={canWrite} presence={presenceByPath} actions={actions} />
          {outlineItems.length > 0 && (
            <div class={`outline ${outlineOpen ? 'open' : ''}`}>
              <button class="outline-head" onClick={() => setOutlineOpen(!outlineOpen)}>
                <Icon name={outlineOpen ? 'chevron-down' : 'chevron'} size={12} /> File outline
              </button>
              {outlineOpen && (
                <ul>
                  {outlineItems.map((o) => {
                    const active = outlineItems.filter((x) => x.line <= cursorLine).pop() === o;
                    return (
                      <li class={active ? 'active' : ''} style={{ paddingLeft: `${10 + o.level * 10}px` }} onClick={() => editorHandle.current?.gotoLine(o.line)}>
                        {o.title}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </aside>
        <div class="splitter" onPointerDown={(e) => dragSplit(e as PointerEvent, 'side')} />

        <div class="ed-main ed-column">
          <SinceBanner projectId={pid} onCompare={openHistory} />
          {panel === 'history' ? (
            <HistoryView projectId={pid} canWrite={canWrite} latex={!isMd && project.compiler !== 'typst'} target={historyTarget} onOpen={(p) => { setPanel(null); openFile(p); }} onClose={() => setPanel(null)} />
          ) : (
            <div class="panes">
              {layout !== 'pdf' && (
                <section class="pane editor-pane" style={layout === 'split' ? { width: `${split}%` } : { flex: 1 }}>
                  <div class="pane-head">
                    <span class="crumb">{openPath ?? 'No file open'}</span>
                    {!canWrite && <span class="badge">read only</span>}
                    {binding && (
                      <button class={`btn small blame-toggle ${blameOn ? 'active' : ''}`} aria-pressed={blameOn} title="Show who last changed each line" onClick={() => { blameHost.toggle(); setBlameOn(blameHost.on); }}>
                        <Icon name="users" size={13} /> Authors
                      </button>
                    )}
                    {canWrite && binding && <ToolbarToggle path={openPath} />}
                  </div>
                  {binding && synced ? (
                    <WritingShell projectId={pid} path={binding.path} canWrite={canWrite} handle={editorHandle} refs={refs} figures={figures} dark={editorDark} onDark={setEditorDark}>
                    <CodeEditor
                      binding={binding}
                      readOnly={!canWrite}
                      dark={editorDark}
                      fontSize={fontSize}
                      refs={refs}
                      latexSuite={suite}
                      markupRules={markupRules}
                      issues={result?.issues ?? []}
                      onCompile={compile}
                      onSyncToPdf={syncToPdf}
                      onCursor={setCursorLine}
                      figures={figures}
                      comments={comments}
                      blame={blameHost}
                      handle={editorHandle}
                    />
                    </WritingShell>
                  ) : binding ? (
                    <div class="pad center"><Spinner /></div>
                  ) : isImage ? (
                    <div class="preview"><img src={fileUrl} alt={openPath ?? ''} /></div>
                  ) : isPdf ? (
                    <iframe class="preview-frame" src={fileUrl} />
                  ) : openPath ? (
                    <div class="pad muted">Binary file. <a href={fileUrl} download>Download</a></div>
                  ) : (
                    <div class="pad muted">Select a file from the tree.</div>
                  )}
                  {binding && synced && openPath && (
                    <StatusBar projectId={pid} path={openPath} refresh={`${goalSaved} ${runs.current.length}`} onDetails={() => setModal('wordcount')} />
                  )}
                </section>
              )}
              {layout === 'split' && (
                <div class="splitter" onPointerDown={(e) => dragSplit(e as PointerEvent, 'split')}>
                  {openPath && binding && (
                    <div class="sync-arrows" onPointerDown={(e) => e.stopPropagation()}>
                      <button
                        class={`sync-arrow ${!isMd && syncUnavailable ? 'unavailable' : ''}`}
                        title={(!isMd && syncUnavailable) || `Show the cursor's position in the ${previewName} (${SYNC_KEY})`}
                        aria-label={`Show the cursor's position in the ${previewName}`}
                        onClick={syncToPdf}
                      >
                        <Icon name="arrow-right" />
                      </button>
                      <button
                        class={`sync-arrow ${!isMd && syncUnavailable ? 'unavailable' : ''}`}
                        title={(!isMd && syncUnavailable) || `Go to the code for the part of the ${previewName} in view (or double-click the ${previewName})`}
                        aria-label={`Go to the code for the part of the ${previewName} in view`}
                        onClick={syncFromPdfView}
                      >
                        <Icon name="arrow-left" />
                      </button>
                    </div>
                  )}
                </div>
              )}
              {layout !== 'editor' && (
                <section class="pane pdf-pane" style={{ flex: 1 }}>
                  <div class="pane-head pdf-head">
                    <CompileControls
                      compiling={compiling}
                      compiler={project.compiler}
                      options={compileOptions}
                      onOptions={setCompileOptions}
                      auto={autoCompile}
                      onAuto={setAutoCompile}
                      canWrite={canWrite}
                      onCompile={compile}
                      onClean={() => {
                        cleanNext.current = true;
                        compile();
                      }}
                      onStop={stopCompile}
                    />
                    <button class={`btn small logs-btn ${showLogs ? 'active' : ''}`} onClick={() => setShowLogs(!showLogs)}>
                      <Icon name="log" /> Logs
                      {errors > 0 && <span class="count error">{errors}</span>}
                      {warnings > 0 && <span class="count warn">{warnings}</span>}
                    </button>
                    <div class="spacer" />
                    {result && project && result.mainFile !== project.mainFile && (
                      <span class="muted small hide-sm" title="Compiled the open document instead of the main one">{result.mainFile}</span>
                    )}
                    <CompileTime runs={runs.current} />
                    {pdfUrl && (
                      <a class="icon-btn" title="Download PDF" href={`/api/projects/${pid}/output/output.pdf`} download={`${project.name}.pdf`}><Icon name="download" /></a>
                    )}
                  </div>
                  {showLogs ? (
                    <LogsView
                      projectId={pid}
                      issues={result?.issues ?? []}
                      log={result?.log ?? ''}
                      onJump={jumpTo}
                      onAddPackage={canWrite && result ? (pkg) => import('./addPackage').then((m) => m.addPackage(socketRef.current!, result.mainFile, pkg, openPath, editorHandle.current?.view ?? null)).then(scheduleAuto) : undefined}
                    />
                  ) : (
                    <>
                      {result && (result.status === 'failure' || result.status === 'timeout') && (
                        <div class="compile-banner" onClick={() => setShowLogs(true)}>
                          <Icon name="alert" /> {result.status === 'timeout' ? 'Compilation timed out.' : 'Compilation failed.'} Click to see the logs.
                        </div>
                      )}
                      {isMd ? (
                        <MarkdownPreview
                          page={mdPage}
                          pages={mdPages}
                          highlight={mdHighlight}
                          anchor={mdAnchor}
                          onOpen={mdOpen}
                          onSource={jumpTo}
                          handle={mdView}
                        />
                      ) : (
                        <PdfViewer url={pdfUrl} projectId={pid} onDetach={() => pdfWindow.show() || toast('The browser blocked the PDF window', 'error')} highlight={highlight} handle={pdfView} onDoubleClick={syncToCode} onDocument={(d) => (pdfDoc.current = d)} />
                      )}
                    </>
                  )}
                </section>
              )}
            </div>
          )}
        </div>
        {comments && !chatOpen && <CommentsPanel store={comments} project={project} user={props.user} openPath={openPath} />}
        {chatOpen && socketRef.current && (
          <aside class="ed-chat">
            <ChatPanel projectId={pid} socket={socketRef.current} user={props.user} onClose={() => setChatOpen(false)} />
          </aside>
        )}
      </div>

      {modal === 'git' && <GitModal project={project} onClose={() => setModal(null)} />}
      {modal === 'share' && <ShareModal project={project} user={props.user} onClose={() => setModal(null)} onChange={loadProject} />}
      {modal === 'arxiv' && <ArxivDialog projectId={pid} compiler={project.compiler} onClose={() => setModal(null)} />}
      {modal === 'outputs' && <OutputFilesDialog projectId={pid} onClose={() => setModal(null)} />}
      {modal === 'wordcount' && (
        <WordCountDialog projectId={pid} focus={openPath} canWrite={canWrite} onJump={jumpTo} onClose={() => setModal(null)} onGoal={() => setGoalSaved(goalSaved + 1)} />
      )}
      {modal === 'template' && <SaveTemplateModal projectId={pid} projectName={project.name} onClose={() => setModal(null)} />}
      {modal === 'menu' && (
        <div class="drawer-backdrop" onClick={(e) => e.target === e.currentTarget && setModal(null)}>
          <aside class="drawer">
            <h3>Download</h3>
            <p class="muted small">The source zip has the same layout as Overleaf's, so it can be uploaded there directly.</p>
            <div class="drawer-row">
              <a class="btn" href={`/api/projects/${pid}/download`}><Icon name="download" /> Source (.zip)</a>
              {pdfUrl && <a class="btn" href={`/api/projects/${pid}/output/output.pdf`} download={`${project.name}.pdf`}><Icon name="download" /> PDF</a>}
              <button class="btn" onClick={() => setModal('arxiv')}><Icon name="upload" /> For arXiv…</button>
              <button class="btn" onClick={() => setModal('outputs')}><Icon name="log" /> Output files…</button>
            </div>
            <h3>Actions</h3>
            <div class="drawer-col">
              <button class="btn" onClick={() => setModal('wordcount')}><Icon name="outline" /> Word count</button>
              <button class="btn" onClick={async () => {
                const r = await post<{ id: string }>(`/api/projects/${pid}/copy`, {});
                location.hash = `#/project/${r.id}`;
              }}><Icon name="copy" /> Copy project</button>
              <button class="btn" onClick={() => setModal('template')}><Icon name="layout" /> Save as template</button>
              {project.role === 'owner' && (
                <button class="btn" onClick={() => setPrompt({
                  title: 'Rename project', value: project.name, action: 'Rename',
                  onSubmit: async (name) => { await patch(`/api/projects/${pid}`, { name }); loadProject(); },
                })}><Icon name="edit" /> Rename project</button>
              )}
            </div>
            <CommandMenu onPick={() => setModal(null)} />
            <h3>Settings</h3>
            <div class="settings-grid">
              <label>Compiler</label>
              <select disabled={!canWrite} value={project.compiler} onChange={async (e) => { await patch(`/api/projects/${pid}`, { compiler: e.currentTarget.value }); loadProject(); }}>
                {['folio', 'pdflatex', 'typst', 'markdown'].map((c) => (
                  <option value={c} disabled={!project.compilers?.includes(c)}>{c}{project.compilers?.includes(c) ? '' : ' (not installed)'}</option>
                ))}
              </select>
              <label>Main document</label>
              <select disabled={!canWrite} value={project.mainFile} onChange={(e) => actions.setMain(e.currentTarget.value)}>
                {mainCandidates.map((f) => <option value={f.path}>{f.path}</option>)}
              </select>
              <label>Editor theme</label>
              <select value={editorDark ? 'dark' : 'light'} onChange={(e) => setEditorDark(e.currentTarget.value === 'dark')}>
                <option value="light">Light</option>
                <option value="dark">Dark</option>
              </select>
              <label>Font size</label>
              <select value={fontSize} onChange={(e) => setFontSize(Number(e.currentTarget.value))}>
                {[11, 12, 13, 14, 15, 16, 18, 20, 24].map((s) => <option value={s}>{s}px</option>)}
              </select>
              <label>Auto compile</label>
              <select value={autoCompile ? 'on' : 'off'} onChange={(e) => setAutoCompile(e.currentTarget.value === 'on')}>
                <option value="on">On</option>
                <option value="off">Off</option>
              </select>
            </div>
            <p class="muted small">Shortcuts: <kbd>Ctrl</kbd>+<kbd>S</kbd> / <kbd>Ctrl</kbd>+<kbd>Enter</kbd> recompile · <kbd>Ctrl</kbd>+<kbd>F</kbd> search · double-click the {previewName} to jump to the source.</p>
          </aside>
        </div>
      )}
      {prompt && <PromptModal state={prompt} onClose={() => setPrompt(null)} />}
    </div>
  );
}

function PromptModal(props: { state: PromptState; onClose: () => void }) {
  const [v, setV] = useState(props.state.value);
  const [busy, setBusy] = useState(false);
  const submit = async (e: Event) => {
    e.preventDefault();
    if (!v.trim()) return;
    setBusy(true);
    try {
      await props.state.onSubmit(v.trim());
      props.onClose();
    } catch (err: any) {
      toast(err.message, 'error');
      setBusy(false);
    }
  };
  return (
    <Modal title={props.state.title} onClose={props.onClose}>
      <form class="stack" onSubmit={submit}>
        <input autoFocus value={v} onInput={(e) => setV(e.currentTarget.value)} onFocus={(e) => {
          const el = e.currentTarget;
          const dot = el.value.lastIndexOf('.');
          el.setSelectionRange(el.value.lastIndexOf('/') + 1, dot > 0 ? dot : el.value.length);
        }} />
        <div class="row end">
          <button type="button" class="btn" onClick={props.onClose}>Cancel</button>
          <button class="btn primary" disabled={busy}>{props.state.action}</button>
        </div>
      </form>
    </Modal>
  );
}
