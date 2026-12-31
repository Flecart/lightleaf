/**
 * Page geometry of the PDF viewer: where every page sits for a zoom, rotation and spread, which pages
 * a scroll position shows, and anchors that keep the reading position across relayouts.
 * Pure functions, so a 300-page document costs one array and no DOM.
 */

export interface Size {
  w: number;
  h: number;
}

export type Rotation = 0 | 90 | 180 | 270;
/** `cover`: two pages side by side with the first page alone, like a bound book. */
export type Spread = 'single' | 'two' | 'cover';
/** `fit` = fit width, `page` = fit whole page, a number = CSS pixels per PDF point. */
export type Zoom = 'fit' | 'page' | number;

export interface Box extends Size {
  left: number;
  top: number;
  /** Extent of the row the page is in (pages of a spread may differ in height). */
  rowTop: number;
  rowBottom: number;
}

export interface Layout {
  boxes: Box[];
  width: number;
  height: number;
  scale: number;
}

export const GAP = 12;
export const PAD_X = 16;
export const PAD_TOP = 12;
export const PAD_BOTTOM = 40;
export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 8;

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export const rotatedSize = (s: Size, rot: Rotation): Size => (rot % 180 ? { w: s.h, h: s.w } : s);

/** A point of the unrotated page, on the page turned clockwise by `rot`. */
export function rotatePoint(x: number, y: number, s: Size, rot: Rotation): [number, number] {
  if (rot === 90) return [s.h - y, x];
  if (rot === 180) return [s.w - x, s.h - y];
  if (rot === 270) return [y, s.w - x];
  return [x, y];
}

/** Inverse of `rotatePoint`; `s` is still the unrotated size. */
export function unrotatePoint(x: number, y: number, s: Size, rot: Rotation): [number, number] {
  if (rot === 90) return [y, s.h - x];
  if (rot === 180) return [s.w - x, s.h - y];
  if (rot === 270) return [s.w - y, x];
  return [x, y];
}

/** Page indexes grouped into rows. */
export function rowsOf(count: number, spread: Spread): number[][] {
  const rows: number[][] = [];
  let i = 0;
  if (spread === 'cover' && count > 0) rows.push([i++]);
  const step = spread === 'single' ? 1 : 2;
  for (; i < count; i += step) rows.push(step === 2 && i + 1 < count ? [i, i + 1] : [i]);
  return rows;
}

const rowSize = (sizes: Size[], row: number[]) => ({
  w: row.reduce((t, i) => t + sizes[i]!.w, 0),
  h: Math.max(...row.map((i) => sizes[i]!.h)),
});

export function zoomScale(zoom: Zoom, sizes: Size[], spread: Spread, view: Size, page = 0): number {
  if (typeof zoom === 'number') return clamp(zoom, MIN_ZOOM, MAX_ZOOM);
  const rows = rowsOf(sizes.length, spread);
  if (!rows.length) return 1;
  const gap = spread === 'single' ? 0 : GAP;
  const width = (view.w - 2 * PAD_X - gap) / Math.max(...rows.map((r) => rowSize(sizes, r).w));
  if (zoom === 'fit') return clamp(width, MIN_ZOOM, MAX_ZOOM);
  const row = rows.find((r) => r.includes(page)) ?? rows[0]!;
  return clamp(Math.min(width, (view.h - 2 * GAP) / rowSize(sizes, row).h), MIN_ZOOM, MAX_ZOOM);
}

/** Boxes are whole CSS pixels, so canvases map 1:1 to the screen instead of being resampled. */
export function layoutPages(sizes: Size[], scale: number, spread: Spread, viewWidth: number): Layout {
  const boxes: Box[] = [];
  const rows = rowsOf(sizes.length, spread).map((row) => ({
    row,
    px: row.map((i) => ({ w: Math.round(sizes[i]!.w * scale), h: Math.round(sizes[i]!.h * scale) })),
  }));
  const rowW = (px: Size[]) => px.reduce((t, p) => t + p.w, 0) + GAP * (px.length - 1);
  const width = rows.reduce((m, r) => Math.max(m, rowW(r.px) + 2 * PAD_X), Math.floor(viewWidth));
  let top = PAD_TOP;
  for (const { row, px } of rows) {
    const h = Math.max(...px.map((p) => p.h));
    let left = Math.floor((width - rowW(px)) / 2);
    row.forEach((i, k) => {
      const p = px[k]!;
      boxes[i] = { left, top: top + Math.floor((h - p.h) / 2), w: p.w, h: p.h, rowTop: top, rowBottom: top + h };
      left += p.w + GAP;
    });
    top += h + GAP;
  }
  return { boxes, width, height: boxes.length ? top - GAP + PAD_BOTTOM : 0, scale };
}

/** First page whose row ends below `y`; the last page when there is none. */
export function pageAt(layout: Layout, y: number): number {
  const b = layout.boxes;
  let lo = 0;
  let hi = b.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (b[mid]!.rowBottom > y) hi = mid;
    else lo = mid + 1;
  }
  return Math.max(0, lo);
}

/** Inclusive range of pages touching the vertical span. */
export function visibleRange(layout: Layout, top: number, bottom: number): [number, number] {
  const n = layout.boxes.length;
  if (!n) return [0, -1];
  const first = pageAt(layout, top);
  let last = first;
  while (last + 1 < n && layout.boxes[last + 1]!.rowTop < bottom) last++;
  return [first, last];
}

/** A spot of the document held at a spot of the viewport while the layout changes around it. */
export interface Anchor {
  page: number;
  fx: number;
  fy: number;
  vx: number;
  vy: number;
}

export function anchorAt(layout: Layout, scrollLeft: number, scrollTop: number, vx: number, vy: number): Anchor {
  const x = scrollLeft + vx;
  const y = scrollTop + vy;
  let page = pageAt(layout, y);
  const next = layout.boxes[page + 1];
  if (next && next.rowTop === layout.boxes[page]!.rowTop && next.left <= x) page++;
  const b = layout.boxes[page] ?? { left: 0, top: 0, w: 1, h: 1 };
  return { page, fx: (x - b.left) / b.w, fy: (y - b.top) / b.h, vx, vy };
}

export function anchorScroll(layout: Layout, a: Anchor): { left: number; top: number } {
  const b = layout.boxes[Math.min(a.page, layout.boxes.length - 1)];
  if (!b) return { left: 0, top: 0 };
  return { left: b.left + a.fx * b.w - a.vx, top: b.top + a.fy * b.h - a.vy };
}
