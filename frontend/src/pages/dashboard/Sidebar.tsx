import { ComponentChildren } from 'preact';
import { Icon } from '../../ui';
import { DashProject, inView, Tag, View } from './model';

const VIEWS: [View & string, string, string][] = [
  ['all', 'All projects', 'folder'],
  ['mine', 'Your projects', 'home'],
  ['shared', 'Shared with you', 'users'],
  ['archived', 'Archived', 'box-archive'],
  ['trash', 'Trash', 'trash'],
];

export function viewTitle(view: View, tags: Map<number, Tag>): string {
  if (typeof view === 'object') return tags.get(view.tag)?.name ?? 'Tag';
  return VIEWS.find(([v]) => v === view)?.[1] ?? 'Without a tag';
}

const same = (a: View, b: View) => (typeof a === 'object' && typeof b === 'object' ? a.tag === b.tag : a === b);

export function Sidebar(props: {
  projects: DashProject[];
  tags: Tag[];
  view: View;
  onView: (v: View) => void;
  onNewTag: () => void;
  onEditTag: (t: Tag) => void;
}) {
  const entry = (view: View, label: string, mark: ComponentChildren) => {
    const n = props.projects.filter((p) => inView(p, view)).length;
    const active = same(props.view, view);
    return (
      <button class={active ? 'active' : ''} aria-current={active ? 'page' : undefined} onClick={() => props.onView(view)}>
        {mark}
        <span class="grow ellipsis">{label}</span>
        {n > 0 && <span class="count-muted" aria-hidden="true">{n}</span>}
      </button>
    );
  };
  return (
    <>
      <nav class="dash-filters" aria-label="Project filters">
        {VIEWS.map(([v, label, icon]) => entry(v, label, <Icon name={icon} />))}
      </nav>
      <nav class="dash-filters dash-tags" aria-label="Tags">
        <div class="dash-tags-head">
          Tags
          <button class="icon-btn" title="New tag" aria-label="New tag" onClick={props.onNewTag}><Icon name="plus-sign" /></button>
        </div>
        {props.tags.map((t) => (
          <div class="tag-row" key={t.id}>
            {entry({ tag: t.id }, t.name, <i class="tag-dot" style={{ background: t.color }} />)}
            <button class="icon-btn tag-edit" title={`Edit tag ${t.name}`} aria-label={`Edit tag ${t.name}`} onClick={() => props.onEditTag(t)}><Icon name="edit" size={14} /></button>
          </div>
        ))}
        {props.tags.length > 0 ? entry('untagged', 'Without a tag', <i class="tag-dot none" />) : <p class="muted small">Group projects by course, venue or status.</p>}
      </nav>
    </>
  );
}
