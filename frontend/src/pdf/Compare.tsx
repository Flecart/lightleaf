/** Compares the PDF shown with an earlier compile, page by page, by looking at the rendered pages. */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { alignPages, changedAreas, Fingerprint, fingerprint, PagePair, Rect } from './align';
import { currentVersion, openPdf, PdfVersion, previousVersions } from './store';
import { drawPage, freeCanvas } from './render';
import { PdfIcon } from './icons';

const PRINT_W = 220;

async function picture(doc: PDFDocumentProxy, index: number, width: number) {
  const page = await doc.getPage(index + 1);
  const vp = page.getViewport({ scale: 1 });
  const d = drawPage(page, { w: width, h: Math.round((width * vp.height) / vp.width) }, { dpr: 1 });
  await d.promise;
  return d.canvas;
}

async function printOf(doc: PDFDocumentProxy, index: number): Promise<Fingerprint> {
  const c = await picture(doc, index, PRINT_W);
  const px = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
  const f = fingerprint(px, c.width, c.height);
  freeCanvas(c);
  (await doc.getPage(index + 1)).cleanup();
  return f;
}

interface Sides {
  a: PDFDocumentProxy;
  b: PDFDocumentProxy;
}

const when = (v: PdfVersion) => new Date(v.time).toLocaleTimeString();

export function Compare({ url, onClose, onPage }: { url: string; onClose: () => void; onPage: (page: number) => void }) {
  // Fixed while the view is open: a recompile in the background must not change what is compared.
  const { older, current } = useMemo(() => ({ older: previousVersions(url), current: currentVersion(url) }), []);
  const [base, setBase] = useState(older[0]?.id ?? 0);
  const [sides, setSides] = useState<Sides | null>(null);
  const [progress, setProgress] = useState(0);
  const [pairs, setPairs] = useState<PagePair[] | null>(null);
  const [selected, setSelected] = useState(0);
  const [mode, setMode] = useState<'side' | 'overlay'>('side');
  const [error, setError] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const prints = useRef<Fingerprint[] | null>(null);
  const picked = useRef(false);

  useEffect(() => root.current?.focus(), []);

  useEffect(() => {
    const old = older.find((v) => v.id === base);
    if (!old || !current) return;
    let stopped = false;
    const docs: PDFDocumentProxy[] = [];
    setPairs(null);
    setSides(null);
    setProgress(0);
    setError('');
    (async () => {
      const a = await openPdf(old.blob);
      docs.push(a);
      const b = await openPdf(current.blob);
      docs.push(b);
      if (stopped) return;
      const total = a.numPages + (prints.current ? 0 : b.numPages);
      let done = 0;
      const all = async (doc: PDFDocumentProxy) => {
        const out: Fingerprint[] = [];
        for (let i = 0; i < doc.numPages && !stopped; i++) {
          out.push(await printOf(doc, i));
          setProgress(++done / total);
        }
        return out;
      };
      const pa = await all(a);
      const pb = prints.current ?? (await all(b));
      if (stopped) return;
      prints.current = pb;
      const changed = alignPages(pa, pb).filter((p) => !p.same);
      // Compiling twice without an edit is common: look further back, unless the user chose this one.
      const next = older[older.indexOf(old) + 1];
      if (!changed.length && next && !picked.current) return setBase(next.id);
      setPairs(changed);
      setSelected(0);
      setSides({ a, b });
    })()
      .catch((e) => !stopped && setError(String(e?.message ?? e)))
      .finally(() => stopped && docs.forEach((d) => d.destroy()));
    return () => {
      stopped = true;
      docs.forEach((d) => d.destroy().catch(() => {}));
    };
  }, [base]);

  const pair = pairs?.[selected];
  const kind = (p: PagePair) => (p.a === null ? 'added' : p.b === null ? 'removed' : 'changed');
  return (
    <div
      ref={root}
      class="pdf-compare"
      role="dialog"
      aria-label="Compare with a previous compile"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (!e.ctrlKey && !e.metaKey) e.stopPropagation();
        const by = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
        if (e.key === 'Escape') onClose();
        else if (by && pairs?.length && !(e.target instanceof HTMLSelectElement)) {
          e.preventDefault();
          setSelected(Math.min(pairs.length - 1, Math.max(0, selected + by)));
        }
      }}
    >
      <header>
        <b>Changes since</b>
        <select aria-label="Earlier compile" value={base} onChange={(e) => { picked.current = true; setBase(Number(e.currentTarget.value)); }}>
          {older.map((v) => <option key={v.id} value={v.id}>compile at {when(v)} ({v.pages} p.)</option>)}
        </select>
        <div class="spacer" />
        <div class="segmented">
          <button class={mode === 'side' ? 'active' : ''} onClick={() => setMode('side')}>Side by side</button>
          <button class={mode === 'overlay' ? 'active' : ''} onClick={() => setMode('overlay')}>Overlay</button>
        </div>
        <button class="icon-btn" title="Close (Esc)" aria-label="Close comparison" onClick={onClose}><PdfIcon name="x" /></button>
      </header>
      {error && <div class="alert error">Could not compare: {error}</div>}
      {!error && !pairs && (
        <div class="pdf-compare-wait">
          <progress max={1} value={progress} />
          <span class="muted small">Comparing pages…</span>
        </div>
      )}
      {pairs && !pairs.length && <div class="pdf-compare-wait"><PdfIcon name="check" size={32} /> No visible changes.</div>}
      {pairs && pairs.length > 0 && (
        <div class="pdf-compare-body">
          <ul class="pdf-compare-list">
            {pairs.map((p, i) => (
              <li key={i}>
                <button class={`${kind(p)} ${i === selected ? 'active' : ''}`} onClick={() => setSelected(i)}>
                  Page {(p.b ?? p.a)! + 1}<span>{kind(p)}</span>
                </button>
              </li>
            ))}
          </ul>
          {sides && pair && <PairView key={`${base}-${selected}-${mode}`} sides={sides} pair={pair} mode={mode} onPage={onPage} />}
        </div>
      )}
    </div>
  );
}

