import { useEffect, useRef, useState } from 'preact/hooks';
import { get } from '../api';
import { Icon, Modal, Spinner } from '../ui';

interface OutputFile {
  path: string;
  size: number;
  modified: number;
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function OutputFileList({ projectId }: { projectId: string }) {
  const [files, setFiles] = useState<OutputFile[] | string | null>(null);
  useEffect(() => {
    get<OutputFile[]>(`/api/projects/${projectId}/outputs`).then(setFiles, (e) => setFiles(String(e.message)));
  }, []);
  if (files === null) return <div class="pad center"><Spinner /></div>;
  if (typeof files === 'string') return <div class="menu-label">{files}</div>;
  if (!files.length) return <div class="menu-label">Nothing yet. Files appear here after a compile.</div>;
  return (
    <>
      {files.map((f) => (
        <a key={f.path} href={`/api/projects/${projectId}/outputs/file?path=${encodeURIComponent(f.path)}`} download={f.path.split('/').pop()}>
          <span class="grow output-name">{f.path}</span>
          <span class="muted small">{fileSize(f.size)}</span>
        </a>
      ))}
    </>
  );
}

/** The files the last compile wrote (.log, .aux, .bbl, …), each a download. */
export function OutputFilesMenu({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useDismiss(root, open, () => setOpen(false));
  return (
    <div class="dropdown right" ref={root}>
      <button class="btn small" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="download" size={14} /> Files <Icon name="chevron-down" size={12} />
      </button>
      {open && <div class="menu output-files"><OutputFileList projectId={projectId} /></div>}
    </div>
  );
}

export function OutputFilesDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  return (
    <Modal title="Output files" onClose={onClose}>
      <p class="muted small">Files the last compile wrote. A <code>.bbl</code> is the finished bibliography that journals and arXiv ask for.</p>
      <div class="output-list"><OutputFileList projectId={projectId} /></div>
    </Modal>
  );
}

/** Closes a menu on Escape or a click outside `root`. */
export function useDismiss(root: { current: HTMLElement | null }, open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const click = (e: MouseEvent) => root.current?.contains(e.target as Node) || close();
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      close();
      root.current?.querySelector<HTMLElement>('button')?.focus();
    };
    window.addEventListener('mousedown', click);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('mousedown', click);
      window.removeEventListener('keydown', key);
    };
  }, [open]);
}
