// Types of the version history API (src/history/) and small helpers shared by its views.
import { get } from '../../api';

export interface Label {
  id: number;
  name: string;
  by: string | null;
  time: number;
}

export interface Version {
  sha: string;
  author: string;
  email: string;
  time: number;
  message: string;
  coAuthors: { name: string; email: string }[];
  merge: boolean;
  files: number;
  added: number;
  removed: number;
  /** In a file's history: its name at this version. */
  path?: string;
  labels: Label[];
}

export interface VersionPage {
  versions: Version[];
  total: number;
  cut: boolean;
  head: string;
  authors: { name: string; email: string; count: number }[];
  /** The live state differs from the newest version (first page only). */
  pending: boolean | null;
}

export interface Rev {
  tree: string;
  sha: string | null;
  current: boolean;
}

export interface ChangedFile {
  status: 'A' | 'M' | 'D' | 'R' | 'C';
  path: string;
  oldPath?: string;
  added: number | null;
  removed: number | null;
}

export interface Comparison {
  from: Rev;
  to: Rev;
  files: ChangedFile[];
  cut: boolean;
  message: string;
}

/** `[start, count]` in 0-based lines on each side. */
export interface Hunk {
  old: [number, number];
  new: [number, number];
}

export interface TextDiff {
  kind: 'text';
  old: string | null;
  new: string | null;
  hunks: Hunk[];
}
export type FileDiffData = TextDiff | { kind: 'binary' | 'large'; oldSize: number | null; newSize: number | null };

/** What the history panel shows when it opens. */
export interface HistoryTarget {
  /** Compare these two revisions (`current`, a hash, or `parent:<hash>`). */
  from?: string;
  to?: string;
  fromLabel?: string;
  /** Show one version. */
  sha?: string;
  /** Only the history of this file. */
  path?: string;
}

export const AUTOSAVE = 'Update from web editor';

export const base = (projectId: string) => `/api/projects/${projectId}/versions`;

export function query(params: Record<string, string | number | boolean | undefined | null>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '' && v !== false) q.set(k, String(v));
  return q.toString();
}

export const fileUrl = (projectId: string, rev: string, path: string) => `${base(projectId)}/file?${query({ rev, path })}`;

export const loadDiff = (projectId: string, from: string, to: string, f: ChangedFile) =>
  get<FileDiffData>(`${base(projectId)}/diff?${query({ from, to, path: f.path, old: f.oldPath })}`);

export const isImage = (p: string) => /\.(png|jpe?g|gif|svg|webp|avif|bmp)$/i.test(p);
export const isPdf = (p: string) => /\.pdf$/i.test(p);

export function bytes(n: number | null): string {
  if (n === null) return '–';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export const clock = (secs: number) => new Date(secs * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function dayName(secs: number, now = new Date()): string {
  const d = new Date(secs * 1000);
  const midnight = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(d)) / 86400000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  const year = d.getFullYear() === now.getFullYear() ? undefined : 'numeric';
  return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'long', year });
}

export const when = (secs: number) => `${dayName(secs)}, ${clock(secs)}`;

const PALETTE = ['#4363d8', '#b3541e', '#2e8b57', '#911eb4', '#46808f', '#c2185b', '#6d7a1f', '#9a6324', '#3f51b5', '#7b5ea7'];

/** A stable colour per person, for avatars and blame bars. */
export function personColor(email: string): string {
  let h = 0;
  for (const c of email.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length]!;
}

/** Consecutive automatic saves by one person, at most half an hour apart, shown as one session. */
export interface Session {
  versions: Version[];
}

export function sessions(list: Version[]): Session[] {
  const out: Session[] = [];
  const auto = (v: Version) => v.message === AUTOSAVE && !v.labels.length && !v.merge;
  for (const v of list) {
    const last = out[out.length - 1];
    const prev = last?.versions[last.versions.length - 1];
    if (
      prev && auto(prev) && auto(v) && prev.email === v.email &&
      prev.time - v.time < 1800 && dayName(prev.time) === dayName(v.time)
    )
      last!.versions.push(v);
    else out.push({ versions: [v] });
  }
  return out;
}
