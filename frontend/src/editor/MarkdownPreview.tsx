// Preview of a Markdown page: the rendered HTML (built and made inert by the server, see
// src/markdown.rs), the pages it links to, and the pages linking back to it.
//
// Source sync: every block carries an empty `<span data-line="N">` marker. Forward search
// flashes the block of the last marker at or before the cursor line; a double click jumps to the
// line of the last marker before the clicked spot.

import { useEffect, useRef } from 'preact/hooks';
import { MdPage, MdRef } from '../api';

export interface MarkdownViewHandle {
  /** Source line of the first block in view (the ← arrow). */
  focusLine(): number | null;
}

interface Props {
  page: MdPage | null;
  pages: MdRef[];
  /**
   * Line of page `path` to show once that page is shown. Each nonce is acted on once, so a
   * rebuild of the page does not jump back to it.
   */
  highlight: { path: string; line: number; nonce: number } | null;
  /** Heading (`md-…` id) of page `path` to scroll to once that page is shown, once per nonce. */
  anchor: { path: string; id: string; nonce: number } | null;
  onOpen(path: string, anchor?: string): void;
  onSource(path: string, line: number): void;
  handle: { current: MarkdownViewHandle | null };
}

/** The node under a viewport point, down to the text node when the browser can tell. */
function nodeAt(x: number, y: number, fallback: Node): Node {
  const d = document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node } | null };
  if (d.caretPositionFromPoint) return d.caretPositionFromPoint(x, y)?.offsetNode ?? fallback;
  return document.caretRangeFromPoint?.(x, y)?.startContainer ?? fallback;
}

export function MarkdownPreview(props: Props) {
  const scroll = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLElement>(null);
  const doneHighlight = useRef(0);
  const doneAnchor = useRef(0);
  const markers = () => Array.from(body.current?.querySelectorAll<HTMLElement>('[data-line]') ?? []);
  const lineOf = (m: HTMLElement) => Number(m.dataset.line);

  const scrollToId = (id: string) => {
    const el = body.current?.querySelector(`#${CSS.escape(id)}`);
    if (el) el.scrollIntoView({ block: 'start' });
  };

  props.handle.current = {
    focusLine() {
      const top = scroll.current?.getBoundingClientRect().top ?? 0;
      const ms = markers();
      const m = ms.find((m) => (m.parentElement ?? m).getBoundingClientRect().bottom > top + 4) ?? ms[0];
      return m ? lineOf(m) : null;
    },
  };

  useEffect(() => {
    const h = props.highlight;
    if (!h || h.nonce === doneHighlight.current || props.page?.path !== h.path) return;
    doneHighlight.current = h.nonce;
    const ms = markers();
    let best: HTMLElement | null = null;
    for (const m of ms) if (lineOf(m) <= h.line && (!best || lineOf(m) >= lineOf(best))) best = m;
    const el = (best ?? ms[0])?.parentElement;
    if (!el) return;
    el.scrollIntoView({ block: 'center' });
    el.classList.remove('md-flash');
    void el.offsetWidth;
    el.classList.add('md-flash');
    setTimeout(() => el.classList.remove('md-flash'), 1600);
  }, [props.highlight?.nonce, props.page?.html]);

  useEffect(() => {
    const a = props.anchor;
    if (!a || a.nonce === doneAnchor.current || props.page?.path !== a.path) return;
    doneAnchor.current = a.nonce;
    scrollToId(a.id);
  }, [props.anchor?.nonce, props.page?.html]);

  /** Embedded HTML figures the viewer started (by URL): they keep running when the preview is re-rendered. */
  const started = useRef(new Set<string>());

  /** Load a figure's frame (it is rendered without a src so animations do not start by themselves). */
  const startEmbed = (play: Element) => {
    const frame = play.parentElement?.querySelector<HTMLIFrameElement>('iframe[data-src]');
    const src = frame?.dataset.src;
    if (!frame || !src) return;
    started.current.add(src);
    frame.src = src;
    play.remove();
  };

  useEffect(() => {
    body.current?.querySelectorAll('button[data-embed-play]').forEach((b) => {
      const src = b.parentElement?.querySelector<HTMLIFrameElement>('iframe[data-src]')?.dataset.src;
      if (src && started.current.has(src)) startEmbed(b);
    });
  }, [props.page?.html]);

  const click = (e: MouseEvent) => {
    const play = (e.target as Element).closest?.('button[data-embed-play]');
    if (play && body.current?.contains(play)) {
      startEmbed(play);
      return;
    }
    const a = (e.target as Element).closest?.('a');
    if (!a || !body.current?.contains(a)) return;
    if (a.dataset.page) {
      e.preventDefault();
      props.onOpen(a.dataset.page, a.dataset.anchor);
    } else if (a.dataset.anchor) {
      e.preventDefault();
      scrollToId(a.dataset.anchor);
    }
  };

  const dblclick = (e: MouseEvent) => {
    if (!props.page || (e.target as Element).closest?.('a')) return;
    const node = nodeAt(e.clientX, e.clientY, e.target as Node);
    let line: number | null = null;
    for (const m of markers()) {
      if (m.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) line = lineOf(m);
    }
    if (line !== null) props.onSource(props.page.path, line);
  };

  const ref = (r: MdRef) => (
    <li>
      <a href={r.path} data-page={r.path} onClick={(e) => (e.preventDefault(), props.onOpen(r.path))} title={r.path}>
        {r.title}
      </a>
    </li>
  );

  if (!props.page) {
    return <div class="md-preview"><div class="pad muted md-empty">Compile the project to see the preview.</div></div>;
  }
  const p = props.page;
  return (
    <div class="md-preview" ref={scroll}>
      <div class="md-pagebar">
        <select aria-label="Page" value={p.path} onChange={(e) => props.onOpen(e.currentTarget.value)}>
          {props.pages.map((x) => <option value={x.path}>{x.title} — {x.path}</option>)}
        </select>
      </div>
      <article class="md-body" ref={body} onClick={click} onDblClick={dblclick} dangerouslySetInnerHTML={{ __html: p.html }} />
      <footer class="md-refs">
        <section class="md-links" aria-label="Links to">
          <h4>Links to</h4>
          {p.links.length ? <ul>{p.links.map(ref)}</ul> : <p class="muted small">No links to other pages.</p>}
        </section>
        <section class="md-backlinks" aria-label="Linked from">
          <h4>Linked from</h4>
          {p.backlinks.length ? <ul>{p.backlinks.map(ref)}</ul> : <p class="muted small">No page links here yet.</p>}
        </section>
      </footer>
    </div>
  );
}
