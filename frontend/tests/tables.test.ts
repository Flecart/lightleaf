import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as T from '../src/writing/tables';
import type { Dialect } from '../src/writing/dialect';

/** Applies changes given in positions of the original text. */
function apply(text: string, changes: T.Change[]): string {
  let out = '';
  let at = 0;
  for (const c of changes) {
    out += text.slice(at, c.from) + c.insert;
    at = c.to;
  }
  return out + text.slice(at);
}

function open(dialect: Dialect, text: string, near: string): T.FoundTable {
  const f = T.findTable(dialect, text, text.indexOf(near));
  assert.ok(f, 'no table found');
  assert.equal(f.kind, 'table', f.kind === 'refused' ? f.reason : '');
  return f as T.FoundTable;
}

function reason(dialect: Dialect, text: string, near: string): string {
  const f = T.findTable(dialect, text, text.indexOf(near));
  assert.equal(f?.kind, 'refused');
  return (f as T.RefusedTable).reason;
}

const FLOAT = String.raw`Text before. 50\% off % a comment with \begin{tabular}
\begin{table}[t]
  \centering \small
  \caption[Short]{Results for \emph{all} runs}
  \label{tab:runs}
  % keep this comment
  \begin{tabular}{@{}l|c r@{}}
    \toprule
    Name & \textbf{A \& B} & $x_{1}$ \\
    \midrule
    one & \makecell{a \\ b} & 3 \\[2pt]
    two &  & 4 \\ \bottomrule
  \end{tabular}
  \vspace{1em} Notes stay here.
\end{table}
After.
`;

test('LaTeX: an unchanged table produces no edits', () => {
  const f = open('latex', FLOAT, 'one &');
  assert.deepEqual(f.table.rows, [['Name', '\\textbf{A \\& B}', '$x_{1}$'], ['one', '\\makecell{a \\\\ b}', '3'], ['two', '', '4']]);
  assert.deepEqual(f.table.cols.map((c) => c.align), ['left', 'center', 'right']);
  assert.equal(f.caption?.text, 'Results for \\emph{all} runs');
  assert.equal(f.label?.text, 'tab:runs');
  assert.deepEqual(T.tableChanges(FLOAT, f, f.table, f.caption!.text, f.label!.text), []);
});

test('LaTeX: an edit replaces only the tabular and what changed', () => {
  const f = open('latex', FLOAT, 'one &');
  const t = T.insertRow(f.table, 3);
  t.rows[3] = ['three', 'x', '5'];
  const out = apply(FLOAT, T.tableChanges(FLOAT, f, t, 'New', 'tab:runs'));
  assert.match(out, /% keep this comment/);
  assert.match(out, /\\vspace\{1em\} Notes stay here\./);
  assert.match(out, /\\caption\[Short\]\{New\}/);
  assert.match(out, /\{@\{\}l\|cr@\{\}\}/);
  assert.match(out, /3 \\\\\[2pt\]/);
  assert.match(out, /three\s+& x\s+& 5 \\\\\n\s+\\bottomrule/);
  const again = open('latex', out, 'three');
  assert.deepEqual(again.table.rows, t.rows);
});

test('LaTeX: rendering a parsed table and parsing it again gives the same table', () => {
  for (const src of [
    String.raw`\begin{tabular}{|l|c|}\hline a & b \\\hline\hline c & d \\ \hline\end{tabular}`,
    String.raw`\begin{tabular}[t]{*{3}{c}} a & b & c \\ d & e & f \end{tabular}`,
    String.raw`\begin{tabularx}{\textwidth}{>{\raggedright\arraybackslash}X p{3cm} S[table-format=2.1]} a & b & {c} \\ \addlinespace[3pt] d \\ \end{tabularx}`,
  ]) {
    const f = open('latex', src, 'a &');
    const g = open('latex', T.renderGrid(f.table), 'a ');
    assert.deepEqual({ ...g.table }, { ...f.table });
  }
});

