import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorSelection, EditorState } from '@codemirror/state';
import * as C from '../src/writing/commands';
import { placeAt, typstPlace } from '../src/writing/context';
import { escapeText, linkMarkup, type Dialect } from '../src/writing/dialect';
import { figureSource, type FigureSpec } from '../src/writing/figures';
import { packageEdit, packageStatus } from '../src/writing/packages';
import { changedPrefs, DEFAULT_PREFS, fontStack, readPrefs } from '../src/writing/prefs';
import { type Block, isRich, renderBlocks, renderRuns } from '../src/writing/richText';

/** `<` and `>` mark the selection, `|` a bare cursor. */
function target(marked: string): C.Target & { show(): string } {
  const bar = marked.indexOf('|');
  const from = bar >= 0 ? bar : marked.indexOf('<');
  const to = bar >= 0 ? bar : marked.indexOf('>') - 1;
  let state = EditorState.create({ doc: marked.replace(/[|<>]/g, ''), selection: EditorSelection.single(from, to) });
  return {
    get state() {
      return state;
    },
    dispatch(spec) {
      state = state.update(spec).state;
    },
    show() {
      const { from: a, to: b } = state.selection.main;
      const s = state.doc.toString();
      return a === b ? `${s.slice(0, a)}|${s.slice(a)}` : `${s.slice(0, a)}<${s.slice(a, b)}>${s.slice(b)}`;
    },
  };
}

function check(before: string, run: (t: C.Target) => void, after: string) {
  const t = target(before);
  run(t);
  assert.equal(t.show(), after);
}

test('headings change level, keep their options, and turn back into text', () => {
  check('a\n  Intro| % note\nb', (t) => C.setHeading(t, 'latex', 'section'), 'a\n  \\section{Intro|} % note\nb');
  check('\\section*[S]{A {b} c}\\label{x}|', (t) => C.setHeading(t, 'latex', 'subsection'), '\\subsection*[S]{A {b} c|}\\label{x}');
  check('\\section{A}|\\label{x}', (t) => C.setHeading(t, 'latex', ''), 'A|\\label{x}');
  check('## Two|', (t) => C.setHeading(t, 'markdown', '3'), '### Two|');
  check('== Two|', (t) => C.setHeading(t, 'typst', ''), 'Two|');
  assert.equal(C.headingAt(target('= One|').state, 'typst'), '1');
});

test('lists wrap lines, switch kind and grow', () => {
  check('x\n<a\nb>\ny', (t) => C.toggleList(t, 'latex', 'bullet'), 'x\n\\begin{itemize}\n  \\item a\n  \\item b|\n\\end{itemize}\ny');
  check('|', (t) => C.toggleList(t, 'latex', 'number'), '\\begin{enumerate}\n  \\item |\n\\end{enumerate}');
  check('\\begin{itemize}\n  \\item a|\n\\end{itemize}', (t) => C.toggleList(t, 'latex', 'number'), '\\begin{enumerate}\n  \\item a|\n\\end{enumerate}');
  check('\\begin{itemize}\n  \\item a|\n\\end{itemize}', (t) => C.toggleList(t, 'latex', 'bullet'), '\\begin{itemize}\n  \\item a\n  \\item |\n\\end{itemize}');
  check('one|\ntwo', (t) => C.toggleList(t, 'markdown', 'bullet'), '- one|\ntwo');
  const t = target('one|');
  C.toggleList(t, 'typst', 'number');
  C.toggleList(t, 'typst', 'bullet');
  C.toggleList(t, 'typst', 'bullet');
  assert.equal(t.show(), 'one|');
  const n = target('a\nb');
  n.dispatch({ selection: { anchor: 0, head: 3 } });
  C.toggleList(n, 'markdown', 'number');
  assert.equal(n.state.doc.toString(), '1. a\n2. b');
  C.toggleQuote(n, 'markdown');
  assert.equal(n.state.doc.toString(), '> 1. a\n> 2. b');
  C.toggleQuote(n, 'markdown');
  assert.equal(n.state.doc.toString(), '1. a\n2. b');
});

test('inline math toggles', () => {
  check('let <x> be', (t) => C.toggleInlineMath(t, 'latex'), 'let $<x>$ be');
  check('let $<x>$ be', (t) => C.toggleInlineMath(t, 'latex'), 'let <x> be');
  check('let $x|$ be', (t) => C.toggleInlineMath(t, 'latex'), 'let $x|$ be');
});

