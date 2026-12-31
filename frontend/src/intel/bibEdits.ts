/** Edits behind the bibliography panel, computed from the index (so they can be computed again). */
import { BibEntry } from './bib';
import type { TextEdit } from './lint';
import type { ProjectIndex } from './project';
import type { FileChange } from './store';

export interface PlacedEntry {
  entry: BibEntry;
  path: string;
}

/** The current version of an entry seen earlier; null when it is gone. */
export function findEntry(index: ProjectIndex, old: PlacedEntry): BibEntry | null {
  const same = index.get(old.path)?.bib?.entries.filter((e) => e.key === old.entry.key) ?? [];
  return same.sort((a, b) => Math.abs(a.from - old.entry.from) - Math.abs(b.from - old.entry.from))[0] ?? null;
}

/** Appends entries to a `.bib` file with one blank line between them. */
export function appendEdit(text: string, entries: string[]): TextEdit {
  const kept = text.replace(/\s+$/, '');
  return { from: kept.length, to: text.length, insert: `${kept ? '\n\n' : ''}${entries.join('\n\n')}\n` };
}

export function removeEdit(text: string, e: BibEntry): TextEdit {
  const gap = /^\s*/.exec(text.slice(e.to))![0].length;
  return { from: e.from, to: e.to + gap, insert: '' };
}

/** Removes `drop` in favour of `keep`: citations change to its key, and the other entries go. */
export function mergeEdits(index: ProjectIndex, keep: PlacedEntry, drop: PlacedEntry[]): FileChange[] {
  const files = new Map<string, TextEdit[]>();
  const add = (path: string, e: TextEdit) => files.set(path, [...(files.get(path) ?? []), e]);
  const keepNow = findEntry(index, keep);
  if (!keepNow) return [];
  for (const d of drop) {
    // keep: a second entry with the same key in the same file must not resolve to the kept one.
    const now = index.get(d.path)?.bib?.entries.filter((e) => e.key === d.entry.key && !(d.path === keep.path && e.from === keepNow.from)) ?? [];
    const e = now.sort((a, b) => Math.abs(a.from - d.entry.from) - Math.abs(b.from - d.entry.from))[0];
    if (e) add(d.path, removeEdit(index.get(d.path)!.text, e));
  }
  const old = new Set(drop.map((d) => d.entry.key).filter((k) => k !== keep.entry.key));
  for (const path of old.size > 0 ? index.paths() : []) {
    const scan = index.get(path)!;
    const uses = [...scan.cites, ...index.wrapped(scan).filter((w) => w.kind === 'cite' && !w.prefix && !w.suffix), ...(scan.kind === 'typst' ? scan.refs : [])]
      .sort((a, b) => a.from - b.from);
    let present: { to: number } | null = null;
    for (const u of uses) {
      if (present && scan.text.slice(present.to, u.from).includes('}')) present = null;
      if (u.name !== keep.entry.key && !old.has(u.name)) continue;
      const list = uses.filter((x) => x !== u && x.name === keep.entry.key && !scan.text.slice(Math.min(x.to, u.to), Math.max(x.from, u.from)).includes('}'));
      if (old.has(u.name)) {
        if (scan.kind === 'latex' && (present || list.length > 0)) {
          const before = /,\s*$/.exec(scan.text.slice(0, u.from));
          const after = /^\s*,\s*/.exec(scan.text.slice(u.to));
          if (before) add(path, { from: u.from - before[0].length, to: u.to, insert: '' });
          else add(path, { from: u.from, to: u.to + (after?.[0].length ?? 0), insert: '' });
        } else add(path, { from: u.from, to: u.to, insert: keep.entry.key });
      }
      present = { to: u.to };
    }
  }
  return [...files].map(([path, edits]) => ({ path, edits: edits.sort((a, b) => a.from - b.from) }));
}

/** The citation command the project uses most, or the usual one for its packages. */
export function citeCommand(index: ProjectIndex, path: string): string {
  const count = new Map<string, number>();
  for (const c of index.cites(path)) if (c.cmd !== 'nocite' && !index.aliases().has(c.cmd)) count.set(c.cmd, (count.get(c.cmd) ?? 0) + 1);
  const best = [...count].sort((a, b) => b[1] - a[1])[0];
  if (best) return best[0];
  const packages = index.packages(path);
  return packages.has('natbib') ? 'citep' : packages.has('biblatex') ? 'parencite' : 'cite';
}

/** What to insert at `pos` to cite `key`, joining a citation the cursor is in. */
export function citationInsert(index: ProjectIndex, path: string, text: string, pos: number, key: string): string {
  const before = text.slice(Math.max(0, pos - 600), pos);
  if (path.endsWith('.typ')) return `${/[\p{L}\p{N}]$/u.test(before) ? ' ' : ''}@${key}`;
  if (/\.(md|markdown)$/i.test(path)) return `<d-cite key="${key}"></d-cite>`;
  const inside = /\\[a-zA-Z]*cite[a-zA-Z]*\*?(?:\[[^\][]*\])*\{([^{}]*)$/i.exec(before);
  if (inside) {
    const after = /^[^{}]*/.exec(text.slice(pos))![0];
    const lead = inside[1]!.trim() && !/,\s*$/.test(inside[1]!) ? ', ' : '';
    return `${lead}${key}${after.trim() && !after.trimStart().startsWith(',') ? ', ' : ''}`;
  }
  return `${/[\p{L}\p{N}.)]$/u.test(before) ? '~' : ''}\\${citeCommand(index, path)}{${key}}`;
}
