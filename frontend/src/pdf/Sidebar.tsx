/** Outline and page thumbnails next to the PDF. Both draw only what is unfolded or scrolled into view. */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { PdfFile } from './store';
import { resolveDest, safeUrl, Target } from './links';
import { drawPage, freeCanvas, RenderQueue } from './render';
import { PdfIcon } from './icons';

export type SidebarTab = 'outline' | 'pages';

interface Node {
  title: string;
  dest: string | unknown[] | null;
  url: string | null;
  items: Node[];
  key: string;
}

interface Props {
  file: PdfFile;
  tab: SidebarTab;
  onTab: (t: SidebarTab) => void;
  page: number;
  onJump: (t: Target) => void;
}

export function Sidebar(p: Props) {
  return (
    <aside class="pdf-side" aria-label="PDF navigation">
      <div class="pdf-side-tabs" role="tablist">
        <button role="tab" aria-selected={p.tab === 'outline'} class={p.tab === 'outline' ? 'active' : ''} onClick={() => p.onTab('outline')}>Contents</button>
        <button role="tab" aria-selected={p.tab === 'pages'} class={p.tab === 'pages' ? 'active' : ''} onClick={() => p.onTab('pages')}>Pages</button>
      </div>
      {p.tab === 'outline' ? <Outline {...p} /> : <Thumbnails {...p} />}
    </aside>
  );
}

/** Beyond this many entries, the current section is not tracked. */
const MAX_TRACKED = 2000;

function Outline({ file, page, onJump }: Props) {
  const [nodes, setNodes] = useState<Node[] | null>(null);
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  const [targets, setTargets] = useState<Map<string, Target>>(new Map());

  useEffect(() => {
    let stopped = false;
    const load = async () => {
      const flat: Node[] = [];
      const convert = (items: any[], prefix: string): Node[] =>
        (items ?? []).map((o, i) => {
          const key = `${prefix}/${i}:${o.title}`;
          const n: Node = { title: o.title, dest: o.dest, url: o.url, key, items: [] };
          flat.push(n);
          n.items = convert(o.items, key);
          return n;
        });
      const tree = convert(await file.doc.getOutline(), '');
      if (stopped) return;
      setNodes(tree);
      const found = new Map<string, Target>();
      for (let i = 0; i < Math.min(flat.length, MAX_TRACKED); i += 50) {
        const part = flat.slice(i, i + 50);
        const at = await Promise.all(part.map((n) => resolveDest(file.doc, n.dest).catch(() => null)));
        if (stopped) return;
        part.forEach((n, k) => at[k] && found.set(n.key, at[k]));
      }
      setTargets(found);
    };
    load().catch(() => !stopped && setNodes([]));
    return () => {
      stopped = true;
    };
  }, [file]);

  // The last entry that starts on or before the page being read.
  const active = useMemo(() => {
    let key = '';
    for (const [k, t] of targets) if (t.page <= page) key = k;
    return key;
  }, [targets, page]);

  if (!nodes) return <div class="pad muted small">Loading…</div>;
  if (!nodes.length) {
    return <div class="pad muted small">This PDF has no outline. In LaTeX, load <code>hyperref</code> to get one from the section headings.</div>;
  }
  const isOpen = (n: Node, depth: number) => !(folded[n.key] ?? (depth >= 1 && !active.startsWith(n.key)));
  const go = async (n: Node) => {
    const url = safeUrl(n.url);
    if (url) return void window.open(url, '_blank', 'noopener,noreferrer');
    const t = targets.get(n.key) ?? (await resolveDest(file.doc, n.dest).catch(() => null));
    if (t) onJump(t);
  };
  const list = (items: Node[], depth: number) => (
    <ul>
      {items.map((n) => (
        <li key={n.key}>
          <div class={`pdf-outline-row ${n.key === active ? 'active' : ''}`} style={{ paddingLeft: `${4 + depth * 12}px` }}>
            {n.items.length ? (
              <button class="pdf-fold" aria-expanded={isOpen(n, depth)} aria-label={isOpen(n, depth) ? 'Fold' : 'Unfold'} onClick={() => setFolded({ ...folded, [n.key]: isOpen(n, depth) })}>
                <PdfIcon name={isOpen(n, depth) ? 'down' : 'up'} size={12} />
              </button>
            ) : (
              <span class="pdf-fold" />
            )}
            <button class="pdf-outline-title" title={n.title} onClick={() => go(n)}>{n.title}</button>
          </div>
          {n.items.length > 0 && isOpen(n, depth) && list(n.items, depth + 1)}
        </li>
      ))}
    </ul>
  );
  return <nav class="pdf-outline">{list(nodes, 0)}</nav>;
}

const THUMB_W = 120;

function Thumbnails({ file, page, onJump }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState<Set<number>>(new Set());
  const queue = useMemo(() => new RenderQueue(), []);
  queue.focus = page;

  useEffect(() => {
    const io = new IntersectionObserver(
      (entries) =>
        setNear((old) => {
          const next = new Set(old);
          for (const e of entries) {
            const i = Number((e.target as HTMLElement).dataset.thumb);
            if (e.isIntersecting) next.add(i);
            else next.delete(i);
          }
          return next;
        }),
      { root: host.current, rootMargin: '300px 0px' },
    );
    host.current!.querySelectorAll('[data-thumb]').forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [file.doc.numPages]);

  useEffect(() => {
    host.current?.querySelector(`[data-thumb="${page}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [page]);

  return (
    <div class="pdf-thumbs" ref={host}>
      {file.sizes.map((s, i) => (
        <button key={i} data-thumb={i} class={i === page ? 'active' : ''} aria-label={`Go to page ${i + 1}`} onClick={() => onJump({ page: i, x: null, y: null })}>
          <span class="pdf-thumb" style={{ width: `${THUMB_W}px`, height: `${Math.round((THUMB_W * s.h) / s.w)}px` }}>
            {near.has(i) && <Thumb file={file} index={i} queue={queue} />}
          </span>
          <span class="small">{file.labels?.[i] ?? i + 1}</span>
        </button>
      ))}
    </div>
  );
}

function Thumb({ file, index, queue }: { file: PdfFile; index: number; queue: RenderQueue }) {
  const host = useRef<HTMLSpanElement>(null);
  const shown = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    let stopped = false;
    let cancel = () => {};
    const unqueue = queue.add(index, async () => {
      const pg = await file.doc.getPage(index + 1);
      if (stopped) return;
      const s = file.sizes[index]!;
      const d = drawPage(pg, { w: THUMB_W, h: Math.round((THUMB_W * s.h) / s.w) });
      cancel = d.cancel;
      await d.promise;
      if (stopped) return freeCanvas(d.canvas);
      freeCanvas(shown.current);
      shown.current = d.canvas;
      host.current?.append(d.canvas);
    });
    return () => {
      stopped = true;
      unqueue();
      cancel();
    };
  }, [file]);
  useEffect(() => () => freeCanvas(shown.current), []);
  return <span ref={host} />;
}
