import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Issue } from '../api';
import { Icon, toast } from '../ui';
import { groupIssues, IssueGroup } from './logHints';
import { OutputFilesMenu } from './OutputFiles';
import './compile.css';

type Level = Issue['level'];
const LEVELS: { level: Level; label: string }[] = [
  { level: 'error', label: 'Errors' },
  { level: 'warning', label: 'Warnings' },
  { level: 'typesetting', label: 'Bad boxes' },
];

/** Matches shown at once in the raw log; a one-letter search in a long log has many more. */
const MAX_MARKS = 2000;

interface Props {
  projectId: string;
  issues: Issue[];
  log: string;
  onJump: (file: string | null, line: number) => void;
  /** Adds `\usepackage{pkg}` to the main document (absent for read-only members). */
  onAddPackage?: (pkg: string) => void;
}

/** Compile errors and warnings with explanations, and the raw log with search. */
export function LogsView(props: Props) {
  const [raw, setRaw] = useState(false);
  const [hidden, setHidden] = useState<Level[]>([]);
  const groups = useMemo(() => groupIssues(props.issues), [props.issues]);
  const count = (l: Level) => props.issues.filter((i) => i.level === l).length;
  const shown = groups.filter((g) => !hidden.includes(g.issue.level));
  const toggle = (l: Level) => setHidden(hidden.includes(l) ? hidden.filter((h) => h !== l) : [...hidden, l]);

  return (
    <div class="logs">
      <div class="logs-head">
        <div class="log-filters" role="group" aria-label="Show">
          {!raw &&
            LEVELS.map(({ level, label }) => (
              <button
                key={level}
                class={`log-filter ${level}`}
                aria-pressed={!hidden.includes(level)}
                disabled={!count(level)}
                title={hidden.includes(level) ? `Show ${label.toLowerCase()}` : `Hide ${label.toLowerCase()}`}
                onClick={() => toggle(level)}
              >
                {label} <b>{count(level)}</b>
              </button>
            ))}
          {raw && <strong>Raw log</strong>}
        </div>
        <div class="spacer" />
        <OutputFilesMenu projectId={props.projectId} />
        <button class="btn small" onClick={() => setRaw(!raw)}>{raw ? 'Show issues' : 'Raw log'}</button>
      </div>
      {raw ? (
        <RawLog log={props.log} />
      ) : props.issues.length === 0 ? (
        <div class="pad muted">No errors or warnings.</div>
      ) : shown.length === 0 ? (
        <div class="pad muted">Everything is hidden by the filters above.</div>
      ) : (
        <ul class="issues">
          {shown.map((g, i) => <IssueItem key={i} group={g} onJump={props.onJump} onAddPackage={props.onAddPackage} />)}
        </ul>
      )}
    </div>
  );
}

const place = (is: Issue) => `${is.file ?? ''}${is.line ? `${is.file ? ':' : 'line '}${is.line}` : ''}`;

function IssueItem({ group, onJump, onAddPackage }: { group: IssueGroup } & Pick<Props, 'onJump' | 'onAddPackage'>) {
  const [open, setOpen] = useState(false);
  const { issue: is, hint, all } = group;
  const jump = (i: Issue) => i.line && onJump(i.file, i.line);
  const pkg = hint?.pkg;
  return (
    <li class={`issue ${is.level} ${is.line ? '' : 'nowhere'}`} onClick={() => jump(is)}>
      <div class="issue-head">
        <span class="issue-level">{is.level === 'typesetting' ? 'Bad box' : is.level}</span>
        <span class="issue-loc">{place(is)}</span>
      </div>
      <div class="issue-msg">{is.message}</div>
      {is.context && <pre class="issue-ctx">{is.context}</pre>}
      {hint && (
        <div class="issue-hint">
          <strong>{hint.title}</strong>
          <p>{hint.why}</p>
          <p><b>Fix:</b> {hint.fix}</p>
          {pkg && onAddPackage && (
            <button class="btn small" onClick={(e) => { e.stopPropagation(); onAddPackage(pkg); }}>
              Add \usepackage{`{${pkg}}`}
            </button>
          )}
        </div>
      )}
      {all.length > 1 && (
        <div class="issue-repeats" onClick={(e) => e.stopPropagation()}>
          <button class="link" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Hide places' : `${all.length} times: show all places`}
          </button>
          {open && (
            <ul>
              {all.map((o, i) => (
                <li key={i}>
                  <button class="link" disabled={!o.line} onClick={() => jump(o)}>{place(o) || 'no line known'}</button>
                  {o.level === 'typesetting' && <span class="muted"> {o.message.match(/\(([^)]*)\)/)?.[1]}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

function RawLog({ log }: { log: string }) {
  const [query, setQuery] = useState('');
  const [current, setCurrent] = useState(0);
  const pre = useRef<HTMLPreElement>(null);

  const hits = useMemo(() => {
    const out: number[] = [];
    const q = query.toLowerCase();
    if (!q) return out;
    const text = log.toLowerCase();
    // Lower-casing can change the length of exotic letters, which would shift every match.
    if (text.length !== log.length) return out;
    for (let i = text.indexOf(q); i >= 0 && out.length < MAX_MARKS; i = text.indexOf(q, i + q.length)) out.push(i);
    return out;
  }, [log, query]);

  useEffect(() => {
    pre.current?.querySelector('mark.current')?.scrollIntoView({ block: 'center' });
  }, [current, hits]);

  const step = (d: number) => hits.length && setCurrent((current + d + hits.length) % hits.length);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(log);
      toast('Log copied', 'success');
    } catch {
      toast('The browser did not allow copying. Select the text instead.', 'error');
    }
  };

  const parts = [];
  let at = 0;
  hits.forEach((h, i) => {
    parts.push(log.slice(at, h), <mark class={i === current ? 'current' : ''}>{log.slice(h, h + query.length)}</mark>);
    at = h + query.length;
  });
  parts.push(log.slice(at));

  return (
    <>
      <div class="raw-tools">
        <Icon name="search" size={14} />
        <input
          type="search"
          placeholder="Search the log"
          aria-label="Search the log"
          value={query}
          onInput={(e) => { setQuery(e.currentTarget.value); setCurrent(0); }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          }}
        />
        {query && (
          <span class="muted small raw-count">
            {hits.length ? `${current + 1} of ${hits.length}${hits.length === MAX_MARKS ? '+' : ''}` : 'No match'}
          </span>
        )}
        <button class="btn small" disabled={!hits.length} onClick={() => step(-1)} aria-label="Previous match">↑</button>
        <button class="btn small" disabled={!hits.length} onClick={() => step(1)} aria-label="Next match">↓</button>
        <button class="btn small" disabled={!log} onClick={copy}><Icon name="copy" size={14} /> Copy</button>
      </div>
      <pre class="raw-log" ref={pre}>{log ? parts : 'No log yet.'}</pre>
    </>
  );
}
