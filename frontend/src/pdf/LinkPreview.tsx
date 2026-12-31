/** Shows the figure, equation or reference behind an internal link while the pointer rests on it. */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { PdfFile } from './store';
import { PageLink, resolveDest, Target } from './links';
import { drawPage, freeCanvas } from './render';
import { clamp } from './layout';

export interface Hovered {
  link: PageLink;
  el: HTMLElement;
  rect: DOMRect;
}

const WIDTH = 480;
const SCALE = 1.15;
const DELAY = 300;

export function LinkPreview({ file, hovered }: { file: PdfFile; hovered: Hovered }) {
  const host = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<{ target: Target; w: number; h: number } | null>(null);

  useEffect(() => {
    let stopped = false;
    let canvas: HTMLCanvasElement | null = null;
    let cancel = () => {};
    setShown(null);
    const show = async () => {
      const { dest } = hovered.link;
      const target = await resolveDest(file.doc, dest);
      if (stopped || !target || target.y === null) return;
      const size = file.sizes[target.page]!;
      const full = { w: size.w * SCALE, h: size.h * SCALE };
      const w = Math.min(WIDTH, full.w, window.innerWidth - 24);
      const float = typeof dest === 'string' && /^(figure|table|algorithm|lstlisting)/.test(dest);
      const h = Math.min(float ? 340 : 190, full.h, window.innerHeight * 0.45);
      const x = clamp((target.x ?? 0) * SCALE - 24, 0, full.w - w);
      const y = clamp(target.y * SCALE - 14, 0, full.h - h);
      const d = drawPage(await file.doc.getPage(target.page + 1), full, { clip: { x, y, w, h } });
      canvas = d.canvas;
      cancel = d.cancel;
      await d.promise;
      if (stopped) return;
      host.current?.replaceChildren(canvas);
      setShown({ target, w, h });
    };
    const t = setTimeout(() => show().catch(() => {}), DELAY);
    return () => {
      stopped = true;
      clearTimeout(t);
      cancel();
      freeCanvas(canvas);
    };
  }, [file, hovered]);

  const r = hovered.rect;
  const w = shown?.w ?? 0;
  const h = shown?.h ?? 0;
  const below = r.bottom + h + 40 < window.innerHeight;
  return (
    <div
      class="pdf-peek"
      role="tooltip"
      style={{
        visibility: shown ? 'visible' : 'hidden',
        left: `${clamp(r.left + r.width / 2 - w / 2, 8, Math.max(8, window.innerWidth - w - 12))}px`,
        ...(below ? { top: `${r.bottom + 8}px` } : { bottom: `${window.innerHeight - r.top + 8}px` }),
      }}
    >
      <div class="pdf-peek-page" ref={host} style={{ width: `${w}px`, height: `${h}px` }} />
      {shown && <div class="pdf-peek-foot small muted">Page {file.labels?.[shown.target.page] ?? shown.target.page + 1}</div>}
    </div>
  );
}
