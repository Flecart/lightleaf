/**
 * The symbol palette's data. One symbol per line: character, LaTeX, Typst, package, search words, separated by
 * two or more spaces; `-` stands for "none". Without a Typst name the character itself is inserted, which Typst
 * accepts in math. `□` is the slot of a template. `tests/symbols.test.ts` compiles every LaTeX command.
 */
export interface MathSymbol {
  char: string;
  latex: string;
  typst: string;
  pkg: string | null;
  words: string;
  /** Text symbol: inserted without `$…$`. */
  text: boolean;
}

export interface SymbolGroup {
  id: string;
  label: string;
  symbols: MathSymbol[];
}

const GREEK = String.raw`
α  \alpha  alpha
β  \beta  beta
γ  \gamma  gamma
δ  \delta  delta
ϵ  \epsilon  epsilon.alt
ε  \varepsilon  epsilon  -  epsilon
ζ  \zeta  zeta
η  \eta  eta
θ  \theta  theta
ϑ  \vartheta  theta.alt  -  theta
ι  \iota  iota
κ  \kappa  kappa
λ  \lambda  lambda
μ  \mu  mu  -  micro
ν  \nu  nu
ξ  \xi  xi
π  \pi  pi
ϖ  \varpi  pi.alt  -  pi
ρ  \rho  rho
ϱ  \varrho  rho.alt  -  rho
σ  \sigma  sigma
ς  \varsigma  sigma.alt  -  sigma final
τ  \tau  tau
υ  \upsilon  upsilon
ϕ  \phi  phi.alt
φ  \varphi  phi  -  phi
χ  \chi  chi
ψ  \psi  psi
ω  \omega  omega
Γ  \Gamma  Gamma  -  capital
Δ  \Delta  Delta  -  capital
Θ  \Theta  Theta  -  capital
Λ  \Lambda  Lambda  -  capital
Ξ  \Xi  Xi  -  capital
Π  \Pi  Pi  -  capital
Σ  \Sigma  Sigma  -  capital
Υ  \Upsilon  Upsilon  -  capital
Φ  \Phi  Phi  -  capital
Ψ  \Psi  Psi  -  capital
Ω  \Omega  Omega  -  capital ohm
`;

const OPERATORS = String.raw`
±  \pm  plus.minus  -  plus minus
∓  \mp  minus.plus  -  minus plus
×  \times  times  -  multiply cross product
÷  \div  div  -  divide
⋅  \cdot  dot.op  -  dot product multiply
∗  \ast  ast.op  -  star asterisk convolution
⋆  \star  star.op  -  star
∘  \circ  compose  -  compose circle
•  \bullet  bullet  -  dot
⊕  \oplus  -  -  direct sum xor
⊖  \ominus  -  -  circle minus
⊗  \otimes  -  -  tensor product
⊘  \oslash  -  -  circle slash
⊙  \odot  -  -  hadamard elementwise product
†  \dagger  dagger  -  adjoint
‡  \ddagger  dagger.double  -  double dagger
∧  \wedge  and  -  and wedge exterior
∨  \vee  or  -  or join
∑  \sum_{□}^{}  sum_(□)^()  -  sum sigma
∏  \prod_{□}^{}  product_(□)^()  -  product
∐  \coprod_{□}^{}  ∐_(□)^()  -  coproduct
∫  \int_{□}^{}  integral_(□)^()  -  integral
∬  \iint  integral.double  amsmath  double integral
∭  \iiint  integral.triple  amsmath  triple integral
∮  \oint  integral.cont  -  contour integral closed
⨁  \bigoplus  -  -  direct sum
⨂  \bigotimes  -  -  tensor
⋀  \bigwedge  and.big  -  and
⋁  \bigvee  or.big  -  or
∂  \partial  diff  -  derivative partial
∇  \nabla  nabla  -  gradient del
√  \sqrt{□}  sqrt(□)  -  square root
∛  \sqrt[3]{□}  root(3, □)  -  cube root nth
½  \frac{□}{}  frac(□, )  -  fraction
lim  \lim_{□}  lim_(□)  -  limit
max  \max_{□}  max_(□)  -  maximum
min  \min_{□}  min_(□)  -  minimum
argmax  \operatorname*{arg\,max}_{□}  op("arg max", limits: #true)_(□)  amsmath  arg max
argmin  \operatorname*{arg\,min}_{□}  op("arg min", limits: #true)_(□)  amsmath  arg min
sup  \sup_{□}  sup_(□)  -  supremum
inf  \inf_{□}  inf_(□)  -  infimum
log  \log  log  -  logarithm
ln  \ln  ln  -  natural logarithm
exp  \exp  exp  -  exponential
sin  \sin  sin  -  sine
cos  \cos  cos  -  cosine
tan  \tan  tan  -  tangent
det  \det  det  -  determinant
Pr  \Pr  Pr  -  probability
mod  \bmod  mod  -  modulo
`;

