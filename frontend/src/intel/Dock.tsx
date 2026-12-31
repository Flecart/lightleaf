import { useEffect, useMemo, useState } from 'preact/hooks';
import { Icon, Modal, toast } from '../ui';
import { BibPanel } from './BibPanel';
import { checkFile, Problem } from './lint';
import { Location, locations, planRename, Target } from './nav';
import { lineOf } from './project';
import { DockTab, Intel, Prefs, useIntel } from './store';

/** Toggles in the editor's header. */
export function IntelButtons({ intel }: { intel: Intel }) {
  useIntel(intel);
  if (intel.index.paths().length === 0) return null;
  const serious = intel.problems.filter((p) => p.severity !== 'info').length;
  const errors = intel.problems.some((p) => p.severity === 'error');
  const toggle = (tab: DockTab) => intel.set({ dock: intel.dock === tab ? null : tab });
  return (
    <>
      <div class="spacer" />
      <button class={`btn small ${intel.dock === 'problems' ? 'active' : ''}`} aria-label={serious ? `Problems ${serious}` : 'Problems'} title="Problems found in the sources (no compile needed)" onClick={() => toggle('problems')}>
        <Icon name="checks" size={14} /> <span class="head-label">Problems</span>
        {serious > 0 && <span class={`count ${errors ? 'error' : 'warn'}`}>{serious}</span>}
      </button>
      <button class={`btn small ${intel.dock === 'bibliography' ? 'active' : ''}`} aria-label="Bibliography" title="Browse, add and cite bibliography entries" onClick={() => toggle('bibliography')}>
        <Icon name="book" size={14} /> <span class="head-label">Bibliography</span>
      </button>
    </>
  );
}

const TABS: [DockTab, string][] = [['problems', 'Problems'], ['references', 'References'], ['bibliography', 'Bibliography']];

/** The panel to the right of the editor, and the rename dialog. */
export function IntelDock({ intel, path }: { intel: Intel; path: string | null }) {
  useIntel(intel);
  return (
    <>
      {intel.dock && (
        <aside class="intel-dock" aria-label="Project index">
          <div class="intel-tabs" role="tablist">
            {TABS.filter(([id]) => id !== 'references' || intel.results).map(([id, name]) => (
              <button key={id} role="tab" aria-selected={intel.dock === id} class={intel.dock === id ? 'active' : ''} onClick={() => intel.set({ dock: id })}>{name}</button>
            ))}
            <div class="spacer" />
            <button class="icon-btn" aria-label="Close panel" onClick={() => intel.set({ dock: null })}><Icon name="x" /></button>
          </div>
          {intel.dock === 'problems' && <Problems intel={intel} path={path} />}
          {intel.dock === 'references' && intel.results && <References intel={intel} target={intel.results.target} />}
          {intel.dock === 'bibliography' && <BibPanel intel={intel} path={path} />}
        </aside>
      )}
      {intel.renaming && <RenameDialog key={`${intel.renaming.path}:${intel.renaming.from}`} intel={intel} target={intel.renaming} />}
    </>
  );
}

// ---- problems -----------------------------------------------------------------------------------

const RULES: Record<string, string> = {
  dots: 'Three periods', quotes: 'Straight quotes', tie: 'Missing “~” before a number or citation', footnote: 'Space before a footnote', 'repeated-word': 'Repeated words',
};
const SWITCHES: [keyof Prefs, string][] = [
  ['checks', 'Check the sources while editing'],
  ['style', 'Remarks on typography'],
  ['unused', 'Labels and entries nobody uses'],
  ['preview', 'Preview the equation at the cursor'],
];
const FIRST = 100;

function byFile(list: Problem[]): [string, Problem[]][] {
  const out = new Map<string, Problem[]>();
  for (const p of list) out.set(p.path, [...(out.get(p.path) ?? []), p]);
  return [...out];
}

/** The same problem in the current text (it may have moved since the list was made). */
function current(intel: Intel, p: Problem): Problem | undefined {
  return checkFile(intel.index, p.path, intel.prefs)
    .filter((x) => x.code === p.code && x.message === p.message)
    .sort((a, b) => Math.abs(a.from - p.from) - Math.abs(b.from - p.from))[0];
}

