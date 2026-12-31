/** The three markup languages the writing tools produce, and how plain text is escaped in each. */
export type Dialect = 'latex' | 'typst' | 'markdown';

export function dialectOf(path: string): Dialect | null {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'typ') return 'typst';
  if (ext === 'tex' || ext === 'ltx') return 'latex';
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  return null;
}

const LATEX_ESCAPES: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '~': '\\textasciitilde{}',
  '^': '\\textasciicircum{}',
  '“': '``',
  '”': "''",
  '‘': '`',
  '’': "'",
  '–': '--',
  '—': '---',
  '…': '\\ldots{}',
  '<': '\\textless{}',
  '>': '\\textgreater{}',
  '|': '\\textbar{}',
};

/** Plain text (from a spreadsheet, a web page, …) as source that prints the same text. */
export function escapeText(dialect: Dialect, text: string): string {
  const s = text.replace(/\u00a0/g, ' ').replace(/[\u200b\u200c\u200d\u2060\ufeff\u00ad]/g, '');
  if (dialect === 'latex') return s.replace(/[\\~^“”‘’–—…<>|]|[&%$#_{}]/g, (c) => LATEX_ESCAPES[c] ?? `\\${c}`);
  if (dialect === 'typst') return s.replace(/[\\#$*_`<>@[\]]/g, '\\$&').replace(/\/(?=[/*])/g, '\\/');
  // keep: `_` inside a word is not emphasis in CommonMark, so snake_case stays readable.
  return s.replace(/[\\`*[\]$|]|<(?=[a-zA-Z/!])|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\$&');
}

/** A URL as the argument of a link command. */
export function escapeUrl(dialect: Dialect, url: string): string {
  if (dialect === 'latex') return url.replace(/(?<!\\)[%#&]/g, '\\$&').replace(/[{}]/g, (c) => (c === '{' ? '\\%7B' : '\\%7D'));
  if (dialect === 'typst') return url.replace(/["\\]/g, '\\$&');
  return /[\s()<>]/.test(url) ? `<${url.replace(/[<>\s]/g, encodeURIComponent)}>` : url;
}

/** A link whose text is already source of `dialect`. */
export function linkMarkup(dialect: Dialect, url: string, text: string): string {
  const u = escapeUrl(dialect, url);
  if (dialect === 'latex') return text ? `\\href{${u}}{${text}}` : `\\url{${u}}`;
  if (dialect === 'typst') return text ? `#link("${u}")[${text}]` : `#link("${u}")`;
  return text ? `[${text}](${u})` : `<${url}>`;
}
