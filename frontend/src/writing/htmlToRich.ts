/** Reads clipboard HTML (web pages, Word, Google Docs, spreadsheets) into the tree of `richText.ts`. */
import type { Block, ListItem, Run } from './richText';

type Marks = Omit<Run, 'text' | 'math'>;

const BLOCKS = new Set([
  'P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'TABLE', 'PRE', 'BLOCKQUOTE', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'FOOTER',
  'ASIDE', 'NAV', 'FIGURE', 'FIGCAPTION', 'DL', 'DT', 'DD', 'HR', 'CENTER', 'DETAILS', 'SUMMARY', 'BODY',
]);
const SKIPPED = new Set(['STYLE', 'SCRIPT', 'META', 'TITLE', 'LINK', 'HEAD', 'TEMPLATE', 'NOSCRIPT', 'SVG', 'BUTTON', 'IMG', 'IFRAME', 'INPUT']);

const isElement = (n: Node): n is HTMLElement => n.nodeType === 1;

/** The TeX source of rendered math (KaTeX, MathJax, Wikipedia, plain MathML), or null. */
function texOf(el: Element): string | null {
  if (!el.matches('.katex, .katex-display, .mwe-math-element, mjx-container, math')) return null;
  const tex = el.querySelector('annotation[encoding*="tex" i]')?.textContent ?? el.querySelector('math')?.getAttribute('alttext');
  if (!tex) return el.tagName.toLowerCase() === 'math' ? (el.getAttribute('alttext') ?? null) : null;
  return tex.trim().replace(/^\{\\displaystyle\s*([\s\S]*)\}$/, '$1').trim();
}

const displayed = (el: Element) => el.matches('.katex-display, [display="block"], [display="true"]') || !!el.querySelector('math[display="block"]');

function hidden(el: HTMLElement): boolean {
  return SKIPPED.has(el.tagName.toUpperCase()) || /display:\s*none|mso-hide:\s*all|mso-list:\s*ignore/i.test(el.getAttribute('style') ?? '');
}

function cleanUrl(href: string): string | undefined {
  try {
    const u = new URL(href);
    if (u.hostname.endsWith('google.com') && u.pathname === '/url') return cleanUrl(u.searchParams.get('q') ?? u.searchParams.get('url') ?? '');
    return /^(https?|mailto):$/.test(u.protocol) ? href : undefined;
  } catch {
    return undefined;
  }
}

function marksOf(el: HTMLElement, m: Marks): Marks {
  const out = { ...m };
  const tag = el.tagName;
  const style = el.style;
  if (tag === 'B' || tag === 'STRONG') out.bold = true;
  if (tag === 'I' || tag === 'EM' || tag === 'CITE' || tag === 'VAR') out.italic = true;
  if (tag === 'CODE' || tag === 'KBD' || tag === 'SAMP' || tag === 'TT') out.code = true;
  if (tag === 'S' || tag === 'DEL' || tag === 'STRIKE') out.strike = true;
  if (tag === 'SUP') out.sup = true;
  if (tag === 'SUB') out.sub = true;
  // keep: Google Docs wraps everything in `<b style="font-weight:normal">`, so styles win over tags.
  if (style.fontWeight) out.bold = style.fontWeight === 'bold' || Number(style.fontWeight) >= 600;
  if (style.fontStyle) out.italic = style.fontStyle === 'italic';
  if (style.verticalAlign === 'super') out.sup = true;
  if (style.verticalAlign === 'sub') out.sub = true;
  if (/line-through/.test(style.textDecoration)) out.strike = true;
  if (tag === 'A') {
    const href = cleanUrl(el.getAttribute('href') ?? '');
    if (href) out.href = href;
  }
  return out;
}

function pushRun(runs: Run[], r: Run) {
  const last = runs[runs.length - 1];
  const same = last && !last.math && !r.math && (['bold', 'italic', 'code', 'strike', 'sup', 'sub', 'href'] as const).every((k) => !last[k] === !r[k] && (last[k] || '') === (r[k] || ''));
  if (same) last.text += r.text;
  else runs.push(r);
}

function readInline(node: Node, marks: Marks, runs: Run[]) {
  if (node.nodeType === 3) {
    const text = (node.textContent ?? '').replace(/[\s\u00a0]+/g, ' ');
    if (text) pushRun(runs, { text, ...marks });
    return;
  }
  if (!isElement(node) || hidden(node)) return;
  const tex = texOf(node);
  if (tex) {
    runs.push({ text: tex, math: true });
    return;
  }
  if (node.tagName === 'BR') return pushRun(runs, { text: ' ', ...marks });
  const inner = marksOf(node, marks);
  if (BLOCKS.has(node.tagName) && runs.length > 0) pushRun(runs, { text: ' ' });
  for (const c of node.childNodes) readInline(c, inner, runs);
}

function trimRuns(runs: Run[]): Run[] {
  const out = runs.map((r) => ({ ...r }));
  if (out[0] && !out[0].math) out[0].text = out[0].text.trimStart();
  const last = out[out.length - 1];
  if (last && !last.math) last.text = last.text.trimEnd();
  return out.filter((r) => r.text !== '');
}

