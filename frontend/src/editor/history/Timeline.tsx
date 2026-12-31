import { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { del, get, post } from '../../api';
import { Avatar, Icon, Spinner, toast } from '../../ui';
import { base, clock, dayName, Label, personColor, query, Session, sessions, Version, VersionPage } from './model';

export interface Pick {
  from: string;
  to: string;
  fromName: string;
  toName: string;
  /** Set when one version (or session) is shown rather than a free comparison. */
  version?: Version;
  /** With a file filter: only this file. */
  path?: string;
}

interface Props {
  projectId: string;
  canWrite: boolean;
  path: string | null;
  onPath: (path: string | null) => void;
  pick: Pick | null;
  onPick: (p: Pick) => void;
  /** Changes when the list must be reloaded. */
  nonce: number;
  /** Selects this version once loaded instead of the newest. */
  initialSha?: string;
  onChanged: () => void;
  close: ComponentChildren;
}

const name = (v: Version) => v.labels[0]?.name ?? `${dayName(v.time)}, ${clock(v.time)}`;

export function versionPick(newest: Version, oldest = newest): Pick {
  return {
    from: `parent:${oldest.sha}`,
    to: newest.sha,
    fromName: 'the version before',
    toName: name(newest),
    version: newest,
    path: newest.path,
  };
}

function People({ v }: { v: Version }) {
  const all = [{ name: v.author, email: v.email }, ...v.coAuthors];
  return (
    <>
      <span class="hp-people">
        {all.slice(0, 4).map((p) => <Avatar key={p.email} name={p.name} color={personColor(p.email)} title={`${p.name} <${p.email}>`} />)}
      </span>
      <span class="hp-names">{all.map((p) => p.name).join(', ')}</span>
    </>
  );
}

export function Timeline(props: Props) {
  const [data, setData] = useState<VersionPage | null>(null);
  const [list, setList] = useState<Version[]>([]);
  const [author, setAuthor] = useState('');
  const [labelled, setLabelled] = useState(false);
  const [q, setQ] = useState('');
  const [text, setText] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const initial = useRef(props.initialSha);
  const latest = useRef(0);
  const picked = useRef(props.pick);
  picked.current = props.pick;

  const load = async (more = false) => {
    const ticket = ++latest.current;
    setBusy(true);
    try {
      const r = await get<VersionPage>(
        `${base(props.projectId)}?${query({ author, labelled, q, path: props.path, ...(more ? { head: data?.head, skip: list.length } : {}) })}`,
      );
      if (ticket !== latest.current) return;
      const all = more ? [...list, ...r.versions] : r.versions;
      setData(more ? { ...r, authors: data!.authors, pending: data!.pending } : r);
      setList(all);
      if (!more && !picked.current) {
        const want = initial.current;
        const v = want ? all.find((x) => x.sha === want) : undefined;
        if (v) props.onPick(versionPick(v));
        else if (want) props.onPick({ from: `parent:${want}`, to: want, fromName: 'the version before', toName: want.slice(0, 8) });
        else if (r.pending && !props.path) props.onPick(currentPick(r.head));
        else if (all[0]) {
          const newest = sessions(all)[0]!.versions;
          props.onPick(versionPick(newest[0]!, newest[newest.length - 1]));
        }
        initial.current = undefined;
      }
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      if (ticket === latest.current) setBusy(false);
    }
  };
  useEffect(() => {
    load();
  }, [props.projectId, props.nonce, props.path, author, labelled, q]);
  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 300);
    return () => clearTimeout(t);
  }, [text]);

  const currentPick = (head: string): Pick => ({ from: head, to: 'current', fromName: 'the last version', toName: 'the current state' });

  const save = async (e: Event) => {
    e.preventDefault();
    try {
      if (label.trim()) {
        const r = await post<{ created: boolean }>(`${base(props.projectId)}/labels`, { rev: 'current', name: label });
        toast(r.created ? 'Version saved' : 'Nothing changed since the last version, so it got the label', 'success');
      } else {
        const r = await post<{ created: boolean }>(`/api/projects/${props.projectId}/history`, {});
        toast(r.created ? 'Version saved' : 'No changes since the last version', r.created ? 'success' : 'info');
      }
      setLabel('');
      props.onChanged();
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };

  const removeLabel = async (e: Event, { id, name }: Label) => {
    e.stopPropagation();
    if (!confirm(`Remove the label “${name}”? The version itself stays.`)) return;
    try {
      await del(`${base(props.projectId)}/labels/${id}`);
      props.onChanged();
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };

  /** Compares the clicked version with the selected one, older first. */
  const compareWith = (e: Event, v: Version) => {
    e.stopPropagation();
    const sel = props.pick;
    const other = sel?.version;
    if (sel?.to === 'current' || !other) {
      props.onPick({ from: v.sha, to: 'current', fromName: name(v), toName: 'the current state' });
      return;
    }
    const vIsOlder = list.findIndex((x) => x.sha === v.sha) > list.findIndex((x) => x.sha === other.sha);
    const [a, b] = vIsOlder ? [v, other] : [other, v];
    props.onPick({ from: a.sha, to: b.sha, fromName: name(a), toName: name(b), path: b.path });
  };

  const entry = (v: Version, opts: { newest?: Version; oldest?: Version; count?: number; nested?: boolean }) => {
    const sel = props.pick;
    const active = sel?.to === v.sha && (!!sel.version || !opts.nested);
    const end = sel && !sel.version && sel.from === v.sha;
    const choose = () => props.onPick(versionPick(opts.newest ?? v, opts.oldest ?? v));
    return (
      <div
        class={`hp-version ${active ? 'selected' : ''} ${end ? 'base' : ''} ${opts.nested ? 'nested' : ''}`}
        role="button"
        tabIndex={0}
        aria-current={active || undefined}
        onClick={choose}
        onKeyDown={(e) => e.key === 'Enter' && e.target === e.currentTarget && choose()}
      >
        <div class="hp-title">
          <span class="hp-msg" title={v.message}>{opts.count ? `${opts.count} automatic saves` : v.message}</span>
          <button class="icon-btn hp-compare" title="Compare with the selected version" aria-label="Compare with the selected version" onClick={(e) => compareWith(e, v)}>
            <Icon name="layout" size={14} />
          </button>
          <time dateTime={new Date(v.time * 1000).toISOString()}>{clock(v.time)}</time>
        </div>
        {v.labels.length > 0 && (
          <div class="hp-labels">
            {v.labels.map((l) => (
              <span class="hp-label" key={l.id} title={l.by ? `Label by ${l.by}` : 'Label'}>
                <Icon name="tag" size={11} /> {l.name}
                {props.canWrite && <button title="Remove label" aria-label={`Remove label ${l.name}`} onClick={(e) => removeLabel(e, l)}>×</button>}
              </span>
            ))}
          </div>
        )}
        <div class="hp-meta">
          <People v={v} />
          {!opts.count && (v.files > 0 || v.added + v.removed > 0) && (
            <span class="hp-stat">
              {!props.path && `${v.files} file${v.files > 1 ? 's' : ''} `}
              <span class="add">+{v.added}</span> <span class="del">−{v.removed}</span>
            </span>
          )}
        </div>
      </div>
    );
  };

  const session = (s: Session) => {
    const [newest] = s.versions;
    const oldest = s.versions[s.versions.length - 1]!;
    if (s.versions.length === 1) return entry(newest!, {});
    const key = newest!.sha;
    const open = expanded.has(key);
    const toggle = () => {
      const n = new Set(expanded);
      open ? n.delete(key) : n.add(key);
      setExpanded(n);
    };
    return (
      <>
        {entry(newest!, { oldest, count: s.versions.length })}
        <button class="hp-expand" aria-expanded={open} onClick={toggle}>
          <Icon name={open ? 'chevron-down' : 'chevron'} size={11} /> {open ? 'Hide' : 'Show'} single saves since {clock(oldest.time)}
        </button>
        {open && s.versions.map((v) => entry(v, { nested: true }))}
      </>
    );
  };

  const days: { day: string; items: Session[] }[] = [];
  for (const s of sessions(list)) {
    const day = dayName(s.versions[0]!.time);
    if (days[days.length - 1]?.day !== day) days.push({ day, items: [] });
    days[days.length - 1]!.items.push(s);
  }
  const filtered = !!(author || labelled || q || props.path);

  return (
    <div class="hp-side">
      <div class="hp-side-head">
        <strong>History</strong>
        <span class="spacer" />
        <button class="icon-btn" title="Refresh" onClick={props.onChanged}><Icon name="refresh" size={14} /></button>
        {props.close}
      </div>
      {props.canWrite && (
        <form class="hp-save" onSubmit={save}>
          <input placeholder="Label the current state…" aria-label="Label for the current state" maxLength={120} value={label} onInput={(e) => setLabel(e.currentTarget.value)} />
          <button class="btn small primary" title="Save the current state as a version">Save</button>
        </form>
      )}
      <div class="hp-filters">
        <input type="search" placeholder="Search versions" aria-label="Search versions" value={text} onInput={(e) => setText(e.currentTarget.value)} />
        <select aria-label="Author" value={author} onChange={(e) => setAuthor(e.currentTarget.value)}>
          <option value="">Everyone</option>
          {data?.authors.map((a) => <option key={a.email} value={a.email}>{a.name} ({a.count})</option>)}
        </select>
        <button class={`btn small ${labelled ? 'active' : ''}`} aria-pressed={labelled} title="Only labelled versions" onClick={() => setLabelled(!labelled)}><Icon name="tag" size={13} /> Labels</button>
      </div>
      {props.path && (
        <div class="hp-chip">
          <Icon name="file" size={13} /> <span title={props.path}>{props.path}</span>
          <button aria-label="Show the whole project" title="Show the whole project" onClick={() => props.onPath(null)}>×</button>
        </div>
      )}
      <div class="hp-list">
        {!data ? (
          <div class="pad center"><Spinner /></div>
        ) : (
          <>
            {data.pending && !filtered && (
              <div
                class={`hp-version ${props.pick?.to === 'current' ? 'selected' : ''}`}
                role="button"
                tabIndex={0}
                onClick={() => props.onPick(currentPick(data.head))}
                onKeyDown={(e) => e.key === 'Enter' && props.onPick(currentPick(data.head))}
              >
                <div class="hp-title"><span class="hp-msg">Current state</span></div>
                <div class="hp-meta">Edits that are not in a version yet</div>
              </div>
            )}
            {days.map((d) => (
              <section key={d.day}>
                <h4>{d.day}</h4>
                {d.items.map((s) => <div key={s.versions[0]!.sha}>{session(s)}</div>)}
              </section>
            ))}
            {!list.length && <div class="pad muted">{filtered ? 'No version matches these filters.' : 'No versions yet.'}</div>}
            {list.length < data.total && (
              <button class="btn small hp-more" disabled={busy} onClick={() => load(true)}>{busy ? <Spinner /> : `Show older versions (${data.total - list.length})`}</button>
            )}
            {data.cut && list.length >= data.total && <div class="pad muted small">Older versions are only available through git.</div>}
          </>
        )}
      </div>
    </div>
  );
}