test('LaTeX: what the grid cannot hold is refused', () => {
  const wrap = (body: string, spec = 'll') => `\\begin{tabular}{${spec}}\n${body}\n\\end{tabular}`;
  assert.match(reason('latex', wrap('\\multicolumn{2}{c}{ab} \\\\ a & b'), 'a &'), /multicolumn/);
  assert.match(reason('latex', wrap('a & b \\\\ \\cline{1-1} c & d'), 'a &'), /cline/);
  assert.match(reason('latex', wrap('a & b \\\\ \\cmidrule(lr){1-2} c & d'), 'a &'), /cmidrule/);
  assert.match(reason('latex', wrap('a & b \\\\ % note\n c & d'), 'a &'), /comments/);
  assert.match(reason('latex', wrap('a & b & c \\\\'), 'a &'), /more cells/);
  assert.match(reason('latex', wrap('a & {b \\\\'), 'a &'), /braces/);
  assert.match(reason('latex', wrap('a\n\nz & b \\\\'), 'z &'), /blank line/);
  assert.match(reason('latex', wrap('a \\hline & b \\\\'), 'a '), /middle of a row/);
  assert.match(reason('latex', wrap('\\verb|a| & b \\\\'), '& b'), /verb/);
  assert.match(reason('latex', '\\begin{longtable}{l}a \\\\ \\endhead\\end{longtable}', 'a '), /longtable/);
  assert.equal(T.findTable('latex', 'plain text', 3), null);
  assert.equal(T.findTable('latex', '% \\begin{tabular}{l}\n% a\n% \\end{tabular}', 24), null);
  assert.equal(T.findTable('latex', '\\begin{verbatim}\n\\begin{tabular}{l}a\\end{tabular}\n\\end{verbatim}', 36), null);
});

test('LaTeX: a caption and a label are added where there are none', () => {
  const src = '\\begin{table}\n  \\begin{tabular}{ll}\n    a & b \\\\\n  \\end{tabular}\n\\end{table}';
  const f = open('latex', src, 'a &');
  assert.equal(f.floating, true);
  const out = apply(src, T.tableChanges(src, f, T.setAlign(f.table, 1, 'right'), 'Cap', 'tab:x'));
  assert.equal(out, '\\begin{table}\n  \\caption{Cap}\n  \\label{tab:x}\n  \\begin{tabular}{lr}\n    a & b \\\\\n  \\end{tabular}\n\\end{table}');
});

test('LaTeX: styles, header and packages', () => {
  let t = T.newTable('latex', 3, 2);
  assert.equal(T.styleOf(t), 'booktabs');
  assert.deepEqual(T.packagesFor(t), ['booktabs']);
  t = T.setStyle(t, 'grid');
  assert.equal(T.styleOf(t), 'grid');
  t = T.insertRow(T.insertCol(t, 2), 3);
  assert.equal(T.styleOf(t), 'grid');
  t = T.setStyle(t, 'booktabs');
  t = T.insertRow(t, 1);
  assert.deepEqual(t.gaps, [['\\toprule'], ['\\midrule'], [], [], [], ['\\bottomrule']]);
  t = T.setHeader(t, false);
  assert.deepEqual(t.gaps[1], []);
  assert.equal(T.styleOf(T.setStyle(t, 'plain')), 'plain');
  assert.ok(T.survives(T.pasteCells(t, 0, 0, [['x', 'y', 'z', 'w']])));
});

test('moving and removing rows and columns', () => {
  let t = T.pasteCells(T.newTable('latex', 1, 1), 0, 0, [['a', 'b', 'c'], ['1', '2', '3'], ['4', '5', '6']]);
  t = T.setAlign(t, 2, 'right');
  t = T.moveCol(t, 2, -2);
  assert.deepEqual(t.rows, [['c', 'a', 'b'], ['3', '1', '2'], ['6', '4', '5']]);
  assert.deepEqual(t.cols.map((c) => c.spec), ['r', 'l', 'l']);
  t = T.removeCol(T.moveRow(t, 2, -1), 1);
  assert.deepEqual(t.rows, [['c', 'b'], ['6', '5'], ['3', '2']]);
  t = T.removeRow(t, 2);
  assert.equal(t.gaps.length, 3);
  assert.deepEqual(t.gaps[2], ['\\bottomrule']);
  assert.equal(T.moveRow(t, 0, -1), t);
});

const TYPST = `See @tab.
#figure(
  table(
    columns: (1fr, auto, 2cm),
    align: (left, center, right),
    stroke: none,
    table.hline(),
    table.header([Name], [A, B], [$x_1$]),
    table.hline(stroke: 0.5pt),
    [one], [#text(red)[a (b]], [3],
    [two], [], [4],
    table.hline(),
  ),
  caption: [Some _runs_],
) <tab>
`;

