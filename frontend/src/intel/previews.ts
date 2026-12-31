/** The cards shown on hover and next to completions. Plain DOM: CodeMirror tooltips live outside Preact. */
import { BibEntry, field, people, venue, year } from './bib';
import { lineOf, relativeTo } from './project';
import { mathMacros, mathSource, regionOf } from './mathSource';
import type { Intel } from './store';
import type { FileScan, Label, MathRegion } from './types';

type Child = Node | string | null | undefined | false;

export function h(tag: string, cls: string, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  for (const c of children) if (c) el.append(c);
  return el;
}

export const KIND_NAMES: Record<Label['kind'], string> = {
  section: 'Section', equation: 'Equation', figure: 'Figure', table: 'Table', theorem: 'Theorem', listing: 'Listing', algorithm: 'Algorithm', item: 'List item', text: 'Label',
};

/** An equation, rendered once KaTeX has loaded; its source when KaTeX cannot read it. */
export function mathBox(intel: Intel, path: string, scan: FileScan, region: MathRegion): HTMLElement | null {
  const src = mathSource(scan, region);
  if (!src) return null;
  const box = h('div', 'intel-math');
  const fallback = () => box.replaceChildren(h('code', 'intel-src', src.tex));
  void import('./math')
    .then(({ renderMath }) => {
      const el = renderMath(src.tex, src.display, mathMacros(intel.index, path));
      if (el) box.replaceChildren(el);
      else fallback();
    })
    .catch(fallback);
  return box;
}

const pdfThumbs = new Map<string, Promise<string | null>>();

/** First page of a PDF as a data URL. */
function pdfThumb(url: string, key: string): Promise<string | null> {
  let p = pdfThumbs.get(key);
  if (!p) {
    p = (async () => {
      const [pdfjs, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]);
      pdfjs.GlobalWorkerOptions.workerSrc ||= worker.default;
      const task = pdfjs.getDocument({ url, isEvalSupported: false });
      try {
        const page = await (await task.promise).getPage(1);
        const size = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(2, 520 / size.width, 400 / size.height) });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        await page.render({ canvasContext: canvas.getContext('2d')!, viewport }).promise;
        return canvas.toDataURL('image/png');
      } finally {
        void task.destroy();
      }
    })().catch(() => null);
    if (pdfThumbs.size > 40) pdfThumbs.delete(pdfThumbs.keys().next().value!);
    pdfThumbs.set(key, p);
  }
  return p;
}

/** A thumbnail of a project image, or a note why there is none. */
export function imageBox(intel: Intel, file: string): HTMLElement {
  const box = h('div', 'intel-thumb');
  const url = `/api/projects/${intel.projectId}/file?path=${encodeURIComponent(file)}`;
  const note = (text: string) => box.replaceChildren(h('span', 'intel-dim', text));
  const show = (src: string) => {
    const img = document.createElement('img');
    img.alt = file;
    img.onerror = () => note('No preview');
    img.src = src;
    box.replaceChildren(img);
  };
  if (/\.(png|jpe?g|gif|svg|webp)$/i.test(file)) show(url);
  else if (/\.pdf$/i.test(file)) {
    note('Loading…');
    void pdfThumb(url, `${url}#${intel.index.version}`).then((src) => (src ? show(src) : note('No preview')));
  } else note(`No preview for .${file.split('.').pop()} files`);
  return box;
}

function where(intel: Intel, path: string, at: number): string {
  const scan = intel.index.get(path);
  return scan ? `${path}:${lineOf(scan, at)}` : path;
}

export function labelCard(intel: Intel, l: Label & { path: string }): HTMLElement {
  const scan = intel.index.get(l.path);
  const kind = l.kind === 'theorem' && l.scope ? (intel.index.envs(l.path).find((e) => e.name === l.scope!.env)?.title ?? cap(l.scope.env.replace(/\*$/, ''))) : KIND_NAMES[l.kind];
  const card = h('div', 'intel-card', h('div', 'intel-head', h('strong', '', kind), h('span', 'intel-dim', where(intel, l.path, l.from))));
  let body: HTMLElement | null = null;
  if (scan && l.kind === 'equation') {
    const region = regionOf(scan, l.from);
    body = region && mathBox(intel, l.path, scan, region);
  }
  if (body) card.append(body);
  else if (l.context) card.append(h('div', 'intel-text', l.context));
  if (scan && l.kind === 'figure' && l.scope) {
    const root = intel.index.docOf(l.path)?.root ?? l.path;
    const pics = intel.index.includes(scan).filter((i) => i.kind === 'graphics' && i.from >= l.scope!.from && i.to <= l.scope!.to);
    for (const pic of pics.slice(0, 2)) {
      const file = intel.index.resolve(pic, l.path, root);
      if (file) card.append(imageBox(intel, file));
    }
  }
  return card;
}

const cap = (s: string) => s.slice(0, 1).toUpperCase() + s.slice(1);

export function citeCard(e: BibEntry, path?: string): HTMLElement {
  const names = people(field(e, 'author', 'editor')).map((p) => (p.first ? `${p.first} ${p.last}` : p.last));
  const authors = names.length > 6 ? `${names.slice(0, 5).join(', ')}, … ${names[names.length - 1]}` : names.join(', ');
  const info = [venue(e), year(e)].filter(Boolean).join(', ');
  return h(
    'div', 'intel-card',
    h('div', 'intel-title', field(e, 'title') || e.key),
    authors && h('div', 'intel-text', authors),
    info && h('div', 'intel-dim', info),
    h('div', 'intel-dim', h('code', '', e.key), ` · ${e.type}${path ? ` · ${path}` : ''}`),
  );
}

export function fileCard(intel: Intel, file: string, from: string): HTMLElement {
  const card = h('div', 'intel-card', h('div', 'intel-head', h('code', '', relativeTo('', file))));
  if (/\.(png|jpe?g|gif|svg|webp|pdf|eps)$/i.test(file)) card.append(imageBox(intel, file));
  else {
    const scan = intel.index.get(file);
    const first = scan?.headings[0]?.title;
    const n = scan?.bib?.entries.length;
    if (n !== undefined && scan?.kind === 'bib') card.append(h('div', 'intel-text', `${n} ${n === 1 ? 'entry' : 'entries'}`));
    else if (first && file !== from) card.append(h('div', 'intel-text', first));
  }
  return card;
}

export function commandCard(intel: Intel, path: string, name: string, env: boolean): HTMLElement | null {
  const def = env ? intel.index.envs(path).find((e) => e.name === name) : intel.index.commands(path).filter((c) => c.name === name).pop();
  if (!def) return null;
  const text = intel.index.get(def.path)!.text.slice(def.def.from, def.def.to);
  return h(
    'div', 'intel-card',
    h('div', 'intel-head', h('strong', '', env ? 'Environment' : 'Command'), h('span', 'intel-dim', where(intel, def.path, def.from))),
    h('code', 'intel-src', text.length > 400 ? `${text.slice(0, 400)}…` : text),
  );
}
