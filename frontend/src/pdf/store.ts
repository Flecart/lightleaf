/**
 * Loaded PDFs, shared by everything in the tab that shows them. A document lives while someone retains
 * it; the newest one also survives without users, so closing and reopening the PDF pane (or the logs)
 * shows it at once. Everything older is destroyed. The bytes of the last few compiles are kept as blobs,
 * which the browser may move to disk, for "compare with a previous compile".
 */
import * as pdfjs from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { FoldedText, foldPage } from './findText';
import type { Size } from './layout';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

/** Folded text of a page and where each run starts, in points from the page's top-left corner. */
export interface PageText extends FoldedText {
  x: Float32Array;
  y: Float32Array;
}

export interface PdfFile {
  url: string;
  doc: PDFDocumentProxy;
  /** Page sizes at scale 1, with the rotation stored in the PDF applied. */
  sizes: Size[];
  /** Page labels ("iv", or the frame number of a beamer slide), when the PDF has any. */
  labels: string[] | null;
  text: (index: number) => Promise<PageText>;
}

export interface PdfVersion {
  id: number;
  time: number;
  pages: number;
  blob: Blob;
}

interface Slot {
  url: string;
  users: number;
  promise: Promise<PdfFile>;
  file: PdfFile | null;
}

const MAX_VERSIONS = 6;
const MAX_VERSION_BYTES = 80_000_000;

const slots = new Map<string, Slot>();
const versions = new Map<string, PdfVersion[]>();
let newest: Slot | null = null;
let versionId = 0;

/** One worker for all documents: starting one parses 1 MB of script, which would delay every recompile. */
let worker: pdfjs.PDFWorker | null = null;
function sharedWorker() {
  if (!worker || worker.destroyed) worker = new pdfjs.PDFWorker();
  return worker;
}

const projectOf = (url: string) => /\/projects\/([0-9a-f]+)\//.exec(url)?.[1] ?? url;

export async function openPdf(blob: Blob): Promise<PDFDocumentProxy> {
  const data = new Uint8Array(await blob.arrayBuffer());
  return pdfjs.getDocument({ data, worker: sharedWorker(), isEvalSupported: false }).promise;
}

async function pageText(doc: PDFDocumentProxy, index: number): Promise<PageText> {
  const page = await doc.getPage(index + 1);
  const vp = page.getViewport({ scale: 1 });
  const items = (await page.getTextContent()).items.filter((i) => 'str' in i);
  const at = items.map((i) => vp.convertToViewportPoint(i.transform[4], i.transform[5]));
  return { ...foldPage(items), x: Float32Array.from(at, (p) => p[0]!), y: Float32Array.from(at, (p) => p[1]!) };
}

export async function describe(url: string, doc: PDFDocumentProxy): Promise<PdfFile> {
  const [pages, labels] = await Promise.all([
    Promise.all(Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1))),
    doc.getPageLabels().catch(() => null),
  ]);
  const texts = new Map<number, Promise<PageText>>();
  return {
    url,
    doc,
    labels: labels?.some((l, i) => l !== String(i + 1)) ? labels : null,
    sizes: pages.map((p) => {
      const vp = p.getViewport({ scale: 1 });
      return { w: vp.width, h: vp.height };
    }),
    text(index) {
      let t = texts.get(index);
      if (!t) texts.set(index, (t = pageText(doc, index)));
      return t;
    },
  };
}

async function load(url: string): Promise<PdfFile> {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(res.status === 404 ? 'the file does not exist (compile again)' : `the server answered ${res.status}`);
  const blob = await res.blob();
  const doc = await openPdf(blob);
  const list = versions.get(projectOf(url)) ?? [];
  versions.set(projectOf(url), list);
  list.push({ id: ++versionId, time: Date.now(), pages: doc.numPages, blob });
  const bytes = () => list.reduce((t, v) => t + v.blob.size, 0);
  while (list.length > MAX_VERSIONS || (list.length > 2 && bytes() > MAX_VERSION_BYTES)) list.shift();
  return describe(url, doc);
}

function sweep() {
  for (const slot of slots.values()) {
    if (slot.users > 0 || slot === newest) continue;
    slots.delete(slot.url);
    slot.promise.then((f) => f.doc.destroy()).catch(() => {});
  }
}

window.addEventListener('hashchange', () => {
  if (!newest || location.hash.includes(projectOf(newest.url))) return;
  versions.delete(projectOf(newest.url));
  newest = null;
  sweep();
});

/** Loads a PDF, or shares the one already loaded. `release` must be called once. */
export function acquire(url: string): { promise: Promise<PdfFile>; release: () => void } {
  let slot = slots.get(url);
  if (!slot) {
    const created: Slot = { url, users: 0, file: null, promise: load(url) };
    slot = created;
    slots.set(url, created);
    newest = created;
    created.promise.then(
      (f) => (created.file = f),
      () => {
        slots.delete(url);
        if (newest === created) newest = null;
      },
    );
  }
  const held = slot;
  held.users++;
  let released = false;
  return {
    promise: held.promise,
    release() {
      if (released) return;
      released = true;
      held.users--;
      // keep: let effects that still draw from the document cancel first.
      setTimeout(sweep);
    },
  };
}

/** The document, if it is loaded already. */
export const loaded = (url: string | null): PdfFile | null => (url && slots.get(url)?.file) || null;

/** The document behind `url`, also when no viewer shows it (the PDF is in another window, or hidden). */
export async function currentDocument(url: string | null): Promise<PDFDocumentProxy | null> {
  if (!url) return null;
  const { promise, release } = acquire(url);
  const file = await promise.catch(() => null);
  release();
  return file?.doc ?? null;
}

/** Earlier compiles seen by this tab, newest first, without the one shown. */
export const previousVersions = (url: string): PdfVersion[] => (versions.get(projectOf(url)) ?? []).slice(0, -1).reverse();
export const currentVersion = (url: string): PdfVersion | undefined => versions.get(projectOf(url))?.at(-1);

/** Read by the browser tests that check that old documents are let go. */
(window as any).__pdfDocuments = () => slots.size;
