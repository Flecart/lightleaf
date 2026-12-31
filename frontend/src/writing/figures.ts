/** Source for one figure, several figures, or side-by-side subfigures, from the choices of the figure dialog. */
import { relativePath } from '../editor/dropFigures';
import type { Dialect } from './dialect';

export interface FigureItem {
  /** Project path of the image. */
  path: string;
  /** Caption of this image within side-by-side figures. */
  caption: string;
}

export interface FigureSpec {
  items: FigureItem[];
  /** Per cent of the text width: of the image, or of the whole row of side-by-side images. */
  width: number;
  caption: string;
  label: string;
  placement: string;
  /** LaTeX: span both columns (`figure*`). */
  wide: boolean;
  sideBySide: boolean;
  /** Images per row of side-by-side figures. */
  perRow: number;
}

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
export const stemOf = (p: string) => p.split('/').pop()!.replace(/\.[^.]*$/, '');

/** A label for the file name: `fig:my-plot`. */
export const labelFor = (path: string) => `fig:${stemOf(path).replace(/[^A-Za-z0-9:_.-]+/g, '-')}`;

const num = (n: number) => String(Math.round(n * 1000) / 1000);

export function figureSource(dialect: Dialect, docPath: string, mainFile: string, f: FigureSpec): string {
  if (dialect === 'markdown') {
    const image = (i: FigureItem) => {
      const rel = relativePath(dirOf(docPath), i.path);
      const alt = (i.caption || (f.items.length === 1 ? f.caption : '')).replace(/[[\]]/g, '\\$&');
      return `![${alt}](${/[\s()<>]/.test(rel) ? `<${rel}>` : rel})`;
    };
    const images = f.items.map(image).join(f.sideBySide ? ' ' : '\n\n');
    return f.items.length > 1 && f.caption ? `${images}\n\n*${f.caption}*` : images;
  }
  if (!f.sideBySide && f.items.length > 1) {
    return f.items
      .map((i, k) => figureSource(dialect, docPath, mainFile, { ...f, items: [i], caption: i.caption, label: k === 0 && f.label ? f.label : labelFor(i.path) }))
      .join('\n\n');
  }
  return dialect === 'latex' ? latexFigure(mainFile, f) : typstFigure(f);
}

function latexFigure(mainFile: string, f: FigureSpec): string {
  const env = f.wide ? 'figure*' : 'figure';
  const include = (path: string, width: string) => `\\includegraphics[width=${width}]{${relativePath(dirOf(mainFile), path)}}`;
  const lines = [`\\begin{${env}}${f.placement ? `[${f.placement}]` : ''}`, '  \\centering'];
  if (f.sideBySide && f.items.length > 1) {
    const cols = Math.min(f.perRow, f.items.length);
    // keep: \hfill needs a little room, or the last image wraps to the next line.
    const width = num((f.width / 100 / cols) * (cols === 1 ? 1 : 0.96));
    f.items.forEach((i, k) => {
      lines.push(`  \\begin{subfigure}[t]{${width}\\linewidth}`, '    \\centering', `    ${include(i.path, '\\linewidth')}`);
      lines.push(`    \\caption{${i.caption}}`, `    \\label{${f.label || 'fig'}-${String.fromCharCode(97 + (k % 26))}}`, '  \\end{subfigure}');
      if (k + 1 < f.items.length) lines.push((k + 1) % cols === 0 ? '' : '  \\hfill');
    });
  } else lines.push(`  ${include(f.items[0]!.path, f.width === 100 ? '\\linewidth' : `${num(f.width / 100)}\\linewidth`)}`);
  lines.push(`  \\caption{${f.caption}}`);
  if (f.label) lines.push(`  \\label{${f.label}}`);
  lines.push(`\\end{${env}}`);
  return lines.join('\n');
}

function typstFigure(f: FigureSpec): string {
  const image = (path: string, width: number) => `image("/${path.replace(/["\\]/g, '\\$&')}", width: ${num(width)}%)`;
  const lines = ['#figure('];
  if (f.sideBySide && f.items.length > 1) {
    lines.push('  grid(', `    columns: ${Math.min(f.perRow, f.items.length)},`, '    gutter: 1em,');
    for (const i of f.items) lines.push(i.caption ? `    [#${image(i.path, 100)} ${i.caption}],` : `    ${image(i.path, 100)},`);
    lines.push('  ),');
  } else lines.push(`  ${image(f.items[0]!.path, f.width)},`);
  if (f.placement) lines.push(`  placement: ${f.placement},`);
  lines.push(`  caption: [${f.caption}],`, `)${f.label ? ` <${f.label}>` : ''}`);
  return lines.join('\n');
}

export const figurePackages = (dialect: Dialect, f: FigureSpec): string[] =>
  dialect !== 'latex' ? [] : ['graphicx', ...(f.sideBySide && f.items.length > 1 ? ['subcaption'] : []), ...(f.placement === 'H' ? ['float'] : [])];
