/** What the PDF viewer remembers: the view of each project, and display choices shared by all. */
import type { Rotation, Spread, Zoom } from './layout';

export interface SavedView {
  zoom: Zoom;
  rot: Rotation;
  spread: Spread;
  page: number;
  fx: number;
  fy: number;
}

export type PdfTheme = 'light' | 'dark' | 'sepia' | 'auto';

const read = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
export const store = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage full or blocked: the view is just not remembered */
  }
};

const num = (v: unknown, or: number) => (typeof v === 'number' && Number.isFinite(v) ? v : or);
const oneOf = <T,>(v: unknown, all: readonly T[], or: T) => (all.includes(v as T) ? (v as T) : or);

export function readView(project: string): SavedView {
  let v: Partial<Record<keyof SavedView, unknown>> = {};
  try {
    v = JSON.parse(read(`ll-pdf-view-${project}`) ?? '{}') ?? {};
  } catch {
    /* not ours */
  }
  // A project not opened before starts with the zoom chosen last.
  const zoom = v.zoom ?? read('ll-pdf-zoom');
  const z = Number(zoom);
  return {
    zoom: zoom === 'page' ? 'page' : zoom !== null && z > 0 ? z : 'fit',
    rot: oneOf(v.rot, [0, 90, 180, 270] as const, 0),
    spread: oneOf(v.spread, ['single', 'two', 'cover'] as const, 'single'),
    page: Math.max(0, Math.floor(num(v.page, 0))),
    fx: num(v.fx, 0.5),
    fy: num(v.fy, 0),
  };
}

export function saveView(project: string, v: SavedView) {
  store(`ll-pdf-view-${project}`, JSON.stringify(v));
  store('ll-pdf-zoom', String(v.zoom));
}

export const readTheme = (): PdfTheme => oneOf(read('ll-pdf-theme'), ['light', 'dark', 'sepia', 'auto'] as const, 'light');
export const readSidebar = () => {
  const s = read('ll-pdf-sidebar');
  return { open: !!s?.startsWith('open'), tab: s?.endsWith('pages') ? ('pages' as const) : ('outline' as const) };
};

/** "Follow cursor": after each compile the PDF scrolls to the cursor's place. */
export const followsCursor = () => read('ll-pdf-follow') === 'on';
export const setFollowsCursor = (on: boolean) => store('ll-pdf-follow', on ? 'on' : 'off');
