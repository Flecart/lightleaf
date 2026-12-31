import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { post } from '../../api';
import { Icon, Spinner, toast } from '../../ui';
import { base, bytes, ChangedFile, Comparison, FileDiffData, fileUrl, Hunk, isImage, isPdf, loadDiff } from './model';
import { alignLines, Block, Seg, toBlocks, toLines, wordDiff } from './wordDiff';

export type DiffLayout = 'inline' | 'unified' | 'split';

/** Unchanged lines shown around a change, and how many a click reveals. */
const CONTEXT = 2;
const REVEAL = 100;
/** Lines of changes rendered before asking. */
const MAX_LINES = 1500;

const STATUS = { A: 'added', M: 'changed', D: 'deleted', R: 'renamed', C: 'copied' } as const;

interface Props {
  projectId: string;
  comparison: Comparison;
  file: ChangedFile;
  layout: DiffLayout;
  canWrite: boolean;
  onOpen?: (path: string, line?: number) => void;
  onHistory: (path: string) => void;
  /** The project changed (a revert or a restore). */
  onChanged: () => void;
}

function Segs({ line }: { line: Seg[] }) {
  if (!line.length) return <>{'\u200b'}</>;
  return <>{line.map((s) => (s.op === '=' ? s.text : s.op === '-' ? <del>{s.text}</del> : <ins>{s.text}</ins>))}</>;
}

function Row(props: { cls: string; old?: number; new?: number; line: Seg[] }) {
  return (
    <div class={`hd-row ${props.cls}`}>
      <span class="hd-no">{props.old}</span>
      <span class="hd-no">{props.new}</span>
      <span class="hd-code"><Segs line={props.line} /></span>
    </div>
  );
}

function SplitRow(props: { old?: number; new?: number; left: Seg[] | null; right: Seg[] | null; changed: boolean }) {
  const side = (n: number | undefined, line: Seg[] | null, cls: string) => (
    <>
      <span class={`hd-no ${line ? cls : 'none'}`}>{n}</span>
      <span class={`hd-code ${line ? cls : 'none'}`}>{line && <Segs line={line} />}</span>
    </>
  );
  return (
    <div class="hd-row split">
      {side(props.old, props.left, props.changed ? 'del' : '')}
      {side(props.new, props.right, props.changed ? 'add' : '')}
    </div>
  );
}

function Change(props: { block: Extract<Block, { kind: 'change' }>; layout: DiffLayout; onRevert?: () => void }) {
  const b = props.block;
  const before = b.before.join('\n');
  const after = b.after.join('\n');
  const segs = useMemo(() => {
    if (!b.before.length) return [{ op: '+' as const, text: after }];
    if (!b.after.length) return [{ op: '-' as const, text: before }];
    return wordDiff(before, after);
  }, [before, after]);
  const oldLines = b.before.length ? toLines(segs, '-') : [];
  const newLines = b.after.length ? toLines(segs, '+') : [];
  let rows;
  if (props.layout === 'split')
    rows = alignLines(segs, oldLines.length, newLines.length).map(([i, j]) => (
      <SplitRow
        changed
        old={i < 0 ? undefined : b.old + i + 1}
        new={j < 0 ? undefined : b.new + j + 1}
        left={i < 0 ? null : oldLines[i]!}
        right={j < 0 ? null : newLines[j]!}
      />
    ));
  else if (props.layout === 'inline' && oldLines.length && newLines.length && segs.some((s) => s.op === '=')) {
    // keep: a line that ended in a deleted line break continues the same new line.
    const breaks = segs.flatMap((s) => Array<Seg['op']>(s.text.split('\n').length - 1).fill(s.op));
    let n = b.new;
    rows = toLines(segs, null).map((line, i) => <Row cls="mix" new={i === 0 || breaks[i - 1] !== '-' ? ++n : undefined} line={line} />);
  } else
    rows = [
      ...oldLines.map((line, i) => <Row cls="del" old={b.old + i + 1} line={line} />),
      ...newLines.map((line, i) => <Row cls="add" new={b.new + i + 1} line={line} />),
    ];
  return (
    <div class="hd-change" data-change>
      {props.onRevert && (
        <button class="btn small hd-revert" title="Put this part back to the older version, keeping everything else" onClick={props.onRevert}>
          Revert this change
        </button>
      )}
      {rows}
    </div>
  );
}