test('Typst: parses, leaves alone and edits a figure with a table', () => {
  const f = open('typst', TYPST, '[one]');
  assert.deepEqual(f.table.rows, [['Name', 'A, B', '$x_1$'], ['one', '#text(red)[a (b]', '3'], ['two', '', '4']]);
  assert.equal(f.table.header, true);
  assert.equal(f.caption?.text, 'Some _runs_');
  assert.equal(f.label?.text, 'tab');
  assert.deepEqual(T.tableChanges(TYPST, f, f.table, 'Some _runs_', 'tab'), []);
  const t = T.removeCol(f.table, 1);
  const out = apply(TYPST, T.tableChanges(TYPST, f, t, 'New', 'tab:new'));
  assert.match(out, /columns: \(1fr, 2cm\),/);
  assert.match(out, /align: \(left, right\),/);
  assert.match(out, /table\.hline\(stroke: 0\.5pt\)/);
  assert.match(out, /caption: \[New\],\n\) <tab:new>/);
  assert.deepEqual(open('typst', out, '[one]').table.rows, t.rows);
});

test('Typst: refuses what the grid cannot hold, and reads what it writes', () => {
  assert.match(reason('typst', '#table(columns: 2, table.cell(colspan: 2)[a], [b], [c])', '[b]'), /table\.cell/);
  assert.match(reason('typst', '#table(columns: 2, ..rows, [b])', '[b]'), /code/);
  assert.match(reason('typst', '#table(columns: n, [b])', '[b]'), /computed/);
  assert.match(reason('typst', '#table(columns: 2, [a], // note\n [b])', '[b]'), /comments/);
  assert.match(reason('typst', '#table(columns: 2, [a], table.hline(), [b])', '[b]'), /middle/);
  for (const style of ['booktabs', 'grid', 'plain'] as const) {
    const t = T.setStyle(T.pasteCells(T.newTable('typst', 1, 1), 0, 0, [['a', 'b'], ['c', '[d]']]), style);
    assert.equal(T.styleOf(t), style);
    assert.ok(T.survives(t), style);
    const f = open('typst', T.renderNew(t, { float: true, caption: 'C', label: 'tab:c', placement: 'auto' }), 'c]');
    assert.equal(T.styleOf(f.table), style);
    assert.equal(f.caption?.text, 'C');
  }
});

test('Markdown: pipe tables', () => {
  const src = 'Intro\n\n| a | `x\\|y` |\n|---|:-:|\n| 1 | 2 |\n| 3 |\n\nEnd';
  const f = open('markdown', src, '1 |');
  assert.deepEqual(f.table.rows, [['a', '`x\\|y`'], ['1', '2'], ['3', '']]);
  assert.deepEqual(T.tableChanges(src, f, f.table, '', ''), []);
  const out = apply(src, T.tableChanges(src, f, T.setAlign(f.table, 0, 'right'), '', ''));
  assert.match(out, /^Intro\n\n\| a {3}\| `x\\\|y` \|\n\| --: \| :----: \|\n\| 1/);
  assert.match(out, /\n\nEnd$/);
  assert.match(reason('markdown', '| a |\n|---|\n| 1 | 2 |', '1 |'), /more cells/);
  assert.equal(T.findTable('markdown', '```\n| a |\n|---|\n```', 6), null);
  assert.equal(T.findTable('markdown', 'a | b\nc | d', 2), null);
});

test('spreadsheet and CSV text', () => {
  assert.deepEqual(T.parseDelimited('a\tb\r\n1,5\t"x ""y"""\r\n'), [['a', 'b'], ['1,5', 'x "y"']]);
  assert.deepEqual(T.parseDelimited('a,"b, c"\n"two\nlines",2'), [['a', 'b, c'], ['two lines', '2']]);
  assert.deepEqual(T.parseDelimited('a;1,5\nb;2,5'), [['a', '1,5'], ['b', '2,5']]);
});

test('cells are made safe or rejected', () => {
  assert.equal(T.fixCell('latex', 'R&D \\& 50% {a & b}'), 'R\\&D \\& 50\\% {a & b}');
  assert.equal(T.fixCell('markdown', 'a|b\\|c'), 'a\\|b\\|c');
  assert.equal(T.cellProblem('latex', '\\textbf{x}'), null);
  assert.match(T.cellProblem('latex', '\\textbf{x')!, /unmatched/);
  assert.match(T.cellProblem('latex', 'a \\\\ b')!, /line break/);
  assert.match(T.cellProblem('typst', 'a]')!, /unmatched/);
  assert.match(T.cellProblem('markdown', 'a\\')!, /backslash/);
  assert.equal(T.cellProblem('latex', 'a \\& {b \\\\ c}'), null);
});
