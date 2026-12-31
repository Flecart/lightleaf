/** What a position names, where that is defined and used, and the edits that rename it. */
import { BibEntry } from './bib';
import { ProjectIndex, Wrapped } from './project';
import { FileScan, Include, Span } from './types';
import { TextEdit } from './lint';

export type TargetKind = 'label' | 'cite' | 'command' | 'env' | 'file';

export interface Target extends Span {
  kind: TargetKind;
  name: string;
  path: string;
  /** The position is where the name is defined. */
  definition: boolean;
  include?: Include;
}

export interface Location extends Span {
  path: string;
  definition: boolean;
}

const COMMAND = /\\([a-zA-Z@]+)/g;
const NAME_ARG = /\\(?:begin|end)\s*\{([^{}\n]*)\}/g;

const within = (pos: number) => (x: Span) => pos >= x.from && pos <= x.to;

export function targetAt(index: ProjectIndex, path: string, pos: number): Target | null {
  const scan = index.get(path);
  if (!scan) return null;
  const hit = within(pos);
  const make = (kind: TargetKind, name: string, at: Span, definition = false): Target => ({ kind, name, path, from: at.from, to: at.to, definition });

  if (scan.bib) {
    const e = scan.bib.entries.find((x) => pos >= x.keyFrom && pos <= x.keyTo);
    if (e) return make('cite', e.key, { from: e.keyFrom, to: e.keyTo }, true);
    if (scan.kind === 'bib') return null;
  }
  const label = scan.labels.find(hit);
  if (label) return make('label', label.name, label, true);
  const ref = scan.refs.find(hit);
  if (ref) {
    const isKey = scan.kind === 'typst' && !index.labels(path).some((l) => l.name === ref.name) && index.entries(path).some((e) => e.entry.key === ref.name);
    return make(isKey ? 'cite' : 'label', ref.name, ref);
  }
  const cite = scan.cites.find(hit);
  if (cite) return make('cite', cite.name, cite);
  const item = scan.bibItems.find(hit);
  if (item) return make('cite', item.name, item, true);
  const wrapped = index.wrapped(scan).find(hit);
  if (wrapped && wrapped.kind !== 'tex' && wrapped.kind !== 'graphics') return make(wrapped.kind === 'cite' ? 'cite' : 'label', wrapped.name, wrapped, wrapped.kind === 'label');
  const inc = index.includes(scan).find(hit);
  if (inc) return { ...make('file', inc.target, inc), include: inc };

  const def = scan.commands.find(hit) ?? scan.envs.find(hit);
  if (def) return make(scan.commands.includes(def as never) ? 'command' : 'env', def.name, def, true);
  if (scan.kind === 'typst') {
    for (const m of lineMatches(scan, pos, /#?([\p{L}_][\p{L}\p{N}_-]*)/gu)) {
      if (index.commands(path).some((c) => c.name === m.name)) return make('command', m.name, m);
    }
    return null;
  }
  for (const m of lineMatches(scan, pos, NAME_ARG)) if (index.envs(path).some((e) => e.name === m.name)) return make('env', m.name, m);
  for (const m of lineMatches(scan, pos, COMMAND, 1)) if (index.commands(path).some((c) => c.name === m.name)) return make('command', m.name, m);
  return null;
}

/** Matches on the line of `pos` that touch it; the span is that of group 1. */
function lineMatches(scan: FileScan, pos: number, re: RegExp, lead = 0): (Span & { name: string })[] {
  const from = scan.masked.lastIndexOf('\n', pos - 1) + 1;
  const nl = scan.masked.indexOf('\n', pos);
  const line = scan.masked.slice(from, nl < 0 ? undefined : nl);
  const out: (Span & { name: string })[] = [];
  for (const m of line.matchAll(re)) {
    const at = from + m.index + m[0].indexOf(m[1]!);
    if (pos >= at - lead && pos <= at + m[1]!.length) out.push({ name: m[1]!, from: at, to: at + m[1]!.length });
  }
  return out;
}

/** Definitions first, then uses in document order. */
export function locations(index: ProjectIndex, t: Target): Location[] {
  const defs: Location[] = [];
  const uses: Location[] = [];
  const add = (list: Location[], path: string, x: Span) => list.push({ path, from: x.from, to: x.to, definition: list === defs });
  if (t.kind === 'file') {
    const file = t.include && resolveTarget(index, t);
    if (file) defs.push({ path: file, from: 0, to: 0, definition: true });
    return defs;
  }
  for (const path of index.scope(t.path)) {
    const s = index.get(path)!;
    const own = (kind: Wrapped['kind']) => index.wrapped(s).filter((w) => w.kind === kind && w.name === t.name);
    if (t.kind === 'label') {
      for (const l of [...s.labels.filter((x) => x.name === t.name), ...own('label')]) add(defs, path, l);
      for (const r of [...s.refs.filter((x) => x.name === t.name), ...own('ref')]) add(uses, path, r);
    } else if (t.kind === 'cite') {
      for (const e of s.bib?.entries ?? []) {
        if (e.key === t.name) add(defs, path, { from: e.keyFrom, to: e.keyTo });
        for (const x of keyFields(s, e)) if (x.name === t.name) add(uses, path, x);
      }
      for (const b of s.bibItems) if (b.name === t.name) add(defs, path, b);
      for (const c of [...s.cites, ...(s.kind === 'typst' ? s.refs : [])]) if (c.name === t.name) add(uses, path, c);
      for (const w of own('cite')) add(uses, path, w);
    } else if (t.kind === 'env') {
      for (const e of s.envs) if (e.name === t.name) add(defs, path, e);
      for (const m of s.masked.matchAll(NAME_ARG)) {
        const at = m.index + m[0].lastIndexOf(m[1]!);
        if (m[1] === t.name) add(uses, path, { from: at, to: at + t.name.length });
      }
    } else {
      const own = new Set(s.commands.filter((c) => c.name === t.name).map((c) => c.from));
      for (const c of s.commands) if (c.name === t.name) add(defs, path, c);
      const re = s.kind === 'typst' ? new RegExp(`(?<![\\p{L}\\p{N}_-])${escape(t.name)}(?![\\p{L}\\p{N}_-])`, 'gu') : new RegExp(`\\\\${escape(t.name)}(?![a-zA-Z@])`, 'g');
      const lead = s.kind === 'typst' ? 0 : 1;
      for (const m of s.kind === 'bib' ? [] : s.masked.matchAll(re)) {
        const from = m.index + lead;
        if (!own.has(from)) add(uses, path, { from, to: from + t.name.length });
      }
    }
  }
  return [...defs, ...uses];
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Keys in the `crossref`-like fields of an entry. */
function keyFields(scan: FileScan, e: BibEntry): (Span & { name: string })[] {
  const out: (Span & { name: string })[] = [];
  for (const f of e.fields) {
    if (!/^(crossref|xref|xdata|related|entryset)$/.test(f.name)) continue;
    const at = scan.text.indexOf(f.raw, f.from);
    for (const m of f.raw.matchAll(/[^\s{}",]+/g)) out.push({ name: m[0], from: at + m.index, to: at + m.index + m[0].length });
  }
  return out;
}

/** The project file an include points at, looked up in the documents that contain it. */
export function resolveTarget(index: ProjectIndex, t: Target): string | null {
  if (!t.include) return null;
  for (const root of [...index.docsOf(t.path).map((d) => d.root), t.path]) {
    const file = index.resolve(t.include, t.path, root);
    if (file) return file;
  }
  return null;
}

/** Where F12 goes: the definition, preferring one in the same file. */
export function definitionOf(index: ProjectIndex, t: Target): Location | null {
  const defs = locations(index, t).filter((l) => l.definition);
  return defs.find((d) => d.path === t.path) ?? defs[0] ?? null;
}

export function renamable(index: ProjectIndex, t: Target): boolean {
  return t.kind !== 'file' && index.get(t.path)?.kind !== undefined && (t.kind === 'label' || t.kind === 'cite' || locations(index, t).some((l) => l.definition));
}

export interface RenamePlan {
  files: { path: string; edits: TextEdit[] }[];
  count: number;
  error: string | null;
  warning: string | null;
}

/** Commands TeX and LaTeX need themselves. */
const RESERVED = /^(begin|end|def|let|input|include|documentclass|usepackage|newcommand|renewcommand|section|label|ref|cite|item|par|relax|fi|else|if.*|left|right|frac|sqrt|text.*|math.*|the|end.*|csname)$/;

export function planRename(index: ProjectIndex, t: Target, name: string): RenamePlan {
  const plan: RenamePlan = { files: [], count: 0, error: null, warning: null };
  const fail = (error: string) => ({ ...plan, error });
  if (!name || name === t.name) return fail('');
  const typst = index.get(t.path)?.kind === 'typst';
  if (t.kind === 'command' && typst) {
    if (!/^[\p{L}_][\p{L}\p{N}_-]*$/u.test(name)) return fail('Use letters, digits, - and _ only');
  } else if (t.kind === 'command') {
    if (!/^[a-zA-Z]+$/.test(name)) return fail('Command names consist of letters only');
    if (RESERVED.test(name)) return fail(`\\${name} is a LaTeX command`);
    if (index.commands(t.path).some((c) => c.name === name)) return fail(`\\${name} is already defined`);
  } else if (/[\\{}#%~,\s]/.test(name) && !(t.kind === 'label' && /^[^\\{}#%~,\n]+$/.test(name))) return fail('Spaces, commas and \\ { } # % ~ are not possible here');
  else if (typst && !/^[\p{L}_][\p{L}\p{N}_:.-]*$/u.test(name)) return fail('Use letters, digits and _ : . - only');

  const scope = index.scope(t.path);
  const taken =
    t.kind === 'label' ? index.labels(t.path).some((l) => l.name === name)
    : t.kind === 'cite' ? index.entries(t.path).some((e) => e.entry.key === name) || index.bibItems(t.path).some((b) => b.name === name)
    : t.kind === 'env' ? index.envs(t.path).some((e) => e.name === name)
    : false;
  if (taken) return fail(`“${name}” already exists`);

  const byFile = new Map<string, TextEdit[]>();
  for (const l of locations(index, t)) {
    const s = index.get(l.path)!;
    const w = index.wrapped(s).find((x) => x.from === l.from && x.name === t.name);
    let insert = name;
    if (w && (w.prefix || w.suffix)) {
      if (!name.startsWith(w.prefix) || !name.endsWith(w.suffix) || name.length <= w.prefix.length + w.suffix.length) {
        return fail(`\\${w.cmd} builds this name as “${w.prefix}…${w.suffix}”, so the new one has to match that`);
      }
      insert = name.slice(w.prefix.length, name.length - w.suffix.length);
    }
    const edits = byFile.get(l.path) ?? [];
    if (!edits.some((e) => e.from === l.from)) edits.push({ from: l.from, to: l.to, insert });
    byFile.set(l.path, edits);
  }
  plan.files = [...byFile].map(([path, edits]) => ({ path, edits: edits.sort((a, b) => a.from - b.from) }));
  plan.count = plan.files.reduce((n, f) => n + f.edits.length, 0);
  const others = index.paths().filter((p) => !scope.includes(p) && index.get(p)!.kind !== 'bib');
  const outside = others.filter((p) => {
    const s = index.get(p)!;
    return (t.kind === 'cite' ? s.cites : t.kind === 'label' ? s.refs : []).some((x) => x.name === t.name);
  });
  if (outside.length > 0) plan.warning = `Also used in ${outside.slice(0, 3).join(', ')}${outside.length > 3 ? ', …' : ''}, which ${outside.length > 1 ? 'belong' : 'belongs'} to another document and will not change`;
  return plan;
}
