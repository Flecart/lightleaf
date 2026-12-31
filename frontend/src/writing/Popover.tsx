import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';

export interface Anchor {
  left: number;
  top: number;
  bottom: number;
}

export const anchorOf = (el: HTMLElement): Anchor => {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, bottom: r.bottom };
};

/** A panel below a button, kept inside the window. Closes on Escape and on a click elsewhere. */
export function Popover(props: { at: Anchor; label: string; class?: string; onClose: (refocus: boolean) => void; children: ComponentChildren }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: props.at.left, top: props.at.bottom + 4 });
  const close = useRef(props.onClose);
  close.current = props.onClose;
  useLayoutEffect(() => {
    const el = ref.current!;
    const fit = () => {
      const { width, height } = el.getBoundingClientRect();
      const left = Math.max(8, Math.min(props.at.left, innerWidth - width - 8));
      const below = props.at.bottom + 4;
      const top = below + height <= innerHeight - 8 ? below : Math.max(8, innerHeight - height - 8);
      setPos((p) => (p.left === left && p.top === top ? p : { left, top }));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [props.at]);
  useEffect(() => {
    const down = (e: MouseEvent) => {
      const t = e.target as Element;
      if (!ref.current?.contains(t) && !t.closest('[data-popover-toggle]')) close.current(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close.current(true);
    };
    document.addEventListener('mousedown', down, true);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('mousedown', down, true);
      document.removeEventListener('keydown', key, true);
    };
  }, []);
  return (
    <div ref={ref} class={`wt-popover ${props.class ?? ''}`} role="dialog" aria-label={props.label} style={{ left: `${pos.left}px`, top: `${pos.top}px` }}>
      {props.children}
    </div>
  );
}
