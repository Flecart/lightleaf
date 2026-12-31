/**
 * Completion data: packages, classes, commands and environments. In templates `§` marks a place to
 * fill in; the cursor visits them in order.
 */

export interface CommandInfo {
  name: string;
  /** Arguments after the name, e.g. `{§}{§}`. */
  args: string;
  detail: string;
}

/** `name args | detail` per line. */
function commands(table: string): CommandInfo[] {
  return table.trim().split('\n').flatMap((line) => {
    const [left, detail = ''] = line.trim().split(' | ');
    return left!.split(' ').map((c) => {
      const m = /^([a-zA-Z@]+\*?)(.*)$/.exec(c)!;
      return { name: m[1]!, args: m[2]!, detail };
    });
  });
}

/** Commands every document has. */
export const BASE_COMMANDS = commands(String.raw`
part{§} chapter{§} section{§} subsection{§} subsubsection{§} paragraph{§} | heading
section*{§} subsection*{§} chapter*{§} | heading without a number
textbf{§} | bold
textit{§} emph{§} textsl{§} | emphasis
texttt{§} | typewriter
textsc{§} textsf{§} textrm{§} underline{§} textsuperscript{§} textsubscript{§} mbox{§} fbox{§} | text
cite{§} | citation
ref{§} pageref{§} | reference
label{§} | label
footnote{§} thanks{§} | note
caption{§} | figure or table caption
includegraphics[width=§\linewidth]{§} | needs graphicx
centering item noindent maketitle tableofcontents listoffigures listoftables appendix today newpage clearpage cleardoublepage linebreak pagebreak bigskip medskip smallskip hfill vfill par hline | layout
input{§} include{§} includeonly{§} | read a file
usepackage{§} documentclass{§} | preamble
newcommand{\§}{§} renewcommand{\§}{§} providecommand{\§}{§} newenvironment{§}{§}{§} newtheorem{§}{§} | definition
title{§} author{§} date{§} bibliography{§} bibliographystyle{§} pagestyle{§} thispagestyle{§} pagenumbering{§} | document
vspace{§} hspace{§} setlength{§}{§} addtolength{§}{§} setcounter{§}{§} rule{§}{§} parbox{§}{§} makebox{§} raisebox{§}{§} multicolumn{§}{§}{§} cline{§} | layout
tiny scriptsize footnotesize small normalsize large Large LARGE huge Huge bfseries itshape ttfamily | font
textwidth linewidth columnwidth textheight baselineskip parindent parskip | length
url{§} href{§}{§} | needs hyperref
frac{§}{§} sqrt{§} | math
sum int prod lim infty partial nabla forall exists in notin subset subseteq supset cup cap cdot cdots ldots dots vdots ddots | math symbol
alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi pi rho sigma tau upsilon phi varphi chi psi omega | Greek letter
Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega | Greek letter
leq geq neq approx equiv sim simeq propto times div pm mp ll gg to mapsto rightarrow leftarrow Rightarrow Leftarrow leftrightarrow Leftrightarrow | math symbol
mathcal{§} mathbf{§} mathrm{§} mathit{§} mathsf{§} mathtt{§} | math font
hat{§} bar{§} tilde{§} vec{§} dot{§} ddot{§} widehat{§} widetilde{§} overline{§} overbrace{§} underbrace{§} stackrel{§}{§} | math accent
left right langle rangle lvert rvert lVert rVert lfloor rfloor lceil rceil big Big bigg Bigg | delimiter
sin cos tan exp log ln min max sup inf det dim ker arg Pr | operator
quad qquad nonumber | math
`);

