import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { toast } from '../ui';
import {
  Anchor, anchorAt, anchorScroll, clamp, Layout, layoutPages, MAX_ZOOM, MIN_ZOOM, pageAt, rotatedSize, rotatePoint, Rotation,
  Size, Spread, unrotatePoint, visibleRange, Zoom, zoomScale,
} from '../pdf/layout';
import { acquire, loaded, PdfFile, previousVersions } from '../pdf/store';
import { actionPage, PageLink, resolveDest, Target } from '../pdf/links';
import { RenderQueue } from '../pdf/render';
import { PdfPage } from '../pdf/PdfPage';
import { Match } from '../pdf/findText';
import { useFind } from '../pdf/useFind';
import { FindBar } from '../pdf/FindBar';
import { Sidebar, SidebarTab } from '../pdf/Sidebar';
import { Hovered, LinkPreview } from '../pdf/LinkPreview';
import { Presentation } from '../pdf/Presentation';
import { Compare } from '../pdf/Compare';
import { PdfIcon } from '../pdf/icons';
import { followsCursor, PdfTheme, readSidebar, readTheme, readView, saveView, setFollowsCursor, store } from '../pdf/viewState';
import '../pdf/pdf.css';

export interface PdfHighlight {
  page: number;
  h: number;
  v: number;
  w: number;
  hh: number;
  nonce: number;
  /** From "follow cursor": scroll only if the place is out of view, and draw no box. */
  soft?: boolean;
}

/** A point of the PDF in PDF points from the page's top-left corner (1-based page). */
export interface PdfPoint {
  page: number;
  x: number;
  y: number;
}

export interface PdfViewHandle {
  /** The point a reader is looking at: a third down the visible area, in the left half of the text. */
  focusPoint(): PdfPoint | null;
}

interface Props {
  url: string | null;
  /** Key under which zoom and position are remembered. */
  projectId?: string;
  highlight: PdfHighlight | null;
  handle?: { current: PdfViewHandle | null };
  onDoubleClick?: (page: number, x: number, y: number) => void;
  /** The loaded document, e.g. for text-based sync of Typst output. */
  onDocument?: (doc: PDFDocumentProxy | null) => void;
  /** Shows "Open in a separate window" in the menu. */
  onDetach?: () => void;
}

const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const THEMES: [PdfTheme, string][] = [['light', 'Original'], ['dark', 'Dark'], ['sepia', 'Sepia'], ['auto', 'Like the app']];
const SPREADS: [Spread, string][] = [['single', 'Single'], ['two', 'Two pages'], ['cover', 'Book']];
const MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const CTRL = MAC ? '⌘' : 'Ctrl+';

interface Place {
  page: number;
  fy: number;
}

/** Jumps already done, so reopening the pane does not repeat the last one. */
let doneNonce = Date.now();

const appIsDark = () => document.documentElement.dataset.theme === 'dark';

function useAppDark() {
  const [dark, setDark] = useState(appIsDark);
  useEffect(() => {
    const mo = new MutationObserver(() => setDark(appIsDark()));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => mo.disconnect();
  }, []);
  return dark;
}