function readTable(table: HTMLTableElement): Block | null {
  const rows: Run[][][] = [];
  [...table.rows].forEach((tr, i) => {
    const row = (rows[i] ??= []);
    let j = 0;
    for (const cell of tr.cells) {
      while (row[j]) j++;
      const runs: Run[] = [];
      for (const c of cell.childNodes) readInline(c, {}, runs);
      const text = trimRuns(cell.tagName === 'TH' ? runs.map((r) => ({ ...r, bold: false })) : runs);
      // keep: the grid has no merged cells: the text goes into the first one, the others stay empty.
      for (let y = 0; y < Math.min(cell.rowSpan || 1, table.rows.length - i); y++) {
        for (let x = 0; x < Math.min(cell.colSpan || 1, 100); x++) (rows[i + y] ??= [])[j + x] = x === 0 && y === 0 ? text : [];
      }
      j += cell.colSpan || 1;
    }
  });
  const width = Math.max(0, ...rows.map((r) => r.length));
  if (width === 0) return null;
  const full = rows.map((r) => Array.from({ length: width }, (_, j) => r[j] ?? [])).filter((r) => r.some((c) => c.length > 0));
  if (full.length === 0) return null;
  if (full.length === 1 && width === 1) return { type: 'para', runs: full[0]![0]! };
  return { type: 'table', rows: full, header: !!table.rows[0]?.querySelector('th') || !!table.tHead };
}

function readList(el: HTMLElement): Block {
  const items: ListItem[] = [];
  for (const li of el.children) {
    if (!isElement(li)) continue;
    if (li.tagName === 'UL' || li.tagName === 'OL') {
      // keep: Google Docs and old HTML put a nested list next to its item instead of inside it.
      const nested = readList(li);
      if (items.length > 0) items[items.length - 1]!.children.push(nested);
      else items.push({ runs: [], children: [nested] });
      continue;
    }
    const blocks = readBlocks(li, {});
    const first = blocks[0]?.type === 'para' ? (blocks.shift() as Extract<Block, { type: 'para' }>).runs : [];
    if (first.length > 0 || blocks.length > 0) items.push({ runs: first, children: blocks });
  }
  return { type: 'list', ordered: el.tagName === 'OL', items };
}

/** Word writes lists as paragraphs with an `mso-list` style and the marker as text. */
function wordListItem(el: HTMLElement): { level: number; ordered: boolean; runs: Run[] } | null {
  const m = /mso-list:[^;"]*level(\d+)/i.exec(el.getAttribute('style') ?? '');
  if (!m) return null;
  const marker = [...el.querySelectorAll('span')].find((s) => /mso-list:\s*ignore/i.test(s.getAttribute('style') ?? ''))?.textContent ?? '';
  const runs: Run[] = [];
  for (const c of el.childNodes) readInline(c, {}, runs);
  return { level: Number(m[1]), ordered: /^\s*\(?[\da-zA-Z]{1,4}[.)]/.test(marker), runs: trimRuns(runs) };
}

function addWordItem(blocks: Block[], item: { level: number; ordered: boolean; runs: Run[] }, open: Extract<Block, { type: 'list' }>[]) {
  open.length = Math.min(open.length, item.level);
  const make = (into: Block[]) => {
    const list = { type: 'list' as const, ordered: item.ordered, items: [] };
    into.push(list);
    open.push(list);
  };
  if (open.length === 0) make(blocks);
  while (open.length < item.level) {
    const parent = open[open.length - 1]!;
    if (parent.items.length === 0) parent.items.push({ runs: [], children: [] });
    make(parent.items[parent.items.length - 1]!.children);
  }
  open[open.length - 1]!.items.push({ runs: item.runs, children: [] });
}

function readBlocks(root: HTMLElement, marks: Marks): Block[] {
  const blocks: Block[] = [];
  let runs: Run[] = [];
  let word: Extract<Block, { type: 'list' }>[] = [];
  const flush = () => {
    const r = trimRuns(runs);
    runs = [];
    if (r.length > 0) blocks.push({ type: 'para', runs: r });
  };
  for (const n of root.childNodes) {
    if (!isElement(n)) {
      readInline(n, marks, runs);
      continue;
    }
    if (hidden(n)) continue;
    const tex = texOf(n);
    if (tex && displayed(n)) {
      flush();
      blocks.push({ type: 'math', tex });
      continue;
    }
    if (n.tagName === 'BR' && runs.length > 0 && n.nextSibling && root.tagName !== 'P' && root.tagName !== 'LI') {
      flush();
      continue;
    }
    if (!BLOCKS.has(n.tagName) && !(n.querySelector('p, div, h1, h2, h3, h4, h5, h6, ul, ol, table, pre, blockquote') && !tex)) {
      readInline(n, marks, runs);
      continue;
    }
    flush();
    const item = wordListItem(n);
    if (item) {
      addWordItem(blocks, item, word);
      continue;
    }
    word = [];
    const inner = marksOf(n, marks);
    if (/^H[1-6]$/.test(n.tagName)) {
      const h: Run[] = [];
      for (const c of n.childNodes) readInline(c, inner, h);
      const text = trimRuns(h);
      if (text.length > 0) blocks.push({ type: 'heading', level: Number(n.tagName[1]), runs: text });
    } else if (n.tagName === 'UL' || n.tagName === 'OL') {
      const list = readList(n) as Extract<Block, { type: 'list' }>;
      if (list.items.length > 0) blocks.push(list);
    } else if (n.tagName === 'TABLE') {
      const t = readTable(n as HTMLTableElement);
      if (t) blocks.push(t);
    } else if (n.tagName === 'PRE') blocks.push({ type: 'code', text: (n.textContent ?? '').replace(/\n+$/, '') });
    else if (n.tagName === 'BLOCKQUOTE') {
      const q = readBlocks(n, inner);
      if (q.length > 0) blocks.push({ type: 'quote', blocks: q });
    } else blocks.push(...readBlocks(n, inner));
  }
  flush();
  return blocks;
}

/** The page is parsed into an inert document: nothing in it loads or runs. */
export function readHtml(html: string): Block[] {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return readBlocks(doc.body, {});
}