function Problems({ intel, path }: { intel: Intel; path: string | null }) {
  const [onlyFile, setOnlyFile] = useState(false);
  const [settings, setSettings] = useState(false);
  const { prefs } = intel;
  const list = intel.problems.filter((p) => !onlyFile || p.path === path);
  const serious = list.filter((p) => p.severity !== 'info');
  const style = list.filter((p) => p.severity === 'info' && !p.quiet);
  const unused = list.filter((p) => p.quiet);
  const rules = [...new Set(style.map((p) => p.code))];
  const skipped = intel.index.skipped;

  const fix = async (p: Problem) => {
    try {
      await intel.change(p.path, () => current(intel, p)?.fix?.edits ?? []);
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };
  const fixAll = async (code: string) => {
    const paths = [...new Set(style.filter((p) => p.code === code).map((p) => p.path))];
    try {
      await intel.apply(() => paths.map((x) => ({ path: x, edits: checkFile(intel.index, x, prefs).filter((p) => p.code === code).flatMap((p) => p.fix?.edits ?? []) })));
      toast(`Fixed in ${paths.length} ${paths.length === 1 ? 'file' : 'files'}`, 'success');
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };
  const row = (p: Problem) => (
    <li key={`${p.path}:${p.from}:${p.code}`} class={`intel-row ${p.severity}`} onClick={() => intel.goto(p)}>
      <span class="intel-dot" aria-label={p.severity} />
      <span class="intel-msg">{p.message}</span>
      {p.fix && intel.host.canWrite && <button class="btn small" title={p.fix.title} onClick={(e) => { e.stopPropagation(); void fix(p); }}>Fix</button>}
      <span class="intel-line">{p.line}</span>
    </li>
  );
  const files = (l: Problem[]) => byFile(l).map(([file, ps]) => (
    <section key={file}>
      <h4 class="intel-file" title={file}>{file}</h4>
      <ul>{ps.slice(0, FIRST).map(row)}</ul>
      {ps.length > FIRST && <p class="intel-more">and {ps.length - FIRST} more</p>}
    </section>
  ));

  return (
    <div class="intel-body">
      <div class="intel-bar">
        <label class="intel-check"><input type="checkbox" checked={onlyFile} onChange={(e) => setOnlyFile(e.currentTarget.checked)} /> This file only</label>
        <div class="spacer" />
        <button class={`btn small ${settings ? 'active' : ''}`} aria-expanded={settings} onClick={() => setSettings(!settings)}><Icon name="settings" size={14} /> Options</button>
      </div>
      {settings && (
        <div class="intel-settings">
          {SWITCHES.map(([key, name]) => (
            <label key={key} class="intel-check">
              <input type="checkbox" checked={prefs[key]} disabled={!prefs.checks && (key === 'style' || key === 'unused')} onChange={(e) => intel.setPrefs({ [key]: e.currentTarget.checked })} /> {name}
            </label>
          ))}
        </div>
      )}
      <div class="intel-scroll">
        {!prefs.checks && <p class="intel-empty">Checks are off. Turn them on under Options.</p>}
        {prefs.checks && intel.ready && list.length === 0 && <p class="intel-empty">Nothing found in the sources.</p>}
        {files(serious)}
        {rules.map((code) => {
          const ps = style.filter((p) => p.code === code);
          return (
            <details key={code} class="intel-group">
              <summary>
                <Icon name="chevron" size={12} /> {RULES[code] ?? code} <span class="intel-n">{ps.length}</span>
                <span class="spacer" />
                {intel.host.canWrite && ps.length > 1 && <button class="btn small" onClick={(e) => { e.preventDefault(); void fixAll(code); }}>Fix all</button>}
              </summary>
              {files(ps)}
            </details>
          );
        })}
        {unused.length > 0 && (
          <details class="intel-group">
            <summary><Icon name="chevron" size={12} /> Never used <span class="intel-n">{unused.length}</span></summary>
            {files(unused)}
          </details>
        )}
        {skipped.length > 0 && <p class="intel-more">Too large to check: {skipped.join(', ')}. Rules that need the whole document are off.</p>}
      </div>
    </div>
  );
}

// ---- references ---------------------------------------------------------------------------------

const KINDS: Record<Target['kind'], string> = { label: 'Label', cite: 'Citation', command: 'Command', env: 'Environment', file: 'File' };
const shown = (t: Target) => (t.kind === 'command' && !t.path.endsWith('.typ') ? `\\${t.name}` : t.name);

function References({ intel, target }: { intel: Intel; target: Target }) {
  const { version } = intel.index;
  const found = useMemo(() => locations(intel.index, target), [target, version]);
  const files = new Map<string, Location[]>();
  for (const l of found) files.set(l.path, [...(files.get(l.path) ?? []), l]);
  const uses = found.filter((l) => !l.definition).length;
  return (
    <div class="intel-body">
      <div class="intel-bar">
        <span class="intel-what">{KINDS[target.kind]} <code>{shown(target)}</code></span>
        <div class="spacer" />
        {intel.host.canWrite && found.length > 0 && <button class="btn small" onClick={() => intel.set({ renaming: target })}><Icon name="edit" size={14} /> Rename</button>}
      </div>
      <div class="intel-scroll">
        <p class="intel-more">{uses} {uses === 1 ? 'use' : 'uses'} in {files.size} {files.size === 1 ? 'file' : 'files'}</p>
        {[...files].map(([file, list]) => {
          const scan = intel.index.get(file)!;
          return (
            <section key={file}>
              <h4 class="intel-file" title={file}>{file}</h4>
              <ul>
                {list.sort((a, b) => a.from - b.from).slice(0, 500).map((l) => {
                  const start = scan.text.lastIndexOf('\n', l.from - 1) + 1;
                  const nl = scan.text.indexOf('\n', l.to);
                  const lead = Math.max(start, l.from - 40);
                  return (
                    <li key={l.from} class="intel-row" onClick={() => intel.goto(l)}>
                      <span class="intel-excerpt">
                        {lead > start ? '…' : ''}{scan.text.slice(lead, l.from).trimStart()}<mark>{scan.text.slice(l.from, l.to)}</mark>{scan.text.slice(l.to, Math.min(nl < 0 ? scan.text.length : nl, l.to + 80))}
                      </span>
                      {l.definition && <span class="intel-tag">definition</span>}
                      <span class="intel-line">{lineOf(scan, l.from)}</span>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>
    </div>
  );
}

// ---- rename -------------------------------------------------------------------------------------

function RenameDialog({ intel, target }: { intel: Intel; target: Target }) {
  const [name, setName] = useState(target.name);
  const [busy, setBusy] = useState(false);
  useEffect(() => void intel.refresh(), [intel]);
  const close = () => {
    intel.set({ renaming: null });
    intel.host.view()?.focus();
  };
  const wanted = name.trim().replace(target.kind === 'command' ? /^\\/ : /^$/, '');
  const plan = planRename(intel.index, target, wanted);
  const places = useMemo(() => locations(intel.index, target), [target, intel.index.version]);
  const files = new Set(places.map((p) => p.path));
  const submit = async (e: Event) => {
    e.preventDefault();
    if (plan.error !== null || busy) return;
    setBusy(true);
    try {
      await intel.apply(() => {
        const p = planRename(intel.index, target, wanted);
        if (p.error) throw new Error(p.error);
        return p.files;
      });
      toast(`Renamed in ${plan.count} ${plan.count === 1 ? 'place' : 'places'}`, 'success');
      intel.set({ results: null, dock: intel.dock === 'references' ? null : intel.dock });
      close();
    } catch (err: any) {
      toast(err.message, 'error');
      setBusy(false);
    }
  };
  return (
    <Modal title={`Rename ${KINDS[target.kind].toLowerCase()}`} onClose={close}>
      <form class="stack" onSubmit={submit}>
        <input autoFocus aria-label="New name" spellcheck={false} value={name} onFocus={(e) => e.currentTarget.select()} onInput={(e) => setName(e.currentTarget.value)} />
        {plan.error ? <p class="intel-error">{plan.error}</p> : null}
        {plan.warning && <p class="intel-warning">{plan.warning}.</p>}
        <p class="muted small">
          {places.length} {places.length === 1 ? 'place' : 'places'} in {files.size === 1 ? [...files][0] : `${files.size} files: ${[...files].slice(0, 6).join(', ')}${files.size > 6 ? ', …' : ''}`}. Comments and verbatim text stay as they are.
        </p>
        <div class="row end">
          <button type="button" class="btn" onClick={close}>Cancel</button>
          <button class="btn primary" disabled={plan.error !== null || busy}>Rename</button>
        </div>
      </form>
    </Modal>
  );
}
