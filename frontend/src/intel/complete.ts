/** Completion for LaTeX, Typst and Markdown sources, from the project index and `texdata.ts`. */
import { Completion, CompletionContext, CompletionResult, snippet, startCompletion } from '@codemirror/autocomplete';
import { indentUnit } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';
import { insertTemplate } from '../editor/latexSuite/extension';
import type { RefSource } from '../writing/ReferencePicker';
import { ENTRY_TYPES, field, fold, haystack, shortAuthors, year } from './bib';
import { writtenPath } from './lint';
import { citeCard, fileCard, KIND_NAMES, labelCard } from './previews';
import { CITE_COMMANDS, openEnvs, REF_COMMANDS } from './scan';
import type { Intel } from './store';
import { BASE_COMMANDS, BASE_ENVS, BIB_STYLES, CLASSES, CommandInfo, EnvInfo, PACKAGE_COMMANDS, PACKAGE_ENVS, PACKAGES, withImplied } from './texdata';
import type { ArgSpec } from './types';

type ArgKind = 'label' | 'cite' | 'env' | 'tex' | 'graphics' | 'bib' | 'bibfile' | 'package' | 'class' | 'bibstyle' | 'asset' | 'pdf';

const ARG_KINDS: Record<string, ArgKind> = {
  begin: 'env', end: 'env', input: 'tex', include: 'tex', includeonly: 'tex', subfile: 'tex', includegraphics: 'graphics', includesvg: 'graphics',
  bibliography: 'bib', addbibresource: 'bibfile', addglobalbib: 'bibfile', usepackage: 'package', RequirePackage: 'package',
  documentclass: 'class', LoadClass: 'class', bibliographystyle: 'bibstyle', lstinputlisting: 'asset', verbatiminput: 'asset', includepdf: 'pdf',
};
const MAX_RESULTS = 200;

/** What argument number `arg` of a command completes to. */
function argKind(intel: Intel, cmd: string, arg: number): ArgKind | null {
  if (cmd === 'inputminted') return arg === 1 ? 'asset' : null;
  if (/^[cC]refrange$/.test(cmd)) return arg < 2 ? 'label' : null;
  if (/cites$|citetexts$/i.test(cmd) && CITE_COMMANDS.has(cmd)) return 'cite';
  if (arg === 0) {
    if (REF_COMMANDS.has(cmd)) return 'label';
    if (CITE_COMMANDS.has(cmd)) return 'cite';
    if (ARG_KINDS[cmd]) return ARG_KINDS[cmd]!;
  }
  const alias = intel.index.aliases().get(cmd)?.find((a) => a.arg === arg && !a.prefix && !a.suffix);
  return alias ? ({ ref: 'label', cite: 'cite', graphics: 'graphics', tex: 'tex', label: null } as const)[alias.kind] : null;
}

/** Inserts a template with `§` places, continuing with the next completion when one fits. */
function fill(intel: Intel, view: EditorView, from: number, to: number, template: string, next: ArgKind | null) {
  const indent = /^\s*/.exec(view.state.doc.lineAt(from).text)![0];
  const unit = view.state.facet(indentUnit);
  const numbered = (mark: (n: number) => string) => {
    let n = 0;
    return template.replace(/§/g, () => mark(n++));
  };
  const count = template.split('§').length - 1;
  const end = count > 0 && !template.endsWith('§');
  const suite = (numbered((n) => `$${n}`) + (end ? `$${count}` : '')).replace(/\t/g, unit).replace(/\n/g, `\n${indent}`);
  if (!insertTemplate(view, from, to, suite)) snippet(numbered((n) => `#{${n + 1}}`) + (end ? '#{}' : ''))(view, null, from, to);
  if (next && intel) setTimeout(() => startCompletion(view), 0);
}

const signature = (args: ArgSpec[]) => args.filter((a) => a === 'm').map(() => '{§}').join('');

