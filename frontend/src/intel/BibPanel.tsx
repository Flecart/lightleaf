import { useMemo, useState } from 'preact/hooks';
import { post } from '../api';
import { Icon, Modal, toast } from '../ui';
import {
  balanced, BibEntry, duplicates, ENTRY_TYPES, field, formatEntry, innerValue, matches, missingFields, parseBib, shortAuthors, suggestKey, tidyEdits, venue, year,
} from './bib';
import { appendEdit, citationInsert, findEntry, mergeEdits, PlacedEntry, removeEdit } from './bibEdits';
import { citedKeys } from './lint';
import { planRename, Target } from './nav';
import type { Intel } from './store';

type Sort = 'file' | 'key' | 'author' | 'year' | 'title';
type Filter = 'all' | 'cited' | 'unused' | 'incomplete' | 'duplicates';

const PAGE = 100;
const NEW_FILE = 'references.bib';
/** What may stand in a citation key for both BibTeX and biber. */
const KEY = /^[^\s,{}()"#%~\\=']+$/;

const report = (e: any) => toast(e.message, 'error');

export function BibPanel({ intel, path }: { intel: Intel; path: string | null }) {
  const { index } = intel;
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<Sort>('file');
  const [filter, setFilter] = useState<Filter>('all');
  const [file, setFile] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [editing, setEditing] = useState<PlacedEntry | 'new' | null>(null);
  const [pasting, setPasting] = useState(false);
  const canWrite = intel.host.canWrite;

  const files = index.paths().filter((p) => p.endsWith('.bib')).sort();
  const all = index.allEntries();
  const cited = citedKeys(index);
  const isCited = (e: BibEntry) => !cited || cited.has(e.key);
  const groups = useMemo(() => duplicates(index.allEntries()), [index.version]);

  const list = useMemo(() => {
    const picked = index.allEntries().filter(({ entry, path: p }) =>
      (!file || p === file) && matches(entry, query)
      && (filter === 'all' || (filter === 'cited' ? isCited(entry) : filter === 'unused' ? !isCited(entry) : filter === 'incomplete' ? missingFields(entry).length > 0 : true)),
    );
    const by: Record<Sort, (e: PlacedEntry) => string> = {
      file: () => '', key: (e) => e.entry.key, author: (e) => shortAuthors(e.entry), year: (e) => year(e.entry), title: (e) => field(e.entry, 'title'),
    };
    if (sort === 'file') return picked;
    return [...picked].sort((a, b) => (sort === 'year' ? -1 : 1) * by[sort](a).localeCompare(by[sort](b), undefined, { sensitivity: 'base', numeric: true }));
  }, [index.version, query, sort, filter, file]);

  const cite = (e: BibEntry) => {
    const view = intel.host.view();
    if (!view || !path || !/\.(tex|ltx|typ|md|markdown)$/i.test(path)) {
      toast('Open the document to cite in first', 'info');
      return;
    }
    const pos = view.state.selection.main.head;
    const insert = citationInsert(index, path, view.state.doc.toString(), pos, e.key);
    view.dispatch({ changes: { from: pos, insert }, selection: { anchor: pos + insert.length }, userEvent: 'input.complete', scrollIntoView: true });
    view.focus();
  };

  const tidy = async () => {
    const targets = file ? [file] : files;
    const plan = () => targets.map((p) => ({ path: p, edits: tidyEdits(index.get(p)!.text, index.get(p)!.bib!) }));
    const n = plan().reduce((sum, f) => sum + f.edits.length, 0);
    if (n === 0) return toast('Already tidy', 'info');
    if (!confirm(`Format ${targets.join(', ')}? Values stay the same; names, indentation and spacing change.`)) return;
    await intel.apply(plan).then(() => toast('Bibliography formatted', 'success')).catch(report);
  };

  const merge = (keep: PlacedEntry, group: PlacedEntry[]) => {
    const drop = group.filter((g) => g !== keep);
    if (!confirm(`Keep “${keep.entry.key}” and delete ${drop.length === 1 ? 'the other entry' : `the ${drop.length} other entries`}? Citations change to “${keep.entry.key}”.`)) return;
    intel.apply(() => mergeEdits(index, keep, drop)).then(() => toast('Entries merged', 'success')).catch(report);
  };

  const row = (x: PlacedEntry, group?: PlacedEntry[]) => {
    const e = x.entry;
    const missing = missingFields(e);
    return (
      <li key={`${x.path}:${e.from}`} class="intel-entry">
        <div class="intel-title">{field(e, 'title') || <em>No title</em>}</div>
        <div class="intel-dim">{[shortAuthors(e), year(e), venue(e)].filter(Boolean).join(' · ') || e.type}</div>
        <div class="intel-entry-foot">
          <code title={`${e.key} in ${x.path}`}>{e.key}</code>
          {missing.length > 0 && <span class="intel-tag warn" title={`An @${e.type} entry needs: ${missing.join(', ')}`}>no {missing.join(', ')}</span>}
          {!isCited(e) && <span class="intel-tag">not cited</span>}
          {files.length > 1 && !file && <span class="intel-tag">{x.path}</span>}
          <span class="intel-entry-actions">
            {group && canWrite && <button class="btn small" onClick={() => merge(x, group)}>Keep this</button>}
            <button class="icon-btn" title="Show in the .bib file" aria-label={`Show ${e.key} in the file`} onClick={() => intel.goto({ path: x.path, from: e.keyFrom, to: e.keyTo })}><Icon name="file" size={14} /></button>
            {canWrite && <button class="icon-btn" title="Edit" aria-label={`Edit ${e.key}`} onClick={() => setEditing(x)}><Icon name="edit" size={14} /></button>}
            {canWrite && <button class="btn small" title="Insert a citation at the cursor" aria-label={`Cite ${e.key}`} onClick={() => cite(e)}>Cite</button>}
          </span>
        </div>
      </li>
    );
  };

  const visible = groups.filter((g) => g.some((x) => list.includes(x)));
  return (
    <div class="intel-body">
      <div class="intel-bar">
        <input type="search" class="intel-search" aria-label="Search the bibliography" placeholder="Author, title, year or key" value={query} onInput={(e) => { setQuery(e.currentTarget.value); setLimit(PAGE); }} />
      </div>
      <div class="intel-bar">
        <select aria-label="Show" value={filter} onChange={(e) => setFilter(e.currentTarget.value as Filter)}>
          <option value="all">All entries ({all.length})</option>
          <option value="cited">Cited</option>
          <option value="unused">Not cited</option>
          <option value="incomplete">Missing fields</option>
          <option value="duplicates">Duplicates ({groups.length})</option>
        </select>
        <select aria-label="Sort by" value={sort} onChange={(e) => setSort(e.currentTarget.value as Sort)}>
          <option value="file">File order</option>
          <option value="author">By author</option>
          <option value="year">Newest first</option>
          <option value="title">By title</option>
          <option value="key">By key</option>
        </select>
        {files.length > 1 && (
          <select aria-label="File" value={file} onChange={(e) => setFile(e.currentTarget.value)}>
            <option value="">All files</option>
            {files.map((f) => <option value={f}>{f}</option>)}
          </select>
        )}
      </div>
      {canWrite && (
        <div class="intel-bar">
          <button class="btn small primary" onClick={() => setEditing('new')}>Add entry</button>
          <button class="btn small" onClick={() => setPasting(true)}>Paste BibTeX</button>
          <div class="spacer" />
          {files.length > 0 && <button class="btn small" title="Align fields and unify the layout" onClick={tidy}>Tidy up</button>}
        </div>
      )}
      <div class="intel-scroll">
        {filter === 'duplicates'
          ? visible.map((g, i) => <section key={i} class="intel-dup"><ul>{g.map((x) => row(x, g))}</ul></section>)
          : <ul>{list.slice(0, limit).map((x) => row(x))}</ul>}
        {(filter === 'duplicates' ? visible : list).length === 0 && (
          <p class="intel-empty">{all.length === 0 ? 'No bibliography entries yet.' : filter === 'duplicates' ? 'No duplicates.' : 'No entry matches.'}</p>
        )}
        {filter !== 'duplicates' && list.length > limit && <button class="btn small intel-show-more" onClick={() => setLimit(limit + PAGE * 2)}>Show more ({list.length - limit})</button>}
      </div>
      {editing && <EntryForm intel={intel} files={files} entry={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      {pasting && <PasteDialog intel={intel} files={files} onClose={() => setPasting(false)} />}
    </div>
  );
}

/** Adds entries to a `.bib` file, creating it when the project has none. */
async function addEntries(intel: Intel, target: string, entries: string[]) {
  if (!intel.index.get(target)) {
    await post(`/api/projects/${intel.projectId}/files`, { path: target, kind: 'file', content: `${entries.join('\n\n')}\n` });
    await intel.refresh();
    return;
  }
  await intel.change(target, () => [appendEdit(intel.index.get(target)!.text, entries)]);
}

function FileChoice(props: { files: string[]; value: string; onChange: (f: string) => void }) {
  if (props.files.length === 0) return <p class="muted small">The project has no .bib file; <code>{NEW_FILE}</code> will be created. Load it with <code>\bibliography</code> or <code>\addbibresource</code>.</p>;
  if (props.files.length === 1) return null;
  return (
    <label class="intel-field"><span>File</span>
      <select value={props.value} onChange={(e) => props.onChange(e.currentTarget.value)}>{props.files.map((f) => <option value={f}>{f}</option>)}</select>
    </label>
  );
}

interface Row {
  name: string;
  value: string;
  /** Value as it stood in the file; kept when the value is not changed. */
  raw: string | null;
  /** A macro or `#` expression, shown and stored as written. */
  expression: boolean;
}

function EntryForm(props: { intel: Intel; files: string[]; entry: PlacedEntry | null; onClose: () => void }) {
  const { intel, entry: old } = props;
  const [type, setType] = useState(old?.entry.type ?? 'article');
  const [key, setKey] = useState(old?.entry.key ?? '');
  const [rows, setRows] = useState<Row[]>(() => (old?.entry.fields ?? []).map((f) => {
    const inner = innerValue(f.raw);
    return { name: f.name, value: inner ?? f.raw, raw: f.raw, expression: inner === null };
  }));
  const [extra, setExtra] = useState('');
  const [target, setTarget] = useState(old?.path ?? props.files[0] ?? NEW_FILE);
  const [renameCites, setRenameCites] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const spec = ENTRY_TYPES[type] ?? { label: type, required: [], optional: [] };
  const value = (name: string) => rows.find((r) => r.name === name)?.value ?? '';
  const required = spec.required.map((alt) => alt.split('|').find((n) => value(n)) ?? alt.split('|')[0]!);
  const names = [...new Set([...required, ...spec.optional.filter((n) => !(n === 'year' && required.includes('date'))), ...rows.map((r) => r.name)])];
  const taken = (k: string) => k !== old?.entry.key && intel.index.allEntries().some((e) => e.entry.key.toLowerCase() === k.toLowerCase());
  const suggestion = suggestKey(value('author') || value('editor'), value('year') || value('date'), value('title'), taken);
  const newKey = key.trim() || suggestion;
  const uses = old ? intel.index.paths().reduce((n, p) => n + intel.index.get(p)!.cites.filter((c) => c.name === old.entry.key).length, 0) : 0;

  const set = (name: string, v: string) =>
    setRows((rs) => (rs.some((r) => r.name === name) ? rs.map((r) => (r.name === name ? { ...r, value: v } : r)) : [...rs, { name, value: v, raw: null, expression: false }]));

  const build = (): string | null => {
    if (!KEY.test(newKey)) return setError('The key cannot contain spaces, commas, quotes, braces or \\ # % ~ ='), null;
    if (taken(newKey)) return setError(`The key “${newKey}” is already used`), null;
    const fields = names.flatMap((name) => {
      const r = rows.find((x) => x.name === name);
      if (!r || !r.value.trim()) return [];
      if (r.expression) return [{ name, raw: r.value.trim() }];
      if (r.raw !== null && innerValue(r.raw) === r.value) return [{ name, raw: r.raw }];
      return [{ name, raw: `{${r.value.trim()}}` }];
    });
    const bad = rows.find((r) => !r.expression && !balanced(r.value));
    if (bad) return setError(`The braces in “${bad.name}” do not match`), null;
    if (!value('title').trim()) return setError('Give the entry a title'), null;
    const text = formatEntry(type, newKey, fields);
    const check = parseBib(text);
    if (check.entries.length !== 1 || check.errors.length > 0) return setError(check.errors[0]?.message ?? 'BibTeX cannot read this entry'), null;
    return text;
  };

  const run = async (f: () => Promise<void>, done: string) => {
    setBusy(true);
    try {
      await f();
      toast(done, 'success');
      props.onClose();
    } catch (e: any) {
      setError(e.message);
      setBusy(false);
    }
  };

  const save = (e: Event) => {
    e.preventDefault();
    intel.sync();
    const text = build();
    if (text === null) return;
    if (!old) return void run(() => addEntries(intel, target, [text]), `Added ${newKey}`);
    void run(async () => {
      let place = old;
      if (newKey !== old.entry.key && renameCites) {
        const t: Target = { kind: 'cite', name: old.entry.key, path: old.path, from: old.entry.keyFrom, to: old.entry.keyTo, definition: true };
        await intel.apply(() => {
          const plan = planRename(intel.index, t, newKey);
          if (plan.error) throw new Error(plan.error);
          return plan.files;
        });
        place = { ...old, entry: { ...old.entry, key: newKey } };
      }
      await intel.change(old.path, () => {
        const now = findEntry(intel.index, place);
        if (!now) throw new Error('Somebody changed or removed this entry');
        return [{ from: now.from, to: now.to, insert: text }];
      });
    }, `Saved ${newKey}`);
  };

  const remove = () => {
    if (!old || !confirm(`Delete “${old.entry.key}”${uses > 0 ? `? It is cited ${uses} ${uses === 1 ? 'time' : 'times'}.` : '?'}`)) return;
    void run(() => intel.change(old.path, () => {
      const now = findEntry(intel.index, old);
      return now ? [removeEdit(intel.index.get(old.path)!.text, now)] : [];
    }), `Deleted ${old.entry.key}`);
  };

  const addField = () => {
    const name = extra.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_:+-]*$/.test(name)) return setError('Field names consist of letters, digits and -');
    if (!names.includes(name)) setRows([...rows, { name, value: '', raw: null, expression: false }]);
    setExtra('');
  };

  return (
    <Modal title={old ? 'Edit entry' : 'Add entry'} onClose={props.onClose} wide>
      <form class="intel-form" onSubmit={save}>
        {!old && <FileChoice files={props.files} value={target} onChange={setTarget} />}
        <label class="intel-field"><span>Type</span>
          <select value={type} onChange={(e) => setType(e.currentTarget.value)}>
            {!ENTRY_TYPES[type] && <option value={type}>@{type}</option>}
            {Object.entries(ENTRY_TYPES).map(([t, s]) => <option value={t}>{s.label} (@{t})</option>)}
          </select>
        </label>
        <label class="intel-field"><span>Key</span>
          <input spellcheck={false} class="mono" placeholder={suggestion} value={key} onInput={(e) => { setKey(e.currentTarget.value); setError(''); }} />
        </label>
        {old && newKey !== old.entry.key && uses > 0 && (
          <label class="intel-check indent"><input type="checkbox" checked={renameCites} onChange={(e) => setRenameCites(e.currentTarget.checked)} /> Change the {uses} {uses === 1 ? 'citation' : 'citations'} of {old.entry.key} too</label>
        )}
        {names.map((name) => {
          const r = rows.find((x) => x.name === name);
          return (
            <label key={name} class="intel-field"><span>{name}{required.includes(name) && <b title="Required" aria-hidden="true"> *</b>}</span>
              <input
                class={r?.expression ? 'mono' : ''} spellcheck={name === 'title'} value={r?.value ?? ''}
                placeholder={name === 'author' ? 'Last, First and Last, First' : ''} title={r?.expression ? 'BibTeX expression, stored as written' : ''}
                onInput={(e) => { set(name, e.currentTarget.value); setError(''); }}
              />
            </label>
          );
        })}
        <div class="intel-field"><span />
          <div class="row">
            <input aria-label="Another field" placeholder="Another field, e.g. abstract" value={extra} onInput={(e) => setExtra(e.currentTarget.value)} onKeyDown={(e) => e.key === 'Enter' && extra.trim() && (e.preventDefault(), addField())} />
            <button type="button" class="btn" disabled={!extra.trim()} onClick={addField}>Add field</button>
          </div>
        </div>
        {error && <p class="intel-error" role="alert">{error}</p>}
        <div class="row">
          {old && <button type="button" class="btn danger" disabled={busy} onClick={remove}>Delete</button>}
          <div class="spacer" />
          <button type="button" class="btn" onClick={props.onClose}>Cancel</button>
          <button class="btn primary" disabled={busy}>{old ? 'Save' : 'Add'}</button>
        </div>
      </form>
    </Modal>
  );
}

function PasteDialog(props: { intel: Intel; files: string[]; onClose: () => void }) {
  const { intel } = props;
  const [text, setText] = useState('');
  const [target, setTarget] = useState(props.files[0] ?? NEW_FILE);
  const [flipped, setFlipped] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const bib = useMemo(() => parseBib(text), [text]);
  const all = intel.index.allEntries();

  const rows = useMemo(() => {
    const used = new Set(all.map((e) => e.entry.key.toLowerCase()));
    return bib.entries.map((entry) => {
      // keep: the same key alone is not the same work; the new entry gets another key below.
      const probe = { entry: { ...entry, key: `\u0000${entry.from}` }, path: '' };
      const twin = duplicates([...all, probe]).find((g) => g.includes(probe))?.find((x) => x !== probe);
      let key = entry.key;
      for (let n = 0; used.has(key.toLowerCase()); n++) key = entry.key + (n < 26 ? String.fromCharCode(97 + n) : n);
      used.add(key.toLowerCase());
      const broken = bib.errors.some((x) => x.from >= entry.from && x.from < entry.to);
      return { entry, key, broken, twin: twin?.entry.key ?? null };
    });
  }, [bib, intel.index.version]);
  const chosen = rows.filter((r, i) => !r.broken && (r.twin === null) !== flipped.has(i));

  const add = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    try {
      await addEntries(intel, target, chosen.map((r) => formatEntry(r.entry.type, r.key, r.entry.fields)));
      toast(`Added ${chosen.length} ${chosen.length === 1 ? 'entry' : 'entries'}`, 'success');
      props.onClose();
    } catch (err) {
      report(err);
      setBusy(false);
    }
  };
  const flip = (i: number) => setFlipped((s) => {
    const next = new Set(s);
    if (!next.delete(i)) next.add(i);
    return next;
  });
  return (
    <Modal title="Paste BibTeX" onClose={props.onClose} wide>
      <form class="intel-form" onSubmit={add}>
        <FileChoice files={props.files} value={target} onChange={setTarget} />
        <textarea autoFocus class="mono" rows={9} spellcheck={false} aria-label="BibTeX" placeholder={'@article{key,\n  title = {…},\n}'} value={text} onInput={(e) => { setText(e.currentTarget.value); setFlipped(new Set()); }} />
        <ul class="intel-paste">
          {rows.map((r, i) => (
            <li key={i}>
              <label class="intel-check">
                <input type="checkbox" disabled={r.broken} checked={chosen.includes(r)} onChange={() => flip(i)} />
                <span><code>{r.key}</code> {field(r.entry, 'title')}
                  {r.twin && <span class="intel-tag warn">already there as {r.twin}</span>}
                  {!r.twin && r.key !== r.entry.key && <span class="intel-tag">{r.entry.key} is taken</span>}
                </span>
              </label>
            </li>
          ))}
        </ul>
        {bib.errors.map((x, i) => <p key={i} class="intel-error">{x.message}</p>)}
        {text.trim() && rows.length === 0 && bib.errors.length === 0 && <p class="intel-error">No BibTeX entry in this text</p>}
        <div class="row end">
          <button type="button" class="btn" onClick={props.onClose}>Cancel</button>
          <button class="btn primary" disabled={busy || chosen.length === 0}>{chosen.length > 1 ? `Add ${chosen.length} entries` : 'Add entry'}</button>
        </div>
      </form>
    </Modal>
  );
}
