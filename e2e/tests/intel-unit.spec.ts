import { expect, test } from '@playwright/test';
import { duplicates, formatEntry, missingFields, parseBib, people, plain, suggestKey, tidyEdits } from '../../frontend/src/intel/bib';
import { appendEdit, citationInsert, mergeEdits } from '../../frontend/src/intel/bibEdits';
import { checkProject } from '../../frontend/src/intel/lint';
import { mask } from '../../frontend/src/intel/mask';
import { mathMacros, mathSource } from '../../frontend/src/intel/mathSource';
import { definitionOf, locations, planRename, targetAt } from '../../frontend/src/intel/nav';
import { ProjectIndex } from '../../frontend/src/intel/project';
import { scanLatex } from '../../frontend/src/intel/scan';

/** Pure logic of the project index; no browser or server involved. */

function project(files: Record<string, string>, main = 'main.tex', others: string[] = []): ProjectIndex {
  const index = new ProjectIndex();
  index.setEntries([...Object.keys(files), ...others].map((path) => ({ path, kind: 'file' as const })), main);
  for (const [path, text] of Object.entries(files)) index.setText(path, text);
  return index;
}

const ALL = { style: true, unused: true };
const codes = (index: ProjectIndex, opts = ALL) => checkProject(index, opts).map((p) => `${p.path}:${p.line} ${p.code}`);
const doc = (body: string, preamble = '') => `\\documentclass{article}\n${preamble}\\begin{document}\n${body}\n\\end{document}\n`;

function edited(text: string, edits: { from: number; to: number; insert: string }[]): string {
  return [...edits].sort((a, b) => b.from - a.from).reduce((t, e) => t.slice(0, e.from) + e.insert + t.slice(e.to), text);
}

test('masking hides comments, verbatim text and URLs but keeps offsets', () => {
  const src = [
    'a % \\label{no}', '100\\% \\label{yes}', '\\\\% \\label{no}', '\\verb|%\\label{no}| b', '\\begin{verbatim}', '\\label{no}', '\\end{verbatim}',
    '\\url{http://x.y/%20#a} \\label{also}', '\\iffalse \\label{no} \\ifx a\\fi \\else \\label{else}\\fi', '\\begin{lstlisting}[label=code]', '\\ref{no}', '\\end{lstlisting}',
    '\\end{document}', '\\label{no}',
  ].join('\n');
  const { text } = mask(src);
  expect(text.length).toBe(src.length);
  expect(text.split('\n').length).toBe(src.split('\n').length);
  expect(scanLatex('a.tex', src).labels.map((l) => l.name)).toEqual(['yes', 'also', 'else', 'code']);
});

test('labels know what they label', () => {
  const s = scanLatex('a.tex', doc(String.raw`
\section[short]{The \emph{big} $x^2$ picture}\label{sec:a}
\begin{equation} \label{eq:a} E = mc^2 \end{equation}
\begin{align} a &= b \label{eq:b} \\ c &= d \label{eq:c} \end{align}
\begin{figure}\centering\includegraphics{plot}\caption{A \textbf{caption}.}\label{fig:a}\end{figure}
\begin{theorem}[Euler]\label{thm:a} Text. \end{theorem}`));
  expect(s.labels.map((l) => [l.name, l.kind, l.context])).toEqual([
    ['sec:a', 'section', 'The big $x^2$ picture'],
    ['eq:a', 'equation', 'E = mc^2'],
    ['eq:b', 'equation', 'a = b'],
    ['eq:c', 'equation', 'c = d'],
    ['fig:a', 'figure', 'A caption.'],
    ['thm:a', 'theorem', 'Euler'],
  ]);
});