function commandOption(intel: Intel, c: CommandInfo, boost: number, detail = c.detail, info?: Completion['info']): Completion {
  const first = c.args.startsWith('{§}') ? argKind(intel, c.name, 0) : null;
  return {
    label: `\\${c.name}`, detail, boost, type: 'function', ...(info ? { info } : {}),
    // keep: with arguments already there (`\ci|{key}`), only the name is completed.
    apply: (view, _, from, to) => {
      const after = view.state.sliceDoc(to, to + 1);
      if (!c.args || after === '{' || after === '[') {
        view.dispatch({ changes: { from, to, insert: `\\${c.name}` }, selection: { anchor: from + c.name.length + 1 }, userEvent: 'input.complete' });
      } else fill(intel, view, from, to, `\\${c.name}${c.args}`, first);
    },
  };
}

const withBody = (e: EnvInfo) => {
  const flat = /^verbatim|^lstlisting|^minted|^comment|^document/.test(e.name);
  const body = e.body.split('\n').map((l) => (flat ? l : `\t${l}`)).join('\n');
  return `\\begin{${e.name}}${e.args}\n${body}\n\\end{${e.name}}`;
};

/** Environments available at `path`: standard, from its packages, and its own. */
function environments(intel: Intel, path: string): (EnvInfo & { own: boolean })[] {
  return intel.index.cached(`envList:${intel.index.scopeKey(path)}`, () => {
    const out = new Map<string, EnvInfo & { own: boolean }>();
    for (const e of BASE_ENVS) out.set(e.name, { ...e, own: false });
    for (const p of withImplied(intel.index.packages(path))) for (const e of PACKAGE_ENVS[p] ?? []) out.set(e.name, { ...e, own: false });
    for (const e of intel.index.envs(path)) out.set(e.name, { name: e.name, args: signature(e.args), body: '§', detail: e.title ?? `from ${e.path}`, own: true });
    return [...out.values()];
  });
}

function commandOptions(intel: Intel, path: string): Completion[] {
  const { index } = intel;
  return index.cached(`commandList:${index.scopeKey(path)}`, () => {
    const out = new Map<string, Completion>();
    for (const c of BASE_COMMANDS) out.set(c.name + c.args, commandOption(intel, c, 0));
    for (const p of withImplied(index.packages(path))) for (const c of PACKAGE_COMMANDS[p] ?? []) out.set(c.name + c.args, commandOption(intel, c, 0));
    const own = new Set<string>();
    for (const c of index.commands(path)) {
      if (own.has(c.name) || c.name.includes('@')) continue;
      own.add(c.name);
      const text = index.get(c.path)!.text.slice(c.def.from, c.def.to);
      const info = () => {
        const code = document.createElement('code');
        code.className = 'intel-src';
        code.textContent = text.slice(0, 400);
        return code;
      };
      for (const k of [...out.keys()]) if (k === c.name || k.startsWith(`${c.name}{`)) out.delete(k);
      out.set(c.name, commandOption(intel, { name: c.name, args: signature(c.args), detail: '' }, 3, c.path, info));
    }
    for (const e of environments(intel, path)) {
      out.set(`begin{${e.name}`, {
        label: `\\begin{${e.name}}`, type: 'keyword', detail: e.detail, boost: e.own ? 2 : 1,
        apply: (view, _, from, to) => fill(intel, view, from, to, withBody(e), null),
      });
    }
    return [...out.values()];
  });
}

