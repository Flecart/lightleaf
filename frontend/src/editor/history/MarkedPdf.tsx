import { useEffect, useState } from 'preact/hooks';
import { post } from '../../api';
import { Icon, Spinner } from '../../ui';
import { PdfViewer } from '../PdfViewer';
import { base, Comparison } from './model';

interface Result {
  status: 'success' | 'errors' | 'failure' | 'timeout';
  pdf: string | null;
  method: 'latexdiff' | 'words' | 'paragraphs';
  errors: number;
  /** Changes in marked files that could not be shown. */
  skipped: number;
  /** Changed files that are not part of the document body. */
  unmarked: string[];
  log: string;
}

/** The PDF of the newer version with additions and deletions marked. */
export function MarkedPdf(props: { projectId: string; comparison: Comparison; onBack: () => void }) {
  const [res, setRes] = useState<Result | null>(null);
  const [error, setError] = useState('');
  const [log, setLog] = useState(false);
  const { from, to } = props.comparison;

  useEffect(() => {
    let gone = false;
    setRes(null);
    setError('');
    post<Result>(`${base(props.projectId)}/pdf`, { from: from.tree, to: to.tree })
      .then((r) => !gone && setRes(r))
      .catch((e) => !gone && setError(e.message));
    return () => {
      gone = true;
    };
  }, [from.tree, to.tree]);

  const notes: string[] = [];
  if (res?.pdf) {
    if (res.method === 'paragraphs') notes.push('Changed paragraphs are coloured as a whole, because marking single words did not compile. Deleted text is not shown.');
    if (res.skipped) notes.push(`${res.skipped} change${res.skipped > 1 ? 's' : ''} could not be marked safely (definitions, table rows and the like).`);
    if (res.unmarked.length) notes.push(`Not part of the document text: ${res.unmarked.slice(0, 5).join(', ')}${res.unmarked.length > 5 ? ` and ${res.unmarked.length - 5} more` : ''}.`);
    if (res.errors) notes.push(`The document compiled with ${res.errors} error${res.errors > 1 ? 's' : ''}.`);
  }

  return (
    <div class="hp-pdf">
      <div class="hp-pdf-head">
        <button class="btn small" onClick={props.onBack}><Icon name="arrow-left" /> Changes</button>
        <span class="hp-legend"><ins>added</ins> <del>deleted</del></span>
        {res && <span class="muted small">{res.method === 'latexdiff' ? 'latexdiff' : 'built-in markup'}</span>}
        <span class="spacer" />
        {res?.log && <button class={`btn small ${log ? 'active' : ''}`} onClick={() => setLog(!log)}><Icon name="log" /> Log</button>}
        {res?.pdf && <a class="btn small" href={res.pdf} download="changes.pdf"><Icon name="download" /> Download</a>}
      </div>
      {notes.length > 0 && <div class="hp-note">{notes.join(' ')}</div>}
      {error ? (
        <div class="pad"><div class="alert error">{error}</div></div>
      ) : !res ? (
        <div class="pad center"><Spinner /> <span class="muted">Marking up the changes and compiling…</span></div>
      ) : log || !res.pdf ? (
        <>
          {!res.pdf && <div class="pad"><div class="alert error">{res.status === 'timeout' ? 'The marked-up document took too long to compile.' : 'The marked-up document did not compile.'}</div></div>}
          <pre class="raw-log">{res.log}</pre>
        </>
      ) : (
        <PdfViewer url={res.pdf} highlight={null} />
      )}
    </div>
  );
}
