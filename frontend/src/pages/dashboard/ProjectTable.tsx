import { useEffect, useRef, useState } from 'preact/hooks';
import { timeAgo } from '../../api';
import { Icon } from '../../ui';
import { DashProject, kindOf, plural, Sort, SortKey, Tag, View } from './model';
import { TagChip } from './Tags';

export interface RowActions {
  copy: (p: DashProject) => void;
  pin: (p: DashProject) => void;
  archive: (ps: DashProject[], on: boolean) => void;
  trash: (ps: DashProject[], on: boolean) => void;
  /** Deletes owned projects for good and leaves shared ones, after asking. */
  destroy: (ps: DashProject[]) => void;
  tag: (ps: DashProject[]) => void;
  rename: (p: DashProject) => void;
  template: (p: DashProject) => void;
}

function MoreMenu({ p, actions, label }: { p: DashProject; actions: RowActions; label: string }) {
  const [at, setAt] = useState<{ right: number; top?: number; bottom?: number } | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const close = () => setAt(null);
  useEffect(() => {
    if (!at) return;
    menu.current?.querySelector('button')?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      close();
      button.current?.focus();
    };
    const outside = (e: MouseEvent) => !menu.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node) && close();
    window.addEventListener('keydown', key);
    window.addEventListener('mousedown', outside);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('mousedown', outside);
      window.removeEventListener('scroll', close, true);
    };
  }, [at]);
  /* The table clips its overflow, so the menu is positioned on the window, above the button near the bottom edge. */
  const toggle = () => {
    if (at) return close();
    const r = button.current!.getBoundingClientRect();
    const right = window.innerWidth - r.right;
    setAt(r.bottom > window.innerHeight - 260 ? { right, bottom: window.innerHeight - r.top + 4 } : { right, top: r.bottom + 4 });
  };
  const item = (icon: string, text: string, run: () => void, danger = false) => (
    <button role="menuitem" class={danger ? 'danger' : ''} onClick={() => { close(); run(); }}><Icon name={icon} /> {text}</button>
  );
  return (
    <>
      <button ref={button} class="icon-btn" title="More actions" aria-label={label} aria-haspopup="menu" aria-expanded={!!at} onClick={toggle}><Icon name="dots" /></button>
      {at && (
        <div ref={menu} class="menu row-menu" role="menu" style={{ right: `${at.right}px`, top: at.top === undefined ? 'auto' : `${at.top}px`, bottom: at.bottom === undefined ? 'auto' : `${at.bottom}px` }}>
          {item('tag', 'Tags…', () => actions.tag([p]))}
          {p.role === 'owner' && item('edit', 'Rename…', () => actions.rename(p))}
          {item('copy', 'Copy', () => actions.copy(p))}
          {item('layout', 'Save as template…', () => actions.template(p))}
          {p.archived ? item('restore', 'Move out of the archive', () => actions.archive([p], false)) : item('box-archive', 'Archive', () => actions.archive([p], true))}
          {p.role !== 'owner' && item('logout', 'Leave project…', () => actions.destroy([p]), true)}
        </div>
      )}
    </>
  );
}

