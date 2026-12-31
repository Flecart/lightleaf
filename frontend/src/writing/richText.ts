/** Formatted text as a small tree, and how it is written in LaTeX, Typst and Markdown. */
import { escapeText, linkMarkup, type Dialect } from './dialect';
import { newTable, pasteCells, renderNew, setHeader } from './tables';

export interface Run {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  strike?: boolean;
  sup?: boolean;
  sub?: boolean;
  href?: string;
  /** `text` is TeX math source. */
  math?: boolean;
}

export interface ListItem {
  runs: Run[];
  children: Block[];
}

export type Block =
  | { type: 'para'; runs: Run[] }
  | { type: 'heading'; level: number; runs: Run[] }
  | { type: 'list'; ordered: boolean; items: ListItem[] }
  | { type: 'table'; rows: Run[][][]; header: boolean }
  | { type: 'quote'; blocks: Block[] }
  | { type: 'code'; text: string }
  | { type: 'math'; tex: string };

type Mark = 'href' | 'bold' | 'italic' | 'strike' | 'sup' | 'sub';
const MARKS: Mark[] = ['href', 'bold', 'italic', 'strike', 'sup', 'sub'];

function wrapMark(dialect: Dialect, mark: Mark, value: string, inner: string): string {
  if (mark === 'href') return linkMarkup(dialect, value, inner);
  const forms: Record<Dialect, Record<Exclude<Mark, 'href'>, [string, string]>> = {
    // keep: strikethrough needs a package in LaTeX (ulem, which also changes \emph), so the text stays plain.
    latex: { bold: ['\\textbf{', '}'], italic: ['\\emph{', '}'], strike: ['', ''], sup: ['\\textsuperscript{', '}'], sub: ['\\textsubscript{', '}'] },
    typst: { bold: ['#strong[', ']'], italic: ['#emph[', ']'], strike: ['#strike[', ']'], sup: ['#super[', ']'], sub: ['#sub[', ']'] },
    markdown: { bold: ['**', '**'], italic: ['*', '*'], strike: ['~~', '~~'], sup: ['<sup>', '</sup>'], sub: ['<sub>', '</sub>'] },
  };
  const [open, close] = forms[dialect][mark];
  return open + inner + close;
}

function leaf(dialect: Dialect, r: Run): string {
  if (r.math) {
    // keep: Typst math is not TeX, so the source is kept as raw text for the author to translate.
    return dialect === 'typst' ? `\`${r.text}\`` : `$${r.text}$`;
  }
  if (!r.code) return escapeText(dialect, r.text);
  if (dialect === 'latex') return `\\texttt{${escapeText(dialect, r.text)}}`;
  return r.text.includes('`') ? `\`\` ${r.text} \`\`` : `\`${r.text}\``;
}

export function renderRuns(dialect: Dialect, runs: Run[], marks: Mark[] = MARKS): string {
  const mark = marks[0];
  if (!mark) return runs.map((r) => leaf(dialect, r)).join('');
  let out = '';
  for (let i = 0; i < runs.length; ) {
    const value = runs[i]![mark];
    let j = i;
    while (j < runs.length && runs[j]![mark] === value) j++;
    const inner = renderRuns(dialect, runs.slice(i, j), marks.slice(1));
    // keep: `** x **` is not bold in Markdown: spaces go outside the markers.
    const text = inner.trim();
    if (!value || !text) out += inner;
    else out += /^\s*/.exec(inner)![0] + wrapMark(dialect, mark, String(value), text) + /\s*$/.exec(inner)![0];
    i = j;
  }
  return out;
}

const inline = (dialect: Dialect, runs: Run[]) => renderRuns(dialect, runs).replace(/\s+/g, ' ').trim();

/** `- 1`, `= x` or `# x` at the start of a paragraph would become a list or a heading. */
function guardStart(dialect: Dialect, text: string): string {
  if (dialect === 'latex') return text;
  const re = dialect === 'typst' ? /^([-+=/])(?=\s|=)/ : /^([-+#>])(?=\s|#)/;
  return text.replace(re, '\\$1').replace(/^(\d+)([.)])(?=\s)/, '$1\\$2');
}

function renderList(dialect: Dialect, list: Extract<Block, { type: 'list' }>, indent: string): string {
  const lines: string[] = [];
  const env = list.ordered ? 'enumerate' : 'itemize';
  if (dialect === 'latex') lines.push(`${indent}\\begin{${env}}`);
  list.items.forEach((item, i) => {
    const mark = dialect === 'latex' ? '  \\item ' : !list.ordered ? '- ' : dialect === 'typst' ? '+ ' : `${i + 1}. `;
    const deeper = indent + ' '.repeat(dialect === 'latex' ? 4 : mark.length);
    lines.push(`${indent}${mark}${inline(dialect, item.runs)}`);
    for (const b of item.children) {
      if (b.type === 'list') lines.push(renderList(dialect, b, deeper));
      else lines.push('', deeper + renderBlock(dialect, b, 1).replace(/\n/g, `\n${deeper}`));
    }
  });
  if (dialect === 'latex') lines.push(`${indent}\\end{${env}}`);
  return lines.join('\n');
}

const LATEX_LEVELS = ['section', 'subsection', 'subsubsection', 'paragraph'];

function renderBlock(dialect: Dialect, b: Block, topLevel: number): string {
  switch (b.type) {
    case 'para':
      return guardStart(dialect, inline(dialect, b.runs));
    case 'heading': {
      const text = inline(dialect, b.runs.map((r) => ({ ...r, bold: false, italic: false })));
      if (dialect === 'latex') return `\\${LATEX_LEVELS[Math.min(LATEX_LEVELS.length - 1, b.level - topLevel)]}{${text}}`;
      return `${(dialect === 'typst' ? '=' : '#').repeat(b.level)} ${text}`;
    }
    case 'list':
      return renderList(dialect, b, '');
    case 'table': {
      const cells = b.rows.map((r) => r.map((c) => inline(dialect, c)));
      const t = pasteCells(newTable(dialect, 1, 1), 0, 0, cells);
      return renderNew(setHeader(t, b.header), { float: dialect === 'latex', caption: '', label: '', placement: 'htbp' });
    }
    case 'quote': {
      const inner = renderBlocks(dialect, b.blocks);
      if (dialect === 'markdown') return inner.replace(/^/gm, '> ').replace(/> $/gm, '>');
      return dialect === 'latex' ? `\\begin{quote}\n${inner}\n\\end{quote}` : `#quote(block: true)[\n${inner}\n]`;
    }
    case 'code':
      return dialect === 'latex' ? `\\begin{verbatim}\n${b.text}\n\\end{verbatim}` : `\`\`\`\n${b.text}\n\`\`\``;
    case 'math':
      if (dialect === 'typst') return `\`\`\`tex\n${b.tex}\n\`\`\``;
      return dialect === 'latex' ? `\\[\n  ${b.tex}\n\\]` : `$$\n${b.tex}\n$$`;
  }
}

export function renderBlocks(dialect: Dialect, blocks: Block[]): string {
  const top = Math.min(...blocks.map((b) => (b.type === 'heading' ? b.level : 9)));
  return blocks.map((b) => renderBlock(dialect, b, top)).join('\n\n');
}

/** Whether the tree says more than plain text would. */
export function isRich(blocks: Block[]): boolean {
  return blocks.some((b) => (b.type === 'para' ? b.runs.some((r) => r.math || r.code || MARKS.some((m) => r[m])) : true));
}