/** Commands a package adds. */
export const PACKAGE_COMMANDS: Record<string, CommandInfo[]> = {
  amsmath: commands(String.raw`
eqref{§} | reference to an equation
text{§} | text in math
dfrac{§}{§} tfrac{§}{§} cfrac{§}{§} binom{§}{§} | fraction
tag{§} intertext{§} notag allowdisplaybreaks numberwithin{§}{§} | equations
DeclareMathOperator{\§}{§} operatorname{§} operatorname*{§} | operator
overset{§}{§} underset{§}{§} substack{§} boxed{§} xrightarrow{§} xleftarrow{§} iint iiint oint dotsc dotsb | math
`),
  amssymb: commands(String.raw`
mathbb{§} mathfrak{§} | math font
varnothing emptyset lesssim gtrsim leqslant geqslant nexists triangleq subsetneq supsetneq square blacksquare therefore because rightrightarrows hbar complement | math symbol
`),
  mathtools: commands(String.raw`
coloneqq eqqcolon | definition sign
DeclarePairedDelimiter{\§}{§}{§} mathclap{§} mathllap{§} mathrlap{§} prescript{§}{§}{§} smashoperator{§} shortintertext{§} | mathtools
`),
  amsthm: commands(String.raw`theoremstyle{§} newtheorem*{§}{§} qedhere qedsymbol | theorems`),
  bm: commands(String.raw`bm{§} | bold math`),
  physics: commands(String.raw`dv{§}{§} pdv{§}{§} qty abs{§} norm{§} ket{§} bra{§} braket{§}{§} expval{§} comm{§}{§} grad div curl tr | physics`),
  graphicx: commands(String.raw`graphicspath{{§}} rotatebox{§}{§} scalebox{§}{§} resizebox{§}{§}{§} | graphicx`),
  hyperref: commands(String.raw`
autoref{§} nameref{§} | named reference
hyperref[§]{§} hypersetup{§} texorpdfstring{§}{§} phantomsection hypertarget{§}{§} hyperlink{§}{§} nolinkurl{§} | hyperref
`),
  cleveref: commands(String.raw`cref{§} Cref{§} crefrange{§}{§} cpageref{§} namecref{§} labelcref{§} crefname{§}{§}{§} Crefname{§}{§}{§} | cleveref`),
  varioref: commands(String.raw`vref{§} vpageref{§} | varioref`),
  natbib: commands(String.raw`
citet{§} | Author (year)
citep{§} | (Author, year)
citep[§][§]{§} | (see Author, year, p. 1)
citealp{§} citealt{§} citeauthor{§} citeyear{§} citeyearpar{§} Citet{§} Citep{§} citetext{§} setcitestyle{§} | natbib
`),
  biblatex: commands(String.raw`
parencite{§} | (Author year)
textcite{§} | Author (year)
autocite{§} footcite{§} fullcite{§} citeauthor{§} citeyear{§} citetitle{§} supercite{§} nocite{§} printbibliography addbibresource{§} | biblatex
`),
  booktabs: commands(String.raw`toprule midrule bottomrule cmidrule{§} addlinespace | table rule`),
  multirow: commands(String.raw`multirow{§}{§}{§} | multirow`),
  makecell: commands(String.raw`makecell{§} thead{§} Xhline{§} | table cell`),
  xcolor: commands(String.raw`textcolor{§}{§} color{§} colorbox{§}{§} definecolor{§}{§}{§} colorlet{§}{§} rowcolor{§} cellcolor{§} | colour`),
  subcaption: commands(String.raw`subcaptionbox{§}{§} subref{§} subcaption{§} | subcaption`),
  subfig: commands(String.raw`subfloat[§]{§} | subfig`),
  caption: commands(String.raw`captionsetup{§} captionof{§}{§} caption*{§} | caption`),
  siunitx: commands(String.raw`SI{§}{§} si{§} num{§} qty{§}{§} unit{§} ang{§} qtyrange{§}{§}{§} numrange{§}{§} sisetup{§} | units`),
  enumitem: commands(String.raw`setlist{§} newlist{§}{§}{§} setlist[§]{§} | enumitem`),
  geometry: commands(String.raw`geometry{§} newgeometry{§} restoregeometry | page`),
  fancyhdr: commands(String.raw`fancyhf{§} fancyhead[§]{§} fancyfoot[§]{§} lhead{§} chead{§} rhead{§} lfoot{§} cfoot{§} rfoot{§} | header and footer`),
  listings: commands(String.raw`lstinline|§| lstset{§} lstinputlisting{§} | code`),
  minted: commands(String.raw`mintinline{§}{§} inputminted{§}{§} setminted{§} usemintedstyle{§} | code`),
  tikz: commands(String.raw`tikz usetikzlibrary{§} draw node path fill coordinate tikzset{§} foreach | TikZ`),
  pgfplots: commands(String.raw`pgfplotsset{§} addplot addlegendentry{§} | plot`),
  algpseudocode: commands(String.raw`State If{§} ElsIf{§} Else EndIf For{§} EndFor While{§} EndWhile Function{§}{§} EndFunction Procedure{§}{§} EndProcedure Return Require Ensure Comment{§} Call{§}{§} | pseudocode`),
  algorithm2e: commands(String.raw`KwIn{§} KwOut{§} KwData{§} KwResult{§} For{§}{§} ForEach{§}{§} While{§}{§} If{§}{§} eIf{§}{§}{§} Return{§} tcp{§} | pseudocode`),
  todonotes: commands(String.raw`todo{§} todo[inline]{§} listoftodos missingfigure{§} | to-do note`),
  csquotes: commands(String.raw`enquote{§} textquote{§} blockquote{§} | quotation`),
  glossaries: commands(String.raw`gls{§} Gls{§} glspl{§} newglossaryentry{§}{§} newacronym{§}{§}{§} makeglossaries printglossaries | glossary`),
  acronym: commands(String.raw`ac{§} acp{§} acf{§} acs{§} acro{§}{§} | acronym`),
  setspace: commands(String.raw`singlespacing onehalfspacing doublespacing setstretch{§} | spacing`),
  xspace: commands(String.raw`xspace | space if needed`),
  soul: commands(String.raw`hl{§} ul{§} st{§} so{§} | text`),
  ulem: commands(String.raw`uline{§} sout{§} uwave{§} | text`),
  tcolorbox: commands(String.raw`tcbox{§} tcbset{§} tcbuselibrary{§} newtcolorbox{§}{§} | box`),
  adjustbox: commands(String.raw`adjustbox{§}{§} | box`),
  import: commands(String.raw`import{§}{§} subimport{§}{§} | read a file`),
  subfiles: commands(String.raw`subfile{§} | read a file`),
  pdfpages: commands(String.raw`includepdf[pages=§]{§} | PDF pages`),
  chemformula: commands(String.raw`ch{§} | chemistry`),
  mhchem: commands(String.raw`ce{§} pu{§} | chemistry`),
  appendix: commands(String.raw`appendixpage noappendicestocpagenum | appendix`),
  microtype: commands(String.raw`textls{§} microtypesetup{§} | microtype`),
  dsfont: commands(String.raw`mathds{§} | math font`),
  bbm: commands(String.raw`mathbbm{§} | math font`),
  beamer: commands(String.raw`frametitle{§} framesubtitle{§} usetheme{§} usecolortheme{§} pause only<§>{§} onslide<§>{§} uncover<§>{§} alert{§} titlepage institute{§} subtitle{§} setbeamertemplate{§}{§} setbeamercolor{§}{§} | Beamer`),
};