const RELATIONS = String.raw`
≤  \leq  <=  -  less equal
≥  \geq  >=  -  greater equal
≠  \neq  !=  -  not equal
≪  \ll  <<  -  much less
≫  \gg  >>  -  much greater
≡  \equiv  equiv  -  equivalent identical congruent
≈  \approx  approx  -  approximately
∼  \sim  tilde.op  -  similar distributed tilde
≃  \simeq  tilde.eq  -  similar equal homotopic
≅  \cong  tilde.equiv  -  congruent isomorphic
∝  \propto  prop  -  proportional
≔  \coloneqq  :=  mathtools  define assign
≜  \triangleq  -  amssymb  define equal delta
≐  \doteq  -  -  dot equal
≺  \prec  prec  -  precedes
≻  \succ  succ  -  succeeds
⪯  \preceq  prec.eq  -  precedes equal
⪰  \succeq  succ.eq  -  succeeds equal positive semidefinite
⩽  \leqslant  -  amssymb  less equal slanted
⩾  \geqslant  -  amssymb  greater equal slanted
≲  \lesssim  -  amssymb  less similar
≳  \gtrsim  -  amssymb  greater similar
≮  \nless  -  amssymb  not less
≯  \ngtr  -  amssymb  not greater
∣  \mid  divides  -  divides given such that
∤  \nmid  divides.not  amssymb  not divides
∥  \parallel  parallel  -  parallel
∦  \nparallel  parallel.not  amssymb  not parallel
⟂  \perp  perp  -  perpendicular orthogonal
⊥⊥  \perp\!\!\!\perp  perp #h(-0.6em) perp  -  independent
⊢  \vdash  tack.r  -  proves entails
⊣  \dashv  tack.l  -  adjoint
⊨  \models  tack.r.double  -  models satisfies
≍  \asymp  -  -  asymptotic
⋈  \bowtie  -  -  join
`;

const ARROWS = String.raw`
→  \to  ->  -  right arrow tends maps
←  \leftarrow  <-  -  left arrow
↔  \leftrightarrow  <->  -  both arrow
⇒  \Rightarrow  =>  -  implies right double
⇐  \Leftarrow  arrow.l.double  -  left double
⇔  \Leftrightarrow  <=>  -  iff equivalent both double
⟶  \longrightarrow  -->  -  long right
⟵  \longleftarrow  <--  -  long left
⟹  \implies  ==>  amsmath  implies long
⟸  \impliedby  <==  amsmath  implied long
⟺  \iff  <==>  -  if and only if equivalent
↦  \mapsto  |->  -  maps to
⟼  \longmapsto  -  -  long maps to
↑  \uparrow  arrow.t  -  up
↓  \downarrow  arrow.b  -  down
↕  \updownarrow  arrow.t.b  -  up down
⇑  \Uparrow  arrow.t.double  -  up double
⇓  \Downarrow  arrow.b.double  -  down double
↗  \nearrow  arrow.tr  -  north east
↘  \searrow  arrow.br  -  south east
↙  \swarrow  arrow.bl  -  south west
↖  \nwarrow  arrow.tl  -  north west
↪  \hookrightarrow  arrow.r.hook  -  hook injection inclusion
↩  \hookleftarrow  arrow.l.hook  -  hook
↠  \twoheadrightarrow  ->>  amssymb  surjection
↣  \rightarrowtail  >->  amssymb  injection tail
⇀  \rightharpoonup  harpoon.rt  -  harpoon weak convergence
⇌  \rightleftharpoons  harpoons.rtlb  -  equilibrium harpoons
⇝  \rightsquigarrow  arrow.r.squiggly  amssymb  squiggle leads to
↛  \nrightarrow  arrow.r.not  amssymb  not right
⇏  \nRightarrow  arrow.r.double.not  amssymb  not implies
↻  \circlearrowright  arrow.cw  amssymb  clockwise
↺  \circlearrowleft  arrow.ccw  amssymb  counterclockwise
→ᶠ  \xrightarrow{□}  arrow.r.long^(□)  amsmath  labelled arrow above
`;