export function ProjectTable(props: {
  projects: DashProject[];
  view: View;
  tags: Map<number, Tag>;
  sort: Sort;
  onSort: (s: Sort) => void;
  selected: Set<string>;
  onSelect: (ids: Set<string>) => void;
  onTag: (id: number) => void;
  actions: RowActions;
}) {
  const { projects, selected, actions, sort } = props;
  const last = useRef<string | null>(null);
  const trash = props.view === 'trash';
  const some = projects.some((p) => selected.has(p.id));
  const all = projects.length > 0 && projects.every((p) => selected.has(p.id));

  /** Shift extends the selection from the last clicked row, as in file managers. */
  const toggle = (p: DashProject, shift: boolean) => {
    const next = new Set(selected);
    const on = !next.has(p.id);
    const from = shift && last.current ? projects.findIndex((q) => q.id === last.current) : -1;
    const to = projects.indexOf(p);
    const range = from < 0 ? [p] : projects.slice(Math.min(from, to), Math.max(from, to) + 1);
    for (const q of range) on ? next.add(q.id) : next.delete(q.id);
    last.current = p.id;
    props.onSelect(next);
  };

  const head = (key: SortKey, label: string) => {
    const active = sort.key === key;
    return (
      <th class={`col-${key}`} aria-sort={active ? (sort.desc ? 'descending' : 'ascending') : 'none'}>
        <button class={`sort ${active ? 'active' : ''} ${sort.desc ? 'desc' : ''}`} onClick={() => props.onSort({ key, desc: active ? !sort.desc : key === 'updatedAt' })}>
          {label} <Icon name="chevron-down" size={12} />
        </button>
      </th>
    );
  };

  return (
    <table class="project-table">
      <thead>
        <tr>
          <th class="col-check">
            <input
              type="checkbox"
              aria-label="Select all projects"
              checked={all}
              ref={(el) => { if (el) el.indeterminate = some && !all; }}
              onChange={() => props.onSelect(all ? new Set() : new Set(projects.map((p) => p.id)))}
            />
          </th>
          {head('name', 'Title')}
          {head('owner', 'Owner')}
          {head('updatedAt', 'Last modified')}
          <th class="right">Actions</th>
        </tr>
      </thead>
      <tbody>
        {projects.map((p) => {
          const [badge, kind] = kindOf(p.compiler);
          return (
            <tr key={p.id} class={selected.has(p.id) ? 'selected' : ''}>
              <td class="col-check">
                <input type="checkbox" aria-label={`Select ${p.name}`} checked={selected.has(p.id)} onClick={(e) => toggle(p, e.shiftKey)} />
              </td>
              <td class="col-name">
                <button class={`icon-btn pin ${p.pinned ? 'on' : ''}`} aria-pressed={p.pinned} title={p.pinned ? 'Unpin' : 'Pin to the top'} aria-label={`Pin ${p.name}`} onClick={() => actions.pin(p)}>
                  <Icon name="star" size={15} />
                </button>
                <a class="project-link" href={`#/project/${p.id}`}>{p.name}</a>
                <span class={`badge ${badge}`}>{kind}</span>
                {p.archived && props.view !== 'archived' && <span class="badge">archived</span>}
                {p.tags.map((id) => {
                  const t = props.tags.get(id);
                  return t && <TagChip key={id} tag={t} onClick={() => props.onTag(id)} />;
                })}
              </td>
              <td class="muted col-owner">
                {p.role === 'owner' ? 'You' : p.owner.name}
                {p.collaborators > 0 && (
                  <span class="people" title={`Shared with ${plural(p.collaborators, 'person').replace('persons', 'people')}`}><Icon name="users" size={13} /> {p.collaborators + 1}</span>
                )}
                {p.role === 'viewer' && <span class="badge">can view</span>}
              </td>
              <td class="muted col-updatedAt" title={new Date(p.updatedAt * 1000).toLocaleString()}>{timeAgo(p.updatedAt)}</td>
              <td class="right actions">
                {trash ? (
                  <>
                    <button class="btn small" onClick={() => actions.trash([p], false)}><Icon name="restore" size={14} /> Restore</button>{' '}
                    <button class="btn small danger" onClick={() => actions.destroy([p])}>{p.role === 'owner' ? 'Delete forever' : 'Leave'}</button>
                  </>
                ) : (
                  <>
                    <a class="icon-btn" title="Download source (.zip, Overleaf-compatible)" href={`/api/projects/${p.id}/download`}><Icon name="download" /></a>
                    <button class="icon-btn danger" title="Move to trash" onClick={() => actions.trash([p], true)}><Icon name="trash" /></button>
                    <MoreMenu p={p} actions={actions} label={`More actions for ${p.name}`} />
                  </>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