/** The screen's pixel density; changes when the window moves to another monitor. */
function useDpr() {
  const [dpr, setDpr] = useState(window.devicePixelRatio || 1);
  useEffect(() => {
    const mq = matchMedia(`(resolution: ${dpr}dppx)`);
    const on = () => setDpr(window.devicePixelRatio || 1);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [dpr]);
  return dpr;
}

export function PdfViewer(props: Props) {
  const project = props.projectId ?? 'default';
  const saved = useMemo(() => readView(project), [project]);
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [file, setFile] = useState<PdfFile | null>(() => loaded(props.url));
  const [error, setError] = useState('');
  const [zoom, setZoomState] = useState<Zoom>(saved.zoom);
  const [rot, setRot] = useState<Rotation>(saved.rot);
  const [spread, setSpread] = useState<Spread>(saved.spread);
  const [view, setView] = useState({ w: 600, h: 800 });
  const [range, setRange] = useState<[number, number]>([0, -1]);
  const [page, setPage] = useState(saved.page);
  const [theme, setTheme] = useState(readTheme);
  const [side, setSide] = useState(readSidebar);
  const [follow, setFollow] = useState(followsCursor);
  const [menu, setMenu] = useState(false);
  const [finding, setFinding] = useState({ open: false, nonce: 0 });
  const [hovered, setHovered] = useState<Hovered | null>(null);
  const [showing, setShowing] = useState<number | null>(null);
  const [comparing, setComparing] = useState(false);
  const [trail, setTrail] = useState<{ back: Place[]; forward: Place[] }>({ back: [], forward: [] });
  const queue = useMemo(() => new RenderQueue(), []);
  const dpr = useDpr();
  const appDark = useAppDark();
  const look = theme === 'auto' ? (appDark ? 'dark' : 'light') : theme;

  // ---- document --------------------------------------------------------------------------------
  // The old document stays on screen, and alive, until the new one is ready to take its place.
  useEffect(() => {
    if (!props.url) return;
    let stopped = false;
    const held = acquire(props.url);
    held.promise.then(
      (f) => {
        if (stopped) return;
        setError('');
        setFile(f);
      },
      (e) => !stopped && setError(String(e?.message ?? e)),
    );
    return () => {
      stopped = true;
      held.release();
    };
  }, [props.url]);
  useEffect(() => (file ? acquire(file.url).release : undefined), [file]);
  useEffect(() => {
    if (file) props.onDocument?.(file.doc);
  }, [file]);

  // ---- layout ----------------------------------------------------------------------------------
  useLayoutEffect(() => {
    const el = scroller.current!;
    const measure = () => setView((v) => (el.clientWidth && (v.w !== el.clientWidth || v.h !== el.clientHeight) ? { w: el.clientWidth, h: el.clientHeight } : v));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const count = file?.sizes.length ?? 0;
  // keep: a recompile that keeps the page sizes keeps this array, hence the layout and any scroll under way.
  const lastSizes = useRef<Size[]>([]);
  const sizes = useMemo(() => {
    const next = (file?.sizes ?? []).map((s) => rotatedSize(s, rot));
    const old = lastSizes.current;
    if (old.length === next.length && next.every((s, i) => s.w === old[i]!.w && s.h === old[i]!.h)) return old;
    return (lastSizes.current = next);
  }, [file, rot]);
  const scale = zoomScale(zoom, sizes, spread, view, Math.min(page, count - 1));
  const layout = useMemo(() => layoutPages(sizes, scale, spread, view.w), [sizes, scale, spread, view.w]);
  const layoutRef = useRef<Layout | null>(null);
  const scaleRef = useRef(scale);
  const zoomAnchor = useRef<Anchor | null>(null);
  const aim = useRef<{ target: Target; at?: number; until: number } | null>(null);

  // keep: read before the new layout reaches the DOM, where a shorter document would clamp the position.
  const moved = useRef<Anchor | null>(null);
  const el = scroller.current;
  if (el && layoutRef.current && layoutRef.current !== layout && layoutRef.current.boxes.length) {
    const vy = el.scrollTop < 3 ? 0 : view.h / 3;
    moved.current = zoomAnchor.current ?? anchorAt(layoutRef.current, el.scrollLeft, el.scrollTop, view.w / 2, vy);
  }

  const update = useCallback(() => {
    const el = scroller.current;
    const l = layoutRef.current;
    if (!el || !l?.boxes.length) return;
    const h = el.clientHeight;
    const [a, b] = visibleRange(l, el.scrollTop - h, el.scrollTop + 2 * h);
    setRange((r) => (r[0] === a && r[1] === b ? r : [a, b]));
    const p = pageAt(l, el.scrollTop + h / 3);
    queue.focus = p;
    setPage(p);
  }, []);

  useLayoutEffect(() => {
    const el = scroller.current!;
    const first = !layoutRef.current?.boxes.length;
    layoutRef.current = layout;
    scaleRef.current = scale;
    if (!layout.boxes.length) return;
    const a: Anchor | null = first ? { page: saved.page, fx: saved.fx, fy: saved.fy, vx: view.w / 2, vy: 0 } : moved.current;
    if (a) {
      const to = anchorScroll(layout, a);
      if (Math.abs(el.scrollTop - to.top) > 1) el.scrollTop = to.top;
      if (Math.abs(el.scrollLeft - to.left) > 1) el.scrollLeft = to.left;
    }
    zoomAnchor.current = moved.current = null;
    // A smooth scroll the new layout interrupted arrives in one step.
    if (aim.current && performance.now() < aim.current.until) scrollToPoint(aim.current.target, { at: aim.current.at });
    update();
  }, [layout]);

  // Pages are redrawn once zooming pauses; until then the old pictures are stretched.
  const [sharp, setSharp] = useState(scale);
  useEffect(() => {
    if (sharp === scale) return;
    const t = setTimeout(() => setSharp(scale), 120);
    return () => clearTimeout(t);
  }, [scale]);

  // ---- memory of the view ------------------------------------------------------------------------
  const save = useRef(() => {});
  save.current = () => {
    const el = scroller.current;
    const l = layoutRef.current;
    if (!el || !l?.boxes.length) return;
    const { page, fx, fy } = anchorAt(l, el.scrollLeft, el.scrollTop, el.clientWidth / 2, 0);
    saveView(project, { zoom, rot, spread, page, fx, fy });
  };
  const saveTimer = useRef<number | undefined>();
  const saveSoon = () => {
    clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => save.current(), 300);
  };
  useEffect(saveSoon, [zoom, rot, spread]);
  useLayoutEffect(() => {
    const now = () => save.current();
    window.addEventListener('pagehide', now);
    return () => {
      window.removeEventListener('pagehide', now);
      clearTimeout(saveTimer.current);
      now();
    };
  }, []);

  // ---- moving around ----------------------------------------------------------------------------
  /** Scrolls to a point of a page. `at` is where in the view it should land (0 top, 1 bottom). */
  const scrollToPoint = (t: Target, opts: { at?: number; onlyIfHidden?: boolean; smooth?: boolean } = {}) => {
    const el = scroller.current;
    const l = layoutRef.current;
    const box = l?.boxes[t.page];
    const size = file?.sizes[t.page];
    if (!el || !l || !box || !size) return;
    const [x, y] = rotatePoint(t.x ?? 0, t.y ?? 0, size, rot);
    const whole = t.y === null && rot === 0;
    const top = whole ? box.top : box.top + y * l.scale;
    const left = box.left + x * l.scale;
    const hiddenY = top < el.scrollTop + 20 || top > el.scrollTop + el.clientHeight - 40;
    const hiddenX = l.width > el.clientWidth && (left < el.scrollLeft || left > el.scrollLeft + el.clientWidth - 40);
    if (opts.onlyIfHidden && !hiddenY && !hiddenX) return;
    const to = whole ? top - 8 : top - (opts.at ?? 0.08) * el.clientHeight;
    const smooth = opts.smooth && Math.abs(to - el.scrollTop) < 3 * el.clientHeight;
    aim.current = smooth ? { target: t, at: opts.at, until: performance.now() + 700 } : null;
    el.scrollTo({ top: to, left: hiddenX ? left - 40 : el.scrollLeft, behavior: smooth ? 'smooth' : 'auto' });
  };

  const here = (): Place => {
    const el = scroller.current!;
    const a = anchorAt(layoutRef.current!, 0, el.scrollTop, 0, 0);
    return { page: a.page, fy: a.fy };
  };
  /** A jump the reader can undo with "back". */
  const jump = (t: Target, at?: number) => {
    if (!layoutRef.current?.boxes.length) return;
    const from = here();
    setTrail((h) => ({ back: [...h.back.slice(-49), from], forward: [] }));
    scrollToPoint(t, { at });
  };
  const travel = (dir: 'back' | 'forward') => {
    const other = dir === 'back' ? 'forward' : 'back';
    const to = trail[dir].at(-1);
    const l = layoutRef.current;
    if (!to || !l?.boxes.length) return false;
    const from = here();
    setTrail({ ...trail, [dir]: trail[dir].slice(0, -1), [other]: [...trail[other], from] });
    const b = l.boxes[Math.min(to.page, l.boxes.length - 1)]!;
    scroller.current!.scrollTo({ top: b.top + to.fy * b.h });
    return true;
  };
  const goPage = (i: number) => scrollToPoint({ page: clamp(i, 0, count - 1), x: null, y: null });
  const turn = (dir: 1 | -1) => {
    const el = scroller.current;
    const l = layoutRef.current;
    if (!el || !l?.boxes.length) return;
    // keep: `page` is as old as the last render, so quick presses would turn to the same page twice.
    goPage(pageAt(l, el.scrollTop + el.clientHeight / 3) + dir * (spread === 'single' ? 1 : 2));
  };

  const followLink = async (l: PageLink) => {
    setHovered(null);
    if (!file) return;
    if (l.action) {
      const to = actionPage(l.action, page, count);
      if (to !== null) jump({ page: to, x: null, y: null });
      return;
    }
    const t = await resolveDest(file.doc, l.dest).catch(() => null);
    if (t) jump(t);
    else toast('This link leads nowhere', 'info');
  };
  const hover = useCallback((l: PageLink | null, el?: HTMLElement) => setHovered(l?.dest && el ? { link: l, el, rect: el.getBoundingClientRect() } : null), []);

  // ---- zoom -------------------------------------------------------------------------------------
  const setZoom = (z: Zoom, at?: { clientX: number; clientY: number }) => {
    const el = scroller.current;
    const l = layoutRef.current;
    const next = typeof z === 'number' ? clamp(z, MIN_ZOOM, MAX_ZOOM) : z;
    if (at && el && l?.boxes.length) {
      const r = el.getBoundingClientRect();
      zoomAnchor.current = anchorAt(l, el.scrollLeft, el.scrollTop, at.clientX - r.left, at.clientY - r.top);
    }
    if (typeof next === 'number') scaleRef.current = next;
    setZoomState(next);
  };
  const zoomBy = (f: number, at?: { clientX: number; clientY: number }) => setZoom(scaleRef.current * f, at);

  useEffect(() => {
    const el = scroller.current!;
    // keep: trackpad pinches arrive as ctrl+wheel; both need a non-passive listener to stop browser zoom.
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const d = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomBy(Math.exp(-clamp(d, -25, 25) * 0.008), e);
    };
    let pinch: { dist: number; scale: number } | null = null;
    const spanOf = (t: TouchList) => Math.hypot(t[0]!.clientX - t[1]!.clientX, t[0]!.clientY - t[1]!.clientY);
    const touch = (e: TouchEvent) => {
      if (e.touches.length !== 2) {
        pinch = null;
        return;
      }
      e.preventDefault();
      if (!pinch) {
        pinch = { dist: spanOf(e.touches), scale: scaleRef.current };
        return;
      }
      const [a, b] = [e.touches[0]!, e.touches[1]!];
      setZoom(pinch.scale * (spanOf(e.touches) / pinch.dist), { clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2 });
    };
    el.addEventListener('wheel', wheel, { passive: false });
    for (const t of ['touchstart', 'touchmove', 'touchend'] as const) el.addEventListener(t, touch, { passive: false });
    return () => {
      el.removeEventListener('wheel', wheel);
      for (const t of ['touchstart', 'touchmove', 'touchend'] as const) el.removeEventListener(t, touch);
    };
  }, []);

  // ---- find -------------------------------------------------------------------------------------
  const showMatch = (m: Match) => {
    file?.text(m.page).then((t) => {
      const run = t.run[m.start]!;
      scrollToPoint({ page: m.page, x: t.x[run]!, y: t.y[run]! }, { at: 0.3, onlyIfHidden: true });
    }, () => {});
  };
  const find = useFind(file, finding.open, () => page, showMatch);
  const openFind = () => {
    const selected = String(getSelection() ?? '').trim();
    const inPdf = scroller.current?.contains(getSelection()?.anchorNode ?? null);
    if (inPdf && selected && selected.length < 100) find.setQuery(selected.replace(/\s+/g, ' '));
    setFinding((f) => ({ open: true, nonce: f.nonce + 1 }));
  };
  const closeFind = () => {
    setFinding((f) => ({ ...f, open: false }));
    scroller.current?.focus({ preventScroll: true });
  };

  // ---- editor sync --------------------------------------------------------------------------------
  useEffect(() => {
    if (!props.handle) return;
    props.handle.current = {
      focusPoint() {
        const el = scroller.current;
        const l = layoutRef.current;
        if (!el || !l?.boxes.length) return null;
        const y = el.scrollTop + el.clientHeight / 3;
        const i = pageAt(l, y);
        const b = l.boxes[i]!;
        const [px, py] = unrotatePoint((b.w / l.scale) * 0.3, clamp((y - b.top) / l.scale, 0, b.h / l.scale), file!.sizes[i]!, rot);
        return { page: i + 1, x: px, y: py };
      },
    };
    return () => {
      if (props.handle) props.handle.current = null;
    };
  }, [props.handle, file, rot]);

  // Scroll to the SyncTeX highlight, also once the pages exist when the pane opened for it.
  const [flash, setFlash] = useState<PdfHighlight | null>(null);
  const hasPages = count > 0;
  useEffect(() => {
    const h = props.highlight;
    if (!h || !hasPages || h.nonce <= doneNonce) return;
    doneNonce = h.nonce;
    if (h.page > count) return;
    scrollToPoint({ page: h.page - 1, x: h.h, y: h.v - h.hh }, { at: 1 / 3, smooth: true, onlyIfHidden: h.soft });
    if (h.soft) return;
    setFlash(h);
  }, [props.highlight, hasPages]);
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 2000);
    return () => clearTimeout(t);
  }, [flash]);
  const flashStyle = () => {
    const box = flash && layout.boxes[flash.page - 1];
    const size = flash && file?.sizes[flash.page - 1];
    if (!box || !size) return null;
    const a = rotatePoint(flash.h, flash.v - flash.hh, size, rot);
    const b = rotatePoint(flash.h + Math.max(flash.w, 20), flash.v - flash.hh + Math.max(flash.hh, 10), size, rot);
    return {
      left: `${box.left + Math.min(a[0], b[0]) * scale - 4}px`,
      top: `${box.top + Math.min(a[1], b[1]) * scale - 4}px`,
      width: `${Math.abs(a[0] - b[0]) * scale + 8}px`,
      height: `${Math.abs(a[1] - b[1]) * scale + 8}px`,
    };
  };

  const onDbl = (e: MouseEvent) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('.pdf-page');
    if (!target || !props.onDoubleClick) return;
    const i = Number(target.dataset.idx);
    const rect = target.getBoundingClientRect();
    const [x, y] = unrotatePoint((e.clientX - rect.left) / scale, (e.clientY - rect.top) / scale, file!.sizes[i]!, rot);
    props.onDoubleClick(i + 1, x, y);
  };

  // ---- actions ----------------------------------------------------------------------------------
  const pickTheme = (t: PdfTheme) => {
    setTheme(t);
    store('ll-pdf-theme', t);
  };
  const pickSide = (next: { open: boolean; tab: SidebarTab }) => {
    setSide(next);
    store('ll-pdf-sidebar', `${next.open ? 'open' : 'closed'}-${next.tab}`);
  };
  const toggleSide = () => pickSide({ ...side, open: !side.open });
  const rotate = () => setRot(((rot + 90) % 360) as Rotation);
  const present = () => {
    if (!file) return;
    (document.activeElement as HTMLElement | null)?.blur();
    setShowing(page);
  };
  const print = () => {
    if (!props.url) return;
    const url = props.url;
    const frame = document.createElement('iframe');
    frame.className = 'pdf-print-frame';
    frame.src = url;
    frame.onload = () => {
      try {
        frame.contentWindow!.focus();
        frame.contentWindow!.print();
      } catch {
        // Some browsers keep their PDF viewer out of reach: print from a tab instead.
        window.open(url, '_blank', 'noopener');
      }
    };
    document.querySelectorAll('.pdf-print-frame').forEach((f) => f.remove());
    document.body.append(frame);
  };
  const canCompare = !!file && previousVersions(file.url).length > 0;

  const onKey = (e: KeyboardEvent) => {
    const inField = e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const wide = layout.width > view.w;
    let act: (() => unknown) | undefined;
    if (mod && !e.altKey && !e.shiftKey && key === 'f') act = openFind;
    else if (key === 'F3' || (mod && !e.altKey && key === 'g')) act = () => (finding.open ? find.step(e.shiftKey ? -1 : 1) : openFind());
    else if (mod && !e.altKey && (key === '+' || key === '=')) act = () => zoomBy(1.2);
    else if (mod && !e.altKey && key === '-') act = () => zoomBy(1 / 1.2);
    else if (mod && !e.altKey && key === '0') act = () => setZoom('fit');
    else if (key === 'Escape') act = menu ? () => setMenu(false) : finding.open ? closeFind : undefined;
    else if (e.altKey && !mod && !inField && key === 'ArrowLeft') act = trail.back.length ? () => travel('back') : undefined;
    else if (e.altKey && !mod && !inField && key === 'ArrowRight') act = trail.forward.length ? () => travel('forward') : undefined;
    else if (!mod && !e.altKey && !inField) {
      act = {
        Home: () => goPage(0),
        End: () => scroller.current!.scrollTo({ top: layout.height }),
        ArrowLeft: wide ? undefined : () => turn(-1),
        ArrowRight: wide ? undefined : () => turn(1),
        p: present,
        r: rotate,
        o: toggleSide,
        d: () => pickTheme(look === 'dark' ? 'light' : 'dark'),
        g: () => root.current?.querySelector<HTMLInputElement>('.pdf-page-input')?.select(),
      }[key];
    }
    if (!act || !file) return;
    e.preventDefault();
    e.stopPropagation();
    act();
  };

  const submitPage = (raw: string) => {
    const v = raw.trim();
    const label = file?.labels?.findIndex((l) => l.toLowerCase() === v.toLowerCase()) ?? -1;
    const n = /^\d+$/.test(v) ? Number(v) - 1 : label;
    if (n >= 0 && n < count) jump({ page: n, x: null, y: null });
    else toast(`No page “${v}”`, 'info');
  };

  const percent = Math.round(scale * 100);
  const item = (icon: string, text: string, run: () => void, hint = '', disabled = false) => (
    <button role="menuitem" disabled={disabled} onClick={() => { setMenu(false); run(); }}><PdfIcon name={icon} /> <span>{text}</span> {hint && <kbd>{hint}</kbd>}</button>
  );

  const pages = [];
  for (let i = range[0]; i <= Math.min(range[1], count - 1); i++) {
    const box = layout.boxes[i];
    if (!box || !file) continue;
    pages.push(
      <PdfPage
        key={i} file={file} index={i} box={box} scale={scale} sharp={sharp} dpr={dpr} rot={rot} dark={look === 'dark'} queue={queue}
        marks={finding.open ? find.byPage.get(i) : undefined} current={find.current} onLink={followLink} onHover={hover}
      />,
    );
  }
  const flashAt = flashStyle();

  return (
    <div class={`pdf-viewer look-${look}`} ref={root} onKeyDown={onKey} onPointerMove={() => hovered && !hovered.el.isConnected && setHovered(null)}>
      <div class="pdf-toolbar">
        <button class={`icon-btn ${side.open ? 'active' : ''}`} title="Contents and pages (O)" aria-label="Toggle PDF sidebar" aria-pressed={side.open} disabled={!file} onClick={toggleSide}><PdfIcon name="sidebar" /></button>
        {(trail.back.length > 0 || trail.forward.length > 0) && (
          <>
            <button class="icon-btn" title={`Back to where you were (${MAC ? '⌥' : 'Alt+'}←)`} aria-label="Back" disabled={!trail.back.length} onClick={() => travel('back')}><PdfIcon name="back" /></button>
            <button class="icon-btn" title={`Forward (${MAC ? '⌥' : 'Alt+'}→)`} aria-label="Forward" disabled={!trail.forward.length} onClick={() => travel('forward')}><PdfIcon name="forward" /></button>
          </>
        )}
        {file && (
          <span class="pdf-pages small">
            <button class="icon-btn hide-narrow" title="Previous page" aria-label="Previous page" disabled={page <= 0} onClick={() => turn(-1)}><PdfIcon name="up" /></button>
            <input
              class="pdf-page-input" aria-label="Page" title="Go to page (G)" inputMode="numeric" value={page + 1} style={{ width: `${String(count).length + 2.5}ch` }}
              onFocus={(e) => e.currentTarget.select()}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                submitPage(e.currentTarget.value);
                e.currentTarget.value = String(page + 1);
                scroller.current?.focus({ preventScroll: true });
              }}
              onBlur={(e) => (e.currentTarget.value = String(page + 1))}
            />
            <span class="muted">/ {count}</span>
            {file.labels?.[page] && file.labels[page] !== String(page + 1) && <span class="muted hide-narrow" title="Page number printed in the document">({file.labels[page]})</span>}
            <button class="icon-btn hide-narrow" title="Next page" aria-label="Next page" disabled={page >= count - 1} onClick={() => turn(1)}><PdfIcon name="down" /></button>
          </span>
        )}
        <div class="spacer" />
        <button class="icon-btn" title={`Zoom out (${CTRL}−)`} aria-label="Zoom out" onClick={() => zoomBy(1 / 1.2)}><PdfIcon name="minus" /></button>
        <select
          class="pdf-zoom small" aria-label="Zoom" title="Zoom" value={String(zoom)}
          onChange={(e) => {
            const v = e.currentTarget.value;
            setZoom(v === 'fit' || v === 'page' ? v : Number(v));
          }}
        >
          <option value="fit">{zoom === 'fit' ? `Fit width · ${percent}%` : 'Fit width'}</option>
          <option value="page">{zoom === 'page' ? `Fit page · ${percent}%` : 'Fit page'}</option>
          {typeof zoom === 'number' && !ZOOMS.includes(zoom) && <option value={String(zoom)}>{percent}%</option>}
          {ZOOMS.map((z) => <option key={z} value={String(z)}>{z * 100}%</option>)}
        </select>
        <button class="icon-btn" title={`Zoom in (${CTRL}+)`} aria-label="Zoom in" onClick={() => zoomBy(1.2)}><PdfIcon name="plus" /></button>
        <button class={`icon-btn ${finding.open ? 'active' : ''}`} title={`Find in PDF (${CTRL}F with the PDF focused)`} aria-label="Find in the PDF" disabled={!file} onClick={() => (finding.open ? closeFind() : openFind())}><PdfIcon name="search" /></button>
        <button class="icon-btn hide-narrow" title="Present full screen (P)" aria-label="Present" disabled={!file} onClick={present}><PdfIcon name="present" /></button>
        <div class="dropdown right">
          <button class={`icon-btn ${menu ? 'active' : ''}`} title="More PDF options" aria-label="More PDF options" aria-expanded={menu} disabled={!file} onClick={() => setMenu(!menu)}><PdfIcon name="more" /></button>
          {menu && (
            <>
              <div class="pdf-menu-back" onClick={() => setMenu(false)} />
              <div class="menu pdf-menu" role="menu">
                <div class="menu-label">Colours</div>
                <div class="pdf-choice" role="group" aria-label="PDF colours">
                  {THEMES.map(([t, name]) => <button key={t} class={theme === t ? 'active' : ''} aria-pressed={theme === t} onClick={() => pickTheme(t)}>{name}</button>)}
                </div>
                <div class="menu-label">Pages</div>
                <div class="pdf-choice" role="group" aria-label="Page layout">
                  {SPREADS.map(([s, name]) => <button key={s} class={spread === s ? 'active' : ''} aria-pressed={spread === s} onClick={() => setSpread(s)}>{name}</button>)}
                </div>
                {item('rotate', 'Rotate', rotate, 'R')}
                <button
                  role="menuitemcheckbox" aria-checked={follow} title="After each compile, scroll to the text at the cursor"
                  onClick={() => {
                    setFollowsCursor(!follow);
                    setFollow(!follow);
                  }}
                >
                  <PdfIcon name="follow" /> <span>Follow the cursor</span> {follow && <PdfIcon name="check" />}
                </button>
                <hr />
                {item('present', 'Present', present, 'P')}
                {props.onDetach && item('window', 'Open in a separate window', props.onDetach)}
                {item('compare', 'Compare with previous compile', () => setComparing(true), '', !canCompare)}
                {item('print', 'Print', print)}
              </div>
            </>
          )}
        </div>
      </div>
      {finding.open && <FindBar find={find} onClose={closeFind} nonce={finding.nonce} />}
      <div class="pdf-main">
        {side.open && file && <Sidebar file={file} tab={side.tab} onTab={(tab) => pickSide({ open: true, tab })} page={page} onJump={(t) => jump(t)} />}
        <div
          class="pdf-scroll" ref={scroller} tabIndex={0} role="document" aria-label="PDF"
          onScroll={() => {
            update();
            saveSoon();
            if (hovered) setHovered(null);
          }}
          onDblClick={onDbl}
        >
          {error && <div class="alert error">Could not load PDF: {error}</div>}
          {!props.url && !error && !file && <div class="pdf-empty muted">Compile the project to see the PDF preview.</div>}
          {file && (
            <div class="pdf-sheet" style={{ width: `${layout.width}px`, height: `${layout.height}px` }}>
              {pages}
              {flashAt && <div class="synctex-box" key={flash!.nonce} style={flashAt} />}
            </div>
          )}
        </div>
      </div>
      {file && hovered && <LinkPreview file={file} hovered={hovered} />}
      {file && showing !== null && (
        <Presentation
          file={file}
          start={showing}
          onClose={(p) => {
            setShowing(null);
            goPage(p);
            scroller.current?.focus({ preventScroll: true });
          }}
        />
      )}
      {file && comparing && (
        <Compare
          url={file.url}
          onClose={() => setComparing(false)}
          onPage={(p) => {
            setComparing(false);
            jump({ page: p, x: null, y: null });
          }}
        />
      )}
    </div>
  );
}
