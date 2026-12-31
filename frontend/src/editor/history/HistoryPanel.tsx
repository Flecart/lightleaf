// Version history: the timeline on the left, and on the right what changed (as text or as a marked-up PDF) or the
// project's files at a version.
import { useEffect, useRef, useState } from 'preact/hooks';
import { get, post } from '../../api';
import { Icon, Spinner, toast } from '../../ui';
import { Counts, DiffLayout, FileDiff } from './FileDiff';
import { MarkedPdf } from './MarkedPdf';
import { base, Comparison, HistoryTarget, query } from './model';
import { Pick, Timeline } from './Timeline';
import { VersionFiles } from './VersionFiles';
import './history.css';

export interface HistoryProps {
  projectId: string;
  canWrite: boolean;
  /** Marked-up PDFs need LaTeX. */
  latex: boolean;
  target: HistoryTarget | null;
  onOpen: (path: string) => void;
  onClose: () => void;
}

const LAYOUTS: [DiffLayout, string, string][] = [
  ['inline', 'Inline', 'Deleted and added words in one text'],
  ['unified', 'Unified', 'Old lines above new lines'],
  ['split', 'Side by side', 'Old text left, new text right'],
];

export function HistoryPanel(props: HistoryProps) {
  const { projectId, target } = props;
  const [nonce, setNonce] = useState(0);
  const [path, setPath] = useState<string | null>(target?.path ?? null);
  const [pick, setPick] = useState<Pick | null>(
    target?.from && target.to
      ? { from: target.from, to: target.to, fromName: target.fromLabel ?? target.from.slice(0, 8), toName: target.to === 'current' ? 'the current state' : target.to.slice(0, 8) }
      : null,
  );
  const [cmp, setCmp] = useState<Comparison | null>(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<'changes' | 'files' | 'pdf'>('changes');
  const [layout, setLayoutState] = useState<DiffLayout>(() => (localStorage.getItem('ll-diff-layout') as DiffLayout) || 'inline');
  const scroller = useRef<HTMLDivElement>(null);

  const setLayout = (l: DiffLayout) => {
    localStorage.setItem('ll-diff-layout', l);
    setLayoutState(l);
  };
  const changed = () => setNonce((n) => n + 1);

  // A revert or restore only changes comparisons with the live state.
  const live = pick?.to === 'current' ? nonce : 0;
  useEffect(() => {
    if (!pick) return;
    let gone = false;
    setError('');
    get<Comparison>(`${base(projectId)}/compare?${query({ from: pick.from, to: pick.to })}`)
      .then((c) => !gone && setCmp(c))
      .catch((e) => {
        if (gone) return;
        setCmp(null);
        setError(e.message);
      });
    return () => {
      gone = true;
    };
  }, [pick?.from, pick?.to, live]);

  const choose = (p: Pick) => {
    if (p.from !== pick?.from || p.to !== pick?.to) {
      setCmp(null);
      scroller.current?.scrollTo(0, 0);
    }
    setPick(p);
  };
  const showPath = (p: string | null) => {
    setPath(p);
    setTab('changes');
  };

  /** Scrolls to the next or previous change; files that are not loaded yet count as one. */
  const step = (dir: 1 | -1) => {
    const el = scroller.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top + 90;
    const stops = [...el.querySelectorAll<HTMLElement>('[data-file]')].flatMap((f) => {
      const inner = [...f.querySelectorAll<HTMLElement>('[data-change]')];
      return inner.length ? inner : [f];
    });
    const current = el.querySelector('.hd-current');
    const at = current ? stops.indexOf(current as HTMLElement) : -1;
    const onScreen = at >= 0 && Math.abs(stops[at]!.getBoundingClientRect().top - top) < el.clientHeight;
    let next: number;
    if (onScreen) next = at + dir;
    else if (dir > 0) next = stops.findIndex((s) => s.getBoundingClientRect().top > top - 60);
    else next = stops.length - 1 - [...stops].reverse().findIndex((s) => s.getBoundingClientRect().top < top - 5);
    const to = stops[next];
    if (!to) {
      toast(dir > 0 ? 'No more changes below' : 'No more changes above', 'info');
      return;
    }
    current?.classList.remove('hd-current');
    to.classList.add('hd-current');
    el.scrollTo({ top: el.scrollTop + to.getBoundingClientRect().top - top });
  };
  const stepRef = useRef(step);
  stepRef.current = step;
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).closest('input, textarea, select, [contenteditable]')) return;
      if (e.key === 'n') stepRef.current(1);
      else if (e.key === 'p') stepRef.current(-1);
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  }, []);

  const version = pick?.version;
  const sha = cmp?.to.sha ?? null;

  const addLabel = async () => {
    const name = prompt('Label for this version')?.trim();
    if (!name || !sha) return;
    try {
      await post(`${base(projectId)}/labels`, { rev: sha, name });
      changed();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };
  const restoreAll = async () => {
    if (!sha || !confirm(`Restore the whole project to ${pick!.toName}? The current state stays in the history.`)) return;
    try {
      await post(`/api/projects/${projectId}/history/${sha}/restore`, {});
      toast('Project restored', 'success');
      changed();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const only = path && pick ? (pick.path ?? path) : null;
  const files = cmp?.files.filter((f) => !only || f.path === only || f.oldPath === only) ?? [];
  const added = files.reduce((n, f) => n + (f.added ?? 0), 0);
  const removed = files.reduce((n, f) => n + (f.removed ?? 0), 0);
  const jump = (p: string) => scroller.current?.querySelector(`[data-file="${CSS.escape(p)}"]`)?.scrollIntoView();

  return (
    <div class="hp">
      <Timeline
        projectId={projectId}
        canWrite={props.canWrite}
        path={path}
        onPath={(p) => showPath(p)}
        pick={pick}
        onPick={choose}
        nonce={nonce}
        initialSha={target?.sha}
        onChanged={changed}
        close={<button class="icon-btn" onClick={props.onClose} title="Back to editor" aria-label="Back to editor"><Icon name="x" /></button>}
      />
      <div class="hp-main">
        {pick && (
          <div class="hp-head">
            <div class="hp-head-text">
              {version ? (
                <h2>{pick.toName}</h2>
              ) : (
                <h2>From {pick.fromName} to {pick.toName}</h2>
              )}
              {cmp?.message && cmp.message !== pick.toName && <div class="hp-message">{cmp.message}</div>}
            </div>
            <div class="hp-actions">
              {sha && props.canWrite && <button class="btn small" onClick={addLabel}><Icon name="tag" size={13} /> Add label</button>}
              {sha && (
                <button class="btn small" title="Everything that changed since this version" onClick={() => choose({ from: sha, to: 'current', fromName: pick.toName, toName: 'the current state' })}>
                  Compare with current
                </button>
              )}
              {cmp && <button class="btn small" onClick={() => setTab(tab === 'files' ? 'changes' : 'files')}><Icon name="folder" size={13} /> Browse files</button>}
              {cmp && (
                <a class="btn small" title="Download the project at this version" href={`${base(projectId)}/zip?${query({ rev: sha ?? cmp.to.tree })}`} download><Icon name="download" size={13} /> Zip</a>
              )}
              {sha && props.canWrite && <button class="btn small" onClick={restoreAll}>Restore project</button>}
            </div>
          </div>
        )}
        {error ? (
          <div class="pad"><div class="alert error">{error}</div></div>
        ) : !cmp ? (
          <div class="pad center">{pick ? <Spinner /> : null}</div>
        ) : tab === 'files' ? (
          <VersionFiles projectId={projectId} rev={sha ?? cmp.to.tree} canWrite={props.canWrite} onBack={() => setTab('changes')} onHistory={showPath} onChanged={changed} />
        ) : tab === 'pdf' ? (
          <MarkedPdf projectId={projectId} comparison={cmp} onBack={() => setTab('changes')} />
        ) : (
          <>
            <div class="hp-bar">
              <span class="hp-summary">
                {files.length} changed file{files.length === 1 ? '' : 's'} <span class="add">+{added}</span> <span class="del">−{removed}</span>
              </span>
              <span class="spacer" />
              <button class="icon-btn" title="Previous change (p)" aria-label="Previous change" onClick={() => step(-1)}><span class="hp-up"><Icon name="chevron-down" /></span></button>
              <button class="icon-btn" title="Next change (n)" aria-label="Next change" onClick={() => step(1)}><Icon name="chevron-down" /></button>
              <div class="segmented">
                {LAYOUTS.map(([id, label, title]) => (
                  <button key={id} class={layout === id ? 'active' : ''} aria-pressed={layout === id} title={title} onClick={() => setLayout(id)}>{label}</button>
                ))}
              </div>
              {props.latex && files.length > 0 && (
                <button class="btn small" title="Compile the document with additions and deletions marked" onClick={() => setTab('pdf')}><Icon name="file" size={13} /> Marked-up PDF</button>
              )}
            </div>
            <div class="hp-scroll" ref={scroller}>
              {files.length > 1 && (
                <ul class="hp-files">
                  {files.map((f) => (
                    <li key={f.path}>
                      <button onClick={() => jump(f.path)}><span class={`hd-status ${f.status}`}>{f.status}</span> <span class="hp-file-name">{f.path}</span></button>
                      <Counts file={f} />
                    </li>
                  ))}
                </ul>
              )}
              {cmp.cut && <div class="hp-note">Only the first {cmp.files.length} changed files are listed.</div>}
              {files.map((f) => (
                <FileDiff
                  key={`${cmp.from.tree}:${cmp.to.tree}:${f.path}`}
                  projectId={projectId}
                  comparison={cmp}
                  file={f}
                  layout={layout}
                  canWrite={props.canWrite}
                  onOpen={props.onOpen}
                  onHistory={showPath}
                  onChanged={changed}
                />
              ))}
              {!files.length && <div class="pad muted">No differences{only ? ` in ${only}` : ''}.</div>}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