function PairView({ sides, pair, mode, onPage }: { sides: Sides; pair: PagePair; mode: 'side' | 'overlay'; onPage: (p: number) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const [out, setOut] = useState<{ canvases: { title: string; canvas: HTMLCanvasElement; b: boolean }[]; areas: Rect[]; w: number; h: number } | null>(null);

  useEffect(() => {
    let stopped = false;
    const made: HTMLCanvasElement[] = [];
    (async () => {
      const el = host.current!;
      const both = pair.a !== null && pair.b !== null;
      const columns = mode === 'side' && both ? 2 : 1;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const width = Math.round(Math.min(1000, (el.clientWidth - 24 * (columns + 1)) / columns) * dpr);
      const a = pair.a === null ? null : await picture(sides.a, pair.a, width);
      if (a) made.push(a);
      const b = pair.b === null ? null : await picture(sides.b, pair.b, width);
      if (b) made.push(b);
      if (stopped) return made.forEach(freeCanvas);
      let areas: Rect[] = [];
      const canvases = [];
      const first = (a ?? b)!;
      if (a && b && a.width === b.width && a.height === b.height) {
        const ctxB = b.getContext('2d')!;
        const pa = a.getContext('2d')!.getImageData(0, 0, a.width, a.height);
        const pb = ctxB.getImageData(0, 0, a.width, a.height);
        areas = changedAreas(pa.data, pb.data, a.width, a.height, Math.round(8 * dpr));
        if (mode === 'overlay') {
          // Old ink in red, new ink in blue-green, common ink stays dark.
          for (let i = 0; i < pb.data.length; i += 4) {
            const grey = (d: Uint8ClampedArray) => (d[i]! * 77 + d[i + 1]! * 151 + d[i + 2]! * 28) >> 8;
            const [ga, gb] = [grey(pa.data), grey(pb.data)];
            pb.data[i] = gb;
            pb.data[i + 1] = pb.data[i + 2] = ga;
          }
          ctxB.putImageData(pb, 0, 0);
          canvases.push({ title: 'Red: removed. Blue-green: added.', canvas: b, b: true });
        }
      }
      if (!canvases.length) {
        if (a) canvases.push({ title: `Before, page ${pair.a! + 1}`, canvas: a, b: false });
        if (b) canvases.push({ title: `Now, page ${pair.b! + 1}`, canvas: b, b: true });
      }
      setOut({ canvases, areas, w: first.width, h: first.height });
    })().catch(() => {});
    return () => {
      stopped = true;
      made.forEach(freeCanvas);
    };
  }, []);

  return (
    <div class="pdf-compare-view" ref={host}>
      {out?.canvases.map((c) => (
        <figure key={c.title}>
          <figcaption class="small muted">
            {c.title}
            {c.b && <button class="link" onClick={() => onPage(pair.b!)}>Show in the PDF</button>}
          </figcaption>
          <div class="pdf-compare-page" ref={(el) => { if (el && c.canvas.parentElement !== el) el.prepend(c.canvas); }}>
            {out.areas.map((r, i) => (
              <div
                key={i}
                class={`pdf-change ${c.b ? 'new' : 'old'} ${mode}`}
                style={{ left: `${(r.x / out.w) * 100}%`, top: `${(r.y / out.h) * 100}%`, width: `${(r.w / out.w) * 100}%`, height: `${(r.h / out.h) * 100}%` }}
              />
            ))}
          </div>
        </figure>
      ))}
    </div>
  );
}
