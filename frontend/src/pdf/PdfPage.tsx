/** One page on screen: canvas, selectable text, links and search marks. Mounted only near the viewport. */
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { TextLayer } from 'pdfjs-dist';
import type { Box, Rotation } from './layout';
import type { PdfFile } from './store';
import { Match, matchPieces } from './findText';
import { PageLink, pageLinks } from './links';
import { Drawing, drawPage, freeCanvas, ImageArea, photoPatches, RenderQueue } from './render';

interface Props {
  file: PdfFile;
  index: number;
  box: Box;
  scale: number;
  /** Size to draw at; lags behind `box` while zooming, when the old picture is stretched instead. */
  sharp: number;
  dpr: number;
  rot: Rotation;
  dark: boolean;
  queue: RenderQueue;
  marks?: Match[];
  current: Match | null;
  onLink: (link: PageLink) => void;
  onHover: (link: PageLink | null, el?: HTMLElement) => void;
}

export function PdfPage(p: Props) {
  const root = useRef<HTMLDivElement>(null);
  const canvasHost = useRef<HTMLDivElement>(null);
  const textHost = useRef<HTMLDivElement>(null);
  const markHost = useRef<HTMLDivElement>(null);
  const shown = useRef<{ canvas: HTMLCanvasElement; images: ImageArea[] } | null>(null);
  const [drawn, setDrawn] = useState(0);
  const [runs, setRuns] = useState<HTMLElement[] | null>(null);
  const [links, setLinks] = useState<PageLink[]>([]);
  const box = useRef(p.box);
  box.current = p.box;

  useEffect(() => {
    let drawing: Drawing | null = null;
    let stopped = false;
    const unqueue = p.queue.add(p.index, async () => {
      const page = await p.file.doc.getPage(p.index + 1);
      if (stopped) return;
      drawing = drawPage(page, box.current, { rot: p.rot, dpr: p.dpr });
      try {
        await drawing.promise;
      } catch (e) {
        freeCanvas(drawing.canvas);
        throw e;
      }
      if (stopped) return freeCanvas(drawing.canvas);
      const old = shown.current?.canvas;
      shown.current = drawing;
      canvasHost.current?.prepend(drawing.canvas);
      freeCanvas(old);
      setDrawn((n) => n + 1);
    });
    return () => {
      stopped = true;
      unqueue();
      drawing?.cancel();
    };
  }, [p.file, p.sharp, p.rot, p.dpr]);

  useEffect(() => {
    if (!p.dark || !shown.current) return;
    const patches = photoPatches(shown.current.canvas, shown.current.images);
    canvasHost.current?.append(...patches);
    return () => patches.forEach(freeCanvas);
  }, [p.dark, drawn]);

  useEffect(() => {
    let stopped = false;
    let layer: TextLayer | null = null;
    // keep: text needs its own pass even when the picture is drawn already, but never before it.
    const unqueue = p.queue.add(p.index + 0.5, async () => {
      const page = await p.file.doc.getPage(p.index + 1);
      const [content, found] = await Promise.all([page.getTextContent(), pageLinks(page, (page.rotate + p.rot) % 360).catch(() => [])]);
      if (stopped) return;
      setLinks(found);
      const container = document.createElement('div');
      container.className = 'textLayer';
      layer = new TextLayer({ textContentSource: content, container, viewport: page.getViewport({ scale: 1, rotation: (page.rotate + p.rot) % 360 }) });
      await layer.render();
      if (stopped) return;
      const end = document.createElement('div');
      end.className = 'endOfContent';
      container.append(end);
      textHost.current?.replaceChildren(container);
      setRuns(layer.textDivs);
    });
    return () => {
      stopped = true;
      unqueue();
      layer?.cancel();
    };
  }, [p.file, p.rot]);

  // Marks are boxes over the text, so the selectable text itself is never rewritten.
  useLayoutEffect(() => {
    const host = markHost.current!;
    if (!p.marks?.length || !runs) return host.replaceChildren();
    let stopped = false;
    p.file.text(p.index).then((text) => {
      if (stopped || !root.current) return;
      const area = root.current.getBoundingClientRect();
      const out = document.createDocumentFragment();
      for (const m of p.marks!) {
        const isCurrent = p.current?.page === m.page && p.current.start === m.start;
        for (const piece of matchPieces(text, m)) {
          const node = runs[piece.run]?.firstChild;
          if (!node) continue;
          const range = document.createRange();
          range.setStart(node, Math.min(piece.from, node.nodeValue!.length));
          range.setEnd(node, Math.min(piece.to, node.nodeValue!.length));
          for (const r of range.getClientRects()) {
            if (r.width < 0.5) continue;
            const mark = document.createElement('div');
            mark.className = isCurrent ? 'pdf-mark current' : 'pdf-mark';
            Object.assign(mark.style, {
              left: `${((r.left - area.left) / area.width) * 100}%`,
              top: `${((r.top - area.top) / area.height) * 100}%`,
              width: `${(r.width / area.width) * 100}%`,
              height: `${(r.height / area.height) * 100}%`,
            });
            out.append(mark);
          }
        }
      }
      host.replaceChildren(out);
    }, () => {});
    return () => {
      stopped = true;
    };
  }, [p.marks, p.current, runs]);

  useEffect(
    () => () => {
      freeCanvas(shown.current?.canvas);
      shown.current = null;
    },
    [],
  );

  // Free the page's decoded images and fonts once it is out of view.
  useEffect(() => {
    const { doc } = p.file;
    return () => {
      setTimeout(() => {
        try {
          doc.getPage(p.index + 1).then((page) => page.cleanup(), () => {});
        } catch {
          /* the document is gone */
        }
      }, 500);
    };
  }, [p.file]);

  const selecting = (e: PointerEvent) => {
    const layer = textHost.current?.firstElementChild;
    if (!layer || e.button !== 0) return;
    layer.classList.add('selecting');
    window.addEventListener('pointerup', () => layer.classList.remove('selecting'), { once: true });
  };

  const { box: b } = p;
  return (
    <div
      ref={root}
      class="pdf-page"
      data-idx={p.index}
      style={{ left: `${b.left}px`, top: `${b.top}px`, width: `${b.w}px`, height: `${b.h}px`, '--scale-factor': p.scale }}
    >
      <div class="pdf-canvas" ref={canvasHost} />
      <div class="pdf-marks" ref={markHost} />
      <div class="pdf-text" ref={textHost} onPointerDown={selecting} />
      {links.map((l, i) => (
        <PageLinkBox key={i} link={l} onLink={p.onLink} onHover={p.onHover} />
      ))}
    </div>
  );
}

export function PageLinkBox({ link: l, onLink, onHover }: { link: PageLink; onLink: Props['onLink']; onHover?: Props['onHover'] }) {
  const style = { left: `${l.left}%`, top: `${l.top}%`, width: `${l.width}%`, height: `${l.height}%` };
  if (l.url) return <a class="pdf-link" style={style} href={l.url} target="_blank" rel="noopener noreferrer" title={l.url} onClick={(e) => e.stopPropagation()} />;
  return (
    <a
      class="pdf-link internal"
      style={style}
      role="link"
      tabIndex={0}
      aria-label="Go to the linked place in the document"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onLink(l);
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter') return;
        e.stopPropagation();
        onLink(l);
      }}
      onPointerEnter={(e) => onHover?.(l, e.currentTarget)}
      onPointerLeave={() => onHover?.(null)}
    />
  );
}