const SETS = String.raw`
∈  \in  in  -  element member
∉  \notin  in.not  -  not element
∋  \ni  in.rev  -  contains
⊂  \subset  subset  -  subset
⊆  \subseteq  subset.eq  -  subset equal
⊊  \subsetneq  subset.neq  amssymb  proper subset
⊃  \supset  supset  -  superset
⊇  \supseteq  supset.eq  -  superset equal
⊈  \nsubseteq  subset.eq.not  amssymb  not subset
∪  \cup  union  -  union
∩  \cap  -  -  intersection
⊔  \sqcup  -  -  disjoint square union join
⊓  \sqcap  -  -  square meet
⋃  \bigcup  union.big  -  union big
⋂  \bigcap  -  -  intersection big
∖  \setminus  without  -  set minus difference
∅  \emptyset  nothing  -  empty set
⌀  \varnothing  -  amssymb  empty set
{ | }  \{□ \mid \}  {□ | }  -  set builder
∀  \forall  forall  -  for all
∃  \exists  exists  -  there exists
∄  \nexists  exists.not  amssymb  not exists
¬  \neg  not  -  not negation
⊤  \top  top  -  top true transpose
⊥  \bot  bot  -  bottom false
∴  \therefore  therefore  amssymb  therefore
∵  \because  because  amssymb  because
ℕ  \mathbb{N}  NN  amssymb  natural numbers
ℤ  \mathbb{Z}  ZZ  amssymb  integers integer numbers
ℚ  \mathbb{Q}  QQ  amssymb  rationals rational numbers
ℝ  \mathbb{R}  RR  amssymb  reals real numbers
ℂ  \mathbb{C}  CC  amssymb  complex numbers
ℙ  \mathbb{P}  PP  amssymb  probability primes
𝔼  \mathbb{E}  EE  amssymb  expectation
𝔽  \mathbb{F}  FF  amssymb  field
𝟙  \mathbf{1}  bold(1)  -  indicator one
ℵ  \aleph  aleph  -  cardinal
`;

const DELIMITERS = String.raw`
( )  \left( □ \right)  (□)  -  parentheses round
[ ]  \left[ □ \right]  [□]  -  brackets square
{ }  \left\{ □ \right\}  {□}  -  braces curly
⟨ ⟩  \langle □ \rangle  lr(⟨ □ ⟩)  -  angle inner product
| |  \left| □ \right|  abs(□)  -  absolute value
‖ ‖  \left\| □ \right\|  norm(□)  -  norm
⌊ ⌋  \lfloor □ \rfloor  floor(□)  -  floor
⌈ ⌉  \lceil □ \rceil  ceil(□)  -  ceiling
⟨φ|ψ⟩  \langle □ | \rangle  lr(⟨ □ | ⟩)  -  bra ket dirac
⟦ ⟧  [\![ □ ]\!]  lr(⟦ □ ⟧)  -  semantic double brackets
⏟  \underbrace{□}_{}  underbrace(□, )  -  brace below
⏞  \overbrace{□}^{}  overbrace(□, )  -  brace above
∣x  \left. □ \right|_{}  lr(□ |)_()  -  evaluated at restriction
(ⁿₖ)  \binom{□}{}  binom(□, )  amsmath  binomial choose
`;

