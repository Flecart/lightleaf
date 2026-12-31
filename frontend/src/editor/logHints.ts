/**
 * Plain-language explanations for compiler messages, and the package that provides a command
 * or environment the document uses without loading it. Patterns cover TeX logs as well as
 * folio's and Typst's own wording. The first match wins, so specific entries come first.
 */
import { Issue } from '../api';

export interface Hint {
  /** Groups repeats of the same problem. */
  id: string;
  title: string;
  why: string;
  fix: string;
  /** A package that would make the problem go away. */
  pkg?: string;
}

interface Rule {
  id: string;
  re: RegExp;
  title: string;
  why: string;
  fix: string;
}

const PACKAGES: Record<string, string> = {};
const provide = (pkg: string, names: string) => {
  for (const n of names.split(' ')) PACKAGES[n] ??= pkg;
};
provide('booktabs', 'toprule midrule bottomrule cmidrule addlinespace specialrule');
provide('graphicx', 'includegraphics graphicspath resizebox scalebox rotatebox reflectbox');
provide('hyperref', 'href autoref nameref hypersetup hyperref phantomsection texorpdfstring nolinkurl');
provide('url', 'url urlstyle');
provide('cleveref', 'cref Cref crefrange crefname Crefname cpageref');
provide(
  'amsmath',
  'text dfrac tfrac binom eqref align align* gather gather* multline multline* cases matrix pmatrix bmatrix vmatrix Bmatrix split aligned gathered alignat alignat* flalign flalign* equation* smallmatrix DeclareMathOperator operatorname boldsymbol intertext substack overset underset iint iiint xrightarrow xleftarrow numberwithin tag subequations dots dotsc dotsb pmod implies impliedby lVert rVert lvert rvert',
);
provide('amssymb', 'mathbb mathfrak lesssim gtrsim leqslant geqslant nexists varnothing square blacksquare checkmark therefore because subsetneq supsetneq nmid ltimes rtimes rightsquigarrow twoheadrightarrow hookrightarrow triangleq bigstar complement');
provide('amsthm', 'proof theoremstyle newtheoremstyle qedhere qedsymbol');
provide('mathtools', 'coloneqq eqqcolon DeclarePairedDelimiter mathclap prescript dcases dcases* shortintertext');
provide('xcolor', 'textcolor color definecolor colorbox fcolorbox colorlet pagecolor');
provide('listings', 'lstlisting lstinline lstset lstinputlisting lstdefinestyle');
provide('minted', 'minted mintinline inputminted');
provide('tikz', 'tikzpicture tikz usetikzlibrary tikzset tikzstyle');
provide('pgfplots', 'pgfplotsset addplot axis');
provide('algorithm', 'algorithm');
provide('algpseudocode', 'algorithmic State For EndFor If EndIf While EndWhile Require Ensure Procedure EndProcedure Function EndFunction Return Comment');
provide('natbib', 'citep citet citeauthor citeyear citealp citealt citeyearpar Citet Citep setcitestyle bibsep');
provide('biblatex', 'printbibliography addbibresource parencite textcite autocite footcite');
provide('multirow', 'multirow');
provide('tabularx', 'tabularx');
provide('longtable', 'longtable endhead endfirsthead endfoot endlastfoot');
provide('array', 'arraybackslash newcolumntype');
provide('subcaption', 'subfigure subtable subcaption subcaptionbox subref');
provide('caption', 'captionsetup captionof caption*');
provide('enumitem', 'setlist setenumerate setitemize newlist');
provide('geometry', 'geometry newgeometry restoregeometry');
provide('siunitx', 'SI si qty unit num ang sisetup SIrange qtyrange');
provide('microtype', 'microtypesetup');
provide('setspace', 'doublespacing onehalfspacing singlespacing setstretch spacing');
provide('todonotes', 'todo missingfigure listoftodos');
provide('wrapfig', 'wrapfigure wraptable');
provide('float', 'newfloat floatstyle restylefloat');
provide('placeins', 'FloatBarrier');
provide('pdfpages', 'includepdf');
provide('fancyhdr', 'fancyhead fancyfoot fancyhf lhead chead rhead lfoot cfoot rfoot fancypagestyle');
provide('titlesec', 'titleformat titlespacing');
provide('bm', 'bm');
provide('physics', 'dv pdv qty bra ket braket ketbra abs norm expval');
provide('cancel', 'cancel bcancel xcancel cancelto');
provide('csquotes', 'enquote blockquote textquote');
provide('lipsum', 'lipsum');
provide('verbatim', 'comment verbatiminput');
provide('adjustbox', 'adjustbox adjincludegraphics');
provide('rotating', 'sidewaystable sidewaysfigure');
provide('pdflscape', 'landscape');
provide('multicol', 'multicols multicols*');
provide('soul', 'hl ul st');
provide('ulem', 'sout uline uwave');
provide('makecell', 'makecell thead');
provide('threeparttable', 'threeparttable tablenotes tnote');
provide('footmisc', 'footref');
provide('xspace', 'xspace');
provide('stmaryrd', 'llbracket rrbracket');
provide('bbm', 'mathbbm');
provide('dsfont', 'mathds');
provide('mathrsfs', 'mathscr');
provide('nicefrac', 'nicefrac');
provide('xfrac', 'sfrac');
provide('glossaries', 'gls Gls glspl newacronym newglossaryentry printglossary makeglossaries');
provide('authblk', 'affil Affil');
provide('appendix', 'appendices');
provide('pifont', 'ding');
provide('tcolorbox', 'tcolorbox newtcolorbox tcbset');
provide('mdframed', 'mdframed');
provide('forest', 'forest');
provide('chngcntr', 'counterwithin counterwithout');