/** Loading the key also gives what the values provide. */
export const IMPLIES: Record<string, string[]> = {
  mathtools: ['amsmath'], amsfonts: ['amssymb'], empheq: ['mathtools', 'amsmath'], physics: ['amsmath'], tikz: ['graphicx', 'xcolor'],
  pgfplots: ['tikz', 'graphicx', 'xcolor'], color: ['xcolor'], colortbl: ['xcolor'], subfiles: ['import'], 'tikz-cd': ['tikz'],
  beamer: ['hyperref', 'graphicx', 'xcolor', 'amsmath', 'amssymb', 'amsthm'], algpseudocodex: ['algpseudocode'], algorithmicx: ['algpseudocode'],
  acmart: ['amsmath', 'natbib', 'hyperref', 'graphicx', 'booktabs', 'xcolor', 'caption'], revtex4: ['natbib', 'amsmath'], 'revtex4-2': ['natbib', 'amsmath'],
  elsarticle: ['natbib', 'graphicx'], amsart: ['amsmath', 'amsthm', 'amssymb'], amsbook: ['amsmath', 'amsthm', 'amssymb'], amssymb: ['amssymb'],
  graphics: ['graphicx'], tcolorbox: ['tikz', 'graphicx', 'xcolor'], minted: ['listings'], 'natbib-apa': ['natbib'], thmtools: ['amsthm'], unicode_math: ['amssymb'],
  stix2: ['amssymb'], newtxmath: ['amssymb'], newpxmath: ['amssymb'],
};

export interface EnvInfo {
  name: string;
  /** Text after `\begin{name}` and the body; `§` as above. */
  args: string;
  body: string;
  detail: string;
}

const env = (names: string, detail: string, args = '', body = '§'): EnvInfo[] => names.split(' ').map((name) => ({ name, args, body, detail }));

