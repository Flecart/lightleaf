// Quick open and the command palette: one box whose first character picks the mode. Plain text
// finds files, `>` commands, `#` headings, `:` a line of the open file.
import { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { get } from '../api';
import { Icon } from '../ui';
import { EditorContext, reveal } from './context';
import { fuzzyFilter } from './fuzzy';
import { formatKeys } from './keys';
import { availableCommands, Command, keysOf, recentCommands, rememberCommand } from './registry';

export interface Heading {
  path: string;
  line: number;
  level: number;
  title: string;
}

interface Item {
  key: string;
  icon: string;
  title: ComponentChildren;
  detail?: ComponentChildren;
  hint?: string;
  /** Shown above the first item of a run with the same section. */
  section?: string;
  indent?: number;
  run: () => unknown;
}

const MAX_SHOWN = 100;

const recentFilesKey = (pid: string) => `ll-recent-files-${pid}`;

export function recentFiles(pid: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(recentFilesKey(pid)) ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function rememberFile(pid: string, path: string) {
  localStorage.setItem(recentFilesKey(pid), JSON.stringify([path, ...recentFiles(pid).filter((p) => p !== path)].slice(0, 30)));
}

/** `text` with the characters at `positions` (offset by `base`) emphasised. */
function Marked(props: { text: string; positions: number[]; base?: number }) {
  const hit = new Set(props.positions.map((p) => p - (props.base ?? 0)));
  const out: ComponentChildren[] = [];
  let run = '';
  let on = false;
  const flush = () => run && out.push(on ? <b>{run}</b> : run);
  for (let i = 0; i < props.text.length; i++) {
    if (hit.has(i) !== on) {
      flush();
      run = '';
      on = !on;
    }
    run += props.text[i];
  }
  flush();
  return <>{out}</>;
}

function fileIcon(path: string) {
  return /\.(png|jpe?g|gif|svg|webp|pdf|eps)$/i.test(path) ? 'image' : 'file';
}

function commandItems(query: string, close: () => void): Item[] {
  const commands = availableCommands();
  const recent = recentCommands();
  const rank = new Map(recent.map((id, i) => [id, i]));
  const item = (c: Command, title: ComponentChildren, section?: string): Item => ({
    key: c.id,
    icon: c.icon ?? 'chevron',
    title,
    detail: query ? c.group : undefined,
    hint: keysOf(c).map((k) => formatKeys(k))[0],
    section,
    run: () => {
      rememberCommand(c.id);
      close();
      return c.run();
    },
  });
  if (!query) {
    const used = recent.slice(0, 5).flatMap((id) => commands.find((c) => c.id === id) ?? []);
    const rest = commands.filter((c) => !used.includes(c));
    const groups = [...new Set(rest.map((c) => c.group ?? 'Other'))];
    return [
      ...used.map((c) => item(c, c.title, 'Recently used')),
      ...groups.flatMap((g) => rest.filter((c) => (c.group ?? 'Other') === g).map((c) => item(c, c.title, g))),
    ];
  }
  const bonus = (c: Command) => (rank.has(c.id) ? 4 - rank.get(c.id)! * 0.1 : 0);
  const byTitle = fuzzyFilter(query, commands, (c) => c.title, bonus);
  const seen = new Set(byTitle.map((r) => r.item));
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const byKeyword = commands.filter((c) => !seen.has(c) && words.every((w) => `${c.group} ${c.keywords} ${c.title}`.toLowerCase().includes(w)));
  return [...byTitle.map((r) => item(r.item, <Marked text={r.item.title} positions={r.match.positions} />)), ...byKeyword.map((c) => item(c, c.title))];
}

function fileItems(query: string, ctx: EditorContext, close: () => void): Item[] {
  const at = query.match(/^(.*?):(\d+)(?::(\d+))?$/);
  const name = at ? at[1]! : query;
  const go = (path: string) => () => {
    close();
    return at ? reveal(ctx, path, Number(at[2]), Number(at[3] ?? 1) - 1) : openAndFocus(ctx, path);
  };
  const files = ctx.entries.filter((e) => e.kind === 'file').map((e) => e.path);
  const recent = recentFiles(ctx.project.id).filter((p) => files.includes(p) && p !== ctx.openPath);
  const rank = new Map(recent.map((p, i) => [p, i]));
  const item = (path: string, positions: number[], section?: string): Item => {
    const cut = path.lastIndexOf('/') + 1;
    return {
      key: path,
      icon: fileIcon(path),
      title: <Marked text={path.slice(cut)} positions={positions} base={cut} />,
      detail: cut ? <Marked text={path.slice(0, cut - 1)} positions={positions} /> : undefined,
      hint: path === ctx.openPath ? 'open' : path === ctx.project.mainFile ? 'main' : undefined,
      section,
      run: go(path),
    };
  };
  if (!name.trim()) {
    return [...recent.map((p) => item(p, [], 'Recently opened')), ...files.filter((p) => !rank.has(p)).map((p) => item(p, [], 'Files'))];
  }
  return fuzzyFilter(name, files, (p) => p, (p) => {
    const matchesName = p.slice(p.lastIndexOf('/') + 1).toLowerCase().includes(name.trim().toLowerCase());
    return (matchesName ? 12 : 0) + (rank.has(p) ? 3 - rank.get(p)! * 0.1 : 0);
  }).map((r) => item(r.item, r.match.positions));
}

function openAndFocus(ctx: EditorContext, path: string) {
  if (path === ctx.openPath) {
    if (ctx.historyOpen) ctx.setHistory(false);
    ctx.editor.current?.view?.focus();
    return;
  }
  // keep: only text files get an editor to focus.
  if (ctx.entries.find((e) => e.path === path)?.text) return reveal(ctx, path, 1);
  if (ctx.historyOpen) ctx.setHistory(false);
  if (ctx.layout === 'pdf') ctx.setLayout('split');
  ctx.openFile(path);
}

function headingItems(query: string, headings: Heading[], ctx: EditorContext, close: () => void): Item[] {
  const item = (h: Heading, positions: number[], section?: string): Item => ({
    key: `${h.path}:${h.line}`,
    icon: 'outline',
    title: <Marked text={h.title} positions={positions} />,
    detail: section ? undefined : h.path,
    hint: `line ${h.line}`,
    section,
    indent: section ? h.level : 0,
    run: () => {
      close();
      return reveal(ctx, h.path, h.line);
    },
  });
  if (query.trim()) return fuzzyFilter(query, headings, (h) => h.title, (h) => (h.path === ctx.openPath ? 2 : 0)).map((r) => item(r.item, r.match.positions));
  const here = headings.filter((h) => h.path === ctx.openPath);
  const base = new Map<string, number>();
  for (const h of headings) base.set(h.path, Math.min(base.get(h.path) ?? h.level, h.level));
  return [...here, ...headings.filter((h) => h.path !== ctx.openPath)].map((h) => {
    const it = item(h, [], h.path);
    return { ...it, indent: h.level - base.get(h.path)! };
  });
}

function lineItems(query: string, ctx: EditorContext, close: () => void): Item[] {
  const view = ctx.editor.current?.view;
  const path = ctx.openPath;
  const m = query.trim().match(/^(\d+)(?:[:,](\d+))?$/);
  if (!view || !path || !m) return [];
  const line = Math.max(1, Math.min(Number(m[1]), view.state.doc.lines));
  return [{
    key: 'line',
    icon: 'arrow-right',
    title: `Go to line ${line}${m[2] ? `, column ${m[2]}` : ''}`,
    detail: view.state.doc.line(line).text.trim().slice(0, 100),
    run: () => {
      close();
      return reveal(ctx, path, line, Number(m[2] ?? 1) - 1);
    },
  }];
}

type Mode = 'files' | 'commands' | 'headings' | 'line';
const MODES: Record<string, Mode | undefined> = { '>': 'commands', '#': 'headings', ':': 'line' };

function emptyText(mode: string, query: string, ctx: EditorContext): string {
  if (mode === 'line') {
    const view = ctx.editor.current?.view;
    if (!view) return 'Open a text file to go to a line.';
    return `Type a line number from 1 to ${view.state.doc.lines}, or line:column.`;
  }
  if (mode === 'headings') return query ? 'No heading matches.' : 'This project has no headings yet.';
  return mode === 'commands' ? 'No command matches.' : 'No file matches.';
}

export function Palette(props: { initial: string; ctx: EditorContext; onClose: (restoreFocus: boolean) => void }) {
  const { ctx } = props;
  const [text, setText] = useState(props.initial);
  const [active, setActive] = useState(0);
  const [headings, setHeadings] = useState<Heading[] | null>(null);
  const [failed, setFailed] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  const mode = MODES[text.charAt(0)] ?? 'files';
  const query = mode === 'files' ? text : text.slice(1);
  const wantHeadings = mode === 'headings';

  useLayoutEffect(() => {
    input.current?.focus();
    input.current?.setSelectionRange(text.length, text.length);
  }, []);
  useEffect(() => {
    if (!wantHeadings) return;
    get<Heading[]>(`/api/projects/${ctx.project.id}/headings`).then(setHeadings, () => setFailed(true));
  }, [wantHeadings]);

  const close = () => props.onClose(true);
  const items = useMemo(() => {
    const all =
      mode === 'commands' ? commandItems(query.trim(), close)
      : mode === 'headings' ? headingItems(query, headings ?? [], ctx, close)
      : mode === 'line' ? lineItems(query, ctx, close)
      : fileItems(query, ctx, close);
    return all.slice(0, MAX_SHOWN);
  }, [text, headings, ctx.entries, ctx.openPath]);
  const current = Math.min(active, Math.max(0, items.length - 1));

  useEffect(() => {
    list.current?.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
  }, [current, items]);

  const onKeyDown = (e: KeyboardEvent) => {
    const n = items.length;
    const move: Record<string, number> = { ArrowDown: current + 1, ArrowUp: current - 1, PageDown: Math.min(n - 1, current + 10), PageUp: Math.max(0, current - 10) };
    if (e.isComposing) return;
    if (e.key in move) {
      e.preventDefault();
      if (n) setActive((move[e.key]! + n) % n);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      items[current]?.run();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab') e.preventDefault();
  };

  const loading = wantHeadings && !headings && !failed;
  return (
    <div class="palette-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div class="palette" role="dialog" aria-label={mode === 'commands' ? 'Command palette' : 'Quick open'}>
        <div class="palette-input">
          <Icon name={mode === 'commands' ? 'chevron' : 'search'} />
          <input
            ref={input}
            value={text}
            placeholder="Open a file by name"
            spellcheck={false}
            autocomplete="off"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={items.length ? `palette-${current}` : undefined}
            aria-label="File, > command, # heading or : line"
            onInput={(e) => {
              setText(e.currentTarget.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
          />
        </div>
        <div class="palette-list" id="palette-list" role="listbox" ref={list}>
          {items.map((it, i) => (
            <>
              {it.section && it.section !== items[i - 1]?.section && <div class="palette-section" key={`s-${it.section}`}>{it.section}</div>}
              <div
                key={it.key}
                id={`palette-${i}`}
                role="option"
                aria-selected={i === current}
                class={`palette-item ${i === current ? 'active' : ''}`}
                style={it.indent ? { paddingLeft: `${12 + it.indent * 14}px` } : undefined}
                onMouseMove={() => i !== current && setActive(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => it.run()}
              >
                <Icon name={it.icon} size={15} />
                <span class="palette-title">{it.title}</span>
                {it.detail && <span class="palette-detail">{it.detail}</span>}
                {it.hint && <span class="palette-hint">{it.hint}</span>}
              </div>
            </>
          ))}
          {!items.length && (
            <div class="palette-empty">{loading ? 'Loading headings…' : failed && wantHeadings ? 'Could not load the headings.' : emptyText(mode, query, ctx)}</div>
          )}
        </div>
        <div class="palette-foot">
          {([['', 'files'], ['>', 'commands'], ['#', 'headings'], [':', 'line']] as const).map(([p, label]) => (
            <button
              class={mode === label ? 'active' : ''}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setText(p);
                setActive(0);
              }}
            >
              {p && <kbd>{p}</kbd>} {label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