test('definitions with their arguments', () => {
  const s = scanLatex('a.sty', String.raw`
\newcommand{\vect}[1]{\mathbf{#1}} \newcommand*\R{\mathbb{R}} \renewcommand{\opt}[2][x]{#1#2}
\DeclareMathOperator*{\argmax}{arg\,max} \def\pair#1#2{(#1,#2)} \NewDocumentCommand{\nd}{s o m}{#3}
\DeclarePairedDelimiter{\abs}{\lvert}{\rvert} \newenvironment{note}[1]{\begin{quote}}{\end{quote}} \newtheorem{thm}{Theorem}[section]`);
  expect(s.commands.map((c) => [c.name, c.args.join(''), c.math])).toEqual([
    ['vect', 'm', true], ['R', '', true], ['opt', 'om', false], ['argmax', '', true], ['pair', 'mm', true], ['nd', 'som', false], ['abs', 'm', true],
  ]);
  expect(s.envs.map((e) => [e.name, e.args.length, e.title])).toEqual([['note', 1, null], ['thm', 0, 'Theorem']]);
  expect(s.problems).toEqual([]);
});

test('an ordinary paper has no problems', () => {
  const index = project({
    'main.tex': doc(
      String.raw`\input{glyphtounicode}
\input{sections/intro}
We use \texttt{f(...)} and ${'``'}quotes'' with $x_1, \dots, x_n$ and \"uber.  % ... "comment"
\begin{figure}\includegraphics{plot}\includegraphics{example-image-a}\caption{C}\label{fig:p}\end{figure}
See Figure~\ref{fig:p}, \cref{sec:intro,fig:p}, page~\pageref{LastPage}, \myref{intro}.
\ifx\a\b \label{twice}\else \label{twice}\fi \ref{twice}
\be a = b \ee
\begin{tikzpicture}\foreach \x in {1,...,3} \node ("a") {};\end{tikzpicture}
Known results~\citep[see][]{knuth84,lamport94}. \nocite{knuth84}
\begin{tabular}{>{$}l<{$}} x \end{tabular} \url{http://a.b/%7Ec$}
\bibliography{IEEEabrv,refs}`,
      '\\usepackage{cleveref}\n\\graphicspath{{figures/}}\n\\newcommand{\\be}{\\begin{equation}}\n\\newcommand{\\ee}{\\end{equation}}\n\\newcommand{\\myref}[1]{\\S\\ref{sec:#1}}\n',
    ),
    'sections/intro.tex': '\\section{Intro}\\label{sec:intro}\nText.\n',
    'refs.bib': '@book{knuth84, title={T}}\n@book{lamport94, title={L}}\n',
  }, 'main.tex', ['figures/plot.pdf']);
  expect(codes(index)).toEqual([]);
});

test('finds undefined, duplicate and unused names and missing files', () => {
  const index = project({
    'main.tex': doc('\\ref{sec:nope} \\ref{elsewhere} \\cite{Known,ghost}\n\\label{a}\\ref{a}\n\\input{part}\n\\includegraphics{gone.png}\n\\label{lonely}\n\\bibliography{refs}'),
    'part.tex': '\\label{a}',
    'old.tex': '\\label{elsewhere} \\ref{whatever}',
    'refs.bib': '@book{known, title={T}}\n@book{known, title={U}}\n@book{extra title={V}}',
  });
  expect(codes(index)).toEqual([
    'main.tex:3 undefined-label', 'main.tex:3 undefined-label', 'main.tex:3 undefined-citation', 'main.tex:3 undefined-citation',
    'main.tex:6 missing-file', 'main.tex:7 unused-label', 'part.tex:1 duplicate-label',
    'refs.bib:1 unused-entry', 'refs.bib:2 duplicate-key', 'refs.bib:3 bibtex',
  ]);
  const messages = checkProject(index, ALL).map((p) => p.message).join('\n');
  expect(messages).toContain('in old.tex, which this document does not include');
  expect(messages).toContain('did you mean “known”');
});

