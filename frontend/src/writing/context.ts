/** Where an insertion lands: in running text, in math, or somewhere that takes neither (code, `\label{…}`). */
import type { EditorState } from '@codemirror/state';
import { latexContext } from '../editor/latexSuite/context';
import type { Dialect } from './dialect';

export type Place = 'text' | 'math' | 'other';

/** Typst toggles math with `$`; raw text, strings and comments do not count. */
export function typstPlace(before: string): Place {
  let math = false;
  for (let i = 0; i < before.length; i++) {
    const c = before[i]!;
    if (c === '\\') i++;
    else if (c === '$') math = !math;
    else if (c === '`' && !math) {
      const fence = /^`+/.exec(before.slice(i))![0];
      const close = fence.length === 2 ? i + 1 : before.indexOf(fence, i + fence.length);
      if (close < 0) return 'other';
      i = close + (fence.length === 2 ? 1 : fence.length) - 1;
    } else if (c === '/' && before[i + 1] === '/' && before[i - 1] !== ':') {
      const end = before.indexOf('\n', i);
      if (end < 0) return 'other';
      i = end;
    } else if (c === '/' && before[i + 1] === '*') {
      const end = before.indexOf('*/', i + 2);
      if (end < 0) return 'other';
      i = end + 1;
    }
  }
  return math ? 'math' : 'text';
}

export function placeAt(state: EditorState, pos: number, dialect: Dialect): Place {
  if (dialect === 'typst') return typstPlace(state.sliceDoc(0, pos));
  const c = latexContext(state, pos, dialect === 'markdown');
  if ((c.inlineMath || c.blockMath) && !c.textEnv) return 'math';
  return c.text || c.textEnv ? 'text' : 'other';
}
