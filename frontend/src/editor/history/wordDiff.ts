// Word-level comparison of a changed region. Prose lines are whole paragraphs, and an edit often moves words
// across line breaks, so a region is compared as one text and split into lines again for display.

export type Op = '=' | '-' | '+';
export interface Seg {
  op: Op;
  text: string;
}

const TOKEN = /\r?\n|[^\S\n]+|[\p{L}\p{N}]+|\\[A-Za-z]+|[^]/gu;
const MAX_EDITS = 1200;
const MAX_TOKENS = 60_000;

/** Myers' shortest edit script as runs of equal, deleted and inserted items, or null if it is too long. */
export function editScript(a: string[], b: string[], max = MAX_EDITS): { op: Op; items: string[] }[] | null {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const n = a.length - pre - suf;
  const m = b.length - pre - suf;
  const limit = Math.min(n + m, max);
  const off = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  let found = false;
  for (let d = 0; d <= limit && !found; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const i = off + k;
      let x = k === -d || (k !== d && v[i - 1]! < v[i + 1]!) ? v[i + 1]! : v[i - 1]! + 1;
      while (x < n && x - k < m && a[pre + x] === b[pre + x - k]) x++;
      v[i] = x;
      if (x >= n && x - k >= m) {
        found = true;
        break;
      }
    }
  }
  if (!found) return null;
  const ops: { op: Op; item: string }[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const t = trace[d]!;
    const at = (k: number) => t[k + d + 1]!;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const pk = down ? k + 1 : k - 1;
    const px = d ? at(pk) : 0;
    const py = d ? px - pk : 0;
    while (x > px && y > py) {
      x--;
      y--;
      ops.push({ op: '=', item: a[pre + x]! });
    }
    if (d) ops.push(down ? { op: '+', item: b[pre + py]! } : { op: '-', item: a[pre + px]! });
    x = px;
    y = py;
  }
  ops.reverse();
  const all = [
    ...a.slice(0, pre).map((item) => ({ op: '=' as Op, item })),
    ...ops,
    ...a.slice(a.length - suf).map((item) => ({ op: '=' as Op, item })),
  ];
  const runs: { op: Op; items: string[] }[] = [];
  for (const { op, item } of all) {
    const last = runs[runs.length - 1];
    if (last?.op === op) last.items.push(item);
    else runs.push({ op, items: [item] });
  }
  return runs;
}

/**
 * Compares two texts word by word. Between two unchanged runs there is at most one deletion followed by one
 * insertion. Lone spaces and punctuation between changes are folded into them, so a rewritten sentence does not
 * turn into confetti. Texts with little in common come back as one deletion and one insertion.
 */
export function wordDiff(a: string, b: string): Seg[] {
  const whole = (): Seg[] => [{ op: '-' as Op, text: a }, { op: '+' as Op, text: b }].filter((s) => s.text);
  const ta = a.match(TOKEN) ?? [];
  const tb = b.match(TOKEN) ?? [];
  if (!ta.length || !tb.length || ta.length + tb.length > MAX_TOKENS) return whole();
  const runs = editScript(ta, tb);
  if (!runs) return whole();
  const words = (items: string[]) => items.reduce((n, t) => n + (/[\p{L}\p{N}]/u.test(t) ? t.length : 0), 0);
  const out: Seg[] = [];
  let del = '';
  let ins = '';
  let common = 0;
  let total = 0;
  const flush = () => {
    if (del) out.push({ op: '-', text: del });
    if (ins) out.push({ op: '+', text: ins });
    del = ins = '';
  };
  runs.forEach((r, i) => {
    const text = r.items.join('');
    const w = words(r.items);
    total += w;
    if (r.op === '-') del += text;
    else if (r.op === '+') ins += text;
    else if (i > 0 && i < runs.length - 1 && w === 0 && !text.includes('\n')) {
      del += text;
      ins += text;
    } else {
      total += w;
      common += 2 * w;
      flush();
      out.push({ op: '=', text });
    }
  });
  flush();
  return total > 0 && common / total < 0.2 ? whole() : out;
}

