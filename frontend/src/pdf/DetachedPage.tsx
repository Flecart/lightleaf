/** The PDF of a project in a window of its own (`#/project/<id>/pdf`), driven by the editor tab. */
import { useEffect, useState } from 'preact/hooks';
import { get, Project, User } from '../api';
import { PdfViewer } from '../editor/PdfViewer';
import { Logo, Spinner, toast } from '../ui';
import { useEditorTab } from './detached';

export function DetachedPage({ projectId, user, tab }: { projectId: string; user: User; tab: string | null }) {
  const editor = useEditorTab(user.id, projectId, tab);
  const [project, setProject] = useState<Project | null>(null);
  const [fallback, setFallback] = useState<string | null>(null);
  const [denied, setDenied] = useState('');
  const { state, connected } = editor;

  useEffect(() => {
    get<Project>(`/api/projects/${projectId}`).then(setProject, (e) => setDenied(e.message));
  }, [projectId]);

  // Without an editor tab, show the last PDF the server has.
  useEffect(() => {
    if (state) return;
    const t = setTimeout(async () => {
      const url = `/api/projects/${projectId}/output/output.pdf`;
      if ((await fetch(url, { method: 'HEAD' })).ok) setFallback(`${url}?t=${Date.now()}`);
    }, 900);
    return () => clearTimeout(t);
  }, [projectId, !state]);

  const name = state?.name ?? project?.name ?? '';
  useEffect(() => {
    if (name) document.title = `${name} (PDF)`;
  }, [name]);

  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key !== 's') return;
      e.preventDefault();
      if (connected) editor.send({ t: 'compile' });
      else toast('Open the project in the editor to compile it', 'info');
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  }, [connected]);

  if (denied) return <div class="pad"><div class="alert error">Could not open this project: {denied}</div></div>;
  return (
    <div class="pdf-window">
      <header class="pdf-window-head">
        <Logo size={18} />
        <b>{name}</b>
        {state?.compiling && connected && <><Spinner /> Compiling…</>}
        <div class="spacer" />
        {state && !connected && <span class="offline">The editor tab was closed</span>}
      </header>
      <PdfViewer
        url={state?.url ?? fallback}
        projectId={projectId}
        highlight={state?.highlight ?? null}
        onDoubleClick={(page, x, y) => {
          if (!connected) return toast('Open the project in the editor to jump to its source', 'info');
          editor.send({ t: 'sync', page, x, y });
          // Browsers honour this only in some cases; the editor jumps either way.
          window.opener?.focus?.();
        }}
      />
    </div>
  );
}
