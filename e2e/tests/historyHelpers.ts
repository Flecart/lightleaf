import { editScript as script, Seg } from '../../frontend/src/editor/history/wordDiff';

/** One side of a word diff, which must equal the text that went in. */
export const sharedText = (segs: Seg[], side: '-' | '+') =>
  segs.filter((s) => s.op === '=' || s.op === side).map((s) => s.text).join('');

/** Number of single-character edits between two strings, checking that the script really produces `b`. */
export function editScript(a: string, b: string): number {
  const runs = script([...a], [...b])!;
  const side = (op: '-' | '+') => runs.filter((r) => r.op === '=' || r.op === op).flatMap((r) => r.items).join('');
  if (side('-') !== a || side('+') !== b) throw new Error('wrong script');
  return runs.filter((r) => r.op !== '=').reduce((n, r) => n + r.items.length, 0);
}
