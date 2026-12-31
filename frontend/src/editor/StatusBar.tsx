import { useEffect, useRef, useState } from 'preact/hooks';
import { get } from '../api';
import { Icon } from '../ui';
import { onEditorStatus } from './statusExt';
import { allWords, countFormat, countWords, WordCounts } from './wordCount';
import type { WordReport } from './WordCountDialog';
import './compile.css';

interface Cursor {
  line: number;
  col: number;
  selected: number;
  selections: number;
}

interface Props {
  projectId: string;
  path: string;
  /** Changes whenever the project total should be fetched again (after a compile). */
  refresh: unknown;
  onDetails: () => void;
}

const n = (x: number) => x.toLocaleString('en-US');

/** Cursor position, live word counts and the project's word goal, below the editor. */
export function StatusBar(props: Props) {
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const [doc, setDoc] = useState<WordCounts | null>(null);
  const [sel, setSel] = useState<WordCounts | null>(null);
  const [report, setReport] = useState<{ data: WordReport; path: string; base: WordCounts | null } | null>(null);
  const docRef = useRef(doc);
  docRef.current = doc;
  const format = countFormat(props.path);

  useEffect(() => {
    let timer: number | undefined;
    docRef.current = null;
    setDoc(null);
    let counted: unknown = null;
    const off = onEditorStatus((view) => {
      if (!view) return;
      const { doc, selection } = view.state;
      const head = selection.main.head;
      const line = doc.lineAt(head);
      const selected = selection.ranges.reduce((a, r) => a + r.to - r.from, 0);
      setCursor({ line: line.number, col: head - line.from + 1, selected, selections: selection.ranges.length });
      clearTimeout(timer);
      if (!format) return;
      timer = window.setTimeout(() => {
        const { doc, selection } = view.state;
        if (doc !== counted) {
          counted = doc;
          setDoc(countWords(doc.toString(), format));
        }
        const text = selection.ranges.filter((r) => !r.empty).map((r) => doc.sliceString(r.from, r.to)).join('\n');
        setSel(text ? countWords(text, format, true) : null);
      }, 250);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [props.path]);

  useEffect(() => {
    let live = true;
    const base = docRef.current;
    get<WordReport>(`/api/projects/${props.projectId}/wordcount?focus=${encodeURIComponent(props.path)}`)
      .then((data) => live && setReport({ data, path: props.path, base: base ?? docRef.current }))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [props.projectId, props.path, props.refresh]);

  // The first count of a file just opened can come after the server's answer.
  useEffect(() => {
    if (doc && report && !report.base && report.path === props.path) setReport({ ...report, base: doc });
  }, [doc, report]);

  const goal = report?.data.goal;
  let done = 0;
  if (report && goal) {
    const measure = (c: WordCounts) => (goal.scope === 'all' ? allWords(c) : c.text);
    done = measure(report.data.total);
    // The server counted what it had at the last compile; add what was typed here since then.
    const counts = report.path === props.path && report.data.files.some((f) => f.path === props.path);
    if (counts && doc && report.base) done += measure(doc) - measure(report.base);
  }
  const share = goal ? done / goal.words : 0;
  const over = goal?.kind === 'limit' && done > goal.words;

  return (
    <div class="status-bar" role="status" aria-live="off">
      {cursor && <span class="status-cursor">Ln {n(cursor.line)}, Col {n(cursor.col)}</span>}
      {cursor && cursor.selected > 0 && (
        <span class="status-selection">
          {cursor.selections > 1 && `${cursor.selections} selections, `}
          {sel ? `${n(allWords(sel))} of ` : ''}
          {sel && doc ? `${n(allWords(doc))} words selected` : `${n(cursor.selected)} characters selected`}
        </span>
      )}
      <div class="spacer" />
      {goal && (
        <button
          class={`status-goal ${over ? 'over' : share >= 1 ? 'met' : ''}`}
          onClick={props.onDetails}
          title={goal.kind === 'limit' ? `Word limit of the whole document: ${n(goal.words)}` : `Word goal of the whole document: ${n(goal.words)}`}
        >
          <span class="goal-bar" role="progressbar" aria-label="Word goal" aria-valuenow={Math.round(share * 100)} aria-valuemin={0} aria-valuemax={100}>
            <i style={{ width: `${Math.min(100, share * 100)}%` }} />
          </span>
          {n(done)} / {n(goal.words)}
          {over && ` (${n(done - goal.words)} over)`}
        </button>
      )}
      {doc && (
        <button class="status-words" onClick={props.onDetails} title={`This file: ${n(doc.text)} in text, ${n(doc.headers)} in headings, ${n(doc.captions)} in captions, ${n(doc.notes)} in notes. Click for the whole document.`}>
          <Icon name="outline" size={12} /> {n(allWords(doc))} words
        </button>
      )}
    </div>
  );
}