/** The lines of one side (`-` old, `+` new) of a word diff, or of both merged (`null`). */
export function toLines(segs: Seg[], side: '-' | '+' | null): Seg[][] {
  const lines: Seg[][] = [[]];
  for (const s of segs) {
    if (side && s.op !== '=' && s.op !== side) continue;
    s.text.split('\n').forEach((part, i) => {
      if (i) lines.push([]);
      if (part) lines[lines.length - 1]!.push({ op: s.op, text: part });
    });
  }
  return lines;
}

const splitLines = (text: string) => {
  const l = text.split('\n');
  if (l[l.length - 1] === '') l.pop();
  return l;
};

/**
 * Pairs old with new lines for the side-by-side view: `[old, new]` indices in order, −1 for no partner. Lines are
 * partners when they share the most unchanged words.
 */
export function alignLines(segs: Seg[], oldCount: number, newCount: number): [number, number][] {
  const out: [number, number][] = [];
  const pad = (i: number, i1: number, j: number, j1: number) => {
    while (i < i1 || j < j1) out.push([i < i1 ? i++ : -1, j < j1 ? j++ : -1]);
  };
  if (oldCount * newCount > 40_000) {
    pad(0, oldCount, 0, newCount);
    return out;
  }
  const w = newCount + 1;
  const shared = new Float64Array((oldCount + 1) * w);
  let i = 0;
  let j = 0;
  for (const s of segs)
    s.text.split('\n').forEach((part, k) => {
      if (k && s.op !== '+') i++;
      if (k && s.op !== '-') j++;
      if (s.op === '=' && i < oldCount && j < newCount) shared[i * w + j]! += part.trim().length;
    });
  const best = new Float64Array((oldCount + 1) * w);
  for (i = oldCount - 1; i >= 0; i--)
    for (j = newCount - 1; j >= 0; j--) {
      const s = shared[i * w + j]!;
      best[i * w + j] = Math.max(s ? s + best[(i + 1) * w + j + 1]! : 0, best[(i + 1) * w + j]!, best[i * w + j + 1]!);
    }
  i = j = 0;
  let pi = 0;
  let pj = 0;
  while (i < oldCount && j < newCount) {
    if (best[i * w + j] === best[(i + 1) * w + j]) i++;
    else if (best[i * w + j] === best[i * w + j + 1]) j++;
    else {
      pad(pi, i, pj, j);
      out.push([i++, j++]);
      pi = i;
      pj = j;
    }
  }
  pad(pi, oldCount, pj, newCount);
  return out;
}

export type Block =
  | { kind: 'same'; old: number; new: number; lines: string[] }
  | { kind: 'change'; index: number; old: number; new: number; before: string[]; after: string[] };

/** Splits a file into unchanged stretches and changes. */
export function toBlocks(oldText: string | null, newText: string | null, hunks: { old: [number, number]; new: [number, number] }[]): Block[] {
  const a = splitLines(oldText ?? '');
  const b = splitLines(newText ?? '');
  const list = oldText === null || newText === null ? [{ old: [0, a.length], new: [0, b.length] }] : hunks;
  const out: Block[] = [];
  let i = 0;
  let j = 0;
  list.forEach((h, index) => {
    const [os, oc] = h.old as [number, number];
    const [ns, nc] = h.new as [number, number];
    if (ns > j) out.push({ kind: 'same', old: i, new: j, lines: b.slice(j, ns) });
    out.push({ kind: 'change', index, old: os, new: ns, before: a.slice(os, os + oc), after: b.slice(ns, ns + nc) });
    i = os + oc;
    j = ns + nc;
  });
  if (j < b.length) out.push({ kind: 'same', old: i, new: j, lines: b.slice(j) });
  return out;
}
