import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { EditorView } from '@codemirror/view';
import { Icon, Modal, toast } from '../ui';
import { insertBlock } from './commands';
import { type Dialect, escapeText } from './dialect';
import * as T from './tables';
import { type Tracker, track } from './tracked';

interface Props {
  dialect: Dialect;
  view: EditorView;
  needPackage: (pkg: string, what: string) => void;
  onClose: () => void;
}

type Job =
  | { kind: 'new'; at: Tracker; replace: boolean }
  | { kind: 'edit'; at: Tracker; found: T.FoundTable; text: string }
  | { kind: 'refused'; reason: string; below: number };

const PLACEMENTS: Record<'latex' | 'typst', [string, string][]> = {
  latex: [['htbp', 'Where it fits'], ['t', 'Top of page'], ['b', 'Bottom of page'], ['h', 'Here if possible'], ['p', 'Page of floats']],
  typst: [['', 'Here'], ['auto', 'Top or bottom'], ['top', 'Top of page'], ['bottom', 'Bottom of page']],
};

/** Reads the table at the cursor, or starts a new one (from selected spreadsheet text, if there is some). */
function start(view: EditorView, dialect: Dialect): { job: Job; table: T.Table; caption: string; label: string } {
  const { from, to } = view.state.selection.main;
  const text = view.state.doc.toString();
  const found = T.findTable(dialect, text, from);
  const empty = { table: T.newTable(dialect, 3, 3), caption: '', label: '' };
  if (found?.kind === 'refused') return { job: { kind: 'refused', reason: found.reason, below: found.to }, ...empty };
  if (found) {
    const job: Job = { kind: 'edit', at: track(view, found.from, found.to), found, text };
    return { job, table: found.table, caption: found.caption?.text ?? '', label: found.label?.text ?? '' };
  }
  const selected = view.state.sliceDoc(from, to);
  const cells = /\t|[^\n]*[,;][^\n]*\n[^\n]*[,;]/.test(selected) ? T.parseDelimited(selected) : null;
  if (cells && cells.length > 1) return { job: { kind: 'new', at: track(view, from, to), replace: true }, ...empty, table: T.pasteCells(T.newTable(dialect, 1, 1), 0, 0, cells) };
  return { job: { kind: 'new', at: track(view, to), replace: false }, ...empty };
}