/** Options that contain every word of `query`, those where a word starts something first. */
function search<T>(items: T[], query: string, hay: (x: T) => string): T[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return items.slice(0, MAX_RESULTS);
  const scored: { x: T; score: number; i: number }[] = [];
  items.forEach((x, i) => {
    const text = hay(x);
    let score = 0;
    for (const w of words) {
      const at = text.indexOf(w);
      if (at < 0) return;
      score += at === 0 ? 3 : new RegExp(`(?:^|[^\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u').test(text) ? 2 : 1;
    }
    scored.push({ x, score, i });
  });
  return scored.sort((a, b) => b.score - a.score || a.i - b.i).slice(0, MAX_RESULTS).map((s) => s.x);
}

/** What the writing toolbar offers to refer to from the file at `path`. */
export function referenceItems(intel: Intel, path: string): RefSource {
  const unique = <T,>(list: T[], name: (x: T) => string) => [...new Map(list.map((x) => [name(x), x] as const).reverse()).values()].reverse();
  return {
    labels: () => {
      intel.sync();
      return unique(intel.index.labels(path), (l) => l.name).map((l) => ({ value: l.name, detail: short(l.context || KIND_NAMES[l.kind]) }));
    },
    citations: () => {
      const entries = path.endsWith('.md') || path.endsWith('.markdown') ? intel.index.allEntries() : intel.index.entries(path);
      return unique([
        ...entries.map(({ entry }) => ({ value: entry.key, detail: short([shortAuthors(entry), year(entry), field(entry, 'title')].filter(Boolean).join(' · ')) })),
        ...intel.index.bibItems(path).map((b) => ({ value: b.name, detail: short(b.text) })),
      ], (x) => x.value);
    },
  };
}

function labelOptions(intel: Intel, path: string, query: string, cmd: string): Completion[] {
  const seen = new Set<string>();
  const labels = intel.index.labels(path).filter((l) => !seen.has(l.name) && seen.add(l.name));
  const rank = (l: (typeof labels)[number]) => (cmd === 'eqref' && l.kind !== 'equation' ? 2 : 0) + (l.path === path ? 0 : 1);
  labels.sort((a, b) => rank(a) - rank(b));
  return search(labels, query, (l) => fold(`${l.name} ${KIND_NAMES[l.kind]} ${l.context}`)).map((l) => ({
    label: l.name, type: 'constant', detail: short(l.context || KIND_NAMES[l.kind]), info: () => labelCard(intel, l),
  }));
}

function citeOptions(intel: Intel, path: string, query: string, taken: string[] = []): Completion[] {
  const { index } = intel;
  const seen = new Set<string>(taken);
  const entries = index.entries(path).filter((e) => !seen.has(e.entry.key) && seen.add(e.entry.key));
  const out: Completion[] = search(entries, query, (e) => haystack(e.entry)).map(({ entry, path: file }) => ({
    label: entry.key, type: 'text', info: () => citeCard(entry, file),
    detail: short([shortAuthors(entry), year(entry), field(entry, 'title')].filter(Boolean).join(' · ')),
  }));
  const items = index.bibItems(path).filter((b) => !seen.has(b.name) && seen.add(b.name));
  for (const b of search(items, query, (x) => fold(`${x.name} ${x.text}`))) out.push({ label: b.name, type: 'text', detail: short(b.text) });
  return out;
}

const short = (s: string) => (s.length > 70 ? `${s.slice(0, 69)}…` : s);

const GRAPHICS = /\.(pdf|png|jpe?g|eps|svg|webp|gif)$/i;

function pathOptions(intel: Intel, path: string, kind: ArgKind): Completion[] {
  const { index } = intel;
  const pick: Partial<Record<ArgKind, RegExp>> = { tex: /\.(tex|ltx|tikz|pgf)$/i, graphics: GRAPHICS, bib: /\.bib$/i, bibfile: /\.bib$/i, pdf: /\.pdf$/i, asset: /[^/]$/ };
  const folders = (index.get(index.docOf(path)?.root ?? '')?.graphicsPaths ?? []).map((p) => p.replace(/^\.\//, ''));
  const root = index.docOf(path)?.root;
  return index
    .allFiles()
    .filter((f) => pick[kind]!.test(f) && f !== path && !(kind === 'tex' && f === root) && !/(^|\/)\./.test(f))
    .sort()
    .map((f) => {
      let label = writtenPath(index, path, f);
      if (kind === 'tex') label = label.replace(/\.tex$/i, '');
      if (kind === 'bib') label = label.replace(/\.bib$/i, '');
      if (kind === 'graphics') for (const d of folders) if (d && label.startsWith(d)) label = label.slice(d.length).replace(/^\//, '');
      return { label, type: 'variable', info: () => fileCard(intel, f, path) };
    });
}

/** The unfinished argument before the cursor: `\cmd[…]{first}{second, par|`. */
const ARGUMENT = /\\([a-zA-Z@]+)\*?((?:[ \t]*(?:\[[^\][]*\]|\{[^{}]*\}))*)[ \t]*\{([^{}]*)$/;

export function latexSource(intel: Intel, path: string) {
  return (ctx: CompletionContext): CompletionResult | null => {
    if (ctx.state.doc.length < 300_000) intel.sync();
    const { index } = intel;
    const before = ctx.state.sliceDoc(Math.max(0, ctx.pos - 800), ctx.pos);
    const line = before.slice(before.lastIndexOf('\n') + 1);
    if (/(?<!\\)(?:\\\\)*%/.test(line)) return null;

    const link = /\\hyperref\[([^\][{}]*)$/.exec(before);
    const m = link ? null : ARGUMENT.exec(before);
    const kind = link ? 'label' : m ? argKind(intel, m[1]!, (m[2]!.match(/\{/g) ?? []).length) : null;
    if (kind) {
      const text = link ? link[1]! : m![3]!;
      if (/\n\s*\n/.test(text)) return null;
      const list = !['env', 'tex', 'graphics', 'class', 'bibstyle', 'asset', 'pdf', 'bibfile'].includes(kind);
      const query = (list ? text.slice(text.lastIndexOf(',') + 1) : text).trimStart();
      const from = ctx.pos - query.length;
      if (kind === 'label') return { from, options: labelOptions(intel, path, query, m?.[1] ?? 'hyperref'), filter: false };
      if (kind === 'cite') {
        const taken = text.split(',').slice(0, -1).map((k) => k.trim());
        return { from, options: citeOptions(intel, path, query, taken), filter: false };
      }
      const validFor = /^[^,{}]*$/;
      if (kind === 'env') return { from, options: envOptions(intel, path, m![1] === 'end', ctx.pos), validFor };
      if (kind === 'package') {
        const own = index.allFiles().filter((f) => f.endsWith('.sty')).map((f) => ({ label: writtenPath(index, path, f).replace(/\.sty$/, ''), detail: 'in this project', type: 'namespace', boost: 5 }));
        return { from, options: [...own, ...PACKAGES.map((p) => ({ label: p.name, detail: p.detail, type: 'namespace' }))], validFor };
      }
      if (kind === 'class') {
        const own = index.allFiles().filter((f) => f.endsWith('.cls')).map((f) => ({ label: writtenPath(index, path, f).replace(/\.cls$/, ''), detail: 'in this project', type: 'class', boost: 5 }));
        return { from, options: [...own, ...CLASSES.map((c) => ({ label: c.name, detail: c.detail, type: 'class' }))], validFor };
      }
      if (kind === 'bibstyle') {
        const own = index.allFiles().filter((f) => f.endsWith('.bst')).map((f) => writtenPath(index, path, f).replace(/\.bst$/, ''));
        return { from, options: [...own, ...BIB_STYLES].map((label) => ({ label, type: 'text' })), validFor };
      }
      return { from, options: pathOptions(intel, path, kind), validFor };
    }
    const word = ctx.matchBefore(/\\[a-zA-Z]*/);
    if (!word || (word.from === word.to && !ctx.explicit)) return null;
    // keep: the second backslash of a line break starts no command.
    if (/\\$/.test(ctx.state.sliceDoc(Math.max(0, word.from - 1), word.from)) && word.to - word.from <= 1) return null;
    return { from: word.from, options: commandOptions(intel, path), validFor: /^\\[a-zA-Z]*\*?$/ };
  };
}

/** Names after `\begin{` (with body and `\end` when there is none yet) or `\end{`. */
function envOptions(intel: Intel, path: string, closing: boolean, pos: number): Completion[] {
  const all = environments(intel, path);
  if (closing) {
    const text = intel.index.get(path)?.masked ?? '';
    const open = openEnvs(text, text.lastIndexOf('\\end', pos)).reverse();
    const first = open.map((e, i) => ({ label: e.name, type: 'keyword', detail: 'open here', boost: 90 - i }));
    return [...first, ...all.filter((e) => !open.some((o) => o.name === e.name)).map((e) => ({ label: e.name, type: 'keyword', detail: e.detail }))];
  }
  return all.map((e) => ({
    label: e.name, type: 'keyword', detail: e.detail, boost: e.own ? 2 : 0,
    apply: (view: EditorView, _: Completion, from: number, to: number) => {
      const { state } = view;
      const start = state.sliceDoc(Math.max(0, from - 30), from).lastIndexOf('\\begin');
      const at = from - Math.min(30, from) + start;
      const end = state.sliceDoc(to, to + 1) === '}' ? to + 1 : to;
      const line = state.doc.lineAt(end);
      const alone = start >= 0 && state.sliceDoc(end, line.to).trim() === '';
      const rest = state.sliceDoc(end, end + 20_000);
      const opened = (rest.match(new RegExp(`\\\\begin\\{${e.name.replace('*', '\\*')}\\}`, 'g')) ?? []).length;
      const closed = (rest.match(new RegExp(`\\\\end\\{${e.name.replace('*', '\\*')}\\}`, 'g')) ?? []).length;
      if (alone && closed <= opened) fill(intel, view, at, line.to, withBody(e), null);
      else view.dispatch({ changes: { from, to: end, insert: `${e.name}}` }, selection: { anchor: from + e.name.length + 1 }, userEvent: 'input.complete' });
    },
  }));
}

/** `.bib` files: entry types with their required fields after `@`. */
export function bibSource(intel: Intel) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const m = ctx.matchBefore(/@[a-zA-Z]*/);
    if (!m || ctx.state.doc.lineAt(m.from).from !== m.from) return null;
    return {
      from: m.from, validFor: /^@[a-zA-Z]*$/,
      options: Object.entries(ENTRY_TYPES).map(([type, spec]) => ({
        label: `@${type}`, detail: spec.label, type: 'class',
        apply: (view, _, from, to) => fill(intel, view, from, to, `@${type}{§,\n${spec.required.map((f) => `\t${f.split('|')[0]} = {§},`).join('\n')}\n}`, null),
      })),
    };
  };
}

export function typstSource(intel: Intel, path: string) {
  return (ctx: CompletionContext): CompletionResult | null => {
    if (ctx.state.doc.length < 300_000) intel.sync();
    const { index } = intel;
    const ref = ctx.matchBefore(/(?:@|[(,\s:]<)[\p{L}\p{N}_:.-]*/u);
    if (ref && !/[\p{L}\p{N}]$/u.test(ctx.state.sliceDoc(Math.max(0, ref.from - 1), ref.from))) {
      const lead = ref.text.startsWith('@') ? 1 : 2;
      const query = ref.text.slice(lead);
      return { from: ref.from + lead, options: [...labelOptions(intel, path, query, '@'), ...citeOptions(intel, path, query)], filter: false };
    }
    const file = /\b(include|import|image|bibliography|read|csv|json)(?:\s+|\(\s*)"([^"\n]*)$/.exec(ctx.state.sliceDoc(ctx.state.doc.lineAt(ctx.pos).from, ctx.pos));
    if (file) {
      const pick = file[1] === 'image' ? GRAPHICS : file[1] === 'bibliography' ? /\.(bib|ya?ml)$/i : /^(include|import)$/.test(file[1]!) ? /\.typ$/i : /[^/]$/;
      const options = index.allFiles().filter((f) => pick.test(f) && f !== path).sort().map((f) => ({ label: `/${f}`, type: 'variable', info: () => fileCard(intel, f, path) }));
      const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
      return {
        from: ctx.pos - file[2]!.length, validFor: /^[^"\n]*$/,
        options: options.map((o) => (o.label.startsWith(`/${dir}`) ? { ...o, label: o.label.slice(dir.length + 1) } : o)),
      };
    }
    const word = ctx.matchBefore(/#[\p{L}_][\p{L}\p{N}_-]*/u);
    if (!word) return null;
    const options = index.commands(path).map((c) => ({ label: `#${c.name}`, type: 'function', detail: c.path, boost: 1 }));
    return options.length > 0 ? { from: word.from, options, validFor: /^#[\p{L}\p{N}_-]*$/u } : null;
  };
}

/** Markdown: keys of Distill citations, `<d-cite key="…">`. */
export function markdownSource(intel: Intel, path: string) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const m = /<d-cite\s+key="([^"\n]*)$/.exec(ctx.state.sliceDoc(ctx.state.doc.lineAt(ctx.pos).from, ctx.pos));
    if (!m) return null;
    const query = m[1]!.slice(m[1]!.lastIndexOf(',') + 1).trimStart();
    return { from: ctx.pos - query.length, options: citeOptions(intel, path, query), filter: false };
  };
}
