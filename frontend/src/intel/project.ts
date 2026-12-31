/**
 * The project index: every source file scanned once, joined into documents.
 *
 * It lives in the browser because the open document has to be scanned there anyway to stay live
 * between keystrokes; the other files arrive through one conditional request (`src/intel.rs`) that
 * only carries files that changed. Scans are kept per file and answers are cached until a file
 * changes, so an edit costs one scan of one file.
 *
 * A project can hold several documents (paper, supplement, an old version), so names are resolved
 * per document: the files reached from a root (`\documentclass`, or the main file) by `\input` and
 * friends. A file no document reaches sees the whole project and gets no diagnostics.
 */
import { BibEntry, parseBib } from './bib';
import { readGroup, readOption, scanLatex, splitNames } from './scan';
import { scanTypst } from './typst';
import { CommandDef, emptyScan, EnvDef, FileScan, Include, Label, Span, Use } from './types';

export interface FileEntry {
  path: string;
  kind: 'file' | 'dir';
}

export type At<T> = T & { path: string };

/** A macro of the project that wraps `\ref{#1}`, `\cite{#1}` or `\label{#1}`. */
export interface Alias {
  kind: 'ref' | 'cite' | 'label' | 'graphics' | 'tex';
  /** Which argument holds the name, counted over all arguments. */
  arg: number;
  prefix: string;
  suffix: string;
}

export interface Doc {
  root: string;
  /** Reached files, in reading order. */
  files: string[];
  bibs: string[];
  /** Some included file is missing or named by a macro: absence proves nothing. */
  incomplete: boolean;
  /** A bibliography is declared but not all of it is in the project. */
  incompleteBib: boolean;
  declaresBib: boolean;
}

export interface OutlineNode {
  level: number;
  title: string;
  path: string;
  from: number;
  line: number;
}

/** TeX files that come with every distribution and are often `\input` by name. */
const SYSTEM_INPUTS = /^(glyphtounicode|tikz|epsf|xy|xypic|random|binhex|pdftexcmds|insbox|fontspec|amssym|eplain|babel|webomints|picins)(\.tex|\.def)?$|\.(def|cfg|fd|clo|sty|ldf)$/;

const SYSTEM_BIBS = /^(IEEEabrv|IEEEfull|IEEEexample|xampl|biblatex-examples|plainurl)(\.bib)?$/;

