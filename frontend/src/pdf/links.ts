/** Links of a page and the places they lead to. */
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';

/** A place in the document, in points from the top-left corner of the (unrotated) page. */
export interface Target {
  page: number;
  x: number | null;
  y: number | null;
}

export interface PageLink {
  /** Position in percent of the page, so zooming needs no update. */
  left: number;
  top: number;
  width: number;
  height: number;
  url?: string;
  dest?: string | unknown[];
  /** Named action, e.g. the navigation symbols of beamer. */
  action?: string;
}

/** Only web and mail links leave the document; anything else (javascript:, file:, …) is dropped. */
export function safeUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const u = new URL(raw);
    return ['http:', 'https:', 'mailto:'].includes(u.protocol) ? u.href : undefined;
  } catch {
    return undefined;
  }
}

export async function pageLinks(page: PDFPageProxy, rotation: number): Promise<PageLink[]> {
  const vp = page.getViewport({ scale: 1, rotation });
  const out: PageLink[] = [];
  for (const a of await page.getAnnotations()) {
    if (a.subtype !== 'Link') continue;
    const url = safeUrl(a.url);
    if (!url && !a.dest && !a.action) continue;
    const [x0, y0, x1, y1] = vp.convertToViewportRectangle(a.rect) as [number, number, number, number];
    out.push({
      left: (Math.min(x0, x1) / vp.width) * 100,
      top: (Math.min(y0, y1) / vp.height) * 100,
      width: (Math.abs(x1 - x0) / vp.width) * 100,
      height: (Math.abs(y1 - y0) / vp.height) * 100,
      url,
      dest: url ? undefined : (a.dest ?? undefined),
      action: url || a.dest ? undefined : a.action,
    });
  }
  return out;
}

export async function resolveDest(doc: PDFDocumentProxy, dest: string | unknown[] | null | undefined): Promise<Target | null> {
  const d = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
  if (!Array.isArray(d) || d[0] == null) return null;
  const page = typeof d[0] === 'number' ? d[0] : await doc.getPageIndex(d[0]).catch(() => -1);
  if (page < 0 || page >= doc.numPages) return null;
  const kind = (d[1] as { name?: string } | undefined)?.name;
  const num = (v: unknown) => (typeof v === 'number' ? v : null);
  let x: number | null = null;
  let y: number | null = null;
  if (kind === 'XYZ') [x, y] = [num(d[2]), num(d[3])];
  else if (kind === 'FitH' || kind === 'FitBH') y = num(d[2]);
  else if (kind === 'FitR') [x, y] = [num(d[2]), num(d[5])];
  const vp = (await doc.getPage(page + 1)).getViewport({ scale: 1 });
  const [px, py] = vp.convertToViewportPoint(x ?? 0, y ?? 0);
  return { page, x: x === null ? null : px!, y: y === null ? null : py! };
}

/** Where a named action leads from `page`. */
export function actionPage(action: string, page: number, count: number): number | null {
  const to = { NextPage: page + 1, PrevPage: page - 1, FirstPage: 0, LastPage: count - 1 }[action];
  return to === undefined || to < 0 || to >= count ? null : to;
}