export default function TableDialog(props: Props) {
  const { dialect, view } = props;
  const init = useMemo(() => start(view, dialect), []);
  const [job, setJob] = useState(init.job);
  const [table, setTable] = useState(init.table);
  const [caption, setCaption] = useState(init.caption);
  const [label, setLabel] = useState(init.label);
  const [placement, setPlacement] = useState(dialect === 'latex' ? 'htbp' : '');
  const [floating, setFloating] = useState(true);
  const [cur, setCur] = useState({ row: 0, col: 0 });
  const [importing, setImporting] = useState<string | null>(null);
  const grid = useRef<HTMLTableElement>(null);
  const jobRef = useRef(job);
  jobRef.current = job;
  useEffect(() => () => {
    if (jobRef.current.kind !== 'refused') jobRef.current.at.stop();
  }, []);

  const focusCell = (row: number, col: number) => setTimeout(() => grid.current?.querySelector<HTMLInputElement>(`[data-cell="${row}:${col}"]`)?.focus());
  useEffect(() => {
    if (job.kind !== 'refused') focusCell(0, 0);
  }, [job.kind]);

  if (job.kind === 'refused') {
    return (
      <Modal title="Edit table" onClose={props.onClose}>
        <div class="stack">
          <p>
            The table at the cursor cannot be edited visually because <strong>{job.reason}</strong>. Editing it here could lose that part, so
            it is left untouched.
          </p>
          <div class="row end">
            <button class="btn" onClick={() => setJob({ kind: 'new', at: track(view, job.below), replace: false })}>New table below it</button>
            <button class="btn primary" onClick={props.onClose}>Close</button>
          </div>
        </div>
      </Modal>
    );
  }

  const editing = job.kind === 'edit' ? job : null;
  const rows = table.rows.length;
  const cols = table.cols.length;
  const row = Math.min(cur.row, rows - 1);
  const col = Math.min(cur.col, cols - 1);
  const change = (t: T.Table, r = row, c = col) => {
    setTable(t);
    const next = { row: Math.max(0, Math.min(r, t.rows.length - 1)), col: Math.max(0, Math.min(c, t.cols.length - 1)) };
    setCur(next);
    focusCell(next.row, next.col);
  };
  const setCell = (r: number, c: number, text: string) =>
    setTable((t) => ({ ...t, rows: t.rows.map((x, i) => (i === r ? x.map((y, j) => (j === c ? text : y)) : x)) }));

  const clean: T.Table = { ...table, rows: table.rows.map((r) => r.map((c) => T.fixCell(dialect, c))) };
  const problems = new Map<string, string>();
  clean.rows.forEach((r, i) => r.forEach((c, j) => {
    const p = T.cellProblem(dialect, c);
    if (p) problems.set(`${i}:${j}`, p);
  }));
  const captionProblem = T.cellProblem(dialect, caption);
  const hasCaption = editing ? !!(editing.found.caption || editing.found.captionAt) : dialect !== 'markdown' && floating;
  const hasLabel = editing ? !!(editing.found.label || editing.found.labelAt) : dialect !== 'markdown' && floating;
  const cleanLabel = label.trim().replace(/[^\p{L}\p{N}:_.-]+/gu, '-');
  const invalid = problems.size > 0 || (hasCaption && !!captionProblem);

  const pasteAt = (r: number, c: number, text: string) => {
    const cells = T.parseDelimited(text).map((x) => x.map((y) => escapeText(dialect, y)));
    change(T.pasteCells(table, r, c, cells), r, c);
  };

  const onPaste = (e: ClipboardEvent, r: number, c: number) => {
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (!/\t|\n./.test(text)) return;
    e.preventDefault();
    pasteAt(r, c, text);
  };
  const onKey = (e: KeyboardEvent, r: number, c: number) => {
    const el = e.currentTarget as HTMLInputElement;
    if (e.key === 'Enter' || e.key === 'ArrowDown') {
      e.preventDefault();
      if (r + 1 < rows) focusCell(r + 1, c);
      else if (e.key === 'Enter') change(T.insertRow(table, rows), rows, c);
    } else if (e.key === 'ArrowUp' && r > 0) {
      e.preventDefault();
      focusCell(r - 1, c);
    } else if (e.key === 'Tab' && !e.shiftKey && r === rows - 1 && c === cols - 1) {
      e.preventDefault();
      change(T.insertRow(table, rows), rows, 0);
    } else if (e.key === 'ArrowLeft' && c > 0 && el.selectionStart === 0 && el.selectionEnd === 0) focusCell(r, c - 1);
    else if (e.key === 'ArrowRight' && c + 1 < cols && el.selectionStart === el.value.length) focusCell(r, c + 1);
  };

  const save = () => {
    if (invalid) return;
    // keep: whatever is written must read back as the same cells; this catches input the checks above miss.
    if (!T.survives(clean)) {
      toast('This table would not read back the same way; check the cells for stray brackets or commands', 'error');
      return;
    }
    const at = job.at.get();
    if (!at || view.state.readOnly) {
      toast('The document was reloaded meanwhile; copy the source below and try again', 'error');
      return;
    }
    if (editing) {
      if (view.state.sliceDoc(at.from, at.to) !== editing.text.slice(editing.found.from, editing.found.to)) {
        toast('Someone changed this table while the dialog was open; copy the source below and try again', 'error');
        return;
      }
      const shift = at.from - editing.found.from;
      const edits = T.tableChanges(editing.text, editing.found, clean, caption, cleanLabel);
      if (edits.length > 0) view.dispatch({ changes: edits.map((c) => ({ from: c.from + shift, to: c.to + shift, insert: c.insert })), userEvent: 'input', scrollIntoView: true });
    } else {
      const source = T.renderNew(clean, { float: floating, caption, label: cleanLabel, placement });
      if (job.kind === 'new' && job.replace) view.dispatch({ changes: { from: at.from, to: at.to, insert: source }, userEvent: 'input', scrollIntoView: true });
      else insertBlock(view, source, at.to);
    }
    for (const p of T.packagesFor(clean)) props.needPackage(p, 'This table');
    props.onClose();
    view.focus();
  };

  const style = T.styleOf(table);
  const preview = editing ? T.renderGrid(clean) : T.renderNew(clean, { float: floating, caption, label: cleanLabel, placement });
  const act = (label2: string, text: string, t: () => T.Table, r = row, c = col, disabled = false) => (
    <button class="btn small" title={label2} aria-label={label2} disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => change(t(), r, c)}>{text}</button>
  );
  const align = table.cols[col]!.align;

  return (
    <Modal
      title={editing ? 'Edit table' : 'Insert table'} wide onClose={props.onClose}
      footer={
        <div class="row">
          {problems.size > 0 && <span class="wt-problem">Row {Number([...problems.keys()][0]!.split(':')[0]) + 1}, column {Number([...problems.keys()][0]!.split(':')[1]) + 1} {[...problems.values()][0]}</span>}
          {problems.size === 0 && hasCaption && captionProblem && <span class="wt-problem">The caption {captionProblem}</span>}
          <div class="spacer" />
          <button class="btn" onClick={props.onClose}>Cancel</button>
          <button class="btn primary" disabled={invalid} onClick={save}>{editing ? 'Save table' : 'Insert table'}</button>
        </div>
      }
    >
      <div class="wt-table">
        <div class="wt-table-tools">
          <span class="wt-tool-label">Row</span>
          {act('Insert row above', '+ ↑', () => T.insertRow(table, row), row)}
          {act('Insert row below', '+ ↓', () => T.insertRow(table, row + 1), row + 1)}
          {act('Move row up', '↑', () => T.moveRow(table, row, -1), row - 1, col, row === 0)}
          {act('Move row down', '↓', () => T.moveRow(table, row, 1), row + 1, col, row === rows - 1)}
          {act('Delete row', '×', () => T.removeRow(table, row), row, col, rows === 1)}
          <span class="wt-tool-label">Column</span>
          {act('Insert column left', '+ ←', () => T.insertCol(table, col), row, col)}
          {act('Insert column right', '+ →', () => T.insertCol(table, col + 1), row, col + 1)}
          {act('Move column left', '←', () => T.moveCol(table, col, -1), row, col - 1, col === 0)}
          {act('Move column right', '→', () => T.moveCol(table, col, 1), row, col + 1, col === cols - 1)}
          {act('Delete column', '×', () => T.removeCol(table, col), row, col, cols === 1)}
          <div class="segmented wt-align">
            {(['left', 'center', 'right'] as const).map((a) => (
              <button
                class={align === a ? 'active' : ''} title={`Align column ${a}`} aria-label={`Align column ${a}`} aria-pressed={align === a}
                onMouseDown={(e) => e.preventDefault()} onClick={() => change(T.setAlign(table, col, a))}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
                  <path d={a === 'left' ? 'M3 6h18M3 12h10M3 18h14' : a === 'center' ? 'M3 6h18M7 12h10M5 18h14' : 'M3 6h18M11 12h10M7 18h14'} />
                </svg>
              </button>
            ))}
          </div>
        </div>
        <div class="wt-grid-wrap">
          <table class={`wt-grid ${table.header ? 'has-header' : ''}`} ref={grid}>
            <tbody>
              {table.rows.map((r, i) => (
                <tr>
                  {r.map((c, j) => (
                    <td class={`${i === row ? 'in-row' : ''} ${j === col ? 'in-col' : ''}`}>
                      <input
                        data-cell={`${i}:${j}`} aria-label={`Row ${i + 1}, column ${j + 1}`} value={c} spellcheck={false} title={problems.get(`${i}:${j}`)}
                        class={problems.has(`${i}:${j}`) ? 'invalid' : ''} style={{ textAlign: table.cols[j]!.align ?? 'left' }} size={Math.max(8, Math.min(32, c.length + 1))}
                        onFocus={() => setCur({ row: i, col: j })} onInput={(e) => setCell(i, j, e.currentTarget.value)} onKeyDown={(e) => onKey(e, i, j)} onPaste={(e) => onPaste(e, i, j)}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div class="row wrap wt-table-options">
          {dialect !== 'markdown' && (
            <>
              <label class="check"><input type="checkbox" checked={table.header} onChange={(e) => setTable(T.setHeader(table, e.currentTarget.checked))} /> Header row</label>
              <label class="check">
                Lines
                <select aria-label="Lines" value={style} onChange={(e) => setTable(T.setStyle(table, e.currentTarget.value as T.RuleStyle))}>
                  <option value="booktabs">{dialect === 'latex' ? 'Booktabs' : 'Top, header, bottom'}</option>
                  <option value="grid">Full grid</option>
                  <option value="plain">None</option>
                  {style === 'custom' && <option value="custom">As in the source</option>}
                </select>
              </label>
            </>
          )}
          <button class="btn small" onClick={() => setImporting(importing === null ? '' : null)}><Icon name="upload" size={14} /> Paste CSV or spreadsheet cells</button>
        </div>
        {importing !== null && (
          <div class="stack">
            <textarea
              rows={5} spellcheck={false} aria-label="Cells to import" value={importing} placeholder={'Paste cells from a spreadsheet, or CSV:\nName, Score\nAda, 3.5'}
              ref={(el) => { if (el && !el.dataset.ready) { el.dataset.ready = '1'; el.focus(); } }} onInput={(e) => setImporting(e.currentTarget.value)}
            />
            <div class="row">
              <label class="btn small">
                Open file…
                <input type="file" hidden accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values" onChange={async (e) => {
                  const f = e.currentTarget.files?.[0];
                  if (f) setImporting(await f.text());
                }} />
              </label>
              <div class="spacer" />
              <button class="btn small" disabled={!importing.trim()} onClick={() => { pasteAt(row, col, importing); setImporting(null); }}>Fill in from row {row + 1}, column {col + 1}</button>
              <button
                class="btn small primary" disabled={!importing.trim()}
                onClick={() => {
                  const cells = T.parseDelimited(importing).map((x) => x.map((y) => escapeText(dialect, y)));
                  change(T.replaceCells(table, cells), 0, 0);
                  setImporting(null);
                }}
              >
                Replace table
              </button>
            </div>
          </div>
        )}
        {dialect !== 'markdown' && !editing && (
          <label class="check"><input type="checkbox" checked={floating} onChange={(e) => setFloating(e.currentTarget.checked)} /> With caption and number</label>
        )}
        {(hasCaption || hasLabel) && (
          <div class="ed-settings-grid">
            {hasCaption && (
              <>
                <label for="wt-caption">Caption</label>
                <input id="wt-caption" value={caption} onInput={(e) => setCaption(e.currentTarget.value)} />
              </>
            )}
            {hasLabel && (
              <>
                <label for="wt-label">Label</label>
                <input id="wt-label" value={label} placeholder="tab:results" spellcheck={false} onInput={(e) => setLabel(e.currentTarget.value)} />
              </>
            )}
            {!editing && floating && dialect !== 'markdown' && (
              <>
                <label for="wt-placement">Placement</label>
                <select id="wt-placement" value={placement} onChange={(e) => setPlacement(e.currentTarget.value)}>
                  {PLACEMENTS[dialect].map(([v, l]) => <option value={v}>{l}</option>)}
                </select>
              </>
            )}
          </div>
        )}
        <details class="wt-source">
          <summary>Source</summary>
          <pre class="code">{preview}</pre>
        </details>
      </div>
    </Modal>
  );
}
