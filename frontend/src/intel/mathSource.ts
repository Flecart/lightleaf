/** Turns an equation of the document into input for KaTeX (rendering itself is in math.ts). */
import { ProjectIndex } from './project';
import { readGroup } from './scan';
import { FileScan, MathRegion } from './types';

const MAX_SOURCE = 6000;
const MAX_BODY = 2000;

/** Commands of common packages KaTeX does not know, and ones that mean nothing in a preview. */
const EXTRA: Record<string, string> = {
  '\\ensuremath': '#1', '\\xspace': '', '\\mathbbm': '\\mathbb{#1}', '\\mathds': '\\mathbb{#1}', '\\bbm': '\\mathbb{#1}',
  '\\qedhere': '', '\\allowdisplaybreaks': '', '\\displaybreak': '', '\\protect': '', '\\boldmath': '',
};

/** The project's own commands as KaTeX macros. Ones that refer back to themselves are left out. */
export function mathMacros(index: ProjectIndex, path: string): Record<string, string> {
  return index.cached(`macros:${index.scopeKey(path)}`, () => {
    const bodies = new Map<string, string>();
    for (const c of index.commands(path)) if (c.math && c.body !== null && c.body.length <= MAX_BODY) bodies.set(c.name, c.body);
    const state = new Map<string, 'open' | 'fine' | 'cyclic'>();
    const visit = (name: string): boolean => {
      const known = state.get(name);
      if (known) return known === 'fine';
      state.set(name, 'open');
      const fine = [...bodies.get(name)!.matchAll(/\\([a-zA-Z@]+)/g)].every((m) => !bodies.has(m[1]!) || visit(m[1]!));
      state.set(name, fine ? 'fine' : 'cyclic');
      return fine;
    };
    const out: Record<string, string> = { ...EXTRA };
    for (const [name, body] of bodies) if (visit(name)) out[`\\${name}`] = body;
    return out;
  });
}

const quoteText = (s: string) => s.replace(/[_#%&$]/g, '\\$&');

/** KaTeX source of a math region, or null when it is empty or too long. */
export function mathSource(scan: FileScan, r: MathRegion): { tex: string; display: boolean } | null {
  let from = r.innerFrom;
  const env = r.env?.replace(/\*$/, '') ?? null;
  if (env === 'alignat' || env === 'xalignat' || env === 'IEEEeqnarray' || env === 'empheq') from = readGroup(scan.masked, from, 200)?.end ?? from;
  let tex = scan.masked.slice(from, r.innerTo);
  if (!tex.trim() || tex.length > MAX_SOURCE) return null;
  tex = tex
    .replace(/\\(?:label|tag\*?|footnote|index|vspace\*?)\s*\{(?:[^{}]|\{[^{}]*\})*\}/g, '')
    .replace(/\\(?:nonumber|notag|IEEEyesnumber|IEEEnonumber)(?![a-zA-Z])/g, '')
    .replace(/\\(?:short)?intertext\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g, '\\text{$1}\\\\')
    .replace(/\\eqref\s*\{([^{}]*)\}/g, (_, l: string) => `\\text{(${quoteText(l)})}`)
    .replace(/\\(?:ref|cref|Cref|autoref|cite[a-z]*)\s*\{([^{}]*)\}/g, (_, l: string) => `\\text{[${quoteText(l)}]}`)
    .replace(/\n\s*\n/g, '\n')
    .replace(/(?:\\\\(?:\[[^\]]*\])?\s*)+$/, '')
    .trim();
  if (!tex) return null;
  if (env === 'eqnarray' || env === 'IEEEeqnarray' || env === 'darray') tex = `\\begin{array}{rcl}${tex}\\end{array}`;
  else if (env === 'gather' || env === 'multline' || env === 'dgroup') tex = `\\begin{gathered}${tex}\\end{gathered}`;
  else if (env && /^(align|flalign|alignat|xalignat|empheq)$/.test(env)) tex = `\\begin{aligned}${tex}\\end{aligned}`;
  else if (r.display && /\\\\/.test(tex) && !/\\begin/.test(tex)) tex = `\\begin{gathered}${tex}\\end{gathered}`;
  return { tex, display: r.display };
}

/** The math region of a label's equation. */
export function regionOf(scan: FileScan, at: number): MathRegion | null {
  return scan.maths.find((r) => at >= r.from && at <= r.to) ?? null;
}
