// Project-wide search and replace. The server searches (src/search.rs); this panel shows the
// matches grouped by file, lets matches and files be left out, and asks the server to replace
// exactly the ones still ticked.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ApiError, post } from '../api';
import { Icon, Modal, Spinner, toast } from '../ui';
import { EditorContext, reveal } from './context';
import { formatKeys } from './keys';

interface Match {
  line: number;
  col: number;
  len: number;
  anchor: string;
  before: string;
  text: string;
  after: string;
  replacement?: string;
}

interface FileMatches {
  path: string;
  matches: Match[];
  context: [number, string][];
}

interface Results {
  files: FileMatches[];
  total: number;
  truncated: boolean;
}

interface Target {
  path: string;
  line: number;
  col: number;
  anchor: string;
}

interface ReplaceResult {
  replaced: number;
  files: { path: string; count: number }[];
  stale: Target[];
  skipped: { path: string; reason: string }[];
}

interface Toggles {
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
  preserveCase: boolean;
  context: number;
}

const TOGGLES_KEY = 'll-search-options';
const DEFAULTS: Toggles = { caseSensitive: false, wholeWord: false, regex: false, preserveCase: false, context: 0 };

function loadToggles(): Toggles {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(TOGGLES_KEY) ?? '{}') };
  } catch {
    return DEFAULTS;
  }
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const idOf = (path: string, m: Match) => `${path}\n${m.line}\n${m.col}`;

/** A request to show the panel; a new object focuses the search box again. */
export interface SearchRequest {
  query?: string;
  replace?: boolean;
}

