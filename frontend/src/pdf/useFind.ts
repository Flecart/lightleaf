/** State of the find bar: scans pages in the background, starting at the one being read. */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { PdfFile } from './store';
import { findInPage, FindOptions, Match, queryPattern } from './findText';

const MAX_MATCHES = 10_000;

export interface FindState {
  query: string;
  setQuery: (q: string) => void;
  opts: FindOptions;
  setOpts: (o: FindOptions) => void;
  count: number;
  /** 1-based number of the current match, 0 without one. */
  position: number;
  busy: boolean;
  capped: boolean;
  current: Match | null;
  byPage: Map<number, Match[]>;
  step: (dir: 1 | -1) => void;
}

const before = (a: Match, b: Match) => a.page < b.page || (a.page === b.page && a.start < b.start);

export function useFind(file: PdfFile | null, open: boolean, readingPage: () => number, onShow: (m: Match) => void): FindState {
  const [query, setQuery] = useState('');
  const [opts, setOpts] = useState<FindOptions>({ matchCase: false, wholeWord: false });
  const [byPage, setByPage] = useState<Map<number, Match[]>>(new Map());
  const [current, setCurrent] = useState<Match | null>(null);
  const [busy, setBusy] = useState(false);
  const [capped, setCapped] = useState(false);
  const last = useRef<{ key: string; current: Match | null }>({ key: '', current: null });
  last.current.current = current;

  useEffect(() => {
    const re = open && file ? queryPattern(query, opts) : null;
    const key = `${query}\n${opts.matchCase}\n${opts.wholeWord}`;
    // keep: after a recompile the same search goes on from its match without moving the reader.
    const resume = last.current.key === key ? last.current.current : null;
    if (!re || !file) {
      setByPage(new Map());
      setCurrent(null);
      setBusy(false);
      if (!open) last.current.key = '';
      return;
    }
    let stopped = false;
    const scan = async () => {
      setBusy(true);
      setCapped(false);
      const n = file.doc.numPages;
      const start = Math.min(resume?.page ?? readingPage(), n - 1);
      const found = new Map<number, Match[]>();
      let total = 0;
      let chosen: Match | null = null;
      let shownAt = performance.now();
      for (let k = 0; k < n; k++) {
        const page = (start + k) % n;
        const text = await file.text(page);
        if (stopped) return;
        const m = findInPage(page, text, re);
        if (m.length) {
          found.set(page, m);
          total += m.length;
          if (!chosen) {
            chosen = (resume && m.find((x) => x.page > resume.page || x.start >= resume.start)) || m[0]!;
            setCurrent(chosen);
            last.current.key = key;
            if (!resume) onShow(chosen);
          }
        }
        if (total >= MAX_MATCHES) {
          setCapped(true);
          break;
        }
        if (performance.now() - shownAt > 120) {
          setByPage(new Map(found));
          await new Promise((r) => setTimeout(r));
          if (stopped) return;
          shownAt = performance.now();
        }
      }
      if (!chosen) setCurrent(null);
      setByPage(found);
      setBusy(false);
    };
    const t = setTimeout(() => scan().catch(() => !stopped && setBusy(false)), resume ? 0 : 150);
    return () => {
      stopped = true;
      clearTimeout(t);
    };
  }, [file, query, opts, open]);

  const all = useMemo(() => [...byPage.keys()].sort((a, b) => a - b).flatMap((p) => byPage.get(p)!), [byPage]);
  const at = current ? all.findIndex((m) => m.page === current.page && m.start === current.start) : -1;

  const step = (dir: 1 | -1) => {
    if (!all.length) return;
    const next = at >= 0 ? (at + dir + all.length) % all.length : Math.max(0, current ? all.findIndex((m) => before(current, m)) : 0);
    setCurrent(all[next]!);
    onShow(all[next]!);
  };

  return { query, setQuery, opts, setOpts, count: all.length, position: at + 1, busy, capped, current, byPage, step };
}
