import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { toggleComment } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { Style, toggleStyle } from '../editor/formatting';
import type { RefSource } from './ReferencePicker';
import { headingAt, headingLevels, insertBlock, insertInline, mathBlocks, setHeading, toggleInlineMath, toggleList, toggleQuote } from './commands';
import { linkMarkup, type Dialect } from './dialect';
import { onEditorUpdate } from './extension';
import { redo, undo, writingHost } from './host';
import { Anchor, anchorOf, Popover } from './Popover';
import { ReferencePicker } from './ReferencePicker';
import { EditorSettingsForm } from './EditorSettingsForm';
import { focusStore } from './store';

const MAC = /Mac|iPhone|iPad/.test(navigator.platform);
/** `Mod-b` as the user's keyboard shows it. */
const keys = (k: string) => k.split('-').map((p) => (p === 'Mod' ? (MAC ? '⌘' : 'Ctrl') : p === 'Alt' && MAC ? '⌥' : p.length === 1 ? p.toUpperCase() : p)).join(MAC ? '' : '+');

const PATHS: Record<string, string> = {
  undo: 'M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3',
  redo: 'M15 14l5-5-5-5M20 9H10a6 6 0 0 0 0 12h3',
  code: 'M8 7l-5 5 5 5M16 7l5 5-5 5',
  bullets: 'M9 6h12M9 12h12M9 18h12M4 6h.01M4 12h.01M4 18h.01',
  numbers: 'M10 6h11M10 12h11M10 18h11M3 4.5L4.5 4v5M3 14.5c.5-1 2.5-.8 2.3.4C5.200 15.800 3 17 3 18.500h2.500',
  quote: 'M9 7H5v5h4zm0 5c0 3-1.500 4.500-4 5M19 7h-4v5h4zm0 5c0 3-1.500 4.500-4 5',
  link: 'M10 14a4 4 0 0 0 6 .4l3-3a4 4 0 0 0-5.700-5.700L12 7M14 10a4 4 0 0 0-6-.4l-3 3a4 4 0 0 0 5.700 5.700L12 17',
  cite: 'M6 3h9l4 4v14H6zM9.500 11h6M9.500 15h6M9.500 7h2',
  figure: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01',
  table: 'M4 5h16v14H4zM4 10h16M4 14.500h16M10 5v14',
  comment: 'M10 4L6 20M18 4l-4 16M4 9h17M3 15h17',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  focus: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5M9 12h6',
  settings: 'M4 7h9M17 7h3M15 5v4M4 17h3M11 17h9M9 15v4M4 12h4M12 12h8M10 10v4',
};