test('stays quiet when it cannot know', () => {
  expect(codes(project({ 'main.tex': doc('\\input{missing} \\ref{x} \\cite{y}\\bibliography{refs}'), 'refs.bib': '@book{a, title={T}}' }), { style: true, unused: false })).toEqual(['main.tex:3 missing-file']);
  expect(codes(project({ 'main.tex': doc('\\input{\\dir/part} \\ref{x}') }))).toEqual([]);
  expect(codes(project({ 'main.tex': doc('\\ref{x}', '\\externaldocument{other}\n') }))).toEqual([]);
  expect(codes(project({ 'main.tex': doc('\\ref{th:x}', '\\newtcbtheorem{thm}{Theorem}{colback=red}{th}\n') }))).toEqual([]);
  // Two versions of a paper in one project share labels without clashing.
  expect(codes(project({ 'main.tex': doc('\\label{a}\\ref{a}'), 'v1.tex': doc('\\label{a}\\ref{a}') }))).toEqual([]);
});

test('unbalanced environments and braces', () => {
  const of = (body: string) => scanLatex('a.tex', doc(body)).problems.map((p) => p.message);
  expect(of('\\begin{center} x')).toEqual(['\\begin{center} is not closed before \\end{document}']);
  expect(of('x \\end{center}')).toEqual(['\\end{center} without a matching \\begin{center}']);
  expect(of('\\textbf{x \\{ \\}')).toEqual(['This “{” is never closed']);
  expect(of('x }')).toEqual(['This “}” has no matching “{”']);
  expect(of('cost $5\n\nand')).toEqual(['This “$” is not closed before the paragraph ends']);
  expect(of('$\\text{if $x$ holds}$ \\$5 $$a$$ \\verb|{| % {')).toEqual([]);
});

test('style fixes', () => {
  const src = doc('He said "hello there" and left ... in Figure \\ref{a}, as in work \\cite{b}. We saw the the end \\footnote{x}. Then $1, ..., n$.\\label{a}');
  const index = project({ 'main.tex': src });
  const style = checkProject(index, { style: true, unused: false });
  const fixed = edited(src, style.flatMap((p) => p.fix?.edits ?? []));
  expect(fixed).toContain("He said ``hello there'' and left \\dots{} in Figure~\\ref{a}, as in work~\\cite{b}. We saw the end\\footnote{x}. Then $1, \\dots, n$.");
  expect(codes(project({ 'main.tex': fixed }))).toEqual([]);
});

test('go to definition and references across files, wrappers included', () => {
  const index = project({
    'main.tex': doc('\\input{part} \\figref{one} \\ref{fig:one} \\R', '\\newcommand{\\figref}[1]{Fig.~\\ref{fig:#1}}\n\\newcommand{\\R}{\\mathbb{R}}\n'),
    'part.tex': '\\begin{figure}\\label{fig:one}\\end{figure} $\\R$ \\Rx % \\ref{fig:one}',
  });
  const main = index.get('main.tex')!.text;
  const t = targetAt(index, 'main.tex', main.indexOf('{one}') + 2)!;
  expect([t.kind, t.name]).toEqual(['label', 'fig:one']);
  expect(definitionOf(index, t)).toMatchObject({ path: 'part.tex', from: 21 });
  expect(locations(index, t).length).toBe(3);

  const cmd = targetAt(index, 'part.tex', index.get('part.tex')!.text.indexOf('\\R$') + 1)!;
  expect([cmd.kind, cmd.name, locations(index, cmd).length]).toEqual(['command', 'R', 3]);
});

test('rename covers every file, and refuses names that would break', () => {
  const files: Record<string, string> = {
    'main.tex': doc('\\input{part} \\figref{one} \\cref{fig:one,sec:b}\\label{sec:b}', '\\newcommand{\\figref}[1]{Fig.~\\ref{fig:#1}}\n'),
    'part.tex': '\\label{fig:one} % \\ref{fig:one}\n\\ref{fig:one}',
  };
  const index = project(files);
  const t = targetAt(index, 'part.tex', 9)!;
  const plan = planRename(index, t, 'fig:first');
  expect([plan.error, plan.count]).toEqual([null, 4]);
  const after = Object.fromEntries(plan.files.map((f) => [f.path, edited(files[f.path]!, f.edits)]));
  expect(after['main.tex']).toContain('\\figref{first} \\cref{fig:first,sec:b}');
  expect(after['part.tex']).toBe('\\label{fig:first} % \\ref{fig:one}\n\\ref{fig:first}');
  expect(planRename(index, t, 'sec:b').error).toContain('already exists');
  expect(planRename(index, t, 'plot').error).toContain('\\figref builds this name');
  expect(planRename(index, t, 'a}b').error).toBeTruthy();
});