export const packageFor = (name: string): string | undefined => (Object.hasOwn(PACKAGES, name) ? PACKAGES[name] : undefined);

const RULES: Rule[] = [
  {
    id: 'missing-package', re: /File [`'][^']+\.(sty|cls)' not found|unknown package/i,
    title: 'A package or class is not installed',
    why: 'The document loads a package that this server does not have, or its name is misspelled.',
    fix: 'Check the spelling. If the name is right, upload the .sty or .cls file to the project, or ask the administrator to install it.',
  },
  {
    id: 'missing-image', re: /File [`'][^']+' not found.*(graphic|image)|Unable to load picture|image file .* not found|File [`'][^']+\.(png|jpe?g|pdf|eps)' not found/i,
    title: 'An image cannot be found',
    why: 'The path in \\includegraphics does not match any file. Paths start at the main document’s folder, and upper and lower case matter.',
    fix: 'Compare the path with the file tree. Dragging the image from the tree into the editor inserts the right path.',
  },
  {
    id: 'missing-file', re: /File [`'][^']+' not found|No file .+\.tex|cannot read|file not found/i,
    title: 'A file cannot be found',
    why: 'The document reads a file that is not in the project under that name.',
    fix: 'Check the spelling, the folder and the case of the name in \\input, \\include or \\bibliography.',
  },
  {
    id: 'latex-error-extension', re: /Unknown graphics extension|Cannot determine size of graphic/i,
    title: 'The image format is not supported',
    why: 'pdflatex reads PDF, PNG and JPEG images only.',
    fix: 'Convert the image to PDF (for drawings) or PNG (for screenshots and photos).',
  },
  {
    id: 'undefined-command', re: /Undefined control sequence|unknown command/i,
    title: 'Unknown command',
    why: 'TeX has no command by this name. It is misspelled, or the package that defines it is not loaded.',
    fix: 'Check the spelling and the case, or load the package with \\usepackage in the preamble.',
  },
  {
    id: 'undefined-env', re: /Environment .* undefined|unknown environment/i,
    title: 'Unknown environment',
    why: 'No loaded package defines the environment named in \\begin{…}.',
    fix: 'Check the spelling, or load the package that provides it.',
  },
  {
    id: 'missing-dollar', re: /Missing \$ inserted|outside math|only valid in math/i,
    title: 'Math outside of math mode',
    why: 'A character or command that only works in formulas (such as _, ^ or \\alpha) appears in ordinary text, or a $ is missing.',
    fix: 'Put the formula between $…$. For a plain underscore in text, write \\_.',
  },
  {
    id: 'display-math', re: /Display math should end with \$\$|Bad math environment delimiter/i,
    title: 'Mismatched math delimiters',
    why: 'A formula was opened with one kind of delimiter and closed with another, or opened twice.',
    fix: 'Use \\[ … \\] for displayed and $…$ for inline formulas, and remove $ signs inside equation or align.',
  },
  {
    id: 'missing-begin-document', re: /Missing \\begin\{document\}/i,
    title: 'Text before \\begin{document}',
    why: 'Something in the preamble produces text. Often it is a stray character, or a file with a syntax error that is being loaded.',
    fix: 'Move the text below \\begin{document}, or remove the stray characters at the line shown.',
  },
  {
    id: 'env-mismatch', re: /\\begin\{[^}]*\}.*ended by \\end|does not match `?\\begin|closes `?\\begin|is never closed/i,
    title: '\\begin and \\end do not match',
    why: 'An environment is closed by the \\end of another one, or not closed at all.',
    fix: 'Make sure every \\begin{x} has its own \\end{x}, and that nested environments close in reverse order.',
  },
  {
    id: 'runaway', re: /Runaway argument|Paragraph ended before .* was complete|File ended while scanning/i,
    title: 'A closing brace is missing',
    why: 'TeX read past the end of a command’s argument without finding its closing }.',
    fix: 'Look for an unclosed { at or before the line shown. The editor highlights matching brackets.',
  },
  {
    id: 'extra-brace', re: /Extra \}, or forgotten|Too many \}'s|Missing \} inserted|Missing \{ inserted|unmatched `?[{}]/i,
    title: 'Braces do not balance',
    why: 'There is one { or } too many.',
    fix: 'Count the braces around the line shown. In formulas, also check that $ and } close in the right order.',
  },
  {
    id: 'alignment-tab', re: /Extra alignment tab|Misplaced alignment tab|too many columns/i,
    title: 'Unexpected & in a table or formula',
    why: 'A row has more & separators than there are columns, a row is missing its \\\\, or & is used in ordinary text.',
    fix: 'Add a column to the table’s format or end the previous row with \\\\. For a plain ampersand, write \\&.',
  },
  {
    id: 'misplaced-rule', re: /Misplaced \\(noalign|omit|cr)/i,
    title: 'A table line is in the wrong place',
    why: '\\hline, \\toprule or \\multicolumn must be the first thing in a row.',
    fix: 'End the previous row with \\\\ before the line.',
  },
  {
    id: 'double-script', re: /Double (sub|super)script/i,
    title: 'Two subscripts or superscripts in a row',
    why: 'TeX cannot tell what x^2^3 or x_a_b means.',
    fix: 'Group with braces: x^{2^3} or {x_a}_b.',
  },
  {
    id: 'lonely-item', re: /Lonely \\item|Something's wrong--perhaps a missing \\item/i,
    title: 'List items and lists do not fit together',
    why: 'There is an \\item outside of a list, or text in a list before its first \\item. An empty list causes this too.',
    fix: 'Put items between \\begin{itemize} and \\end{itemize}, and start the list with \\item.',
  },
  {
    id: 'no-line', re: /There's no line here to end/i,
    title: '\\\\ with nothing before it',
    why: 'A line break was requested where no line has started, usually after a blank line or a heading.',
    fix: 'Remove the \\\\. For extra space use \\vspace{…} or \\bigskip.',
  },
  {
    id: 'illegal-unit', re: /Illegal unit of measure|Missing number, treated as zero/i,
    title: 'A length or number is malformed',
    why: 'TeX expected a number or a length with a unit, such as 2cm or 0.5\\textwidth.',
    fix: 'Add the unit (pt, mm, cm, em) or check that the argument is really a number.',
  },
  {
    id: 'missing-delimiter', re: /Missing delimiter|Missing \\right|Extra \\right|Missing \\left/i,
    title: '\\left and \\right do not pair up',
    why: 'Every \\left needs a \\right in the same formula and on the same line, each followed by a bracket.',
    fix: 'Add the missing one, or use \\right. for an invisible bracket.',
  },
  {
    id: 'already-defined', re: /Command .* already defined|already defined/i,
    title: 'The name is already taken',
    why: '\\newcommand refuses to replace a command that exists, for example one from a package.',
    fix: 'Choose another name, or use \\renewcommand if you mean to replace it.',
  },
  {
    id: 'option-clash', re: /Option clash for package/i,
    title: 'A package is loaded twice with different options',
    why: 'The document class or another package already loaded it.',
    fix: 'Load it once. Options for a package the class loads go before \\documentclass: \\PassOptionsToPackage{option}{package}.',
  },
  {
    id: 'preamble-only', re: /Can be used only in preamble/i,
    title: 'Command belongs in the preamble',
    why: '\\usepackage and similar commands only work before \\begin{document}.',
    fix: 'Move the line above \\begin{document}.',
  },
  {
    id: 'two-documentclass', re: /Two \\documentclass/i,
    title: '\\documentclass appears twice',
    why: 'An included file is a complete document of its own.',
    fix: 'Remove \\documentclass, the preamble and \\begin/\\end{document} from the included file, or use the subfiles package.',
  },
  {
    id: 'unicode', re: /Unicode character|Invalid UTF-8|inputenc Error/i,
    title: 'A character pdflatex does not know',
    why: 'The text has a character that the current font setup cannot print. It is often pasted from a web page or PDF, such as a special space, minus or Greek letter.',
    fix: 'Retype the character, or write it as a command (α → $\\alpha$).',
  },
  {
    id: 'invalid-character', re: /Text line contains an invalid character/i,
    title: 'Invisible control character',
    why: 'The line contains a character that is not text, usually pasted from elsewhere.',
    fix: 'Delete the line and type it again.',
  },
  {
    id: 'verb', re: /\\verb (ended by end of line|illegal)/i,
    title: '\\verb used where it cannot work',
    why: '\\verb must end on the same line and cannot appear inside the argument of another command, such as a caption or footnote.',
    fix: 'Use \\texttt{…} with escaped special characters instead.',
  },
  {
    id: 'too-deep', re: /Too deeply nested/i,
    title: 'Lists are nested too deeply',
    why: 'LaTeX allows four levels of the same kind of list. A missing \\end{itemize} also causes this.',
    fix: 'Check that every list is closed.',
  },
  {
    id: 'floats', re: /Too many unprocessed floats/i,
    title: 'Too many figures and tables are waiting',
    why: 'LaTeX could not find a place for many floats in a row.',
    fix: 'Allow more positions with [htbp], add \\clearpage, or spread the figures through the text.',
  },
  {
    id: 'not-outer-par', re: /Not in outer par mode/i,
    title: 'A figure or table inside a box',
    why: 'Floats cannot be placed inside a minipage, table cell or another float.',
    fix: 'Take the figure out of the box, or replace it by \\includegraphics with \\captionof{figure}{…}.',
  },
  {
    id: 'capacity', re: /TeX capacity exceeded/i,
    title: 'TeX ran out of memory',
    why: 'This is almost always a command that calls itself without end, or a very large drawing.',
    fix: 'Look at commands you defined recently. Precompile big TikZ or pgfplots figures to PDF.',
  },
  {
    id: 'shell-escape', re: /shell.escape|You must invoke LaTeX with the/i,
    title: 'The package wants to run another program',
    why: 'Packages such as minted need shell escape, which this server does not allow for security reasons.',
    fix: 'Use listings instead of minted, or commit the cached output (the frozencache option).',
  },
  {
    id: 'undefined-summary', re: /There were undefined (references|citations)/i,
    title: 'Some references or citations show as “?”',
    why: 'This is LaTeX’s summary. Each missing one has its own warning.',
    fix: 'Correct those, and this one goes away.',
  },
  {
    id: 'undefined-citation', re: /Citation .* undefined|unknown citation|citation .* (is )?undefined/i,
    title: 'Citation key not found',
    why: 'No bibliography entry has this key, or the bibliography is not loaded.',
    fix: 'Check the key against the .bib file, and that \\bibliography{…} names that file without its extension.',
  },
  {
    id: 'undefined-reference', re: /(Hyper )?reference .* undefined/i,
    title: 'Reference to a missing label',
    why: 'No \\label with this name exists in the compiled files.',
    fix: 'Check the spelling, and that the \\label comes after its \\caption or inside its equation.',
  },
  {
    id: 'multiply-defined', re: /multiply.defined/i,
    title: 'The same label is used twice',
    why: 'References to it point to only one of the two places.',
    fix: 'Give each \\label a unique name. This often follows copying a figure or equation.',
  },
  {
    id: 'rerun', re: /Rerun to get|Label\(s\) may have changed/i,
    title: 'Numbers are not final yet',
    why: 'References or the table of contents changed during this run.',
    fix: 'Compile again. If it never settles, use Recompile from scratch.',
  },
  {
    id: 'font-shape', re: /Font shape .* (undefined|not available)|Some font shapes were not available/i,
    title: 'A font style is missing',
    why: 'The font has no such combination of weight and shape, so LaTeX used a similar one.',
    fix: 'Usually harmless. Loading \\usepackage[T1]{fontenc} and lmodern provides more styles.',
  },
  {
    id: 'float-specifier', re: /float specifier changed/i,
    title: 'Figure placement was relaxed',
    why: 'LaTeX could not honour a strict [h] and used [ht].',
    fix: 'Harmless. Write [htbp] to silence it.',
  },
  {
    id: 'pdf-string', re: /Token not allowed in a PDF string/i,
    title: 'Math or formatting in a heading',
    why: 'PDF bookmarks are plain text, so hyperref dropped a command from a section title.',
    fix: 'Harmless. Use \\texorpdfstring{$\\alpha$}{alpha} to choose the bookmark text.',
  },
  {
    id: 'empty-bib', re: /Empty .thebibliography|Empty bibliography/i,
    title: 'The bibliography is empty',
    why: 'Nothing is cited, or BibTeX found none of the cited keys.',
    fix: 'Cite something, use \\nocite{*} to list everything, and check the .bib file name.',
  },
  {
    id: 'overfull-hbox', re: /^Overfull \\hbox/i,
    title: 'A line sticks out into the margin',
    why: 'TeX found no good place to break the line, often because of a long word, formula, URL or wide table.',
    fix: 'Reword the sentence, allow a break with \\-, scale the table or image to \\linewidth, or load microtype. Below about 5pt it is hardly visible.',
  },
  {
    id: 'underfull-hbox', re: /^Underfull \\hbox/i,
    title: 'A line is stretched',
    why: 'The words are spaced widely to fill the line. A \\\\ at the end of a paragraph is a common cause.',
    fix: 'Separate paragraphs with a blank line instead of \\\\. Otherwise it can be ignored.',
  },
  {
    id: 'overfull-vbox', re: /^Overfull \\vbox/i,
    title: 'The page is too full',
    why: 'Something is taller than the space on the page.',
    fix: 'Make the figure or table smaller, or let it break across pages (longtable).',
  },
  {
    id: 'underfull-vbox', re: /^Underfull \\vbox/i,
    title: 'The page is stretched',
    why: 'There was not enough material to fill the page, so the gaps grew.',
    fix: 'Usually harmless. \\raggedbottom stops LaTeX from stretching pages.',
  },
  {
    id: 'typst-unknown', re: /unknown variable/i,
    title: 'Unknown name',
    why: 'Typst knows no variable or function by this name here.',
    fix: 'Check the spelling, or #import it. In formulas, write multi-letter words in quotes: "text".',
  },
  {
    id: 'typst-unclosed', re: /unclosed delimiter|expected (closing|comma|expression)/i,
    title: 'A bracket or quote is not closed',
    why: 'Typst reached the end while an opening bracket, $ or quote was still open.',
    fix: 'Look for the missing ), ], } or $ at or before the line shown.',
  },
  {
    id: 'typst-label', re: /label .* does not exist/i,
    title: 'Reference to a missing label',
    why: 'No <label> or bibliography entry has this name.',
    fix: 'Check the spelling after @, or attach the <label> to the heading or figure.',
  },
  {
    id: 'emergency', re: /Emergency stop|Fatal error|no output PDF/i,
    title: 'TeX gave up',
    why: 'An earlier error made it impossible to continue.',
    fix: 'Fix the first error in the list, then compile again.',
  },
];

/** The command (`\foo`, without the backslash) or environment an issue complains about. */
export function missingName(is: Issue): string | null {
  const folio = is.message.match(/unknown (?:command|environment) `\\?([^`]+)`/);
  if (folio) return folio[1]!;
  const env = is.message.match(/Environment (\S+) undefined/);
  if (env) return env[1]!;
  if (!/Undefined control sequence/.test(is.message)) return null;
  // TeX breaks the context line right after the command it does not know.
  const names = [...(is.context ?? '').split('\n')[0]!.matchAll(/\\([A-Za-z@]+)/g)];
  return names.at(-1)?.[1] ?? null;
}

export function hintFor(is: Issue): Hint | null {
  const rule = RULES.find((r) => r.re.test(is.message));
  if (!rule) return null;
  const { re: _, ...hint } = rule;
  if (rule.id !== 'undefined-command' && rule.id !== 'undefined-env') return hint;
  const name = missingName(is);
  if (!name) return hint;
  const pkg = packageFor(name);
  const shown = rule.id === 'undefined-env' ? name : `\\${name}`;
  return {
    ...hint,
    title: `${hint.title} ${shown}`,
    ...(pkg ? { pkg, why: `${shown} comes from the ${pkg} package, which this document does not load.`, fix: `Add \\usepackage{${pkg}} to the preamble.` } : {}),
  };
}

export interface IssueGroup {
  issue: Issue;
  hint: Hint | null;
  /** Every occurrence, the first one included. */
  all: Issue[];
}

const LEVELS = { error: 0, warning: 1, typesetting: 2 } as const;

/** Errors first, with repeats of the same message collected under its first occurrence. */
export function groupIssues(issues: Issue[]): IssueGroup[] {
  const groups = new Map<string, IssueGroup>();
  for (const is of issues) {
    const hint = hintFor(is);
    // Bad boxes differ only in sizes, so one entry per kind says it all.
    const msg =
      is.level === 'typesetting'
        ? is.message.split(' ').slice(0, 2).join(' ')
        : is.message.replace(/ on input line \d+\.?/g, '').replace(/ on page \d+/g, '');
    const key = `${is.level}\0${hint?.pkg ?? ''}\0${missingName(is) ?? ''}\0${msg}`;
    const g = groups.get(key);
    if (g) g.all.push(is);
    else groups.set(key, { issue: is, hint, all: [is] });
  }
  return [...groups.values()].sort((a, b) => LEVELS[a.issue.level] - LEVELS[b.issue.level]);
}

/**
 * Where to put `\usepackage{pkg}` in a main document: after the last package it loads, but
 * before hyperref and cleveref, which want to come last. Null when it is loaded already or
 * the text has no `\documentclass`.
 */
export function packageInsertion(tex: string, pkg: string): { pos: number; insert: string } | null {
  const doc = tex.search(/^[^%\n]*\\begin\{document\}/m);
  const preamble = doc < 0 ? tex : tex.slice(0, doc);
  let pos = -1;
  let before = -1;
  const loads = /^([^%\n]*?)\\(usepackage|RequirePackage|documentclass)\s*(\[[^\]]*\])?\s*\{([^}]*)\}[^\n]*(\n|$)/gm;
  for (const m of preamble.matchAll(loads)) {
    const names = m[4]!.split(',').map((n) => n.trim());
    if (m[2] !== 'documentclass') {
      if (names.includes(pkg)) return null;
      if (before < 0 && pkg !== 'cleveref' && names.some((n) => n === 'cleveref' || (n === 'hyperref' && pkg !== 'hyperref'))) before = m.index;
    }
    pos = m.index + m[0].length;
  }
  if (pos < 0) return null;
  if (before >= 0) pos = before;
  const nl = pos > 0 && tex[pos - 1] !== '\n' ? '\n' : '';
  return { pos, insert: `${nl}\\usepackage{${pkg}}\n` };
}