function ToolIcon({ name }: { name: string }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width={name === 'more' ? 3 : 1.8} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

type PopoverKind = 'heading' | 'math' | 'link' | 'cite' | 'more' | 'settings';

interface Props {
  dialect: Dialect;
  view: () => EditorView | null;
  refs: RefSource;
  /** Project pages and files, for links between Markdown pages. */
  pages: () => string[];
  dark: boolean;
  onDark: (dark: boolean) => void;
  symbolsOpen: boolean;
  onSymbols: () => void;
  onFigure: () => void;
  onTable: () => void;
  /** Tells the author when the document lacks a package this needs. */
  needPackage: (pkg: string, what: string) => void;
}

/** Widths in pixels, to decide what fits: a button, a separator, the heading menu, and the fixed right end. */
const BUTTON = 30;
const SEPARATOR = 11;
const HEADING = 124;
const FIXED = 3 * BUTTON + 24;

/** Groups from left to right; `rank` is the order in which they move into the "more" menu (highest first). */
const GROUPS: { id: string; width: number; rank: number }[] = [
  { id: 'history', width: 2 * BUTTON, rank: 6 },
  { id: 'heading', width: HEADING, rank: 2 },
  { id: 'style', width: 4 * BUTTON, rank: 1 },
  { id: 'math', width: 2 * BUTTON + 12, rank: 3 },
  { id: 'lists', width: 3 * BUTTON, rank: 5 },
  { id: 'insert', width: 4 * BUTTON, rank: 4 },
  { id: 'comment', width: BUTTON, rank: 7 },
];

/** The groups that fit into `width` pixels. */
export function visibleGroups(width: number): Set<string> {
  let left = width - FIXED;
  const out = new Set<string>();
  for (const g of [...GROUPS].sort((a, b) => a.rank - b.rank)) {
    left -= g.width + SEPARATOR;
    if (left < 0) break;
    out.add(g.id);
  }
  return out;
}

export function Toolbar(props: Props) {
  const { dialect } = props;
  const bar = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1000);
  const [open, setOpen] = useState<{ kind: PopoverKind; at: Anchor } | null>(null);
  const [, refresh] = useState(0);
  useLayoutEffect(() => {
    const ro = new ResizeObserver(([e]) => setWidth(e!.contentRect.width));
    ro.observe(bar.current!);
    return () => ro.disconnect();
  }, []);
  useEffect(() => onEditorUpdate(() => refresh((n) => n + 1)), []);

  const view = props.view();
  const run = (f: (v: EditorView) => unknown) => () => {
    const v = props.view();
    if (!v || v.state.readOnly) return;
    f(v);
    v.focus();
    setOpen(null);
  };
  const toggle = (kind: PopoverKind) => (e: MouseEvent) => {
    const at = anchorOf(e.currentTarget as HTMLElement);
    setOpen((o) => (o?.kind === kind ? null : { kind, at }));
  };
  const close = (refocus: boolean) => {
    setOpen(null);
    if (refocus) props.view()?.focus();
  };

  const button = (label: string, content: ComponentChildren, onClick: (e: MouseEvent) => void, o: { key?: string; popover?: PopoverKind; active?: boolean; disabled?: boolean } = {}) => (
    <button
      type="button"
      class={`wt-btn ${o.active || (o.popover && open?.kind === o.popover) ? 'active' : ''}`}
      title={o.key ? `${label} (${keys(o.key)})` : label}
      aria-label={label}
      aria-haspopup={o.popover ? 'dialog' : undefined}
      disabled={o.disabled}
      data-popover-toggle={o.popover ? '' : undefined}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      {content}
    </button>
  );
  const style = (st: Style) => run((v) => toggleStyle(dialect, st)(v));

  const history = view?.state.facet(writingHost)?.undo;
  const level = view ? headingAt(view.state, dialect) : '';
  const levels = headingLevels(dialect);
  const groups: Record<string, ComponentChildren> = {
    history: (
      <>
        {button('Undo', <ToolIcon name="undo" />, run(undo), { key: 'Mod-z', disabled: !history?.undoStack.length })}
        {button('Redo', <ToolIcon name="redo" />, run(redo), { key: 'Mod-Shift-z', disabled: !history?.redoStack.length })}
      </>
    ),
    heading: (
      <button
        type="button" class={`wt-btn wt-heading ${open?.kind === 'heading' ? 'active' : ''}`} title="Heading level" aria-label="Heading level" aria-haspopup="dialog"
        data-popover-toggle="" onMouseDown={(e) => e.preventDefault()} onClick={toggle('heading')}
      >
        <span>{levels.find((l) => l.key === level)?.label ?? `Heading ${level}`}</span> <span class="wt-caret">▾</span>
      </button>
    ),
    style: (
      <>
        {button('Bold', <b>B</b>, style('bold'), { key: 'Mod-b' })}
        {button('Italic', <i class="wt-serif">I</i>, style('italic'), { key: 'Mod-i' })}
        {dialect === 'markdown'
          ? button('Strikethrough', <s>S</s>, style('strike'))
          : button('Underline', <u>U</u>, style('underline'), { key: 'Mod-u' })}
        {button('Monospace', <ToolIcon name="code" />, style('mono'))}
      </>
    ),
    math: (
      <>
        {button('Math', <span class="wt-math">∑<span class="wt-caret">▾</span></span>, toggle('math'), { popover: 'math' })}
        {button('Symbols', <span class="wt-omega">Ω</span>, props.onSymbols, { active: props.symbolsOpen, key: 'Mod-Alt-y' })}
      </>
    ),
    lists: (
      <>
        {button('Bulleted list', <ToolIcon name="bullets" />, run((v) => toggleList(v, dialect, 'bullet')))}
        {button('Numbered list', <ToolIcon name="numbers" />, run((v) => toggleList(v, dialect, 'number')))}
        {button('Quote', <ToolIcon name="quote" />, run((v) => toggleQuote(v, dialect)))}
      </>
    ),
    insert: (
      <>
        {button('Link', <ToolIcon name="link" />, toggle('link'), { popover: 'link' })}
        {button('Citation or reference', <ToolIcon name="cite" />, toggle('cite'), { popover: 'cite' })}
        {button('Figure', <ToolIcon name="figure" />, () => { setOpen(null); props.onFigure(); })}
        {button('Table', <ToolIcon name="table" />, () => { setOpen(null); props.onTable(); })}
      </>
    ),
    comment: button('Comment out', <ToolIcon name="comment" />, run(toggleComment), { key: 'Mod-/' }),
  };
  const shown = visibleGroups(width);
  const hidden = GROUPS.filter((g) => !shown.has(g.id));

  return (
    <div class="wt-toolbar" role="toolbar" aria-label="Formatting" ref={bar}>
      {GROUPS.filter((g) => shown.has(g.id)).map((g) => <div class="wt-group" key={g.id}>{groups[g.id]}</div>)}
      {hidden.length > 0 && button('More tools', <ToolIcon name="more" />, toggle('more'), { popover: 'more' })}
      <div class="spacer" />
      {button('Focus mode', <ToolIcon name="focus" />, () => focusStore.set(!focusStore.get()), { key: 'Mod-Alt-z' })}
      {button('Editor settings', <ToolIcon name="settings" />, toggle('settings'), { popover: 'settings' })}

      {open && (
        <Popover key={open.kind} at={open.at} label={open.kind} class={`wt-pop-${open.kind}`} onClose={close}>
          {open.kind === 'more' && <div class="wt-more">{hidden.map((g) => <div class="wt-group" key={g.id}>{groups[g.id]}</div>)}</div>}
          {open.kind === 'heading' && (
            <div class="wt-menu">
              {levels.map((l) => (
                <button class={`${l.key === level ? 'active' : ''} wt-level-${l.key || 'none'}`} onMouseDown={(e) => e.preventDefault()} onClick={run((v) => setHeading(v, dialect, l.key))}>
                  {l.label}
                </button>
              ))}
            </div>
          )}
          {open.kind === 'math' && (
            <div class="wt-menu">
              <button onMouseDown={(e) => e.preventDefault()} onClick={run((v) => toggleInlineMath(v, dialect))}>Inline math <code>$ … $</code></button>
              {mathBlocks(dialect).map((m) => (
                <button
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={run((v) => {
                    insertBlock(v, m.source);
                    if (m.pkg) props.needPackage(m.pkg, m.label);
                  })}
                >
                  {m.label} <code>{m.hint}</code>
                </button>
              ))}
            </div>
          )}
          {open.kind === 'link' && <LinkForm {...props} close={close} />}
          {open.kind === 'cite' && <ReferencePicker {...props} close={close} />}
          {open.kind === 'settings' && <EditorSettingsForm dark={props.dark} onDark={props.onDark} compact />}
        </Popover>
      )}
    </div>
  );
}

function LinkForm(props: Props & { close: (refocus: boolean) => void }) {
  const v = props.view();
  const selected = v ? v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to) : '';
  const isUrl = /^https?:\/\/\S+$/.test(selected);
  const [url, setUrl] = useState(isUrl ? selected : '');
  const [text, setText] = useState(isUrl ? '' : selected);
  const submit = (e: Event) => {
    e.preventDefault();
    const target = url.trim();
    if (!v || !target) return;
    insertInline(v, linkMarkup(props.dialect, /^[a-z][a-z0-9+.-]*:|^[#/.]/i.test(target) ? target : `https://${target}`, text.trim()));
    if (props.dialect === 'latex') props.needPackage('hyperref', 'Links');
    props.close(true);
  };
  return (
    <form class="wt-form" onSubmit={submit}>
      <label>Address <input autoFocus ref={(el) => el?.focus()} value={url} placeholder="https://…" onInput={(e) => setUrl(e.currentTarget.value)} /></label>
      <label>Text <input value={text} placeholder="Same as the address" onInput={(e) => setText(e.currentTarget.value)} /></label>
      <button class="btn small primary" disabled={!url.trim()}>Insert link</button>
    </form>
  );
}