test('citation keys rename in the bibliography and its cross-references', () => {
  const bib = '@inbook{a, title={A}, crossref = {b}}\n@book{b, title={B}}\n';
  const index = project({ 'main.tex': doc('\\cite{a, b}\\bibliography{r}'), 'r.bib': bib });
  const plan = planRename(index, targetAt(index, 'r.bib', bib.indexOf('{b,') + 1)!, 'c');
  expect(edited(bib, plan.files.find((f) => f.path === 'r.bib')!.edits)).toBe('@inbook{a, title={A}, crossref = {c}}\n@book{c, title={B}}\n');
  expect(plan.count).toBe(3);
});

test('a bibliography nobody loads yet still answers', () => {
  const index = project({ 'main.tex': doc('\\cite{k}'), 'r.bib': '@book{k, title={T}}' });
  expect(definitionOf(index, targetAt(index, 'main.tex', index.get('main.tex')!.text.indexOf('{k}') + 1)!)).toMatchObject({ path: 'r.bib', from: 6 });
});

test('document outline follows includes', () => {
  const index = project({
    'main.tex': doc('\\section{One}\\input{a}\\section{Three}\\input{main}'),
    'a.tex': '\\subsection{Two}\\input{a}',
  });
  expect(index.outline('main.tex').map((o) => [o.title, o.path, o.line])).toEqual([['One', 'main.tex', 3], ['Two', 'a.tex', 1], ['Three', 'main.tex', 3]]);
});

test('Typst labels, references and includes', () => {
  const index = project({
    'main.typ': '#include "ch.typ"\n= Intro <intro>\nSee @fig:a and @smith. // @no\n#let hi(name) = [Hi]\n#bibliography("r.bib")\nme@example.org',
    'ch.typ': '#figure(image("p.png"), caption: [A plot]) <fig:a>\n#ref(<intro>)',
    'r.bib': '@book{smith, title={S}}',
  }, 'main.typ');
  expect(index.labels('main.typ').map((l) => [l.name, l.kind, l.context])).toEqual([['intro', 'section', 'Intro'], ['fig:a', 'figure', 'A plot']]);
  expect(index.refs('main.typ').map((r) => r.name)).toEqual(['fig:a', 'smith', 'intro']);
  expect(index.docOf('ch.typ')?.root).toBe('main.typ');
  expect(targetAt(index, 'main.typ', index.get('main.typ')!.text.indexOf('smith'))?.kind).toBe('cite');
});

test('BibTeX values, names and required fields', () => {
  const bib = parseBib('junk @string{j = "Journal"} @Article{k, Author = {M{\\"u}ller, Kurt and Ludwig van Beethoven}, title = "The {B}ig \\& Co", journal = j # " X", year = 2020}');
  const e = bib.entries[0]!;
  expect(bib.errors).toEqual([]);
  expect(e.fields.map((f) => f.value)).toEqual(['Müller, Kurt and Ludwig van Beethoven', 'The Big & Co', 'Journal X', '2020']);
  expect(people(e.fields[0]!.value)).toEqual([{ last: 'Müller', first: 'Kurt' }, { last: 'van Beethoven', first: 'Ludwig' }]);
  expect(missingFields(e)).toEqual([]);
  expect(missingFields(parseBib('@article{k, title={T}, date={2020}}').entries[0]!)).toEqual(['author', 'journal']);
  expect(plain("Caf\\'e na\\\"\\i{}ve \\c{c}a \\v{S}koda \\ss{}")).toBe('Café naïve ça Škoda ß');
  expect(suggestKey('van der Berg, Jan', '2021', 'On the {Theory} of X', (k) => k === 'vanderberg2021theory')).toBe('vanderberg2021theorya');
  expect(parseBib('@a{x, title={never closed\n@book{y, title={Y}}').entries.map((x) => x.key)).toContain('y');
  const start = Date.now();
  parseBib('@a{k, t = {'.repeat(50_000));
  scanLatex('a.tex', '\\section{'.repeat(50_000));
  expect(Date.now() - start).toBeLessThan(3000);
});

