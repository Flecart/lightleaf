/** Full-screen slide show. Every PDF page is a step, so beamer overlays play as they were compiled. */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { PdfFile } from './store';
import { actionPage, PageLink, pageLinks, resolveDest } from './links';
import { drawPage, Drawing, freeCanvas } from './render';
import { clamp } from './layout';
import { PageLinkBox } from './PdfPage';
import { PdfIcon } from './icons';

interface Props {
  file: PdfFile;
  start: number;
  onClose: (page: number) => void;
}

const clock = (ms: number) => {
  const s = Math.floor(ms / 1000);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${s >= 3600 ? `${Math.floor(s / 3600)}:` : ''}${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
};

export function Presentation({ file, start, onClose }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState(start);
  const [view, setView] = useState({ w: window.innerWidth, h: window.innerHeight });
  const [links, setLinks] = useState<PageLink[]>([]);
  const [laser, setLaser] = useState(false);
  const [dot, setDot] = useState<{ x: number; y: number } | null>(null);
  const [blank, setBlank] = useState<'' | 'black' | 'white'>('');
  const [timer, setTimer] = useState(false);
  const [help, setHelp] = useState(false);
  const [awake, setAwake] = useState(true);
  const [, tick] = useState(0);
  const began = useRef(Date.now());
  const typed = useRef('');
  const touch = useRef(0);
  const cache = useMemo(() => new Map<number, Drawing>(), []);
  const count = file.doc.numPages;
  const at = Math.min(page, count - 1);
  const state = useRef({ page: at });
  state.current.page = at;

  const size = file.sizes[at]!;
  const scale = Math.min(view.w / size.w, view.h / size.h);
  const box = { w: Math.round(size.w * scale), h: Math.round(size.h * scale) };

  /** Beamer labels all overlay steps of a frame alike: "step 2 of 3 of frame 5". */
  const step = useMemo(() => {
    const label = file.labels?.[at];
    if (label === undefined) return null;
    let a = at;
    let b = at;
    while (a > 0 && file.labels![a - 1] === label) a--;
    while (b + 1 < count && file.labels![b + 1] === label) b++;
    return { label, first: a, last: b, last_label: file.labels![count - 1]! };
  }, [file, at]);

  useEffect(() => {
    const el = root.current!;
    el.focus();
    el.requestFullscreen?.().catch(() => {});
    let entered = false;
    const onChange = () => {
      if (document.fullscreenElement === el) entered = true;
      else if (entered) onClose(state.current.page);
    };
    const onResize = () => setView({ w: window.innerWidth, h: window.innerHeight });
    document.addEventListener('fullscreenchange', onChange);
    window.addEventListener('resize', onResize);
    let lock: { release: () => Promise<void> } | null = null;
    (navigator as any).wakeLock?.request('screen').then((l: typeof lock) => (lock = l), () => {});
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      window.removeEventListener('resize', onResize);
      if (document.fullscreenElement === el) document.exitFullscreen().catch(() => {});
      lock?.release().catch(() => {});
    };
  }, []);

  const drop = (keep: (i: number) => boolean) => {
    for (const [i, d] of cache) {
      if (keep(i)) continue;
      cache.delete(i);
      d.cancel();
      freeCanvas(d.canvas);
    }
  };
  useEffect(() => {
    drop(() => false);
    return () => drop(() => false);
  }, [file, view.w, view.h]);

  // The slide shown plus its neighbours, drawn ahead so stepping is instant.
  useEffect(() => {
    let stopped = false;
    drop((i) => Math.abs(i - at) <= 2);
    const draw = async (i: number) => {
      if (i < 0 || i >= count) return null;
      let d = cache.get(i);
      if (!d) {
        const pg = await file.doc.getPage(i + 1);
        if (stopped) return null;
        const s = file.sizes[i]!;
        const k = Math.min(view.w / s.w, view.h / s.h);
        d = drawPage(pg, { w: Math.round(s.w * k), h: Math.round(s.h * k) });
        cache.set(i, d);
        d.promise.catch(() => cache.get(i) === d && cache.delete(i));
      }
      await d.promise;
      return d.canvas;
    };
    (async () => {
      const canvas = await draw(at);
      if (stopped || !canvas) return;
      stage.current?.replaceChildren(canvas);
      const pg = await file.doc.getPage(at + 1);
      const found = await pageLinks(pg, pg.rotate).catch(() => []);
      if (stopped) return;
      setLinks(found);
      await draw(at + 1);
      await draw(at - 1);
    })().catch(() => {});
    return () => {
      stopped = true;
    };
  }, [file, at, view.w, view.h]);

  useEffect(() => {
    if (!timer) return;
    const t = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(t);
  }, [timer]);

  useEffect(() => {
    if (!awake) return;
    const t = setTimeout(() => setAwake(false), 2500);
    return () => clearTimeout(t);
  }, [awake]);

  const go = (to: number) => {
    setBlank('');
    setPage(clamp(to, 0, count - 1));
  };
  const follow = async (l: PageLink) => {
    const to = l.action ? actionPage(l.action, at, count) : (await resolveDest(file.doc, l.dest))?.page;
    if (to !== null && to !== undefined) go(to);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    e.stopPropagation();
    if (/^\d$/.test(e.key)) {
      typed.current += e.key;
      return;
    }
    const number = Number(typed.current);
    typed.current = '';
    const run: Record<string, () => void> = {
      ArrowRight: () => go(at + 1),
      PageDown: () => go(at + 1),
      ' ': () => go(at + (e.shiftKey ? -1 : 1)),
      Enter: () => go(number ? number - 1 : at + 1),
      ArrowLeft: () => go(at - 1),
      PageUp: () => go(at - 1),
      Backspace: () => go(at - 1),
      ArrowDown: () => go(step ? step.last + 1 : at + 1),
      ArrowUp: () => go(step ? step.first - 1 : at - 1),
      Home: () => go(0),
      End: () => go(count - 1),
      b: () => setBlank(blank === 'black' ? '' : 'black'),
      '.': () => setBlank(blank === 'black' ? '' : 'black'),
      w: () => setBlank(blank === 'white' ? '' : 'white'),
      l: () => setLaser(!laser),
      t: () => setTimer(!timer),
      r: () => {
        began.current = Date.now();
        tick((n) => n + 1);
      },
      '?': () => setHelp(!help),
      Escape: () => (help ? setHelp(false) : onClose(at)),
    };
    const action = run[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (!action) return;
    e.preventDefault();
    action();
  };

  return (
    <div
      ref={root}
      class={`pdf-show ${laser ? 'laser' : ''} ${awake ? '' : 'idle'}`}
      role="dialog"
      aria-label="Presentation"
      tabIndex={-1}
      onKeyDown={onKey}
      onPointerMove={(e) => {
        if (!awake) setAwake(true);
        if (laser) setDot({ x: e.clientX, y: e.clientY });
      }}
      onClick={(e) => go(at + (e.clientX < window.innerWidth * 0.3 ? -1 : 1))}
      onTouchStart={(e) => (touch.current = e.touches[0]!.clientX)}
      onTouchEnd={(e) => {
        const dx = e.changedTouches[0]!.clientX - touch.current;
        if (Math.abs(dx) < 50) return;
        e.preventDefault();
        go(at + (dx < 0 ? 1 : -1));
      }}
    >
      <div class="pdf-stage" data-page={at + 1} style={{ width: `${box.w}px`, height: `${box.h}px` }}>
        <div ref={stage} />
        {links.map((l, i) => <PageLinkBox key={`${at}-${i}`} link={l} onLink={follow} />)}
      </div>
      {blank && <div class={`pdf-blank ${blank}`} />}
      {laser && dot && <div class="pdf-dot" style={{ left: `${dot.x}px`, top: `${dot.y}px` }} />}
      {timer && (
        <div class="pdf-clock">
          <b>{clock(Date.now() - began.current)}</b>
          <span>{new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
        </div>
      )}
      {help && (
        <div class="pdf-show-help" onClick={(e) => e.stopPropagation()}>
          {[
            ['→ Space Click', 'next step'],
            ['← Click on the left', 'previous step'],
            ['↓ ↑', 'next / previous frame, skipping overlays'],
            ['12 Enter', 'go to page 12'],
            ['Home End', 'first / last slide'],
            ['L', 'laser pointer'],
            ['T, R', 'timer, restart it'],
            ['B, W', 'black / white screen'],
            ['Esc', 'leave'],
          ].map(([k, v]) => (
            <div key={k}><kbd>{k}</kbd> {v}</div>
          ))}
        </div>
      )}
      <div class="pdf-show-bar" onClick={(e) => e.stopPropagation()}>
        <span class="pdf-show-page">
          {step ? `${step.label} / ${step.last_label}` : `${at + 1} / ${count}`}
          {step && step.last > step.first && <small> step {at - step.first + 1}/{step.last - step.first + 1}</small>}
        </span>
        <button class={laser ? 'active' : ''} onClick={() => setLaser(!laser)}>Laser</button>
        <button class={timer ? 'active' : ''} onClick={() => setTimer(!timer)}>Timer</button>
        <button class={help ? 'active' : ''} onClick={() => setHelp(!help)}>Keys</button>
        <button aria-label="End presentation" title="End (Esc)" onClick={() => onClose(at)}><PdfIcon name="x" /></button>
      </div>
    </div>
  );
}
