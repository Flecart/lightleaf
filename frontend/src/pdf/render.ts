/** Drawing pages to canvases: size limits, a queue that draws what is looked at first, dark-mode images. */
import type { PDFPageProxy } from 'pdfjs-dist';
import type { Rotation } from './layout';

/** 16 megapixels = 64 MB per page; beyond that the browser scales the picture up. */
const MAX_PIXELS = 16_000_000;

export interface ImageArea {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Drawing {
  canvas: HTMLCanvasElement;
  promise: Promise<unknown>;
  cancel: () => void;
  /** Bitmap images on the page, in canvas pixels (filled while drawing). */
  images: ImageArea[];
}

export const freeCanvas = (c: HTMLCanvasElement | null | undefined) => {
  if (!c) return;
  c.width = c.height = 0;
  c.remove();
};

export const isCancelled = (e: unknown) => (e as Error | null)?.name === 'RenderingCancelledException';

/** Draws a page to fill `w`×`h` CSS pixels, or with `clip` only that part of it. */
export function drawPage(
  page: PDFPageProxy,
  size: { w: number; h: number },
  opts: { rot?: Rotation; dpr?: number; clip?: { x: number; y: number; w: number; h: number } } = {},
): Drawing {
  const rotation = (page.rotate + (opts.rot ?? 0)) % 360;
  const base = page.getViewport({ scale: 1, rotation });
  const area = opts.clip ?? { x: 0, y: 0, w: size.w, h: size.h };
  const wanted = opts.dpr ?? (window.devicePixelRatio || 1);
  const dpr = Math.min(wanted, Math.sqrt(MAX_PIXELS / Math.max(1, area.w * area.h)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(area.w * dpr));
  canvas.height = Math.max(1, Math.round(area.h * dpr));
  const viewport = page.getViewport({ scale: (size.w / base.width) * dpr, rotation });
  const ctx = canvas.getContext('2d', { alpha: false })!;
  const images = watchImages(ctx);
  const task = page.render({
    canvasContext: ctx,
    viewport,
    transform: [(size.w * dpr) / viewport.width, 0, 0, (size.h * dpr) / viewport.height, -area.x * dpr, -area.y * dpr],
  });
  return { canvas, promise: task.promise, cancel: () => task.cancel(), images };
}

/**
 * Records where bitmap images are painted. pdf.js draws them with the long forms of `drawImage`, and
 * stencil masks and transparency groups with the short one, so counting arguments tells them apart
 * without parsing the page a second time.
 */
function watchImages(ctx: CanvasRenderingContext2D): ImageArea[] {
  const found: ImageArea[] = [];
  const draw = ctx.drawImage as (...args: unknown[]) => void;
  ctx.drawImage = (...args: unknown[]) => {
    if (args.length >= 5 && found.length < 200) {
      const [x, y, w, h] = args.slice(-4) as [number, number, number, number];
      const m = ctx.getTransform();
      const pts = [[x, y], [x + w, y], [x, y + h], [x + w, y + h]].map(([a, b]) => m.transformPoint({ x: a!, y: b! }));
      const xs = pts.map((p) => p.x);
      const ys = pts.map((p) => p.y);
      const left = Math.max(0, Math.floor(Math.min(...xs)));
      const top = Math.max(0, Math.floor(Math.min(...ys)));
      const right = Math.min(ctx.canvas.width, Math.ceil(Math.max(...xs)));
      const bottom = Math.min(ctx.canvas.height, Math.ceil(Math.max(...ys)));
      if (right - left > 16 && bottom - top > 16) found.push({ x: left, y: top, w: right - left, h: bottom - top });
    }
    draw.apply(ctx, args);
  };
  return found;
}

/** Diagrams on white look right when inverted with the page; photos and dark screenshots do not. */
function mostlyWhite(source: HTMLCanvasElement, a: ImageArea): boolean {
  const n = 24;
  const c = document.createElement('canvas');
  c.width = c.height = n;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(source, a.x, a.y, a.w, a.h, 0, 0, n, n);
  const px = ctx.getImageData(0, 0, n, n).data;
  let white = 0;
  for (let i = 0; i < px.length; i += 4) if (Math.min(px[i]!, px[i + 1]!, px[i + 2]!) > 225) white++;
  return white > (n * n) / 2;
}

/** Copies of the photos on a page, to lay over the inverted canvas in dark mode. */
export function photoPatches(canvas: HTMLCanvasElement, images: ImageArea[]): HTMLCanvasElement[] {
  const total = canvas.width * canvas.height;
  return images
    .filter((a) => a.w * a.h > total * 0.002 && a.w * a.h < total * 0.9 && !mostlyWhite(canvas, a))
    .map((a) => {
      const c = document.createElement('canvas');
      c.width = a.w;
      c.height = a.h;
      c.className = 'pdf-photo';
      c.getContext('2d', { alpha: false })!.drawImage(canvas, a.x, a.y, a.w, a.h, 0, 0, a.w, a.h);
      Object.assign(c.style, {
        left: `${(a.x / canvas.width) * 100}%`,
        top: `${(a.y / canvas.height) * 100}%`,
        width: `${(a.w / canvas.width) * 100}%`,
        height: `${(a.h / canvas.height) * 100}%`,
      });
      return c;
    });
}

interface Job {
  index: number;
  run: () => Promise<unknown>;
}

/** Runs drawing jobs two at a time, nearest to the page being read first. */
export class RenderQueue {
  focus = 0;
  private waiting = new Set<Job>();
  private running = 0;

  /** Returns a function that takes the job out again if it has not started. */
  add(index: number, run: () => Promise<unknown>): () => void {
    const job = { index, run };
    this.waiting.add(job);
    setTimeout(() => this.pump());
    return () => this.waiting.delete(job);
  }

  private pump() {
    while (this.running < 2 && this.waiting.size) {
      let next: Job | null = null;
      for (const j of this.waiting) {
        if (!next || Math.abs(j.index - this.focus) < Math.abs(next.index - this.focus)) next = j;
      }
      this.waiting.delete(next!);
      this.running++;
      next!
        .run()
        .catch(() => {})
        .finally(() => {
          this.running--;
          this.pump();
        });
    }
  }
}
