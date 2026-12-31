/** Sticky section header: the headings the first visible line belongs to, pinned to the top of the editor. */
import { EditorSelection, type Text } from '@codemirror/state';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { findHeadings, flavorOf, type Heading } from '../editor/sections';

const cache = new WeakMap<Text, Heading[]>();

/** The headings above line `n`, outermost first: at most one per level. */
export function headingPath(headings: Heading[], n: number): Heading[] {
  const path: Heading[] = [];
  for (const h of headings) {
    if (h.line > n) break;
    while (path.length > 0 && path[path.length - 1]!.level >= h.level) path.pop();
    if (h.level >= 0) path.push(h);
  }
  return path;
}

export function headingTitle(line: string): string {
  const tex = /^\s*\\\w+\*?\s*(?:\[[^\]]*\])?\s*\{(.*)$/.exec(line);
  if (!tex) return line.replace(/^\s*(#+|=+)\s*/, '').trim();
  let depth = 1;
  for (let i = 0; i < tex[1]!.length; i++) {
    if (tex[1]![i] === '{') depth++;
    else if (tex[1]![i] === '}' && --depth === 0) return tex[1]!.slice(0, i);
  }
  return tex[1]!;
}

export function stickyHeader(path: string) {
  const flavor = flavorOf(path);
  if (!flavor) return [];
  const plugin = ViewPlugin.fromClass(
    class {
      dom = document.createElement('div');
      shown = '';
      height = 0;
      onScroll = () => this.measure();
      constructor(readonly view: EditorView) {
        this.dom.className = 'cm-sticky-section';
        this.dom.setAttribute('aria-hidden', 'true');
        view.dom.append(this.dom);
        view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true });
        this.measure();
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.geometryChanged || u.viewportChanged) this.measure();
      }
      measure() {
        this.view.requestMeasure({
          key: this,
          read: (view) => {
            const doc = view.state.doc;
            let hs = cache.get(doc);
            if (!hs) cache.set(doc, (hs = findHeadings(doc, flavor)));
            const scroller = view.scrollDOM.getBoundingClientRect();
            const y = scroller.top - view.documentTop;
            const gutter = view.scrollDOM.querySelector('.cm-gutters')?.getBoundingClientRect().width ?? 0;
            const base = view.dom.getBoundingClientRect();
            const place = { top: scroller.top - base.top, left: gutter, right: base.width - view.scrollDOM.clientWidth };
            if (y <= 0) return { path: [], place };
            const line = doc.lineAt(view.lineBlockAtHeight(y).from).number;
            // keep: a heading that is still (partly) in view is not repeated.
            return { path: headingPath(hs, line).filter((h) => h.line < line), place };
          },
          write: ({ path, place }) => {
            this.dom.style.top = `${place.top}px`;
            this.dom.style.left = `${place.left}px`;
            this.dom.style.right = `${place.right}px`;
            const doc = this.view.state.doc;
            const items = path.map((h) => ({ line: h.line, title: headingTitle(doc.line(h.line).text) }));
            const key = JSON.stringify(items);
            if (key !== this.shown) {
              this.shown = key;
              this.dom.replaceChildren(
                ...items.map(({ line, title }) => {
                  const b = document.createElement('button');
                  b.textContent = title || 'Untitled';
                  b.tabIndex = -1;
                  b.onmousedown = (e) => {
                    e.preventDefault();
                    const at = this.view.state.doc.line(Math.min(line, this.view.state.doc.lines)).from;
                    this.view.dispatch({ selection: EditorSelection.cursor(at), effects: EditorView.scrollIntoView(at, { y: 'start' }) });
                    this.view.focus();
                  };
                  return b;
                }),
              );
            }
            this.dom.classList.toggle('on', items.length > 0);
            this.height = items.length > 0 ? this.dom.offsetHeight : 0;
          },
        });
      }
      destroy() {
        this.view.scrollDOM.removeEventListener('scroll', this.onScroll);
        this.dom.remove();
      }
    },
  );
  return [plugin, EditorView.scrollMargins.of((view) => ({ top: view.plugin(plugin)?.height ?? 0 }))];
}
