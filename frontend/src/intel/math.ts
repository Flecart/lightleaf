/** Loaded on the first preview only: KaTeX with its styles and fonts. */
import katex, { type KatexOptions } from 'katex';
import 'katex/dist/katex.min.css';

/**
 * Renders into a new element. `trust` stays off, so `\href`, `\includegraphics` and `\html…` from a
 * document cannot load or link to anything, and expansion is bounded, so a macro bomb ends in an
 * error message instead of a frozen tab. Commands KaTeX does not know show in red. Null when it
 * cannot read the source at all.
 */
export function renderMath(tex: string, display: boolean, macros: Record<string, string>): HTMLElement | null {
  const options = (): KatexOptions => ({
    displayMode: display, macros: { ...macros }, trust: false, strict: false, throwOnError: true, maxExpand: 500, maxSize: 20, output: 'html',
  });
  const el = document.createElement('span');
  try {
    katex.render(tex, el, options());
    return el;
  } catch (e) {
    if (!/Undefined control sequence/.test(String(e))) return null;
  }
  try {
    katex.render(tex, el, { ...options(), throwOnError: false, errorColor: 'var(--danger)' });
    return el.querySelector('.katex') ? el : null;
  } catch {
    return null;
  }
}