/** An unchanged stretch, folded except for the lines next to changes. */
function Same(props: { block: Extract<Block, { kind: 'same' }>; first: boolean; last: boolean; layout: DiffLayout }) {
  const { lines, old, new: start } = props.block;
  const [head, setHead] = useState(props.first ? 0 : CONTEXT);
  const [tail, setTail] = useState(props.last ? 0 : CONTEXT);
  const hidden = lines.length - head - tail;
  const row = (i: number) => {
    const line: Seg[] = lines[i] ? [{ op: '=', text: lines[i]! }] : [];
    return props.layout === 'split' ? (
      <SplitRow key={i} changed={false} old={old + i + 1} new={start + i + 1} left={line} right={line} />
    ) : (
      <Row key={i} cls="" old={props.layout === 'inline' ? undefined : old + i + 1} new={start + i + 1} line={line} />
    );
  };
  const range = (a: number, b: number) => Array.from({ length: Math.max(0, b - a) }, (_, k) => row(a + k));
  if (hidden <= 1) return <>{range(0, lines.length)}</>;
  return (
    <>
      {range(0, head)}
      <div class="hd-fold">
        <button
          onClick={() => {
            if (props.first) setTail(tail + Math.min(hidden, REVEAL));
            else setHead(head + Math.min(hidden, REVEAL));
          }}
        >
          <Icon name="chevron-down" size={12} /> {hidden} unchanged lines
        </button>
      </div>
      {range(lines.length - tail, lines.length)}
    </>
  );
}

function Preview({ url, path }: { url: string; path: string }) {
  if (isImage(path)) return <img src={url} alt={path} />;
  return <iframe src={url} title={path} />;
}

