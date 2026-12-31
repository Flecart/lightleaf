import { useEffect, useRef, useState } from 'preact/hooks';
import { Issue, post } from '../api';
import { Icon, Modal, Spinner } from '../ui';
import { fileSize } from './OutputFiles';

interface Report {
  mainFile: string;
  size: number;
  files: { path: string; size: number }[];
  leftOut: string[];
  bbl: string | null;
  strippedBytes: number | null;
  warnings: string[];
  check: { status: 'ok' | 'errors' | 'failed' | 'skipped'; message: string; issues: Issue[] };
}

/** Builds a zip for arXiv, shows what is in it and whether it compiles, and offers the download. */
export function ArxivDialog({ projectId, compiler, onClose }: { projectId: string; compiler: string; onClose: () => void }) {
  const [strip, setStrip] = useState(true);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState<Report | null>(null);
  const busyRef = useRef(false);
  busyRef.current = busy;
  useEffect(() => () => void (busyRef.current && stop()), []);

  const stop = () => post(`/api/projects/${projectId}/compile/stop`).catch(() => {});
  const build = async () => {
    setBusy(true);
    setError('');
    setReport(null);
    try {
      setReport(await post<Report>(`/api/projects/${projectId}/arxiv`, { stripComments: strip, allFiles: all }));
    } catch (e: any) {
      setError(e.message);
    }
    setBusy(false);
  };

  if (compiler === 'typst' || compiler === 'markdown') {
    return (
      <Modal title="Export for arXiv" onClose={onClose}>
        <p>arXiv takes LaTeX sources. For a {compiler === 'typst' ? 'Typst' : 'Markdown'} project, submit the PDF instead.</p>
      </Modal>
    );
  }
  const c = report?.check;
  return (
    <Modal title="Export for arXiv" onClose={onClose} wide>
      <p class="muted small">
        Makes a zip with the sources and the finished bibliography (<code>.bbl</code>), without auxiliary files, then compiles its
        contents with pdflatex the way arXiv does. Your project is not changed.
      </p>
      <div class="stack arxiv-options">
        <label class="check"><input type="checkbox" checked={strip} disabled={busy} onChange={(e) => setStrip(e.currentTarget.checked)} /> Remove comments (arXiv publishes your sources)</label>
        <p class="muted small">Covers <code>.tex</code> files: comments, <code>comment</code> environments and anything after <code>\end{'{document}'}</code>. Verbatim text and <code>\%</code> stay as they are.</p>
        <label class="check"><input type="checkbox" checked={all} disabled={busy} onChange={(e) => setAll(e.currentTarget.checked)} /> Include files the paper does not use</label>
      </div>
      <div class="row arxiv-run">
        <button class="btn primary" disabled={busy} onClick={build}>{busy ? <><Spinner /> Building and checking…</> : report ? 'Build again' : 'Build archive'}</button>
        {busy && <button class="btn" onClick={stop}>Stop</button>}
      </div>
      {error && <p class="alert error">{error}</p>}
      {report && c && (
        <div class="arxiv-report">
          <p class={`arxiv-check ${c.status}`}>
            <Icon name={c.status === 'ok' ? 'check' : 'alert'} /> {c.message}
          </p>
          {c.issues.length > 0 && (
            <ul class="arxiv-issues">
              {c.issues.slice(0, 12).map((i, k) => <li key={k}>{(i.file || i.line) && <code>{i.file ? `${i.file}:${i.line ?? ''}` : `line ${i.line}`}</code>} {i.message}</li>)}
              {c.issues.length > 12 && <li>and {c.issues.length - 12} more</li>}
            </ul>
          )}
          {report.warnings.length > 0 && (
            <>
              <h3>Before you submit</h3>
              <ul>{report.warnings.map((w, k) => <li key={k}>{w}</li>)}</ul>
            </>
          )}
          <h3>In the archive ({fileSize(report.size)})</h3>
          <ul class="arxiv-files">
            {report.files.map((f) => (
              <li key={f.path}><code>{f.path}</code><span class="muted small">{f.path === report.bbl ? 'bibliography, ' : f.path === report.mainFile ? 'main document, ' : ''}{fileSize(f.size)}</span></li>
            ))}
          </ul>
          {report.strippedBytes !== null && <p class="muted small">{report.strippedBytes ? `${fileSize(report.strippedBytes)} of comments removed.` : 'There were no comments to remove.'}</p>}
          {report.leftOut.length > 0 && (
            <details>
              <summary>{report.leftOut.length} {report.leftOut.length === 1 ? 'file' : 'files'} left out because the paper does not read {report.leftOut.length === 1 ? 'it' : 'them'}</summary>
              <ul class="arxiv-files">{report.leftOut.map((f) => <li key={f}><code>{f}</code></li>)}</ul>
            </details>
          )}
          <a class="btn primary" href={`/api/projects/${projectId}/arxiv`} download><Icon name="download" /> Download zip</a>
        </div>
      )}
    </Modal>
  );
}