const ACCENTS = String.raw`
x̂  \hat{□}  hat(□)  -  hat estimate
x̂y  \widehat{□}  hat(□)  -  wide hat
x̄  \bar{□}  macron(□)  -  bar mean
x̅y̅  \overline{□}  overline(□)  -  overline conjugate
x̲  \underline{□}  underline(□)  -  underline
x̃  \tilde{□}  tilde(□)  -  tilde
x̃y  \widetilde{□}  tilde(□)  -  wide tilde
x⃗  \vec{□}  arrow(□)  -  vector arrow
ẋ  \dot{□}  dot(□)  -  time derivative dot
ẍ  \ddot{□}  dot.double(□)  -  second derivative double dot
x̆  \breve{□}  breve(□)  -  breve
x̌  \check{□}  caron(□)  -  check caron
x′  □'  □'  -  prime derivative
xᵢ  □_{}  □_()  -  subscript index
xⁿ  □^{}  □^()  -  superscript power
𝐱  \mathbf{□}  bold(□)  -  bold vector
𝒳  \mathcal{□}  cal(□)  -  calligraphic script
𝔛  \mathfrak{□}  frak(□)  amssymb  fraktur
𝕏  \mathbb{□}  bb(□)  amssymb  blackboard double struck
x  \mathrm{□}  upright(□)  -  roman upright
𝖷  \mathsf{□}  sans(□)  -  sans serif
“x”  \text{□}  "□"  amsmath  text words
`;

const MISC = String.raw`
∞  \infty  infinity  -  infinity
…  \ldots  dots  -  dots ellipsis low
⋯  \cdots  dots.c  -  dots ellipsis centered
⋮  \vdots  dots.v  -  dots vertical
⋱  \ddots  dots.down  -  dots diagonal
ℓ  \ell  ell  -  script l length
ℏ  \hbar  -  -  planck reduced
ℜ  \Re  Re  -  real part
ℑ  \Im  Im  -  imaginary part
ℒ  \mathcal{L}  cal(L)  -  loss lagrangian laplace
𝒪  \mathcal{O}  cal(O)  -  big o complexity
∠  \angle  angle  -  angle
°  ^\circ  degree  -  degree
△  \triangle  -  -  triangle
□  \square  square.stroked  amssymb  square qed end proof
■  \blacksquare  square.filled  amssymb  filled square qed
◇  \diamond  -  -  diamond
♢  \diamondsuit  -  -  suit
♡  \heartsuit  -  -  suit
♣  \clubsuit  -  -  suit
♠  \spadesuit  -  -  suit
✓  \checkmark  checkmark  amssymb  tick yes
⎵  \quad  quad  -  space
§  \S  -  -  section  text
¶  \P  -  -  paragraph  text
©  \copyright  -  -  copyright  text
€  \texteuro{}  -  textcomp  euro currency  text
£  \pounds  -  -  pound currency  text
–  --  --  -  en dash range  text
—  ---  ---  -  em dash  text
`;

function parse(id: string, label: string, table: string): SymbolGroup {
  const symbols = table.trim().split('\n').map((line): MathSymbol => {
    const [char, latex, typst, pkg, words, text] = line.split(/ {2,}/);
    return {
      char: char!,
      latex: latex!,
      typst: !typst || typst === '-' ? char! : typst,
      pkg: !pkg || pkg === '-' ? null : pkg,
      words: words ?? '',
      text: text === 'text',
    };
  });
  return { id, label, symbols };
}

export const SYMBOL_GROUPS: SymbolGroup[] = [
  parse('greek', 'Greek', GREEK),
  parse('operators', 'Operators', OPERATORS),
  parse('relations', 'Relations', RELATIONS),
  parse('arrows', 'Arrows', ARROWS),
  parse('sets', 'Sets & logic', SETS),
  parse('delimiters', 'Delimiters', DELIMITERS),
  parse('accents', 'Accents & fonts', ACCENTS),
  parse('misc', 'Misc', MISC),
];

/** Symbols matching every word of the query, best first: names that start with it, then other hits. */
export function searchSymbols(query: string, groups = SYMBOL_GROUPS): MathSymbol[] {
  const q = query.trim().toLowerCase().replace(/^\\/, '');
  if (!q) return [];
  const parts = q.split(/\s+/);
  const scored: { s: MathSymbol; score: number; i: number }[] = [];
  groups.forEach((g) =>
    g.symbols.forEach((s) => {
      const latex = s.latex.toLowerCase().replace(/^\\/, '');
      const hay = `${s.char} ${latex} ${s.typst.toLowerCase()} ${s.words} ${g.label.toLowerCase()}`;
      if (!parts.every((p) => hay.includes(p))) return;
      const words = s.words.split(' ');
      const score = s.char === query.trim() ? 0 : latex === q ? 1 : latex.startsWith(q) ? 2 : words.includes(q) ? 3 : 4;
      scored.push({ s, score, i: scored.length });
    }),
  );
  return scored.sort((a, b) => a.score - b.score || a.i - b.i).map((x) => x.s);
}
