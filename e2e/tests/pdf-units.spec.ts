import { expect, test } from '@playwright/test';
import { alignPages, changedAreas, Fingerprint, fingerprint } from '../../frontend/src/pdf/align';
import { findInPage, foldPage, matchPieces, queryPattern } from '../../frontend/src/pdf/findText';
import { anchorAt, anchorScroll, layoutPages, pageAt, rotatePoint, Rotation, rowsOf, unrotatePoint, visibleRange, zoomScale } from '../../frontend/src/pdf/layout';
import { safeUrl } from '../../frontend/src/pdf/links';

const A4 = { w: 595, h: 842 };
const plain = { matchCase: false, wholeWord: false };
/** Lines of text as pdf.js reports them: one run per line. */
const lines = (...l: string[]) => l.map((str) => ({ str, hasEOL: true }));

function find(query: string, runs: { str: string; hasEOL: boolean }[], opts = plain) {
  const text = foldPage(runs);
  return findInPage(0, text, queryPattern(query, opts)!).map((m) =>
    matchPieces(text, m).map((p) => runs[p.run]!.str.slice(p.from, p.to)).join('|'),
  );
}

test.describe('text search', () => {
  test('matches across line breaks and hyphenation', () => {
    expect(find('gradient descent', lines('we use gradient', 'descent here'))).toEqual(['gradient|descent']);
    expect(find('optimization', lines('the optimi-', 'zation problem'))).toEqual(['optimi-|zation']);
    expect(find('well-known', lines('a well-', 'known fact'))).toEqual(['well-|known']);
    expect(find('well-known', lines('a well-known fact'))).toEqual(['well-known']);
    expect(find('pages 10-20', lines('pages 10\u2013', '20 of it'))).toEqual(['pages 10\u2013|20']);
  });

  test('sees through ligatures, accents, quotes and split runs', () => {
    expect(find('efficient', lines('an e\ufb03cient way'))).toEqual(['e\ufb03cient']);
    expect(find('cafe', lines('the caf\u00b4e and the café'))).toEqual(['caf\u00b4e', 'café']);
    expect(find('naïve', lines('a naive one'))).toEqual(['naive']);
    expect(find("don't \"go\"", lines('don\u2019t \u201cgo\u201d'))).toEqual(['don\u2019t \u201cgo\u201d']);
    expect(find('kerning', [{ str: 'ke', hasEOL: false }, { str: 'rning', hasEOL: true }])).toEqual(['ke|rning']);
    expect(find('x + y', lines('so \u{1d465} + \u{1d466}.'))).toEqual(['\u{1d465} + \u{1d466}']);
  });

  test('case, whole words and special characters', () => {
    const text = lines('Model model remodel');
    expect(find('model', text)).toHaveLength(3);
    expect(find('model', text, { matchCase: true, wholeWord: false })).toHaveLength(2);
    expect(find('model', text, { matchCase: false, wholeWord: true })).toEqual(['Model', 'model']);
    expect(find('f(x)', lines('f(x) fx'))).toEqual(['f(x)']);
    expect(queryPattern('   ', plain)).toBeNull();
  });
});

test.describe('page layout', () => {
  test('groups pages into rows', () => {
    expect(rowsOf(4, 'single')).toEqual([[0], [1], [2], [3]]);
    expect(rowsOf(5, 'two')).toEqual([[0, 1], [2, 3], [4]]);
    expect(rowsOf(4, 'cover')).toEqual([[0], [1, 2], [3]]);
  });

  test('finds the visible pages and keeps the place when the scale changes', () => {
    const sizes = Array.from({ length: 300 }, () => A4);
    const l = layoutPages(sizes, 1, 'single', 700);
    expect(pageAt(l, l.boxes[120]!.top + 5)).toBe(120);
    expect(visibleRange(l, l.boxes[120]!.top + 5, l.boxes[121]!.top + 5)).toEqual([120, 121]);
    const a = anchorAt(l, 0, l.boxes[200]!.top + 421 - 300, 350, 300);
    expect(a.page).toBe(200);
    const bigger = layoutPages(sizes, 2, 'single', 700);
    const to = anchorScroll(bigger, a);
    const b = anchorAt(bigger, to.left, to.top, 350, 300);
    expect(b.page).toBe(200);
    expect(b.fy).toBeCloseTo(a.fy, 5);
    expect(b.fx).toBeCloseTo(a.fx, 5);
  });

  test('fits width and page, also for spreads', () => {
    const view = { w: 1000, h: 900 };
    const single = layoutPages([A4, A4], zoomScale('fit', [A4, A4], 'single', view), 'single', view.w);
    expect(single.width).toBe(1000);
    const spread = layoutPages([A4, A4], zoomScale('page', [A4, A4], 'two', view), 'two', view.w);
    expect(spread.boxes[1]!.left).toBeGreaterThan(spread.boxes[0]!.left);
    expect(spread.boxes[1]!.top).toBe(spread.boxes[0]!.top);
    expect(spread.boxes[0]!.h).toBeLessThanOrEqual(view.h);
  });

  test('rotation maps points there and back', () => {
    for (const rot of [0, 90, 180, 270] as Rotation[]) {
      const [x, y] = rotatePoint(100, 200, A4, rot);
      expect(unrotatePoint(x, y, A4, rot)).toEqual([100, 200]);
    }
    expect(rotatePoint(0, 0, A4, 90)).toEqual([842, 0]);
  });
});

test('only web and mail links leave the document', () => {
  expect(safeUrl('https://example.org/a')).toBe('https://example.org/a');
  expect(safeUrl('mailto:a@b.org')).toBe('mailto:a@b.org');
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'ftp://x.org', 'nonsense', undefined]) {
    expect(safeUrl(bad)).toBeUndefined();
  }
});

test.describe('comparing versions', () => {
  /** A 10×10 page with `n` black pixels starting at `from`. */
  const print = (from: number, n = 20): Fingerprint => {
    const px = new Uint8ClampedArray(400).fill(255);
    for (let i = from; i < from + n; i++) px.fill(0, i * 4, i * 4 + 3);
    return fingerprint(px, 10, 10);
  };

  test('pairs pages around insertions, removals and edits', () => {
    const [a, b, c, d] = [print(0), print(20), print(40), print(60)];
    expect(alignPages([a, b, c], [a, b, c]).every((p) => p.same)).toBe(true);
    expect(alignPages([a, c], [a, b, c])).toEqual([
      { a: 0, b: 0, same: true },
      { a: null, b: 1, same: false },
      { a: 1, b: 2, same: true },
    ]);
    expect(alignPages([a, b, c], [a, c]).find((p) => !p.same)).toEqual({ a: 1, b: null, same: false });
    // b was edited slightly and a new page d came before it.
    expect(alignPages([a, b, c], [a, d, print(20, 21), c]).filter((p) => !p.same)).toEqual([
      { a: null, b: 1, same: false },
      { a: 1, b: 2, same: false },
    ]);
  });

  test('boxes the changed areas', () => {
    const a = new Uint8ClampedArray(100 * 100 * 4).fill(255);
    const b = a.slice();
    const dot = (x: number, y: number) => b.fill(0, (y * 100 + x) * 4, (y * 100 + x) * 4 + 3);
    dot(3, 3);
    dot(12, 3);
    dot(90, 90);
    expect(changedAreas(a, a, 100, 100)).toEqual([]);
    expect(changedAreas(a, b, 100, 100)).toEqual([
      { x: 0, y: 0, w: 16, h: 8 },
      { x: 88, y: 88, w: 8, h: 8 },
    ]);
  });
});
