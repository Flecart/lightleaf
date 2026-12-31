import { useEffect, useState } from 'preact/hooks';
import { get, post } from '../../api';
import { Icon, Spinner, toast } from '../../ui';
import { base, bytes, fileUrl, isImage, isPdf, query } from './model';

interface TreeFile {
  path: string;
  size: number;
}

const MAX_VIEW = 1024 * 1024;

/** The whole project as it was at a version. */
export function VersionFiles(props: { projectId: string; rev: string; canWrite: boolean; onBack: () => void; onHistory: (path: string) => void; onChanged: () => void }) {
  const [files, setFiles] = useState<TreeFile[] | null>(null);
  const [sel, setSel] = useState<TreeFile | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  useEffect(() => {
    setFiles(null);
    setSel(null);
    get<{ files: TreeFile[] }>(`${base(props.projectId)}/tree?${query({ rev: props.rev })}`)
      .then((r) => {
        setFiles(r.files);
        setSel(r.files.find((f) => /main\.\w+$/.test(f.path)) ?? r.files[0] ?? null);
      })
      .catch((e) => toast(e.message, 'error'));
  }, [props.rev]);

  const url = sel ? fileUrl(props.projectId, props.rev, sel.path) : '';
  const visual = !!sel && (isImage(sel.path) || isPdf(sel.path));
  useEffect(() => {
    setText(null);
    if (!sel || visual || sel.size > MAX_VIEW) return;
    let gone = false;
    fetch(url)
      .then((r) => r.text())
      .then((t) => !gone && setText(t));
    return () => {
      gone = true;
    };
  }, [url]);

  const restore = async () => {
    if (!sel || !confirm(`Restore “${sel.path}” to this version? The current state stays in the history.`)) return;
    try {
      const r = await post<{ changed: boolean }>(`${base(props.projectId)}/restore`, { rev: props.rev, path: sel.path });
      toast(r.changed ? `Restored ${sel.path}` : 'The file already has this content', r.changed ? 'success' : 'info');
      props.onChanged();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const binary = text !== null && text.includes('\0');
  return (
    <div class="hp-browse">
      <div class="hp-browse-list">
        <div class="hp-browse-head">
          <button class="btn small" onClick={props.onBack}><Icon name="arrow-left" /> Changes</button>
          <input placeholder="Filter files" aria-label="Filter files" value={filter} onInput={(e) => setFilter(e.currentTarget.value)} />
        </div>
        {!files ? (
          <div class="pad center"><Spinner /></div>
        ) : (
          <ul>
            {files.filter((f) => f.path.toLowerCase().includes(filter.toLowerCase())).slice(0, 2000).map((f) => (
              <li key={f.path}>
                <button class={sel === f ? 'selected' : ''} title={f.path} onClick={() => setSel(f)}>
                  <Icon name={isImage(f.path) || isPdf(f.path) ? 'image' : 'file'} size={14} /> <span>{f.path}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div class="hp-browse-view">
        {sel && (
          <div class="hp-browse-head">
            <strong>{sel.path}</strong>
            <span class="muted small">{bytes(sel.size)}</span>
            <span class="spacer" />
            <button class="link" onClick={() => props.onHistory(sel.path)}>History</button>
            <a href={url} download={sel.path.split('/').pop()}>Download</a>
            {props.canWrite && <button class="link" onClick={restore}>Restore this file</button>}
          </div>
        )}
        {!sel ? null : visual ? (
          isImage(sel.path) ? <div class="hp-browse-img"><img src={url} alt={sel.path} /></div> : <iframe src={url} title={sel.path} />
        ) : sel.size > MAX_VIEW || binary ? (
          <div class="pad muted">{binary ? 'Binary file.' : 'This file is too large to show here.'}</div>
        ) : text === null ? (
          <div class="pad center"><Spinner /></div>
        ) : (
          <pre>{text}</pre>
        )}
      </div>
    </div>
  );
}