test('formatting keeps values, comments and expressions', () => {
  const src = '% top\n@Article{k,Title={A  {B}},\n Year=2020, journal = j # " X"}\n@book{m, title="Q"}\n';
  const out = edited(src, tidyEdits(src, parseBib(src)));
  expect(out).toBe('% top\n@article{k,\n  title   = {A  {B}},\n  year    = 2020,\n  journal = j # " X",\n}\n\n@book{m,\n  title = {Q},\n}\n');
  expect(edited(out, tidyEdits(out, parseBib(out)))).toBe(out);
  expect(formatEntry('Misc', 'k', [])).toBe('@misc{k,\n}');
  expect(edited('@misc{a,}\n\n\n', [appendEdit('@misc{a,}\n\n\n', ['@misc{b,}'])])).toBe('@misc{a,}\n\n@misc{b,}\n');
});

test('merging duplicates rewrites citations', () => {
  const files = {
    'main.tex': doc('\\cite{old} \\cite{new, old} \\cite{old,x}\\bibliography{r}'),
    'r.bib': '@article{new, title={A Study of Many Things}, author={Smith, J}}\n\n@article{old, title={A study of {Many} things}, author={John Smith}}\n\n@misc{x, title={X}}\n',
  };
  const index = project(files);
  const groups = duplicates(index.allEntries());
  expect(groups.map((g) => g.map((x) => x.entry.key))).toEqual([['new', 'old']]);
  const plan = mergeEdits(index, groups[0]![0]!, [groups[0]![1]!]);
  const after = Object.fromEntries(plan.map((f) => [f.path, edited(files[f.path as keyof typeof files], f.edits)]));
  expect(after['main.tex']).toContain('\\cite{new} \\cite{new} \\cite{new,x}');
  expect(parseBib(after['r.bib']!).entries.map((e) => e.key)).toEqual(['new', 'x']);
});

test('inserting a citation joins the one at the cursor', () => {
  const index = project({ 'main.tex': doc('\\citep{a} \\citep{a}') });
  const at = (text: string) => citationInsert(index, 'main.tex', text.replace('|', ''), text.indexOf('|'), 'k');
  expect(at('as shown|')).toBe('~\\citep{k}');
  expect(at('\\cite{|}')).toBe('k');
  expect(at('\\cite{a|}')).toBe(', k');
  expect(at('\\cite{|a}')).toBe('k, ');
  expect(citationInsert(index, 'a.typ', 'as shown ', 9, 'k')).toBe('@k');
});

test('equations become KaTeX input with the macros of the project', () => {
  const src = doc('\\begin{align} \\R &= 1 \\label{e} \\\\ x &= \\eqref{a_b} \\nonumber \\end{align} $\\vec x$', '\\newcommand{\\R}{\\mathbb{R}}\n\\newcommand{\\loop}{\\loop\\loop}\n\\let\\oldvec\\vec\n\\renewcommand{\\vec}[1]{\\oldvec{#1}}\n');
  const index = project({ 'main.tex': src });
  const scan = index.get('main.tex')!;
  expect(mathSource(scan, scan.maths[0]!)!.tex).toBe('\\begin{aligned}\\R &= 1  \\\\ x &= \\text{(a\\_b)}\\end{aligned}');
  const macros = mathMacros(index, 'main.tex');
  expect(macros['\\R']).toBe('\\mathbb{R}');
  expect(Object.keys(macros)).not.toContain('\\loop');
  expect(Object.keys(macros)).not.toContain('\\vec');
});
