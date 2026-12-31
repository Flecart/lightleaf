/** Which LaTeX packages a preamble loads, and where to add one that is missing. */

/** Packages that bring others with them. */
const PROVIDES: Record<string, string[]> = {
  amssymb: ['amsfonts'],
  mathtools: ['amsmath'],
  amsmath: ['amstext'],
  tabularx: ['array'],
  graphicx: ['graphics'],
  tikz: ['graphicx', 'xcolor'],
  subfig: ['caption'],
  subcaption: ['caption'],
  newtxmath: ['amsmath', 'amssymb'],
  newpxmath: ['amsmath', 'amssymb'],
  'unicode-math': ['amsmath', 'amssymb'],
};
const CLASSES: Record<string, string[]> = {
  amsart: ['amsmath', 'amsfonts'],
  amsbook: ['amsmath', 'amsfonts'],
  beamer: ['amsmath', 'amssymb', 'graphicx', 'hyperref', 'xcolor'],
  acmart: ['amsmath', 'amssymb', 'graphicx', 'hyperref', 'xcolor', 'booktabs', 'caption'],
  llncs: [],
};

const uncomment = (tex: string) => tex.replace(/(?<!\\)((?:\\\\)*)%.*/g, '$1');

/** `loaded`, `missing`, or `unknown` when the text is not a main document (or reads its preamble from elsewhere). */
export function packageStatus(tex: string, pkg: string): 'loaded' | 'missing' | 'unknown' {
  const src = uncomment(tex);
  const cls = /\\documentclass\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/.exec(src);
  if (!cls) return 'unknown';
  const loaded = new Set<string>(CLASSES[cls[1]!.trim()] ?? []);
  for (const m of src.matchAll(/\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g)) {
    for (const p of m[1]!.split(',')) loaded.add(p.trim());
  }
  const queue = [...loaded];
  for (let p = queue.pop(); p !== undefined; p = queue.pop()) {
    for (const q of PROVIDES[p] ?? []) {
      if (!loaded.has(q)) {
        loaded.add(q);
        queue.push(q);
      }
    }
  }
  if (loaded.has(pkg)) return 'loaded';
  const preamble = src.slice(0, src.includes('\\begin{document}') ? src.indexOf('\\begin{document}') : undefined);
  return /\\(input|include|subfile)\b/.test(preamble) ? 'unknown' : 'missing';
}

/** The edit that loads `pkg`: after the last `\usepackage`, but before hyperref and cleveref, which want to be last. */
export function packageEdit(tex: string, pkg: string): { pos: number; insert: string } | null {
  const end = tex.indexOf('\\begin{document}');
  const head = end < 0 ? tex : tex.slice(0, end);
  const lines = head.split('\n');
  let at = 0;
  let pos = -1;
  for (const l of lines) {
    const isLate = /^\s*\\usepackage\s*(\[[^\]]*\])?\s*\{(hyperref|cleveref)\}/.test(l);
    if (isLate && pos >= 0 && pkg !== 'hyperref' && pkg !== 'cleveref') return { pos: at, insert: `\\usepackage{${pkg}}\n` };
    at += l.length + 1;
    if (/^\s*\\(documentclass|usepackage)\b.*\}/.test(l)) pos = Math.min(at, tex.length);
  }
  if (pos < 0) return null;
  const nl = tex[pos - 1] === '\n' ? '' : '\n';
  return { pos, insert: `${nl}\\usepackage{${pkg}}\n` };
}