export function FileDiff(props: Props) {
  const { projectId, comparison, file } = props;
  const [data, setData] = useState<FileDiffData | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(true);
  const [seen, setSeen] = useState(false);
  const [limit, setLimit] = useState(MAX_LINES);
  const root = useRef<HTMLDivElement>(null);
  const from = comparison.from.tree;
  const to = comparison.to.tree;
  const visual = isImage(file.path) || isPdf(file.path);
  const moved = file.status === 'R' && file.added === 0 && file.removed === 0;

  // Files are loaded as they scroll into view, so a comparison of a whole thesis opens at once.
  useEffect(() => {
    const o = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && setSeen(true), { rootMargin: '600px' });
    o.observe(root.current!);
    return () => o.disconnect();
  }, []);

  useEffect(() => {
    if (!seen || visual) return;
    let gone = false;
    setData(null);
    setError('');
    loadDiff(projectId, from, to, file)
      .then((d) => !gone && setData(d))
      .catch((e) => !gone && setError(e.message));
    return () => {
      gone = true;
    };
  }, [seen, from, to, file.path]);

  const blocks = useMemo(() => (data?.kind === 'text' ? toBlocks(data.old, data.new, data.hunks) : []), [data]);

  const revert = async (hunk: Hunk) => {
    try {
      await post(`${base(projectId)}/revert`, { from, to, path: file.path, old: file.oldPath, hunk });
      toast('Change reverted', 'success');
      props.onChanged();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const restore = async () => {
    const path = file.oldPath ?? file.path;
    if (!confirm(`Restore “${path}” to the older of the two versions? The current state stays in the history.`)) return;
    try {
      const r = await post<{ changed: boolean }>(`${base(projectId)}/restore`, { rev: from, path });
      toast(r.changed ? `Restored ${path}` : 'The file already has this content', r.changed ? 'success' : 'info');
      props.onChanged();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  let shown = 0;
  const visible: Block[] = [];
  let rest = 0;
  for (const b of blocks) {
    const cost = b.kind === 'change' ? b.before.length + b.after.length : 2 * CONTEXT;
    if (shown && shown + cost > limit) {
      if (b.kind === 'change') rest++;
      shown = Infinity;
    } else {
      shown += cost;
      visible.push(b);
    }
  }
  const text = data?.kind === 'text' ? data : null;
  const canRevert = props.canWrite && text?.old !== null && text?.new !== null;

  let body;
  if (visual)
    body = (
      <div class="hd-visual">
        {file.status !== 'A' && (
          <figure>
            <figcaption>Before</figcaption>
            <Preview url={fileUrl(projectId, from, file.oldPath ?? file.path)} path={file.path} />
          </figure>
        )}
        {file.status !== 'D' && (
          <figure>
            <figcaption>After</figcaption>
            <Preview url={fileUrl(projectId, to, file.path)} path={file.path} />
          </figure>
        )}
      </div>
    );
  else if (error) body = <div class="pad muted">{error}</div>;
  else if (!data) body = <div class="pad center"><Spinner /></div>;
  else if (data.kind !== 'text')
    body = (
      <div class="pad muted" data-change>
        {data.kind === 'binary' ? 'Binary file' : 'This file is too large to compare here'}: {bytes(data.oldSize)} → {bytes(data.newSize)}.{' '}
        {data.oldSize !== null && <a href={fileUrl(projectId, from, file.oldPath ?? file.path)} download>Download before</a>}{' '}
        {data.newSize !== null && <a href={fileUrl(projectId, to, file.path)} download>Download after</a>}
      </div>
    );
  else if (moved) body = <div class="pad muted">Renamed without changes.</div>;
  else
    body = (
      <div class={`hd-body ${props.layout}`}>
        {visible.map((b, i) =>
          b.kind === 'same' ? (
            <Same key={`s${b.new}`} block={b} first={i === 0} last={i === blocks.length - 1} layout={props.layout} />
          ) : (
            <Change key={`c${b.index}`} block={b} layout={props.layout} onRevert={canRevert ? () => revert(text!.hunks[b.index]!) : undefined} />
          ),
        )}
        {rest > 0 && (
          <div class="hd-fold">
            <button onClick={() => setLimit(limit * 3)}>Show more ({rest} more changes)</button>
          </div>
        )}
        {!blocks.length && <div class="pad muted">Empty file.</div>}
      </div>
    );

  return (
    <div class="hd-file" ref={root} data-file={file.path}>
      <div class="hd-file-head">
        <button class="icon-btn" aria-expanded={open} title={open ? 'Collapse' : 'Expand'} onClick={() => setOpen(!open)}>
          <Icon name={open ? 'chevron-down' : 'chevron'} size={14} />
        </button>
        <span class="hd-path">{file.oldPath && <><s>{file.oldPath}</s> → </>}{file.path}</span>
        <span class={`hd-status ${file.status}`}>{STATUS[file.status]}</span>
        <Counts file={file} />
        <span class="spacer" />
        <button class="link" onClick={() => props.onHistory(file.path)}>History</button>
        {file.status !== 'D' && props.onOpen && <button class="link" onClick={() => props.onOpen!(file.path)}>Open</button>}
        {props.canWrite && file.status !== 'A' && (
          <button class="link" title="Bring back the older version of this file" onClick={restore}>Restore older</button>
        )}
      </div>
      {open && body}
    </div>
  );
}

export function Counts({ file }: { file: { added: number | null; removed: number | null } }) {
  if (file.added === null) return <span class="muted small">binary</span>;
  return (
    <span class="hd-counts">
      <span class="add">+{file.added}</span> <span class="del">−{file.removed}</span>
    </span>
  );
}