export const BASE_ENVS: EnvInfo[] = [
  ...env('figure', 'floating figure', '[ht]', '\\centering\n\\includegraphics[width=0.8\\linewidth]{§}\n\\caption{§}\n\\label{fig:§}'),
  ...env('table', 'floating table', '[ht]', '\\centering\n\\caption{§}\n\\label{tab:§}\n\\begin{tabular}{§}\n§\n\\end{tabular}'),
  ...env('figure* table*', 'float across both columns', '[t]'),
  ...env('itemize enumerate', 'list', '', '\\item §'),
  ...env('description', 'list of terms', '', '\\item[§] §'),
  ...env('equation', 'numbered equation'),
  ...env('tabular', 'table cells', '{§}'),
  ...env('tabular*', 'table cells', '{§}{§}'),
  ...env('minipage', 'box of a given width', '{§\\linewidth}'),
  ...env('array', 'math array', '{§}'),
  ...env('abstract center quote quotation verse flushleft flushright titlepage document math displaymath', ''),
  ...env('theorem lemma proof proposition corollary definition remark example', 'theorem'),
  ...env('verbatim', 'text as written'),
  ...env('thebibliography', 'manual bibliography', '{99}', '\\bibitem{§} §'),
];

export const PACKAGE_ENVS: Record<string, EnvInfo[]> = {
  amsmath: [
    ...env('align align* equation* gather gather* multline multline* flalign flalign* aligned gathered split subequations', 'math'),
    ...env('alignat alignat*', 'math', '{§}'),
    ...env('cases matrix pmatrix bmatrix Bmatrix vmatrix Vmatrix smallmatrix', 'math'),
  ],
  mathtools: env('dcases rcases multlined', 'math'),
  subcaption: env('subfigure subtable', 'part of a float', '{§\\linewidth}', '\\centering\n§\n\\caption{§}\n\\label{fig:§}'),
  wrapfig: env('wrapfigure wraptable', 'float with text around it', '{r}{§\\linewidth}'),
  longtable: env('longtable', 'table over several pages', '{§}'),
  tabularx: env('tabularx', 'table of a given width', '{\\linewidth}{§}'),
  tabulary: env('tabulary', 'table of a given width', '{\\linewidth}{§}'),
  listings: env('lstlisting', 'code'),
  minted: env('minted', 'code', '{§}'),
  tikz: env('tikzpicture scope', 'drawing'),
  'tikz-cd': env('tikzcd', 'commutative diagram'),
  pgfplots: env('axis semilogyaxis loglogaxis', 'plot', '[§]'),
  algorithm: env('algorithm', 'floating algorithm', '[ht]', '\\caption{§}\n\\label{alg:§}\n§'),
  algpseudocode: env('algorithmic', 'pseudocode', '[1]', '\\State §'),
  algorithm2e: env('algorithm algorithm2e', 'floating algorithm'),
  multicol: env('multicols', 'columns', '{§}'),
  beamer: [...env('frame', 'slide', '{§}'), ...env('block alertblock exampleblock', 'box', '{§}'), ...env('columns', 'columns'), ...env('column', 'column', '{§\\linewidth}')],
  tcolorbox: env('tcolorbox', 'box', '[§]'),
  threeparttable: env('threeparttable tablenotes', 'table with notes'),
  rotating: env('sidewaystable sidewaysfigure', 'rotated float'),
  appendix: env('appendices subappendices', 'appendix'),
  comment: env('comment', 'hidden text'),
  setspace: env('spacing', 'line spacing', '{§}'),
  adjustbox: env('adjustbox', 'box', '{§}'),
};

const table = (s: string) => s.trim().split('\n').map((l) => {
  const i = l.trim().indexOf(' ');
  return { name: l.trim().slice(0, i), detail: l.trim().slice(i + 1) };
});