export function SearchPanel(props: { ctx: EditorContext; open: boolean; request: SearchRequest; onClose: () => void }) {
  const { ctx } = props;
  const pid = ctx.project.id;
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [toggles, setToggles] = useState(loadToggles);
  const [filters, setFilters] = useState(false);
  const [include, setInclude] = useState('');
  const [exclude, setExclude] = useState('');
  const [results, setResults] = useState<Results | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState(false);
  const [done, setDone] = useState<ReplaceResult | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const sequence = useRef(0);
  const replaceMode = replacing && ctx.canWrite;

  const options = {
    query,
    caseSensitive: toggles.caseSensitive,
    wholeWord: toggles.wholeWord,
    regex: toggles.regex,
    preserveCase: toggles.preserveCase,
    replacement: replaceMode ? replacement : undefined,
  };
  /** The options the shown results were found with: a replace must use the same ones. */
  const [shown, setShown] = useState(options);

  const search = async () => {
    const call = ++sequence.current;
    if (!query) {
      setResults(null);
      setError(null);
      setBusy(false);
      return;
    }
    setBusy(true);
    try {
      const r = await post<Results>(`/api/projects/${pid}/search`, { ...options, include, exclude, context: toggles.context });
      if (call !== sequence.current) return;
      setResults(r);
      setShown(options);
      setError(null);
    } catch (e: any) {
      if (call !== sequence.current) return;
      setResults(null);
      setError(e instanceof ApiError ? e.message : 'The search failed. Check your connection.');
    } finally {
      if (call === sequence.current) setBusy(false);
    }
  };
  const searchRef = useRef(search);
  searchRef.current = search;

  // keep: layout effects, so what is typed right after the shortcut lands in the box.
  const selectQuery = useRef(false);
  useLayoutEffect(() => {
    if (!props.open) return;
    const { query: q, replace } = props.request;
    if (replace !== undefined) setReplacing(replace);
    if (q) setQuery(q);
    selectQuery.current = !!q && q !== query;
    input.current?.focus();
    input.current?.select();
  }, [props.request, props.open]);
  useLayoutEffect(() => {
    if (selectQuery.current) input.current?.select();
    selectQuery.current = false;
  }, [query]);

  useEffect(() => {
    localStorage.setItem(TOGGLES_KEY, JSON.stringify(toggles));
  }, [toggles]);
  useEffect(() => {
    setExcluded(new Set());
    setCollapsed(new Set());
  }, [query, include, exclude, toggles.caseSensitive, toggles.wholeWord, toggles.regex]);
  useEffect(() => {
    if (query) setDone(null);
  }, [query]);
  useEffect(() => {
    if (!props.open) return;
    const t = setTimeout(() => searchRef.current(), 250);
    return () => clearTimeout(t);
  }, [props.open, query, include, exclude, toggles, replaceMode, replacement, ctx.entries]);

  // Keep the results current while the open file is being edited.
  const doc = props.open && ctx.openPath ? ctx.socket.current?.get(ctx.openPath)?.doc : undefined;
  useEffect(() => {
    if (!doc) return;
    let t: number | undefined;
    const changed = () => {
      clearTimeout(t);
      t = window.setTimeout(() => searchRef.current(), 1200);
    };
    doc.on('update', changed);
    return () => {
      clearTimeout(t);
      doc.off('update', changed);
    };
  }, [doc]);

  const flip = (k: 'caseSensitive' | 'wholeWord' | 'regex' | 'preserveCase') => setToggles((t) => ({ ...t, [k]: !t[k] }));
  const flipSet = (set: Set<string>, keys: string[], on: boolean) => {
    const s = new Set(set);
    keys.forEach((k) => (on ? s.add(k) : s.delete(k)));
    return s;
  };

  const targetsOf = (f: FileMatches): Target[] =>
    f.matches.filter((m) => !excluded.has(idOf(f.path, m))).map((m) => ({ path: f.path, line: m.line, col: m.col, anchor: m.anchor }));
  const chosen = useMemo(() => (results?.files ?? []).map((f) => targetsOf(f)).filter((t) => t.length), [results, excluded]);
  const chosenCount = chosen.reduce((n, t) => n + t.length, 0);
  // keep: while the boxes are ahead of the shown preview, replacing would do something unseen.
  const upToDate = !busy && JSON.stringify(shown) === JSON.stringify(options);

  const replace = async (targets: Target[]) => {
    setWorking(true);
    try {
      const r = await post<ReplaceResult>(`/api/projects/${pid}/replace`, { ...shown, targets });
      setDone(r);
      if (r.replaced && ctxRef.current.autoCompile) ctxRef.current.compile();
      await searchRef.current();
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setWorking(false);
      setConfirming(false);
    }
  };

  const jump = (path: string, m: Match) => {
    if (!ctx.entries.some((e) => e.path === path)) {
      toast(`${path} no longer exists`, 'info');
      return;
    }
    reveal(ctx, path, m.line, m.col, m.len);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      props.onClose();
      ctx.editor.current?.view?.focus();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const at = e.target as HTMLElement;
    if (at.tagName === 'SELECT') return;
    const rows = [...(list.current?.querySelectorAll<HTMLElement>('.sr-go') ?? [])];
    const i = rows.indexOf(at);
    if (i < 0 && e.key === 'ArrowUp') return;
    e.preventDefault();
    const next = i + (e.key === 'ArrowDown' ? 1 : -1);
    if (next < 0) input.current?.focus();
    else rows[next]?.focus();
  };

  const onQueryKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      search();
    }
    const byCode = { KeyC: 'caseSensitive', KeyW: 'wholeWord', KeyR: 'regex' } as const;
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.code in byCode) {
      e.preventDefault();
      flip(byCode[e.code as keyof typeof byCode]);
    }
  };

  const toggle = (k: 'caseSensitive' | 'wholeWord' | 'regex' | 'preserveCase', label: string, name: string, key = '') => (
    <button type="button" class={`search-toggle ${toggles[k] ? 'active' : ''}`} aria-pressed={toggles[k]} aria-label={name} title={key ? `${name} (${formatKeys(key)})` : name} onClick={() => flip(k)}>
      {label}
    </button>
  );

  const renderFile = (f: FileMatches) => {
    const open = !collapsed.has(f.path);
    const cut = f.path.lastIndexOf('/') + 1;
    const ids = f.matches.map((m) => idOf(f.path, m));
    const on = ids.filter((i) => !excluded.has(i)).length;
    const rows: { line: number; m?: Match; text?: string }[] = [...f.matches.map((m) => ({ line: m.line, m })), ...f.context.map(([line, text]) => ({ line, text }))].sort((a, b) => a.line - b.line);
    return (
      <div class="sr-file" key={f.path}>
        <div class="sr-head">
          {replaceMode && (
            <input
              type="checkbox"
              aria-label={`Replace in ${f.path}`}
              checked={on > 0}
              ref={(el) => {
                if (el) el.indeterminate = on > 0 && on < ids.length;
              }}
              onChange={() => setExcluded(flipSet(excluded, ids, on === ids.length))}
            />
          )}
          <button class="sr-name" aria-expanded={open} title={f.path} onClick={() => setCollapsed(flipSet(collapsed, [f.path], open))}>
            <Icon name={open ? 'chevron-down' : 'chevron'} size={12} />
            <span class="sr-base">{f.path.slice(cut)}</span>
            {cut > 0 && <span class="sr-dir">{f.path.slice(0, cut - 1)}</span>}
          </button>
          {replaceMode && on > 0 && (
            <button class="sr-act" disabled={working || !upToDate} title={`Replace ${plural(on, 'match', 'matches')} in this file`} onClick={() => replace(targetsOf(f))}>
              Replace
            </button>
          )}
          <span class="sr-count">{f.matches.length}</span>
        </div>
        {open &&
          rows.map((r, i) => {
            const gap = toggles.context > 0 && i > 0 && r.line > rows[i - 1]!.line + 1;
            if (!r.m) {
              return (
                <div class={`sr-row sr-context ${gap ? 'gap' : ''}`} key={`c${r.line}`}>
                  <span class="sr-line">{r.line}</span>
                  <span class="sr-text">{r.text}</span>
                </div>
              );
            }
            const m = r.m;
            const id = idOf(f.path, m);
            const off = excluded.has(id);
            return (
              <div class={`sr-row ${gap ? 'gap' : ''} ${off && replaceMode ? 'off' : ''}`} key={id}>
                {replaceMode && (
                  <input type="checkbox" aria-label={`Replace the match on line ${m.line}`} checked={!off} onChange={() => setExcluded(flipSet(excluded, [id], !off))} />
                )}
                <button class="sr-go" title={`${f.path}:${m.line}:${m.col + 1}`} onClick={() => jump(f.path, m)}>
                  <span class="sr-line">{m.line}</span>
                  <span class="sr-text">
                    {m.before}
                    {replaceMode && !off && m.replacement !== undefined ? (
                      <>
                        <del>{m.text}</del>
                        {m.replacement && <ins>{m.replacement}</ins>}
                      </>
                    ) : (
                      <mark>{m.text}</mark>
                    )}
                    {m.after}
                  </span>
                </button>
              </div>
            );
          })}
      </div>
    );
  };

  const allCollapsed = !!results?.files.length && results.files.every((f) => collapsed.has(f.path));
  return (
    <>
      {confirming && (
        <Modal title="Replace in project" onClose={() => setConfirming(false)}>
          <p>
            Replace <b>{plural(chosenCount, 'match', 'matches')}</b> of <code>{shown.query}</code> in <b>{plural(chosen.length, 'file', 'files')}</b>
            {shown.replacement ? <> with <code>{shown.replacement}</code></> : <> with nothing (delete them)</>}?
          </p>
          <p class="muted small">The current state is saved in the history first, so you can restore any file from there. Collaborators’ edits are kept.</p>
          <div class="row end">
            <button class="btn" onClick={() => setConfirming(false)}>Cancel</button>
            <button class="btn primary" autoFocus disabled={working} onClick={() => replace(chosen.flat())}>
              {working && <Spinner />} Replace
            </button>
          </div>
        </Modal>
      )}
      <aside class="search-side" hidden={!props.open} aria-label="Search in project" onKeyDown={onKeyDown}>
        <div class="search-head">
          <span>Search</span>
          <span class="spacer" />
          {busy && <Spinner />}
          <button
            class="icon-btn"
            title={allCollapsed ? 'Expand all files' : 'Collapse all files'}
            aria-label={allCollapsed ? 'Expand all files' : 'Collapse all files'}
            disabled={!results?.files.length}
            onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(results!.files.map((f) => f.path)))}
          >
            <Icon name="outline" />
          </button>
          <button class="icon-btn" title="Close search (Esc)" aria-label="Close search" onClick={props.onClose}><Icon name="x" /></button>
        </div>
        <div class="search-form">
          <div class="search-rows">
            {ctx.canWrite && (
              <button class="search-expand" title={replacing ? 'Hide replace' : 'Show replace'} aria-label={replacing ? 'Hide replace' : 'Show replace'} aria-expanded={replacing} onClick={() => setReplacing(!replacing)}>
                <Icon name={replacing ? 'chevron-down' : 'chevron'} size={13} />
              </button>
            )}
            <div class="search-inputs">
              <div class={`search-box ${error ? 'invalid' : ''}`}>
                <input ref={input} value={query} maxLength={1000} placeholder="Search in all files" aria-label="Search in all files" spellcheck={false} onInput={(e) => setQuery(e.currentTarget.value)} onKeyDown={onQueryKey} />
                {toggle('caseSensitive', 'Aa', 'Match case', 'Alt-c')}
                {toggle('wholeWord', 'W', 'Whole words', 'Alt-w')}
                {toggle('regex', '.*', 'Regular expression', 'Alt-r')}
              </div>
              {replaceMode && (
                <div class="search-box">
                  <input value={replacement} maxLength={5000} placeholder="Replace with" aria-label="Replace with" spellcheck={false} title={toggles.regex ? '$1 or ${name} insert a group, $& the whole match, $$ a dollar sign' : undefined} onInput={(e) => setReplacement(e.currentTarget.value)} />
                  {toggle('preserveCase', 'AB', 'Keep the capitals of each match')}
                </div>
              )}
            </div>
          </div>
          <div class="search-more">
            <button class="search-filters" aria-expanded={filters} onClick={() => setFilters(!filters)}>
              <Icon name={filters ? 'chevron-down' : 'chevron'} size={11} /> Files{(include || exclude) && !filters ? ' (filtered)' : ''}
            </button>
            <label>
              Context
              <select value={toggles.context} aria-label="Context lines" onChange={(e) => {
                const context = Number(e.currentTarget.value);
                setToggles((t) => ({ ...t, context }));
              }}>
                {[0, 1, 2, 3, 5].map((n) => <option value={n}>{n}</option>)}
              </select>
            </label>
          </div>
          {filters && (
            <div class="search-globs">
              <input value={include} placeholder="Include, e.g. *.tex, chapters/" aria-label="Files to include" spellcheck={false} onInput={(e) => setInclude(e.currentTarget.value)} />
              <input value={exclude} placeholder="Exclude, e.g. *.bib, old/" aria-label="Files to exclude" spellcheck={false} onInput={(e) => setExclude(e.currentTarget.value)} />
            </div>
          )}
          {replaceMode && !!results?.total && (
            <button class="btn primary small" disabled={!chosenCount || working || !upToDate} onClick={() => setConfirming(true)}>
              Replace {plural(chosenCount, 'match', 'matches')} in {plural(chosen.length, 'file', 'files')}…
            </button>
          )}
        </div>
        {done && (
          <div class={`search-note ${done.stale.length || done.skipped.length ? 'warn' : ''}`} role="status">
            {done.replaced > 0 ? <>Replaced {plural(done.replaced, 'match', 'matches')} in {plural(done.files.length, 'file', 'files')}. </> : <>Nothing was replaced. </>}
            {done.stale.length > 0 && <>{plural(done.stale.length, 'match', 'matches')} had changed in the meantime and {done.stale.length === 1 ? 'was' : 'were'} left alone. </>}
            {done.skipped.map((s) => <>{s.path}: {s.reason}. </>)}
            {done.replaced > 0 && <button class="link" onClick={() => ctx.setHistory(true)}>Undo from History</button>}
          </div>
        )}
        <div class="search-summary" role="status">
          {error ? <span class="search-error">{error}</span>
            : results ? (results.total ? `${results.truncated ? 'First ' : ''}${plural(results.total, 'result', 'results')} in ${plural(results.files.length, 'file', 'files')}` : results.truncated ? 'Nothing found before the search limit' : 'No results')
            : !query ? <span class="muted">Searches every text file, including unsaved edits.</span> : null}
          {results?.truncated && <div class="muted small">The search stopped at a limit. Narrow it down to see everything.</div>}
        </div>
        <div class={`search-results ${replaceMode ? 'replacing' : ''}`} ref={list}>{results?.files.map(renderFile)}</div>
      </aside>
    </>
  );
}
