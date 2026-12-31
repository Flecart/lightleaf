// What the editor page needs of the version history: the panel (loaded on demand) and the "what changed since I last
// looked" banner.
import { useEffect, useRef, useState } from 'preact/hooks';
import { get, post, timeAgo } from '../../api';
import { Icon, Spinner } from '../../ui';
import type { HistoryProps } from './HistoryPanel';
import { base, HistoryTarget, when } from './model';
import './entry.css';

export function HistoryView(props: HistoryProps) {
  const [Panel, setPanel] = useState<((p: HistoryProps) => any) | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    import('./HistoryPanel').then(
      (m) => setPanel(() => m.HistoryPanel),
      () => setFailed(true),
    );
  }, []);
  if (failed) return <div class="pad"><div class="alert error">The history could not be loaded; try reloading the page.</div></div>;
  // A new target (another file, a blame entry) starts the panel afresh.
  return Panel ? <Panel key={JSON.stringify(props.target)} {...props} /> : <div class="pad center"><Spinner /></div>;
}

interface Since {
  tree: string;
  time: number;
  files: number;
  added: number;
  removed: number;
  authors: string[];
}

const MARK_EVERY = 2 * 60 * 1000;

/**
 * Tells the user what others changed since their last visit. The state they have seen is recorded while the project
 * is open and visible, but not while the banner still waits for an answer.
 */
export function SinceBanner(props: { projectId: string; onCompare: (t: HistoryTarget) => void }) {
  const [since, setSince] = useState<Since | null>(null);
  const waiting = useRef(true);

  const url = `${base(props.projectId)}/seen`;
  const mark = () => {
    if (!waiting.current) post(url).catch(() => {});
  };
  useEffect(() => {
    let gone = false;
    waiting.current = true;
    get<{ changes: Since | null }>(`${base(props.projectId)}/since`)
      .then(({ changes }) => {
        if (gone) return;
        setSince(changes);
        waiting.current = !!changes;
        mark();
      })
      .catch(() => {});
    const timer = window.setInterval(() => document.visibilityState === 'visible' && mark(), MARK_EVERY);
    const hidden = () => {
      if (document.visibilityState === 'hidden' && !waiting.current) fetch(url, { method: 'POST', keepalive: true }).catch(() => {});
    };
    document.addEventListener('visibilitychange', hidden);
    return () => {
      gone = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', hidden);
      mark();
    };
  }, [props.projectId]);

  if (!since) return null;
  const done = () => {
    waiting.current = false;
    setSince(null);
    mark();
  };
  const who = since.authors.length > 3 ? `${since.authors.slice(0, 2).join(', ')} and ${since.authors.length - 2} others` : since.authors.join(', ');
  return (
    <div class="since-banner" role="status">
      <Icon name="history" size={15} />
      <span>
        {who ? <strong>{who}</strong> : 'Someone'} changed {since.files} file{since.files > 1 ? 's' : ''}{' '}
        <span class="add">+{since.added}</span> <span class="del">−{since.removed}</span> since you last looked{' '}
        <span title={when(since.time)}>{timeAgo(since.time)}</span>.
      </span>
      <button
        class="btn small primary"
        onClick={() => {
          props.onCompare({ from: since.tree, to: 'current', fromLabel: `your last visit (${when(since.time)})` });
          done();
        }}
      >
        See what changed
      </button>
      <button class="icon-btn" title="Dismiss" aria-label="Dismiss" onClick={done}><Icon name="x" size={14} /></button>
    </div>
  );
}
