// Fuzzy matching for quick open and the command palette.

export interface FuzzyMatch {
  score: number;
  /** Indices of the matched characters. */
  positions: number[];
}

const MISS = -1e9;

/** How good a place `i` is to match a character: starts of words and path parts are best. */
function placeBonus(text: string, i: number): number {
  if (i === 0) return 8;
  const prev = text[i - 1]!;
  const c = text[i]!;
  if (prev === '/') return 9;
  if (/[\s_\-.\\{(:]/.test(prev)) return 7;
  if (/[a-z]/.test(prev) && /[A-Z]/.test(c)) return 6;
  return 0;
}

/**
 * Matches the characters of `query` (spaces ignored) in order in `text`, finding the best-scoring
 * alignment: runs of adjacent characters and word starts win, long gaps and texts lose a little.
 */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  const q = [...query.toLowerCase()].filter((c) => c.trim()).join('');
  if (!q) return { score: 0, positions: [] };
  const lower = text.toLowerCase();
  // keep: lower-casing can change the length (`İ`), which would shift the positions.
  const t = lower.length === text.length ? lower : text;
  const n = q.length;
  const m = t.length;
  if (n > m) return null;
  for (let i = 0, j = 0; i < n; i++, j++) {
    j = t.indexOf(q[i]!, j);
    if (j < 0) return null;
  }
  // hit[i][j]: best score with q[i] matched at t[j]; from[i][j]: where q[i-1] was matched then.
  const hit: Float64Array[] = [];
  const from: Int32Array[] = [];
  for (let i = 0; i < n; i++) {
    const row = new Float64Array(m).fill(MISS);
    const back = new Int32Array(m).fill(-1);
    let best = MISS;
    let bestAt = -1;
    for (let j = i; j < m; j++) {
      if (i > 0 && j > 0) {
        const p = hit[i - 1]![j - 1]!;
        best -= 0.1;
        if (p > best) {
          best = p;
          bestAt = j - 1;
        }
      }
      if (t[j] !== q[i]) continue;
      const own = 1 + placeBonus(text, j);
      if (i === 0) row[j] = own - Math.min(j, 20) * 0.1;
      else {
        const adjacent = hit[i - 1]![j - 1]! + 10;
        if (adjacent >= best) {
          row[j] = adjacent + own;
          back[j] = j - 1;
        } else {
          row[j] = best + own;
          back[j] = bestAt;
        }
      }
    }
    hit.push(row);
    from.push(back);
  }
  let at = 0;
  const last = hit[n - 1]!;
  for (let j = 1; j < m; j++) if (last[j]! > last[at]!) at = j;
  if (last[at]! < MISS / 2) return null;
  const score = last[at]! - m * 0.02;
  const positions: number[] = [];
  for (let i = n - 1; i >= 0; i--) {
    positions.unshift(at);
    at = from[i]![at]!;
  }
  return { score, positions };
}

/** The items that match, best first (stable for equal scores). */
export function fuzzyFilter<T>(query: string, items: T[], text: (t: T) => string, bonus: (t: T) => number = () => 0): { item: T; match: FuzzyMatch }[] {
  return items
    .flatMap((item) => {
      const match = fuzzyMatch(query, text(item));
      return match ? [{ item, match: { ...match, score: match.score + bonus(item) } }] : [];
    })
    .sort((a, b) => b.match.score - a.match.score);
}