const REF_IN_BODY = /\\(label|includegraphics|input|(?:[a-zA-Z]*ref)|[a-zA-Z]*cite[a-zA-Z]*)\*?(?:\s*\[[^\]]*\])*\s*\{([^{}#]*)#(\d)([^{}#]*)\}/g;

export function dirname(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

/** `dir/target` with `.` and `..` resolved; null when it leaves the project. */
export function joinPath(dir: string, target: string): string | null {
  const parts = dir.split('/').filter(Boolean);
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join('/');
}

/** `path` as written from a document in `dir`. */
export function relativeTo(dir: string, path: string): string {
  return dir && path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : path;
}

const lineStarts = new WeakMap<FileScan, number[]>();
export function lineOf(scan: FileScan, pos: number): number {
  let starts = lineStarts.get(scan);
  if (!starts) {
    starts = [0];
    for (let i = scan.text.indexOf('\n'); i >= 0; i = scan.text.indexOf('\n', i + 1)) starts.push(i + 1);
    lineStarts.set(scan, starts);
  }
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

export class ProjectIndex {
  /** Increases whenever an answer may have changed. */
  version = 0;
  main = '';
  private scans = new Map<string, FileScan>();
  private files = new Set<string>();
  /** Paths without their extension, for `\includegraphics{plot}`. */
  private stems = new Map<string, string[]>();
  private verbatim: ReadonlySet<string> = new Set();
  private memo = new Map<string, unknown>();
  private memoVersion = -1;
  /** Files the server left out for their size. */
  skipped: string[] = [];

  private changed() {
    this.version++;
  }

  setEntries(entries: FileEntry[], main: string) {
    this.main = main;
    this.files = new Set(entries.filter((e) => e.kind === 'file').map((e) => e.path));
    this.stems.clear();
    for (const p of this.files) {
      const dot = p.lastIndexOf('.');
      const stem = dot > p.lastIndexOf('/') ? p.slice(0, dot) : p;
      this.stems.set(stem, [...(this.stems.get(stem) ?? []), p]);
    }
    this.changed();
  }

  setText(path: string, text: string) {
    if (this.scans.get(path)?.text === text) return;
    this.scans.set(path, this.scanFile(path, text));
    this.files.add(path);
    this.changed();
    const envs = new Set([...this.scans.values()].flatMap((s) => s.verbatimEnvs));
    if (envs.size !== this.verbatim.size || [...envs].some((e) => !this.verbatim.has(e))) {
      this.verbatim = envs;
      for (const [p, s] of this.scans) if (s.kind === 'latex') this.scans.set(p, this.scanFile(p, s.text));
    }
  }

  remove(path: string) {
    if (this.scans.delete(path)) this.changed();
  }

  private scanFile(path: string, text: string): FileScan {
    const ext = path.split('.').pop()?.toLowerCase();
    if (ext === 'typ') return scanTypst(path, text);
    if (ext === 'bib') return { ...emptyScan(path, 'bib', text), bib: parseBib(text) };
    return scanLatex(path, text, this.verbatim);
  }

  get(path: string): FileScan | undefined {
    return this.scans.get(path);
  }

  paths(): string[] {
    return [...this.scans.keys()];
  }

  allFiles(): string[] {
    return [...this.files];
  }

  /** Computes `f` once per version. */
  cached<T>(key: string, f: () => T): T {
    if (this.memoVersion !== this.version) {
      this.memo.clear();
      this.memoVersion = this.version;
    }
    if (!this.memo.has(key)) this.memo.set(key, f());
    return this.memo.get(key) as T;
  }

  // ---- files ----------------------------------------------------------------------------------

  /** The project file an include means in the document rooted at `root`, or null. */
  resolve(inc: Include, from: string, root: string): string | null {
    const graphics = this.scans.get(root)?.graphicsPaths ?? [];
    const dirs = [dirname(root), '', dirname(from)];
    if (inc.dir !== undefined) for (const d of [...dirs]) dirs.unshift(joinPath(d, inc.dir) ?? d);
    const typst = from.endsWith('.typ');
    const exts: Record<string, string[]> = {
      tex: ['.tex', '', '.ltx'], bib: ['.bib', ''], package: ['.sty'], class: ['.cls'], bibstyle: ['.bst'], graphics: [''], asset: [''],
    };
    for (const d of typst ? [dirname(from)] : dirs) {
      const target = typst && inc.target.startsWith('/') ? joinPath('', inc.target) : joinPath(d, inc.target);
      if (target === null) continue;
      for (const ext of typst ? [''] : exts[inc.kind]!) if (this.files.has(target + ext)) return target + ext;
      if (inc.kind !== 'graphics') continue;
      const tries = [target, ...graphics.map((g) => joinPath(d, `${g}/${inc.target}`)).filter((x): x is string => x !== null)];
      for (const t of tries) {
        if (this.files.has(t)) return t;
        const same = this.stems.get(t)?.filter((p) => /\.(pdf|png|jpe?g|eps|svg|pdf_tex|gif|webp|tikz|pgf)$/i.test(p));
        if (same?.length) return same[0]!;
      }
    }
    return null;
  }

  /** Includes of a file, those made through the project's own macros included. */
  includes(scan: FileScan): Include[] {
    const own = this.wrapped(scan)
      .filter((w) => w.kind === 'tex' || w.kind === 'graphics')
      .map((w): Include => ({ kind: w.kind as 'tex' | 'graphics', cmd: w.cmd, target: w.name, from: w.from, to: w.to, dynamic: false, conditional: false }));
    return own.length > 0 ? [...scan.includes, ...own] : scan.includes;
  }

  /** Whether an include that resolves to nothing is worth reporting. */
  static expected(inc: Include): boolean {
    if (inc.dynamic || inc.conditional || !inc.target) return false;
    if (inc.kind === 'tex') return !SYSTEM_INPUTS.test(inc.target) && !inc.target.startsWith('|');
    if (inc.kind === 'graphics') return !/^(example-(image|grid)|mwe\/)/.test(inc.target) && !/^https?:/.test(inc.target);
    return inc.kind === 'bib' && !SYSTEM_BIBS.test(inc.target);
  }

  // ---- documents ------------------------------------------------------------------------------

  docs(): Doc[] {
    return this.cached('docs', () => {
      const roots = [...this.scans.values()]
        // keep: a chapter that shows a `\documentclass` line in an example is not a document.
        .filter((s) => (s.documentClass && (s.bodyFrom > 0 || s.headings.length === 0)) || s.path === this.main)
       .map((s) => s.path);
      const typst = [...this.scans.values()].filter((s) => s.kind === 'typst');
      if (typst.length > 0) {
        const used = new Set(typst.flatMap((s) => s.includes.filter((i) => i.kind === 'tex').map((i) => this.resolve(i, s.path, s.path))));
        for (const s of typst) if (!used.has(s.path) && !roots.includes(s.path)) roots.push(s.path);
      }
      return roots.filter((r) => /\.(tex|ltx|typ)$/i.test(r)).map((r) => this.document(r));
    });
  }

  private document(root: string): Doc {
    const doc: Doc = { root, files: [], bibs: [], incomplete: this.skipped.length > 0, incompleteBib: false, declaresBib: false };
    const seen = new Set<string>();
    const visit = (path: string) => {
      const scan = this.scans.get(path);
      if (seen.has(path)) return;
      seen.add(path);
      if (!scan) return;
      doc.files.push(path);
      if (scan.bib && scan.kind === 'latex') {
        doc.declaresBib = true;
        doc.bibs.push(path);
      }
      for (const inc of this.includes(scan)) {
        if (inc.kind === 'graphics' || inc.kind === 'asset' || inc.kind === 'bibstyle') continue;
        const target = inc.dynamic ? null : this.resolve(inc, path, root);
        if (inc.kind === 'bib') {
          if (scan.embedded.some((f) => f.name.replace(/\.bib$/, '') === inc.target.replace(/\.bib$/, ''))) continue;
          doc.declaresBib = true;
          // keep: IEEEabrv and IEEEfull hold only abbreviations; the others hold entries we cannot see.
          if (!target && /^IEEE(abrv|full)\b/.test(inc.target)) continue;
          if (!target || !this.scans.has(target)) doc.incompleteBib = true;
          else if (!doc.bibs.includes(target)) doc.bibs.push(target);
        } else if (target) visit(target);
        else if (inc.dynamic || (inc.kind === 'tex' && ProjectIndex.expected(inc))) doc.incomplete = true;
      }
    };
    visit(root);
    if (doc.files.some((f) => /\.bbl$/i.test(f))) doc.declaresBib = true;
    return doc;
  }

  docsOf(path: string): Doc[] {
    return this.cached(`docsOf:${path}`, () => {
      const members = this.cached('members', () => this.docs().map((d) => new Set([...d.files, ...d.bibs])));
      return this.docs().filter((_, i) => members[i]!.has(path));
    });
  }

  /** Files with the same key see the same names, so their answers are shared. */
  scopeKey(path: string): string {
    return this.docsOf(path).map((d) => d.root).join('|') || `:${this.scans.get(path)?.kind ?? 'latex'}`;
  }

  /** The document shown for a file: the main one if it reaches the file. */
  docOf(path: string): Doc | null {
    const docs = this.docsOf(path);
    return docs.find((d) => d.root === path) ?? docs.find((d) => d.root === this.main) ?? docs[0] ?? null;
  }

  /** Files whose names are visible from `path`. */
  scope(path: string): string[] {
    return this.cached(`scope:${this.scopeKey(path)}`, () => {
      const docs = this.docsOf(path);
      const own = this.scans.get(path)?.kind ?? 'latex';
      if (docs.length === 0) return this.paths().filter((p) => own === 'bib' || this.scans.get(p)!.kind === own || p.endsWith('.bib'));
      const files = new Set(docs.flatMap((d) => [...d.files, ...d.bibs]));
      if (!docs.some((d) => d.declaresBib)) for (const p of this.paths()) if (p.endsWith('.bib')) files.add(p);
      return [...files];
    });
  }

  // ---- names ----------------------------------------------------------------------------------

  private collect<T>(key: string, path: string, pick: (s: FileScan) => T[]): At<T>[] {
    return this.cached(`${key}:${this.scopeKey(path)}`, () => this.scope(path).flatMap((p) => pick(this.scans.get(p)!).map((x) => ({ ...x, path: p }))));
  }

  labels(path: string): At<Label>[] {
    const theorems = this.cached(`theorems:${this.scopeKey(path)}`, () => new Map(this.envs(path).filter((e) => e.title !== null).map((e) => [e.name, e.title])));
    const defs = this.collect('labels', path, (s) => [...s.labels, ...this.wrapped(s).filter((w) => w.kind === 'label').map((w): Label => ({ ...w, kind: 'text', context: '', conditional: true }))]);
    return this.cached(`labels+:${this.scopeKey(path)}`, () => defs.map((l) => (l.kind === 'text' && l.scope && theorems.has(l.scope.env) ? { ...l, kind: 'theorem' as const } : l)));
  }

  refs(path: string): At<Use>[] {
    return this.collect('refs', path, (s) => [...s.refs, ...this.wrapped(s).filter((w) => w.kind === 'ref')]);
  }

  cites(path: string): At<Use>[] {
    return this.collect('cites', path, (s) => [...s.cites, ...this.wrapped(s).filter((w) => w.kind === 'cite')]);
  }

  commands(path: string): At<CommandDef>[] {
    return this.collect('commands', path, (s) => s.commands);
  }

  envs(path: string): At<EnvDef>[] {
    return this.collect('envs', path, (s) => s.envs);
  }

  /** Bibliography entries for `path`: those of its documents, or of every `.bib` file when none is declared. */
  entries(path: string): { entry: BibEntry; path: string }[] {
    return this.cached(`entries:${this.scopeKey(path)}`, () => {
      const docs = this.docsOf(path);
      const declared = [...new Set(docs.flatMap((d) => d.bibs))];
      const from = declared.length > 0 ? declared : this.paths().filter((p) => p.endsWith('.bib'));
      return from.flatMap((p) => this.scans.get(p)!.bib?.entries.map((entry) => ({ entry, path: p })) ?? []);
    });
  }

  allEntries(): { entry: BibEntry; path: string }[] {
    return this.cached('allEntries', () => [...this.scans.values()].flatMap((s) => s.bib?.entries.map((entry) => ({ entry, path: s.path })) ?? []));
  }

  bibItems(path: string): At<Use & { text: string }>[] {
    return this.collect('bibItems', path, (s) => s.bibItems);
  }

  /** Packages the documents of `path` load, by name. */
  packages(path: string): Set<string> {
    return this.cached(`packages:${this.scopeKey(path)}`, () => {
      const out = new Set<string>();
      for (const p of this.scope(path)) {
        for (const i of this.scans.get(p)!.includes) if (i.kind === 'package' || i.kind === 'class') out.add(i.target);
      }
      return out;
    });
  }

  // ---- the project's own wrappers ---------------------------------------------------------------

  aliases(): Map<string, Alias[]> {
    return this.cached('aliases', () => {
      const out = new Map<string, Alias[]>();
      for (const s of this.scans.values()) {
        if (s.kind !== 'latex') continue;
        for (const c of s.commands) {
          if (!c.body?.includes('#')) continue;
          const list: Alias[] = [];
          for (const m of c.body.matchAll(REF_IN_BODY)) {
            const kind = m[1] === 'label' ? 'label' : m[1] === 'includegraphics' ? 'graphics' : m[1] === 'input' ? 'tex' : /cite/.test(m[1]!) ? 'cite' : 'ref';
            if (m[1] === 'href' || m[1] === 'hyperref' || /[\\]/.test(m[2]! + m[4]!)) continue;
            list.push({ kind, arg: Number(m[3]) - 1, prefix: m[2]!.trimStart(), suffix: m[4]!.trimEnd() });
          }
          if (list.length > 0) out.set(c.name, list);
        }
      }
      return out;
    });
  }

  private wrappedCache = new WeakMap<FileScan, { sig: string; uses: Wrapped[] }>();

  /** Labels, references and citations made through the project's own macros. */
  wrapped(scan: FileScan): Wrapped[] {
    if (scan.kind !== 'latex') return [];
    const aliases = this.aliases();
    if (aliases.size === 0) return [];
    const sig = JSON.stringify([...aliases]);
    const hit = this.wrappedCache.get(scan);
    if (hit?.sig === sig) return hit.uses;
    const specs = new Map([...this.scans.values()].flatMap((s) => s.commands).map((c) => [c.name, c.args]));
    const uses: Wrapped[] = [];
    const s = scan.masked;
    for (const m of s.matchAll(new RegExp(`\\\\(${[...aliases.keys()].join('|')})(?![a-zA-Z@])\\*?`, 'g'))) {
      const at = m.index;
      if (scan.definitions.some((d) => at >= d.from && at < d.to)) continue;
      const groups: (Span | null)[] = [];
      let i = at + m[0].length;
      for (const a of specs.get(m[1]!) ?? []) {
        const g = a === 'm' ? readGroup(s, i, 2000) : a === 'o' ? readOption(s, i, 2000) : null;
        if (a === 'm' && !g) break;
        groups.push(g);
        if (g) i = g.end;
      }
      for (const alias of aliases.get(m[1]!)!) {
        const g = groups[alias.arg];
        if (!g) continue;
        for (const n of splitNames(s, g.from, g.to, alias.kind !== 'label')) {
          if (/[\\#{}]/.test(n.name)) continue;
          uses.push({ kind: alias.kind, name: alias.prefix + n.name + alias.suffix, from: n.from, to: n.to, cmd: m[1]!, prefix: alias.prefix, suffix: alias.suffix });
        }
      }
    }
    this.wrappedCache.set(scan, { sig, uses });
    return uses;
  }

  // ---- outline --------------------------------------------------------------------------------

  /** Headings of a whole document in reading order, following its includes. */
  outline(root: string): OutlineNode[] {
    return this.cached(`outline:${root}`, () => {
      const out: OutlineNode[] = [];
      const seen = new Set<string>();
      const visit = (path: string) => {
        const scan = this.scans.get(path);
        if (!scan || seen.has(path)) return;
        seen.add(path);
        const items = [
          ...scan.headings.map((h) => ({ at: h.from, run: () => out.push({ level: h.level, title: h.title, path, from: h.from, line: lineOf(scan, h.from) }) })),
          ...this.includes(scan)
            // keep: in Typst `import` brings in names, not content.
            .filter((i) => i.kind === 'tex' && !i.dynamic && (scan.kind !== 'typst' || i.cmd === 'include'))
            .map((i) => ({ at: i.from, run: () => this.follow(i, path, root, visit) })),
        ].sort((a, b) => a.at - b.at);
        for (const x of items) x.run();
      };
      visit(root);
      return out;
    });
  }

  private follow(inc: Include, path: string, root: string, visit: (p: string) => void) {
    const target = this.resolve(inc, path, root);
    if (target) visit(target);
  }
}

export interface Wrapped extends Use {
  kind: Alias['kind'];
  /** What the macro adds around the argument, so `name` is `prefix + argument + suffix`. */
  prefix: string;
  suffix: string;
}
