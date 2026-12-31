/** Pairs the pages of two versions of a PDF and finds the areas that differ. Pure functions. */

/** A small greyscale picture of a page. */
export interface Fingerprint {
  w: number;
  h: number;
  px: Uint8Array;
  hash: string;
}

/** A page of the old and of the new version; null when it exists in one only. */
export interface PagePair {
  a: number | null;
  b: number | null;
  same: boolean;
}

export function fingerprint(rgba: Uint8ClampedArray, w: number, h: number): Fingerprint {
  const px = new Uint8Array(w * h);
  let h1 = 0x811c9dc5;
  let h2 = 0x1000193;
  for (let i = 0; i < px.length; i++) {
    const v = (rgba[i * 4]! * 77 + rgba[i * 4 + 1]! * 151 + rgba[i * 4 + 2]! * 28) >> 8;
    px[i] = v;
    // keep: hash the colours too, or a change of hue with equal brightness would go unnoticed.
    const c = (rgba[i * 4]! << 16) | (rgba[i * 4 + 1]! << 8) | rgba[i * 4 + 2]!;
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) + i;
  }
  return { w, h, px, hash: `${w}x${h}:${h1 >>> 0}:${h2 >>> 0}` };
}

/** Share of the inked pixels that differ, 0 (equal) to 1. */
export function difference(a: Fingerprint, b: Fingerprint): number {
  if (a.hash === b.hash) return 0;
  if (a.w !== b.w || a.h !== b.h) return 1;
  let ink = 0;
  let diff = 0;
  for (let i = 0; i < a.px.length; i++) {
    const x = 255 - a.px[i]!;
    const y = 255 - b.px[i]!;
    ink += Math.max(x, y);
    diff += Math.abs(x - y);
  }
  return ink ? diff / ink : 0;
}

/** Cost of leaving a page unpaired: two pages sharing hardly any ink are not the same page. */
const GAP_COST = 0.45;
/** Above this many combinations, changed stretches are paired in order instead of by likeness. */
const MAX_CELLS = 20_000;

function pairStretch(a: Fingerprint[], b: Fingerprint[], a0: number, b0: number): PagePair[] {
  const n = a.length;
  const m = b.length;
  const out: PagePair[] = [];
  if (n === m || n * m > MAX_CELLS) {
    for (let i = 0; i < Math.max(n, m); i++) out.push({ a: i < n ? a0 + i : null, b: i < m ? b0 + i : null, same: false });
    return out;
  }
  const W = m + 1;
  const cost = new Float64Array((n + 1) * W);
  const pair = new Float64Array((n + 1) * W);
  for (let i = n; i >= 0; i--) {
    for (let j = m; j >= 0; j--) {
      if (i === n || j === m) {
        cost[i * W + j] = (n - i + m - j) * GAP_COST;
        continue;
      }
      pair[i * W + j] = difference(a[i]!, b[j]!) + cost[(i + 1) * W + j + 1]!;
      cost[i * W + j] = Math.min(pair[i * W + j]!, GAP_COST + Math.min(cost[(i + 1) * W + j]!, cost[i * W + j + 1]!));
    }
  }
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && cost[i * W + j] === pair[i * W + j]) out.push({ a: a0 + i++, b: b0 + j++, same: false });
    else if (j === m || (i < n && cost[(i + 1) * W + j]! <= cost[i * W + j + 1]!)) out.push({ a: a0 + i++, b: null, same: false });
    else out.push({ a: null, b: b0 + j++, same: false });
  }
  return out;
}

/** Identical pages are matched first (longest common subsequence); the stretches between by likeness. */
export function alignPages(a: Fingerprint[], b: Fingerprint[]): PagePair[] {
  const n = a.length;
  const m = b.length;
  const W = m + 1;
  const lcs = new Uint16Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * W + j] = a[i]!.hash === b[j]!.hash ? lcs[(i + 1) * W + j + 1]! + 1 : Math.max(lcs[(i + 1) * W + j]!, lcs[i * W + j + 1]!);
    }
  }
  const out: PagePair[] = [];
  let i = 0;
  let j = 0;
  let i0 = 0;
  let j0 = 0;
  const flush = () => out.push(...pairStretch(a.slice(i0, i), b.slice(j0, j), i0, j0));
  while (i < n && j < m) {
    if (a[i]!.hash === b[j]!.hash) {
      flush();
      out.push({ a: i++, b: j++, same: true });
      i0 = i;
      j0 = j;
    } else if (lcs[(i + 1) * W + j]! >= lcs[i * W + j + 1]!) i++;
    else j++;
  }
  i = n;
  j = m;
  flush();
  return out;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Boxes around the areas where two RGBA pictures of equal size differ; near changes share a box. */
export function changedAreas(a: Uint8ClampedArray, b: Uint8ClampedArray, w: number, h: number, cell = 8): Rect[] {
  const cw = Math.ceil(w / cell);
  const ch = Math.ceil(h / cell);
  const hit = new Uint8Array(cw * ch);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!) > 60) {
        hit[Math.floor(y / cell) * cw + Math.floor(x / cell)] = 1;
      }
    }
  }
  const out: Rect[] = [];
  const stack: number[] = [];
  for (let s = 0; s < hit.length; s++) {
    if (hit[s] !== 1) continue;
    let [x0, y0, x1, y1] = [cw, ch, 0, 0];
    hit[s] = 2;
    stack.push(s);
    while (stack.length) {
      const c = stack.pop()!;
      const cx = c % cw;
      const cy = Math.floor(c / cw);
      x0 = Math.min(x0, cx);
      x1 = Math.max(x1, cx);
      y0 = Math.min(y0, cy);
      y1 = Math.max(y1, cy);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= cw || ny >= ch || hit[ny * cw + nx] !== 1) continue;
          hit[ny * cw + nx] = 2;
          stack.push(ny * cw + nx);
        }
      }
    }
    out.push({ x: x0 * cell, y: y0 * cell, w: Math.min(w, (x1 + 1) * cell) - x0 * cell, h: Math.min(h, (y1 + 1) * cell) - y0 * cell });
  }
  return out;
}