test('symbols: math wrapping, spacing and slots', () => {
  check('so |', (t) => (C.insertMath(t, 'latex', '\\alpha'), C.insertMath(t, 'latex', '\\beta')), 'so $\\alpha\\beta|$');
  check('$|x$', (t) => C.insertMath(t, 'latex', '\\alpha'), '$\\alpha |x$');
  check('$|+$', (t) => C.insertMath(t, 'latex', '\\alpha'), '$\\alpha|+$');
  check('so |', (t) => (C.insertMath(t, 'typst', 'alpha'), C.insertMath(t, 'typst', 'beta')), 'so $alpha beta|$');
  check('$|$', (t) => C.insertMath(t, 'latex', '\\hat{□}'), '$\\hat{|}$');
  check('$<x>$', (t) => C.insertMath(t, 'latex', '\\hat{□}'), '$\\hat{x}|$');
  check('a |', (t) => C.insertMath(t, 'latex', '\\S', true), 'a \\S|');
});

test('blocks go on their own line, indented like the text', () => {
  check('  text| more', (t) => C.insertBlock(t, `A\n${C.CURSOR}`), '  text more\n  A\n  |');
  check('a\n|\nb', (t) => C.insertBlock(t, 'A'), 'a\nA|\nb');
});

test('where the cursor is in Typst', () => {
  assert.equal(typstPlace('a $x'), 'math');
  assert.equal(typstPlace('a $x$ b'), 'text');
  assert.equal(typstPlace('a `$` b \\$ https://x.org/$1'), 'math');
  assert.equal(typstPlace('```\n$ x'), 'other');
  assert.equal(typstPlace('// $\nx'), 'text');
  assert.equal(placeAt(target('\\label{a|}').state, 7, 'latex'), 'other');
});

test('packages: found, implied, missing, unknown', () => {
  const doc = '\\documentclass[a4paper]{article}\n\\usepackage[utf8]{inputenc}\n% \\usepackage{amssymb}\n\\usepackage{mathtools,graphicx}\n\\usepackage{hyperref}\n\\begin{document}\n';
  assert.equal(packageStatus(doc, 'amsmath'), 'loaded');
  assert.equal(packageStatus(doc, 'graphicx'), 'loaded');
  assert.equal(packageStatus(doc, 'amssymb'), 'missing');
  assert.equal(packageStatus('\\section{Chapter}', 'amssymb'), 'unknown');
  assert.equal(packageStatus('\\documentclass{article}\\input{preamble}\\begin{document}', 'amssymb'), 'unknown');
  assert.equal(packageStatus('\\documentclass{beamer}\\begin{document}', 'amsfonts'), 'loaded');
  const e = packageEdit(doc, 'booktabs')!;
  assert.match(doc.slice(0, e.pos) + e.insert + doc.slice(e.pos), /graphicx\}\n\\usepackage\{booktabs\}\n\\usepackage\{hyperref\}/);
  const f = packageEdit('\\documentclass{article}\n\\begin{document}', 'x')!;
  assert.deepEqual(f, { pos: 24, insert: '\\usepackage{x}\n' });
  assert.equal(packageEdit('no document', 'x'), null);
});

test('plain text and links are escaped', () => {
  assert.equal(escapeText('latex', 'R&D 5% #1 a_b {x} C:\\d ~ ^'), 'R\\&D 5\\% \\#1 a\\_b \\{x\\} C:\\textbackslash{}d \\textasciitilde{} \\textasciicircum{}');
  assert.equal(escapeText('markdown', 'snake_case *x* _y_'), 'snake_case \\*x\\* \\_y\\_');
  assert.equal(escapeText('typst', '#a $b *c*'), '\\#a \\$b \\*c\\*');
  assert.equal(linkMarkup('latex', 'https://x.org/a%20b#c_d', 'T'), '\\href{https://x.org/a\\%20b\\#c_d}{T}');
  assert.equal(linkMarkup('markdown', 'https://x.org/a_(b)', 'T'), '[T](<https://x.org/a_(b)>)');
  assert.equal(linkMarkup('typst', 'https://x.org', 'T'), '#link("https://x.org")[T]');
});

