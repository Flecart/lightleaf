import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { EditorView } from '@codemirror/view';
import { insertInline, insertMath } from './commands';
import type { Dialect } from './dialect';
import { type MathSymbol, searchSymbols, SYMBOL_GROUPS } from './symbols';

const RECENT = 'll-recent-symbols';
const MAX_RECENT = 24;
const all = new Map(SYMBOL_GROUPS.flatMap((g) => g.symbols).map((s) => [s.latex, s]));

function readRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => all.has(x)) : [];
  } catch {
    return [];
  }
}

interface Props {
  dialect: Dialect;
  view: () => EditorView | null;
  needPackage: (pkg: string, what: string) => void;
  onClose: () => void;
}

/** The symbol palette, docked below the text so that it stays open while a formula is built. */
export default function SymbolPalette(props: Props) {
  const { dialect } = props;
  const [recent, setRecent] = useState(readRecent);
  const [group, setGroup] = useState(() => (readRecent().length > 0 ? 'recent' : 'greek'));
  const [query, setQuery] = useState('');
  const [hovered, setHovered] = useState<MathSymbol | null>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => search.current?.focus(), []);

  const symbols = useMemo(() => {
    if (query.trim()) return searchSymbols(query);
    if (group === 'recent') return recent.map((l) => all.get(l)!);
    return SYMBOL_GROUPS.find((g) => g.id === group)!.symbols;
  }, [query, group, recent]);

  const nameOf = (s: MathSymbol) => (dialect === 'typst' ? s.typst : s.latex);
  const insert = (s: MathSymbol) => {
    const v = props.view();
    if (!v || v.state.readOnly) return;
    if (s.text && dialect === 'markdown') insertInline(v, s.char);
    else insertMath(v, dialect, nameOf(s), s.text);
    if (s.pkg && dialect === 'latex') props.needPackage(s.pkg, s.latex);
    const next = [s.latex, ...recent.filter((l) => l !== s.latex)].slice(0, MAX_RECENT);
    // keep: the list being clicked does not reorder under the pointer.
    if (group !== 'recent' || query) setRecent(next);
    localStorage.setItem(RECENT, JSON.stringify(next));
    v.focus();
  };

  const tabs = [{ id: 'recent', label: 'Recent' }, ...SYMBOL_GROUPS];
  return (
    <section class="wt-symbols" aria-label="Symbol palette">
      <div class="wt-symbols-head">
        <input
          ref={search} type="search" placeholder="Search symbols (name, meaning or \command)" aria-label="Search symbols" value={query}
          onInput={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && symbols[0]) {
              e.preventDefault();
              insert(symbols[0]);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              props.onClose();
              props.view()?.focus();
            }
          }}
        />
        <button class="wt-btn" title="Close" aria-label="Close symbol palette" onClick={props.onClose}>×</button>
      </div>
      <div class="wt-symbols-tabs" role="tablist">
        {tabs.map((g) => (
          <button
            role="tab" aria-selected={!query && group === g.id} class={!query && group === g.id ? 'active' : ''}
            onClick={() => { setQuery(''); setGroup(g.id); setRecent(readRecent()); }}
          >
            {g.label}
          </button>
        ))}
      </div>
      <div class="wt-symbols-grid" onMouseLeave={() => setHovered(null)}>
        {symbols.map((s) => (
          <button
            key={s.latex} class={s.char.length > 3 ? 'wide' : ''} aria-label={nameOf(s)}
            title={`${nameOf(s)}${s.pkg && dialect === 'latex' ? `  (needs ${s.pkg})` : ''}`}
            onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setHovered(s)} onClick={() => insert(s)}
          >
            {s.char}
          </button>
        ))}
        {symbols.length === 0 && <p class="muted small">{query ? 'No symbol matches.' : 'Symbols you insert show up here.'}</p>}
      </div>
      <div class="wt-symbols-foot small muted">
        {hovered ? (
          <>
            <code>{nameOf(hovered)}</code> {hovered.words}
            {hovered.pkg && dialect === 'latex' && <span class="badge">needs {hovered.pkg}</span>}
          </>
        ) : dialect === 'typst' ? 'Outside math, a symbol is put between $ signs.' : 'Outside math, a symbol is put in $…$; the next one joins it.'}
      </div>
    </section>
  );
}
