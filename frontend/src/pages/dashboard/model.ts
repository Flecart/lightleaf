/** Data and pure list logic of the dashboard. The server side is src/organize.rs. */
import { post, Project } from '../../api';

export interface DashProject extends Project {
  pinned: boolean;
  archived: boolean;
  trashed: boolean;
  /** Ids of the user's own tags. */
  tags: number[];
  /** Members besides the owner. */
  collaborators: number;
}

export interface Tag {
  id: number;
  name: string;
  color: string;
}

export interface OrganizeChange {
  pinned?: boolean;
  archived?: boolean;
  trashed?: boolean;
  addTags?: number[];
  removeTags?: number[];
}

/** Projects the server changes, or puts in one archive, per request. */
const BATCH = 200;

/** Applies one change to projects in the user's own view; other members see no difference. */
export async function organize(ids: string[], change: OrganizeChange) {
  for (let i = 0; i < ids.length; i += BATCH) {
    await post('/api/projects/organize', { ids: ids.slice(i, i + BATCH), ...change });
  }
}

export type View = 'all' | 'mine' | 'shared' | 'archived' | 'trash' | 'untagged' | { tag: number };
export type SortKey = 'name' | 'owner' | 'updatedAt';
export interface Sort {
  key: SortKey;
  desc: boolean;
}

export function inView(p: DashProject, view: View): boolean {
  if (view === 'trash') return p.trashed;
  if (view === 'archived') return p.archived;
  if (p.trashed) return false;
  // A tag shows archived projects too: it is how people look for older work.
  if (typeof view === 'object') return p.tags.includes(view.tag);
  if (p.archived) return false;
  if (view === 'mine') return p.role === 'owner';
  if (view === 'shared') return p.role !== 'owner';
  if (view === 'untagged') return p.tags.length === 0;
  return true;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Every word of the query must occur in the name, the owner or a tag. */
function matches(p: DashProject, words: string[], tags: Map<number, Tag>): boolean {
  const hay = [p.name, p.owner.name, p.owner.email, ...p.tags.map((t) => tags.get(t)?.name ?? '')].join('\n').toLowerCase();
  return words.every((w) => hay.includes(w));
}

export function visible(projects: DashProject[], view: View, query: string, sort: Sort, tags: Map<number, Tag>): DashProject[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const by: Record<SortKey, (a: DashProject, b: DashProject) => number> = {
    name: (a, b) => collator.compare(a.name, b.name),
    owner: (a, b) => Number(b.role === 'owner') - Number(a.role === 'owner') || collator.compare(a.owner.name, b.owner.name),
    updatedAt: (a, b) => a.updatedAt - b.updatedAt,
  };
  return projects
    .filter((p) => inView(p, view) && matches(p, words, tags))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || (sort.desc ? -1 : 1) * by[sort.key](a, b) || collator.compare(a.name, b.name));
}

const SORT_KEY = 'll-projects-sort';
export function loadSort(): Sort {
  try {
    const s = JSON.parse(localStorage.getItem(SORT_KEY) ?? '') as Sort;
    if (['name', 'owner', 'updatedAt'].includes(s.key)) return { key: s.key, desc: !!s.desc };
  } catch {
    // Nothing stored yet, or not ours.
  }
  return { key: 'updatedAt', desc: true };
}
export function saveSort(s: Sort) {
  localStorage.setItem(SORT_KEY, JSON.stringify(s));
}

export const TAG_COLORS = ['#c0392b', '#c76a00', '#a08000', '#138a36', '#1f8a98', '#2c62c7', '#7a5af5', '#b8398b', '#69707a'];

/** Badge class and label per compiler; anything else is LaTeX. */
export const KIND: Record<string, [string, string]> = { typst: ['typst', 'Typst'], markdown: ['md', 'Markdown'] };
export const kindOf = (compiler: string): [string, string] => KIND[compiler] ?? ['tex', 'LaTeX'];

export const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