test('formatted text in all three languages', () => {
  const runs = [{ text: 'a ' }, { text: 'bold ', bold: true }, { text: 'both', bold: true, italic: true }, { text: ' 5% ' }, { text: 'l', href: 'https://x.org' }, { text: 'E=mc^2', math: true }];
  assert.equal(renderRuns('latex', runs), 'a \\textbf{bold \\emph{both}} 5\\% \\href{https://x.org}{l}$E=mc^2$');
  assert.equal(renderRuns('markdown', runs), 'a **bold *both*** 5% [l](https://x.org)$E=mc^2$');
  assert.equal(renderRuns('typst', runs), 'a #strong[bold #emph[both]] 5% #link("https://x.org")[l]`E=mc^2`');
  assert.equal(renderRuns('markdown', [{ text: 'x ', bold: true }, { text: 'y' }]), '**x** y');
  const list: Block = { type: 'list', ordered: false, items: [{ runs: [{ text: 'a' }], children: [{ type: 'list', ordered: true, items: [{ runs: [{ text: 'b' }], children: [] }] }] }] };
  assert.equal(renderBlocks('markdown', [list]), '- a\n  1. b');
  assert.equal(renderBlocks('typst', [list]), '- a\n  + b');
  assert.equal(renderBlocks('latex', [list]), '\\begin{itemize}\n  \\item a\n    \\begin{enumerate}\n      \\item b\n    \\end{enumerate}\n\\end{itemize}');
  const heads: Block[] = [{ type: 'heading', level: 2, runs: [{ text: 'A', bold: true }] }, { type: 'heading', level: 3, runs: [{ text: 'B' }] }, { type: 'para', runs: [{ text: '- not a list' }] }];
  assert.equal(renderBlocks('latex', heads), '\\section{A}\n\n\\subsection{B}\n\n- not a list');
  assert.equal(renderBlocks('markdown', heads), '## A\n\n### B\n\n\\- not a list');
  const table: Block = { type: 'table', header: true, rows: [[[{ text: 'h' }], [{ text: 'i' }]], [[{ text: '1|2' }], [{ text: '3' }]]] };
  assert.match(renderBlocks('markdown', [table]), /^\| h {3}/);
  assert.match(renderBlocks('markdown', [table]), /1\\\|2/);
  assert.match(renderBlocks('latex', [table]), /\\toprule\n\s+h\s+& i \\\\\n\s+\\midrule/);
  assert.equal(isRich([{ type: 'para', runs: [{ text: 'plain' }] }]), false);
});

const spec = (over: Partial<FigureSpec>): FigureSpec => ({
  items: [{ path: 'figs/a.png', caption: '' }], width: 80, caption: 'Cap', label: 'fig:a', placement: 'htbp', wide: false, sideBySide: true, perRow: 2, ...over,
});

test('figures', () => {
  const src = (d: Dialect, over: Partial<FigureSpec>) => figureSource(d, 'tex/ch.tex', 'tex/main.tex', spec(over));
  assert.equal(src('latex', {}), '\\begin{figure}[htbp]\n  \\centering\n  \\includegraphics[width=0.8\\linewidth]{../figs/a.png}\n  \\caption{Cap}\n  \\label{fig:a}\n\\end{figure}');
  const items = ['a', 'b', 'c'].map((n) => ({ path: `figs/${n}.png`, caption: n.toUpperCase() }));
  const two = src('latex', { items, wide: true, width: 100 });
  assert.equal(two.match(/\\begin\{subfigure\}\[t\]\{0\.48\\linewidth\}/g)?.length, 3);
  assert.match(two, /\\begin\{figure\*\}/);
  assert.match(two, /\\label\{fig:a-c\}/);
  assert.equal(two.match(/\\hfill/g)?.length, 1);
  assert.equal(src('latex', { items, sideBySide: false }).match(/\\begin\{figure\}/g)?.length, 3);
  assert.match(src('typst', { items, placement: 'auto' }), /columns: 2,[\s\S]*\[#image\("\/figs\/a\.png", width: 100%\) A\],[\s\S]*placement: auto,\n {2}caption: \[Cap\],\n\) <fig:a>/);
  assert.equal(src('markdown', {}), '![Cap](../figs/a.png)');
});

test('stored preferences are checked', () => {
  assert.deepEqual(readPrefs(null), DEFAULT_PREFS);
  const p = readPrefs({ keymap: 'vim', fontSize: 400, wrap: 'no', fontFamily: '"; } body {', nope: 1, lineHeight: 1.8 });
  assert.deepEqual(changedPrefs(p), { keymap: 'vim', lineHeight: 1.8 });
  assert.equal(readPrefs({ keymap: 'ed' }).keymap, 'default');
  assert.equal(changedPrefs(DEFAULT_PREFS), null);
  assert.equal(fontStack('Iosevka'), '"Iosevka", ui-monospace, monospace');
});