export const PACKAGES = table(`
acronym Acronyms with a list
adjustbox Scale, clip and align boxes
algorithm Floating algorithms
algorithm2e Algorithms with their own syntax
algpseudocode Pseudocode (algorithmicx)
amsfonts AMS fonts
amsmath Equations: align, gather, cases, …
amssymb AMS symbols and \\mathbb
amsthm Theorem styles and proofs
appendix Appendix titles
array Better column types for tables
authblk Author affiliations
babel Languages and hyphenation
balance Balance the last two columns
bbm Blackboard bold with digits
biblatex Bibliographies with biber
bm Bold math symbols
booktabs Professional table rules
calc Arithmetic in lengths
cancel Strike out terms in math
caption Caption layout
changepage Change margins mid-page
chemformula Chemical formulas
circuitikz Circuit diagrams
cite Sorted and compressed numeric citations
cleveref References that know their type: \\cref
colortbl Coloured table cells
comment Leave out parts of a document
csquotes Context-sensitive quotation marks
diagbox Diagonal table heads
dsfont Double-stroke font
empheq Boxes around equations
enumitem Control over lists
epstopdf Use EPS images with pdfLaTeX
etoolbox Programming tools
fancyhdr Headers and footers
float Place floats exactly here with [H]
fontenc Font encoding (T1)
fontspec System fonts (XeLaTeX, LuaLaTeX)
footmisc Footnote layout
forest Trees
geometry Page size and margins
gensymb Degree and other unit symbols
glossaries Glossaries and acronyms
graphicx Images
hyperref Links in the PDF
import Include files with their own paths
inputenc Input encoding (not needed for UTF-8)
lineno Line numbers
lipsum Filler text
listings Code listings
lmodern Latin Modern fonts
longtable Tables over several pages
lscape Landscape pages
makecell Line breaks in table cells
mathptmx Times fonts
mathrsfs Script letters
mathtools Fixes and additions to amsmath
mhchem Chemical equations
microtype Better spacing and margins
minted Highlighted code (Pygments)
multicol Several columns
multirow Table cells over several rows
natbib Author-year and numeric citations
newtxmath Times-like math font
newtxtext Times-like text font
nicefrac Slanted fractions
nicematrix Matrices with extra structure
parskip Paragraphs separated by space
pdflscape Landscape pages turned in the viewer
pdfpages Insert pages of a PDF
pgfplots Plots
physics Derivatives, brackets, bra-ket
placeins \\FloatBarrier
ragged2e Better ragged text
rotating Rotated floats
setspace Line spacing
siunitx Numbers and units
soul Highlight and strike out
subcaption Subfigures and subtables
subfig Subfigures (older)
subfiles Compile chapters on their own
tabularx Tables of a given width
tcolorbox Coloured boxes
textcomp Extra text symbols
thmtools Theorem declarations
threeparttable Tables with notes
tikz Drawings
tikz-cd Commutative diagrams
times Times font
titlesec Heading layout
tocbibind Bibliography in the contents
todonotes To-do notes in the margin
ulem Underline and strike out
upgreek Upright Greek letters
url Break URLs across lines
varioref References with pages
verbatim Better verbatim
wasysym More symbols
wrapfig Text around figures
xcolor Colours
xparse Commands with flexible arguments
xspace Space after macros when needed
xurl Break URLs anywhere
`);

export const CLASSES = table(`
article Papers and short documents
report Longer documents with chapters
book Books
letter Letters
beamer Slides
standalone A single figure
minimal Bare minimum, for tests
memoir Books and reports, very configurable
scrartcl KOMA-Script article
scrreprt KOMA-Script report
scrbook KOMA-Script book
scrlttr2 KOMA-Script letter
amsart AMS article
amsbook AMS book
IEEEtran IEEE journals and conferences
acmart ACM journals and conferences
elsarticle Elsevier journals
llncs Springer LNCS
svjour3 Springer journals
sn-jnl Springer Nature journals
revtex4-2 APS and AIP journals
mnras Monthly Notices of the RAS
aastex631 AAS journals
siamart220329 SIAM journals
tufte-handout Tufte-style handout
moderncv CV
subfiles A chapter that compiles on its own
exam Exams
a0poster Posters
`);

export const BIB_STYLES = ['plain', 'plainnat', 'abbrv', 'abbrvnat', 'unsrt', 'unsrtnat', 'alpha', 'apalike', 'ieeetr', 'IEEEtran', 'acm', 'ACM-Reference-Format', 'siam', 'splncs04', 'elsarticle-num', 'elsarticle-harv', 'apsrev4-2', 'chicago', 'aer'];

/** `loaded` with everything those packages bring along. */
export function withImplied(loaded: Iterable<string>): Set<string> {
  const out = new Set<string>();
  const visit = (p: string) => {
    if (out.has(p)) return;
    out.add(p);
    (IMPLIES[p] ?? []).forEach(visit);
  };
  for (const p of loaded) visit(p);
  return out;
}
