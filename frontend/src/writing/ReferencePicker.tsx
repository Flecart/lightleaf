import { useEffect, useRef, useState } from 'preact/hooks';
import type { EditorView } from '@codemirror/view';
import { outline } from '../editor/lang';
import { insertInline } from './commands';
import type { Dialect } from './dialect';

interface RefItem {
  value: string;
  /** Heading, caption, or authors and title. */
  detail: string;
}

/** The labels and bibliography entries of the project (see `intel/complete.ts`). */
export interface RefSource {
  labels(): RefItem[];
  citations(): RefItem[];
}

interface Props {
  dialect: Dialect;
  view: () => EditorView | null;
  refs: RefSource;
  pages: () => string[];
  needPackage: (pkg: string, what: string) => void;
  close: (refocus: boolean) => void;
}

const CITE = ['cite', 'citep', 'citet', 'parencite', 'textcite', 'autocite', 'footcite', 'nocite'];
const REF = ['ref', 'eqref', 'cref', 'Cref', 'autoref', 'pageref', 'nameref'];
const PACKAGES: Record<string, string> = {
  citep: 'natbib', citet: 'natbib', parencite: 'biblatex', textcite: 'biblatex', autocite: 'biblatex', footcite: 'biblatex',
  eqref: 'amsmath', cref: 'cleveref', Cref: 'cleveref', autoref: 'hyperref', nameref: 'hyperref',
};

const remembered = (key: string, init: string) => localStorage.getItem(key) ?? init;
const slug = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s+/g, '-');

/** Search the bibliography and the labels, and insert a citation or a cross-reference. */
export function ReferencePicker(props: Props) {
  const { dialect } = props;
  const [tab, setTab] = useState(() => remembered('ll-ref-tab', 'cite'));
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<string[]>([]);
  const [active, setActive] = useState(0);
  const [cite, setCite] = useState(() => remembered('ll-cite-command', 'cite'));
  const [ref, setRef] = useState(() => remembered('ll-ref-command', 'ref'));
  const [, poll] = useState(0);
  const list = useRef<HTMLUListElement>(null);

  // keep: the bibliography is read in the background on first use, so look again until it is there.
  useEffect(() => {
    const t = setInterval(() => poll((n) => n + 1), 400);
    return () => clearInterval(t);
  }, []);

  const text = props.view()?.state.doc.toString() ?? '';
  const targets = (): { value: string; label: string; detail?: string }[] => {
    if (tab === 'cite') return props.refs.citations().map((r) => ({ ...r, label: r.value }));
    if (dialect !== 'markdown') return props.refs.labels().map((r) => ({ ...r, label: r.value }));
    return [
      ...outline('x.md', text).map((h) => ({ value: `[${h.title}](#${slug(h.title)})`, label: `# ${h.title}` })),
      ...props.pages().map((p) => ({ value: `[[${p.replace(/\.(md|markdown)$/i, '')}]]`, label: p })),
    ];
  };
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const all = targets();
  const items = all.filter((t) => words.every((w) => `${t.label} ${t.detail ?? ''}`.toLowerCase().includes(w))).slice(0, 200);
  const at = Math.min(active, Math.max(0, items.length - 1));

  const insert = (values: string[]) => {
    const v = props.view();
    if (!v || values.length === 0) return;
    const head = v.state.selection.main.head;
    const line = v.state.doc.lineAt(head);
    const before = line.text.slice(0, head - line.from);
    if (dialect === 'latex') {
      const command = tab === 'cite' ? cite : ref;
      // keep: inside `\cite{a|}` the key joins the ones that are there.
      const inside = /\\\w*(?:cite|ref)\w*\*?(?:\[[^\]]*\])*\{([^{}]*)$/.exec(before);
      if (inside) insertInline(v, `${inside[1]!.trim() && !/,\s*$/.test(inside[1]!) ? ',' : ''}${values.join(',')}`);
      else {
        const tie = tab === 'ref' && /[\p{L}\p{N}]$/u.test(before) ? '~' : '';
        insertInline(v, `${tie}\\${command}{${values.join(',')}}`);
        if (PACKAGES[command]) props.needPackage(PACKAGES[command]!, `\\${command}`);
      }
    } else if (dialect === 'typst') {
      const after = v.state.sliceDoc(v.state.selection.main.to, v.state.selection.main.to + 1);
      insertInline(v, `${/[\p{L}\p{N}]$/u.test(before) ? ' ' : ''}${values.map((k) => `@${k}`).join(' ')}${/[\w[]/.test(after) ? ' ' : ''}`);
    } else insertInline(v, tab === 'cite' ? `<d-cite key="${values.join(',')}"></d-cite>` : values.join(' '));
    props.close(true);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = Math.max(0, Math.min(items.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)));
      setActive(next);
      list.current?.children[next]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      insert(chosen.length > 0 ? chosen : items[at] ? [items[at]!.value] : []);
    }
  };
  const pick = (t: string) => {
    setTab(t);
    setChosen([]);
    setActive(0);
    localStorage.setItem('ll-ref-tab', t);
  };
  const isCite = tab === 'cite';
  const many = isCite || (dialect === 'latex' && /^c?ref$/i.test(ref) && ref !== 'ref');
  return (
    <div class="wt-refs">
      <div class="segmented wt-tabs">
        <button class={isCite ? 'active' : ''} onClick={() => pick('cite')}>Citations</button>
        <button class={isCite ? '' : 'active'} onClick={() => pick('ref')}>{dialect === 'markdown' ? 'Pages & headings' : 'Labels'}</button>
      </div>
      <input
        ref={(el) => { if (el && !el.dataset.ready) { el.dataset.ready = '1'; el.focus(); } }}
        placeholder={isCite ? 'Search keys, authors, titles' : 'Search'} aria-label="Search references" value={query}
        onInput={(e) => { setQuery(e.currentTarget.value); setActive(0); }} onKeyDown={onKey}
      />
      <ul ref={list}>
        {items.map((t, i) => (
          <li class={i === at ? 'active' : ''}>
            {many && (
              <input
                type="checkbox" aria-label={`Select ${t.label}`} checked={chosen.includes(t.value)}
                onChange={(e) => setChosen(e.currentTarget.checked ? [...chosen, t.value] : chosen.filter((c) => c !== t.value))}
              />
            )}
            <button onClick={() => insert(chosen.length > 0 ? [...new Set([...chosen, t.value])] : [t.value])} title={t.detail}>{t.label}{t.detail && <span class="wt-detail">{t.detail}</span>}</button>
          </li>
        ))}
      </ul>
      {items.length === 0 && (
        <p class="muted small">
          {all.length > 0 ? 'No match.' : isCite ? 'No entries found in the project’s .bib files.' : dialect === 'latex' ? 'The document has no \\label yet.' : 'Nothing to refer to yet.'}
        </p>
      )}
      <div class="row">
        {dialect === 'latex' && (
          <select
            aria-label="Command" value={isCite ? cite : ref}
            onChange={(e) => {
              const c = e.currentTarget.value;
              if (isCite) setCite(c);
              else setRef(c);
              localStorage.setItem(isCite ? 'll-cite-command' : 'll-ref-command', c);
            }}
          >
            {(isCite ? CITE : REF).map((c) => <option value={c}>{`\\${c}`}</option>)}
          </select>
        )}
        <div class="spacer" />
        {chosen.length > 0 && <button class="btn small primary" onClick={() => insert(chosen)}>Insert {chosen.length}</button>}
      </div>
    </div>
  );
}
