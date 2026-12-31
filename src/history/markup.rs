//! Conservative change markup for LaTeX, used for marked-up PDFs when `latexdiff` is missing.
//!
//! The result is the *new* source with additions wrapped in `\LLadd{…}` and deleted prose
//! inserted as `\LLdel{…}`; removing the markup gives back the new source exactly. Only text
//! whose structure is fully understood is marked word by word. Displayed math, floats, tables
//! and anything unknown are coloured as a whole, or left alone when even a group around them
//! could change what the document means (definitions, table rows, list items).

use std::collections::{HashMap, HashSet};

/// Commands of the markup, inserted before `\begin{document}`.
pub const PREAMBLE: &str = r"\makeatletter
\@ifpackageloaded{xcolor}{}{\@ifpackageloaded{color}{}{\usepackage{xcolor}}}
\@ifpackageloaded{ulem}{}{\IfFileExists{ulem.sty}{\usepackage[normalem]{ulem}}{}}
\definecolor{LLaddcolor}{rgb}{0,0.32,0.8}
\definecolor{LLdelcolor}{rgb}{0.78,0.05,0.05}
\DeclareRobustCommand{\LLcol}{\color{LLaddcolor}}
\DeclareRobustCommand{\LLadd}[1]{\leavevmode{\color{LLaddcolor}\ifdefined\uline\uline{#1}\else#1\fi}}
\DeclareRobustCommand{\LLdel}[1]{\leavevmode{\color{LLdelcolor}\ifdefined\sout\sout{#1}\else[#1]\fi}}
\DeclareRobustCommand{\LLaddc}[1]{\leavevmode{\color{LLaddcolor}#1}}
\DeclareRobustCommand{\LLdelc}[1]{\leavevmode{\color{LLdelcolor}#1}}
\@ifundefined{pdfstringdefDisableCommands}{}{\pdfstringdefDisableCommands{%
  \let\LLadd\@firstofone\let\LLaddc\@firstofone\let\LLdel\@gobble\let\LLdelc\@gobble\let\LLcol\@empty}}
\makeatother
";

/// How finely changes are marked.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Level {
    Words,
    /// Colour changed paragraphs; do not show deleted text.
    Paragraphs,
}

/// Commands the new version of the project defines or uses, so they may appear in markup.
#[derive(Default)]
pub struct Known {
    commands: HashSet<String>,
    /// Macros defined without arguments.
    macros: HashSet<String>,
    beamer: bool,
}

impl Known {
    pub fn learn(&mut self, tex: &str) {
        self.beamer |= tex.contains("{beamer}");
        let mut rest = tex;
        while let Some(i) = rest.find('\\') {
            rest = &rest[i + 1..];
            let name = control_word(rest);
            if name.is_empty() {
                rest = rest.get(1..).unwrap_or_else(|| {
                    let mut c = rest.chars();
                    c.next();
                    c.as_str()
                });
                continue;
            }
            if !self.commands.contains(name) {
                self.commands.insert(name.to_string());
            }
            rest = &rest[name.len()..];
            if matches!(
                name,
                "newcommand" | "renewcommand" | "providecommand" | "def"
            ) {
                let r = rest.trim_start_matches(['*', '{', ' ']);
                let Some(r) = r.strip_prefix('\\') else {
                    continue;
                };
                let defined = control_word(r);
                let after = r[defined.len()..].trim_start_matches(['}', ' ']);
                if !defined.is_empty() {
                    if after.starts_with('{') {
                        self.macros.insert(defined.to_string());
                    } else {
                        self.macros.remove(defined);
                    }
                }
            }
        }
    }

    fn all_known(&self, tex: &str) -> bool {
        let mut rest = tex;
        while let Some(i) = rest.find('\\') {
            rest = &rest[i + 1..];
            let name = control_word(rest);
            if name.is_empty() {
                let mut c = rest.chars();
                c.next();
                rest = c.as_str();
            } else if !self.commands.contains(name) && !MATH.contains(name) {
                return false;
            } else {
                rest = &rest[name.len()..];
            }
        }
        true
    }
}

pub struct Marked {
    pub text: String,
    /// Changes that are not visible in the PDF.
    pub skipped: usize,
}

/// A fixed set of names, separated by spaces.
struct Words(&'static str);

impl Words {
    fn contains(&self, name: &str) -> bool {
        self.0.split(' ').any(|w| w == name)
    }
}

const MATH: Words = Words(
    "alpha beta gamma delta epsilon varepsilon zeta eta theta lambda mu nu xi pi rho sigma tau \
     phi varphi chi psi omega Gamma Delta Theta Lambda Sigma Phi Psi Omega frac sqrt sum prod \
     int infty partial nabla cdot cdots ldots dots times leq geq le ge neq ne approx sim in \
     notin subset subseteq cup cap to rightarrow leftarrow Rightarrow mapsto forall exists \
     mathbf mathrm mathcal mathit mathsf hat bar tilde vec log exp min max lim sin cos left \
     right quad mid ell pm star circ",
);
/// Commands whose last argument is ordinary text.
const TEXT: Words = Words("emph textbf textit texttt textsc textsl textrm textsf underline mbox");
const HEADING: Words =
    Words("part chapter section subsection subsubsection paragraph subparagraph caption footnote");
const CITE: Words = Words(
    "cite citep citet citealp citealt parencite textcite autocite citeauthor citeyear footcite",
);
const REFER: Words = Words("ref eqref autoref cref Cref pageref nameref url href");
const SYMBOL: Words = Words(
    "ldots dots LaTeX TeX S P textbackslash textendash textemdash textasciitilde \
     textasciicircum textbar textless textgreater copyright pounds ss o O ae AE aa AA l L i j \
     oe OE quad qquad today",
);
const ACCENT: Words = Words("H c v u k r b d t");
/// Commands without arguments that print nothing but may stand inside a paragraph.
const PLAIN: Words = Words(
    "noindent centering medskip bigskip smallskip newpage clearpage maketitle tableofcontents \
     appendix item par newline linebreak pagebreak hfill vfill indent protect xspace sloppy \
     raggedright leavevmode cleardoublepage",
);
/// A group around these would hide a definition or break a list.
const NO_GROUP: Words = Words(
    "input include includeonly subfile import def gdef edef xdef let newcommand renewcommand \
     providecommand DeclareMathOperator newenvironment renewenvironment newtheorem newif \
     newcounter newlength setlength addtolength setcounter usepackage bibliography \
     bibliographystyle printbibliography appendix item makeatletter makeatother maketitle \
     tableofcontents twocolumn onecolumn pagestyle begingroup endgroup bgroup egroup title \
     author date lstset hypersetup newsavebox graphicspath bibitem newacronym sisetup tikzset \
     definecolor captionsetup",
);
const LISTS: Words = Words("itemize enumerate description");
/// Environments whose content is ordinary paragraphs.
const TRANSPARENT: Words = Words(
    "document itemize enumerate description abstract quote quotation center flushleft \
     flushright theorem lemma proof definition corollary proposition remark example claim acks \
     acknowledgments acknowledgements",
);
const VERBATIM: Words =
    Words("verbatim verbatim* Verbatim lstlisting minted comment filecontents filecontents* alltt");

fn control_word(s: &str) -> &str {
    let end = s
        .find(|c: char| !c.is_ascii_alphabetic())
        .unwrap_or(s.len());
    &s[..end]
}

/// The part of a line before an unescaped `%`.
fn code_of(line: &str) -> &str {
    let b = line.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'%' => return &line[..i],
            _ => i += 1,
        }
    }
    line
}

/// Byte offset of `needle` outside comments.
pub fn find_code(tex: &str, needle: &str) -> Option<usize> {
    let mut at = 0;
    for line in tex.split_inclusive('\n') {
        if let Some(i) = code_of(line).find(needle) {
            return Some(at + i);
        }
        at += line.len();
    }
    None
}

/// Splits a file into what comes before the document body, the body, and the rest.
fn split_body(tex: &str) -> (&str, &str, &str) {
    let Some(b) = find_code(tex, "\\begin{document}") else {
        return ("", tex, "");
    };
    let start = b + "\\begin{document}".len();
    let end = find_code(tex, "\\end{document}")
        .filter(|e| *e >= start)
        .unwrap_or(tex.len());
    (&tex[..start], &tex[start..end], &tex[end..])
}

/// End of the balanced group starting at `s[at]` (`{` or `[`), after its closing bracket.
fn group_end(s: &str, at: usize) -> Option<usize> {
    let b = s.as_bytes();
    let square = b[at] == b'[';
    let mut depth = 0usize;
    let mut i = at;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 1,
            b'%' => i += s[i..].find('\n')?,
            b'{' => depth += 1,
            b'}' => {
                depth = depth.checked_sub(1)?;
                if depth == 0 && !square {
                    return Some(i + 1);
                }
            }
            b']' if square && depth == 0 => return Some(i + 1),
            _ => {}
        }
        i += 1;
    }
    None
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Word,
    /// A word made of escapes or accents, too fragile for underlining.
    Escaped,
    Space,
    Tie,
    Math,
    Text,
    Heading,
    Cite,
    Refer,
    Symbol,
    Macro,
    Group,
    Comment,
    /// Anything else that is understood but never marked.
    Raw,
}

#[derive(Clone, Copy, Debug)]
struct Tok<'a> {
    kind: Kind,
    text: &'a str,
}

impl PartialEq for Tok<'_> {
    fn eq(&self, o: &Self) -> bool {
        self.kind == o.kind && (self.kind == Kind::Space || self.text == o.text)
    }
}

/// Splits prose into tokens, or `None` if anything in it is not safely understood.
fn tokens<'a>(s: &'a str, known: &Known) -> Option<Vec<Tok<'a>>> {
    let b = s.as_bytes();
    let mut out: Vec<Tok> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let start = i;
        let c = s[i..].chars().next()?;
        let kind = match c {
            c if c.is_whitespace() => {
                i += s[i..]
                    .find(|c: char| !c.is_whitespace())
                    .unwrap_or(s.len() - i);
                Kind::Space
            }
            '%' => {
                i += s[i..].find('\n').map_or(s.len() - i, |n| n + 1);
                Kind::Comment
            }
            '~' => {
                i += 1;
                Kind::Tie
            }
            '$' => {
                i += 1;
                loop {
                    match b.get(i)? {
                        b'\\' => i += 2,
                        b'$' => break,
                        _ => i += 1,
                    }
                }
                i += 1;
                if i - start == 2 {
                    return None;
                }
                Kind::Math
            }
            '\\' => {
                let (kind, end) = command(s, i, known)?;
                i = end;
                kind
            }
            '{' => {
                let mut before = out.iter().rev();
                if before.next().is_some_and(|t| t.kind == Kind::Space)
                    && before.next().is_some_and(|t| t.text.starts_with('\\'))
                {
                    return None;
                }
                i = group_end(s, i)?;
                Kind::Group
            }
            '}' | '&' | '#' | '^' | '_' => return None,
            c if c.is_alphanumeric() => {
                i += s[i..]
                    .find(|c: char| !(c.is_alphanumeric() || c == '\'' || c == '-'))
                    .unwrap_or(s.len() - i);
                Kind::Word
            }
            c => {
                i += c.len_utf8();
                Kind::Word
            }
        };
        out.push(Tok {
            kind,
            text: &s[start..i],
        });
    }
    Some(out)
}

/// Classifies the command at `s[at]` and finds its end, arguments included.
fn command(s: &str, at: usize, known: &Known) -> Option<(Kind, usize)> {
    let b = s.as_bytes();
    let rest = &s[at + 1..];
    let name = control_word(rest);
    if name.is_empty() {
        let c = rest.chars().next()?;
        let mut end = at + 1 + c.len_utf8();
        return match c {
            '%' | '&' | '_' | '$' | '#' | '{' | '}' => Some((Kind::Escaped, end)),
            ' ' | '-' | ',' | ';' | '/' | '!' | ':' | '@' | '\n' => Some((Kind::Raw, end)),
            '\'' | '"' | '^' | '~' | '`' | '=' | '.' => {
                match b.get(end)? {
                    b'{' => end = group_end(s, end)?,
                    b'\\' => end += 1 + control_word(&s[end + 1..]).len().max(1),
                    _ => end += s[end..].chars().next()?.len_utf8(),
                }
                Some((Kind::Escaped, end))
            }
            '(' => {
                let close = s[end..].find("\\)")?;
                Some((Kind::Math, end + close + 2))
            }
            '\\' => {
                if b.get(end) == Some(&b'*') {
                    end += 1;
                }
                if b.get(end) == Some(&b'[') {
                    end = group_end(s, end)?;
                }
                Some((Kind::Raw, end))
            }
            _ => None,
        };
    }
    let mut end = at + 1 + name.len();
    if matches!(name, "begin" | "end" | "verb" | "lstinline") {
        return None;
    }
    if b.get(end) == Some(&b'*') {
        end += 1;
    }
    let mut args = 0;
    while let Some(b'[' | b'{') = b.get(end) {
        let takes_text =
            matches!(b[end], b'[') && (SYMBOL.contains(name) || known.macros.contains(name));
        if takes_text {
            break;
        }
        args += usize::from(b[end] == b'{');
        end = group_end(s, end)?;
    }
    let has = |list: Words| list.contains(name);
    let kind = if args > 0 {
        if has(TEXT) {
            Kind::Text
        } else if has(HEADING) {
            Kind::Heading
        } else if has(CITE) {
            Kind::Cite
        } else if has(REFER) {
            Kind::Refer
        } else if has(ACCENT) {
            Kind::Escaped
        } else if has(SYMBOL) {
            Kind::Symbol
        } else if known.macros.contains(name) {
            Kind::Macro
        } else {
            Kind::Raw
        }
    } else if has(SYMBOL) {
        Kind::Symbol
    } else if has(PLAIN) {
        Kind::Raw
    } else if known.macros.contains(name) {
        Kind::Macro
    } else {
        return None;
    };
    Some((kind, end))
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Op {
    Keep,
    Del,
    Add,
}

/// Myers' shortest edit script. Returns `None` when the sides differ in more than `max` places.
fn edit_script<T: PartialEq>(a: &[T], b: &[T], max: usize) -> Option<Vec<Op>> {
    let pre = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let suf = a[pre..]
        .iter()
        .rev()
        .zip(b[pre..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let (x, y) = (&a[pre..a.len() - suf], &b[pre..b.len() - suf]);
    let (n, m) = (x.len() as isize, y.len() as isize);
    let limit = (n + m).min(max as isize);
    let off = limit + 1;
    let mut v = vec![0isize; (2 * limit + 3) as usize];
    let mut trace: Vec<Vec<isize>> = Vec::new();
    let mut found = false;
    'outer: for d in 0..=limit {
        trace.push(v[(off - d - 1).max(0) as usize..=(off + d + 1) as usize].to_vec());
        for k in (-d..=d).step_by(2) {
            let i = (off + k) as usize;
            let mut px = if k == -d || (k != d && v[i - 1] < v[i + 1]) {
                v[i + 1]
            } else {
                v[i - 1] + 1
            };
            let mut py = px - k;
            while px < n && py < m && x[px as usize] == y[py as usize] {
                px += 1;
                py += 1;
            }
            v[i] = px;
            if px >= n && py >= m {
                found = true;
                break 'outer;
            }
        }
    }
    if !found {
        return None;
    }
    let mut ops = vec![Op::Keep; suf];
    let (mut px, mut py) = (n, m);
    for (d, v) in trace.iter().enumerate().rev() {
        let d = d as isize;
        let at = |k: isize| v[(k + d + 1) as usize];
        let k = px - py;
        let prev_k = if k == -d || (k != d && at(k - 1) < at(k + 1)) {
            k + 1
        } else {
            k - 1
        };
        let (qx, qy) = if d == 0 {
            (0, 0)
        } else {
            (at(prev_k), at(prev_k) - prev_k)
        };
        while px > qx && py > qy {
            ops.push(Op::Keep);
            px -= 1;
            py -= 1;
        }
        if d > 0 {
            ops.push(if prev_k == k + 1 { Op::Add } else { Op::Del });
        }
        (px, py) = (qx, qy);
    }
    ops.extend(std::iter::repeat_n(Op::Keep, pre));
    ops.reverse();
    Some(ops)
}

/// The edit script, or "replace everything" for inputs that are too different.
fn script<T: PartialEq>(a: &[T], b: &[T]) -> Vec<Op> {
    edit_script(a, b, 1500).unwrap_or_else(|| {
        let mut ops = vec![Op::Del; a.len()];
        ops.extend(std::iter::repeat_n(Op::Add, b.len()));
        ops
    })
}

fn plain(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Cite keys and the like, reduced to characters that typeset anywhere.
fn printable(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || ",:-. ".contains(c) {
                c
            } else {
                ' '
            }
        })
        .collect()
}

/// `\name[opt]{last}` → (`\name[opt]{`, `last`).
fn last_arg(cmd: &str) -> Option<(&str, &str)> {
    let mut i = 1 + control_word(cmd.get(1..)?).len();
    let mut open = None;
    let b = cmd.as_bytes();
    while i < b.len() {
        if matches!(b[i], b'{' | b'[') {
            if b[i] == b'{' {
                open = Some(i);
            }
            i = group_end(cmd, i)?;
        } else {
            i += 1;
        }
    }
    let open = open?;
    Some((&cmd[..=open], &cmd[open + 1..cmd.len() - 1]))
}

struct Marker<'a> {
    known: &'a Known,
}

impl Marker<'_> {
    /// Splits off leading and trailing spaces and wraps the rest.
    fn wrap(out: &mut String, run: &mut String, cmd: &str) {
        if run.trim().is_empty() {
            out.push_str(run);
        } else {
            let lead = run.len() - run.trim_start().len();
            let end = run.trim_end().len();
            out.push_str(&run[..lead]);
            out.push_str(cmd);
            out.push('{');
            out.push_str(&run[lead..end]);
            out.push('}');
            out.push_str(&run[end..]);
        }
        run.clear();
    }

    fn added(&self, toks: &[Tok]) -> String {
        let mut out = String::new();
        let mut run = String::new();
        for t in toks {
            match t.kind {
                Kind::Word | Kind::Space | Kind::Tie => {
                    run.push_str(t.text);
                    continue;
                }
                _ => Self::wrap(&mut out, &mut run, "\\LLadd"),
            }
            match t.kind {
                Kind::Raw | Kind::Comment | Kind::Group => out.push_str(t.text),
                Kind::Heading => match last_arg(t.text) {
                    Some((head, arg)) => {
                        out.push_str(&format!("{head}\\LLaddc{{{arg}}}}}"));
                    }
                    None => out.push_str(t.text),
                },
                _ => out.push_str(&format!("\\LLaddc{{{}}}", t.text)),
            }
        }
        Self::wrap(&mut out, &mut run, "\\LLadd");
        out
    }

    /// Deleted tokens as inert text: nothing that defines, labels or breaks the page survives.
    fn deleted(&self, toks: &[Tok]) -> String {
        let mut out = String::new();
        let mut run = String::new();
        for t in toks {
            match t.kind {
                Kind::Word | Kind::Tie => {
                    run.push_str(t.text);
                    continue;
                }
                Kind::Space => {
                    run.push(' ');
                    continue;
                }
                Kind::Raw | Kind::Comment | Kind::Group => continue,
                _ => Self::wrap(&mut out, &mut run, "\\LLdel"),
            }
            let shown = match t.kind {
                Kind::Math if self.known.all_known(t.text) => t.text.replace('\n', " "),
                Kind::Math => "[formula]".into(),
                Kind::Cite => last_arg(t.text)
                    .map(|(_, a)| format!("[{}]", printable(a)))
                    .unwrap_or_default(),
                Kind::Refer => "[ref]".into(),
                Kind::Escaped => t.text.into(),
                Kind::Symbol => t.text.into(),
                Kind::Macro if self.known.all_known(t.text) => t.text.into(),
                Kind::Heading if t.text.starts_with("\\footnote") => "[note]".into(),
                Kind::Text | Kind::Heading => {
                    let inner = last_arg(t.text).and_then(|(_, a)| tokens(a, self.known));
                    if let Some(inner) = inner {
                        out.push_str(&self.deleted(&inner));
                    }
                    continue;
                }
                _ => continue,
            };
            out.push_str(&format!("\\LLdelc{{{shown}}}"));
        }
        Self::wrap(&mut out, &mut run, "\\LLdel");
        out
    }

    /// Word-level markup of `new` against `old`; `None` if either side is not plain prose.
    fn words(&self, old: &str, new: &str) -> Option<String> {
        let a = tokens(old, self.known)?;
        let b = tokens(new, self.known)?;
        let mut ops = script(&a, &b);
        absorb_islands(&mut ops, &b);
        let mut out = String::new();
        let (mut i, mut j) = (0, 0);
        let mut at = 0;
        while at < ops.len() {
            if ops[at] == Op::Keep {
                out.push_str(b[j].text);
                i += 1;
                j += 1;
                at += 1;
                continue;
            }
            let (i0, j0) = (i, j);
            while at < ops.len() && ops[at] != Op::Keep {
                if ops[at] == Op::Del {
                    i += 1;
                } else {
                    j += 1;
                }
                at += 1;
            }
            self.change(&mut out, &a[i0..i], &b[j0..j]);
        }
        Some(out)
    }

    fn change(&self, out: &mut String, del: &[Tok], add: &[Tok]) {
        if let ([d], [n]) = (del, add)
            && d.kind == n.kind
            && matches!(d.kind, Kind::Text | Kind::Heading)
            && let (Some((dh, da)), Some((nh, na))) = (last_arg(d.text), last_arg(n.text))
            && dh == nh
            && let Some(inner) = self.words(da, na)
        {
            out.push_str(nh);
            out.push_str(&inner);
            out.push('}');
            return;
        }
        let gone = self.deleted(del);
        out.push_str(&gone);
        let new = self.added(add);
        if !gone.trim().is_empty()
            && !gone.ends_with(' ')
            && new.starts_with("\\LLadd")
            && del.iter().any(|t| t.kind == Kind::Space)
        {
            out.push(' ');
        }
        out.push_str(&new);
    }
}

/// Turns lone spaces and punctuation kept between two changes into part of the change, so a
/// rewritten sentence reads as one deletion and one insertion.
fn absorb_islands(ops: &mut Vec<Op>, new: &[Tok]) {
    let mut out: Vec<Op> = Vec::with_capacity(ops.len());
    let mut j = 0;
    let mut at = 0;
    while at < ops.len() {
        if ops[at] != Op::Keep {
            j += usize::from(ops[at] == Op::Add);
            out.push(ops[at]);
            at += 1;
            continue;
        }
        let len = ops[at..].iter().take_while(|o| **o == Op::Keep).count();
        let inner = at > 0 && at + len < ops.len();
        let trivial = new[j..j + len].iter().all(|t| {
            t.kind == Kind::Space
                || (t.kind == Kind::Word && !t.text.starts_with(char::is_alphanumeric))
        });
        for _ in 0..len {
            if inner && trivial {
                out.extend([Op::Del, Op::Add]);
            } else {
                out.push(Op::Keep);
            }
        }
        j += len;
        at += len;
    }
    *ops = out;
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum BlockKind {
    Prose,
    /// A complete environment or display formula.
    Opaque,
    /// `\begin`/`\end` of a transparent environment, comments.
    Structure,
    Blank,
}

#[derive(Debug)]
struct Block<'a> {
    kind: BlockKind,
    text: &'a str,
    key: String,
    /// Paragraph text may be inserted before this block (not between `\begin{itemize}` and the
    /// first `\item`).
    open: bool,
    in_list: bool,
}

impl PartialEq for Block<'_> {
    fn eq(&self, o: &Self) -> bool {
        self.kind == o.kind && self.key == o.key
    }
}

impl Block<'_> {
    fn is_item(&self) -> bool {
        self.text.trim_start().starts_with("\\item")
    }
}

/// Environments opened (`true`) and closed on a line, display math included as `[` and `$$`.
fn environments(code: &str) -> Vec<(bool, String)> {
    let b = code.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    let mut math = false;
    while i < b.len() {
        match b[i] {
            b'\\' => {
                let rest = &code[i + 1..];
                let name = control_word(rest);
                if name == "begin" || name == "end" {
                    let arg = rest[name.len()..].trim_start();
                    if let Some(env) = arg.strip_prefix('{').and_then(|a| a.split('}').next()) {
                        out.push((name == "begin", env.to_string()));
                    }
                } else if rest.starts_with('[') {
                    out.push((true, "[".into()));
                } else if rest.starts_with(']') {
                    out.push((false, "[".into()));
                }
                i += 1 + name
                    .len()
                    .max(rest.chars().next().map_or(0, char::len_utf8));
            }
            b'$' if b.get(i + 1) == Some(&b'$') && !math => {
                out.push((true, "$$".into()));
                i += 2;
            }
            b'$' => {
                math = !math;
                i += 1;
            }
            _ => i += 1,
        }
    }
    out
}

/// Cuts a line around `\begin`/`\end` of transparent environments, so `\begin{abstract}We …`
/// yields the environment and the prose separately.
fn cut_line(line: &str) -> Vec<&str> {
    let code = code_of(line);
    let mut out = Vec::new();
    let mut last = 0;
    let mut i = 0;
    while let Some(p) = code[i..].find('\\').map(|p| p + i) {
        let rest = &code[p + 1..];
        let name = control_word(rest);
        i = p
            + 1
            + name
                .len()
                .max(rest.chars().next().map_or(0, char::len_utf8));
        if (name != "begin" && name != "end") || code.as_bytes().get(i) != Some(&b'{') {
            continue;
        }
        let Some(mut end) = group_end(code, i) else {
            break;
        };
        if !TRANSPARENT.contains(&code[i + 1..end - 1]) {
            i = end;
            continue;
        }
        if name == "begin"
            && code.as_bytes().get(end) == Some(&b'[')
            && let Some(e) = group_end(code, end)
        {
            end = e;
        }
        if !code[last..p].trim().is_empty() {
            out.push(&line[last..p]);
            last = p;
        }
        if !code[end..].trim().is_empty() {
            out.push(&line[last..end]);
            last = end;
        }
        i = end;
    }
    if last < line.len() {
        out.push(&line[last..]);
    }
    out
}

/// Splits a document body into blocks, or `None` if its environments do not nest.
fn blocks<'a>(body: &'a str) -> Option<Vec<Block<'a>>> {
    let mut out: Vec<Block> = Vec::new();
    let base = body.as_ptr() as usize;
    let mut transparent: Vec<(String, bool)> = Vec::new();
    let mut opaque: Vec<String> = Vec::new();
    let mut cur: Option<(BlockKind, usize, bool, bool)> = None;
    let mut pos = 0;
    let state = |t: &[(String, bool)]| match t.last() {
        Some((env, item)) if LISTS.contains(env) => (*item, true),
        _ => (true, false),
    };
    let push = |out: &mut Vec<Block<'a>>, (kind, start, open, in_list), end: usize| {
        let text = &body[start..end];
        out.push(Block {
            kind,
            text,
            key: plain(text),
            open,
            in_list,
        });
    };
    for line in body.split_inclusive('\n') {
        for part in cut_line(line) {
            let start = part.as_ptr() as usize - base;
            pos = start + part.len();
            if let Some(env) = opaque.last()
                && VERBATIM.contains(env)
                && !part.contains(&format!("\\end{{{env}}}"))
            {
                continue;
            }
            let code = code_of(part);
            let envs = environments(code);
            let (open, in_list) = state(&transparent);
            if opaque.is_empty() && code.trim().is_empty() {
                if part.trim().is_empty() {
                    if let Some(c) = cur.take() {
                        push(&mut out, c, start);
                    }
                    push(&mut out, (BlockKind::Blank, start, open, in_list), pos);
                } else if cur.is_none() {
                    push(&mut out, (BlockKind::Structure, start, open, in_list), pos);
                }
                continue;
            }
            if opaque.is_empty()
                && let [(begin, env)] = &envs[..]
                && TRANSPARENT.contains(env)
            {
                if let Some(c) = cur.take() {
                    push(&mut out, c, start);
                }
                push(&mut out, (BlockKind::Structure, start, open, in_list), pos);
                if *begin {
                    transparent.push((env.clone(), false));
                } else if transparent.pop().is_none_or(|(e, _)| e != *env) {
                    return None;
                }
                continue;
            }
            if opaque.is_empty() {
                let text = part.trim_start();
                let fresh = !envs.is_empty()
                    || text.starts_with("\\item")
                    || text.strip_prefix('\\').is_some_and(|t| {
                        let name = control_word(t);
                        HEADING.contains(name) && !matches!(name, "caption" | "footnote")
                    });
                if fresh && let Some(c) = cur.take() {
                    push(&mut out, c, start);
                }
                if cur.is_none() {
                    let kind = if envs.is_empty() {
                        BlockKind::Prose
                    } else {
                        BlockKind::Opaque
                    };
                    cur = Some((kind, start, open, in_list));
                }
                if text.starts_with("\\item")
                    && let Some(t) = transparent.last_mut()
                {
                    t.1 = true;
                }
            }
            for (begin, env) in envs {
                let toggles = env == "$$" && opaque.last().is_some_and(|e| e == "$$");
                if begin && !toggles {
                    opaque.push(env);
                } else if opaque.pop().is_none_or(|e| e != env) {
                    return None;
                }
            }
            if opaque.is_empty()
                && let Some(c) = cur
                && c.0 == BlockKind::Opaque
            {
                push(&mut out, c, pos);
                cur = None;
            }
        }
    }
    if !opaque.is_empty() || !transparent.is_empty() {
        return None;
    }
    if let Some(c) = cur {
        push(&mut out, c, pos);
    }
    Some(out)
}

/// Share of words two texts have in common, from 0 to 1.
fn similarity(a: &str, b: &str) -> f64 {
    let mut counts: HashMap<&str, i32> = HashMap::new();
    let mut total = 0;
    for w in a.split_whitespace() {
        *counts.entry(w).or_default() += 1;
        total += 1;
    }
    let mut common = 0;
    for w in b.split_whitespace() {
        total += 1;
        if let Some(n) = counts.get_mut(w)
            && *n > 0
        {
            *n -= 1;
            common += 1;
        }
    }
    if total == 0 {
        0.0
    } else {
        f64::from(2 * common) / f64::from(total)
    }
}

/// Pairs rewritten blocks in order, maximising similarity; `None` for a block with no partner.
fn pair(old: &[&Block], new: &[&Block]) -> Vec<Option<usize>> {
    let (n, m) = (old.len(), new.len());
    let mut res = vec![None; m];
    if n == 0 || m == 0 || n * m > 10_000 {
        return res;
    }
    let score = |i: usize, j: usize| {
        let (a, b) = (old[i], new[j]);
        if a.kind != b.kind || a.is_item() != b.is_item() || a.kind == BlockKind::Structure {
            return 0.0;
        }
        let s = similarity(&a.key, &b.key);
        if s >= 0.3 { s } else { 0.0 }
    };
    let mut best = vec![vec![0.0f64; m + 1]; n + 1];
    let mut scores = vec![vec![0.0f64; m]; n];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            scores[i][j] = score(i, j);
            let take = if scores[i][j] > 0.0 {
                scores[i][j] + best[i + 1][j + 1]
            } else {
                0.0
            };
            best[i][j] = take.max(best[i + 1][j]).max(best[i][j + 1]);
        }
    }
    let (mut i, mut j) = (0, 0);
    while i < n && j < m {
        if best[i][j] == best[i + 1][j] {
            i += 1;
        } else if best[i][j] == best[i][j + 1] {
            j += 1;
        } else {
            res[j] = Some(i);
            i += 1;
            j += 1;
        }
    }
    res
}

/// Colours a whole block, or `None` when a group around it would not be safe.
fn colour(b: &Block) -> Option<String> {
    let mut rest = b.text;
    while let Some(i) = rest.find('\\') {
        rest = &rest[i + 1..];
        let name = control_word(rest);
        if NO_GROUP.contains(name) && !(name == "item" && b.kind == BlockKind::Opaque) {
            return None;
        }
        let mut c = rest.chars();
        c.next();
        rest = if name.is_empty() {
            c.as_str()
        } else {
            &rest[name.len()..]
        };
    }
    if b.kind == BlockKind::Prose {
        let mut depth = 0i32;
        let mut chars = b.text.lines().flat_map(|l| code_of(l).chars());
        while let Some(c) = chars.next() {
            match c {
                '\\' => {
                    chars.next();
                }
                '{' => depth += 1,
                '}' if depth == 0 => return None,
                '}' => depth -= 1,
                '&' | '#' => return None,
                _ => {}
            }
        }
        if depth != 0 {
            return None;
        }
    }
    let last = b.text.rsplit('\n').next().unwrap_or("");
    let newline = if code_of(last) == last { "" } else { "\n" };
    Some(format!("{{\\LLcol%\n{}{newline}}}%\n", b.text))
}

/// Marks what changed from `old` to `new` (the contents of one file).
pub fn mark(old: &str, new: &str, known: &Known, level: Level) -> Marked {
    let (_, old_body, _) = split_body(old);
    let (before, body, after) = split_body(new);
    let (Some(a), Some(b)) = (blocks(old_body), blocks(body)) else {
        return Marked {
            text: new.to_string(),
            skipped: usize::from(old != new),
        };
    };
    let marker = Marker { known };
    let old: Vec<&Block> = a.iter().filter(|b| b.kind != BlockKind::Blank).collect();
    let fresh: Vec<&Block> = b.iter().filter(|b| b.kind != BlockKind::Blank).collect();
    let ops = script(&old, &fresh);
    let mut plan: HashMap<usize, String> = HashMap::new();
    let mut skipped = 0;
    let mut mark_change = |del: &[&Block], add: &[&Block], next: Option<&Block>| {
        let pairs = pair(del, add);
        let mut done = 0;
        for (slot, block) in add.iter().map(|b| Some(*b)).chain([None]).enumerate() {
            let partner = pairs.get(slot).copied().flatten();
            let gone = pairs[slot.min(add.len())..]
                .iter()
                .find_map(|p| *p)
                .unwrap_or(del.len());
            let place = block.or(next);
            let (open, in_list) = place.map_or((true, false), |p| (p.open, p.in_list));
            let mut text = String::new();
            for d in &del[done..gone.max(done)] {
                if d.kind == BlockKind::Structure {
                    continue;
                }
                let fits = if d.is_item() { in_list } else { open };
                let shown = if level == Level::Words && fits && !known.beamer {
                    removed(&marker, d)
                } else {
                    None
                };
                match shown {
                    Some(s) => text.push_str(&s),
                    None => skipped += 1,
                }
            }
            done = gone.max(done) + usize::from(partner.is_some());
            if let Some(block) = block {
                let words = if level == Level::Words && block.kind == BlockKind::Prose {
                    match partner {
                        Some(p) => marker.words(del[p].text, block.text),
                        None => tokens(block.text, known).map(|t| marker.added(&t)),
                    }
                } else {
                    None
                };
                let shown = match block.kind {
                    BlockKind::Structure => None,
                    _ => words.or_else(|| colour(block)),
                };
                if shown.is_none() && block.kind != BlockKind::Structure {
                    skipped += 1;
                }
                text.push_str(shown.as_deref().unwrap_or(block.text));
                plan.insert(block.text.as_ptr() as usize, text);
            } else if !text.is_empty() {
                let key = next.map_or(usize::MAX, |n| n.text.as_ptr() as usize);
                plan.insert(key, text + next.map_or("", |n| n.text));
            }
        }
    };
    let (mut i, mut j, mut at) = (0, 0, 0);
    while at < ops.len() {
        if ops[at] == Op::Keep {
            i += 1;
            j += 1;
            at += 1;
            continue;
        }
        let (i0, j0) = (i, j);
        while at < ops.len() && ops[at] != Op::Keep {
            if ops[at] == Op::Del {
                i += 1;
            } else {
                j += 1;
            }
            at += 1;
        }
        mark_change(&old[i0..i], &fresh[j0..j], fresh.get(j).copied());
    }
    let mut text = String::with_capacity(new.len() * 2);
    text.push_str(before);
    for block in &b {
        match plan.get(&(block.text.as_ptr() as usize)) {
            Some(s) => text.push_str(s),
            None => text.push_str(block.text),
        }
    }
    if let Some(s) = plan.get(&usize::MAX) {
        text.push('\n');
        text.push_str(s);
    }
    text.push_str(after);
    Marked { text, skipped }
}

/// A deleted block as a paragraph of its own (or a list item), or `None` if it cannot be shown.
fn removed(marker: &Marker, block: &Block) -> Option<String> {
    let inner = match block.kind {
        BlockKind::Prose => marker.deleted(&tokens(block.text, marker.known)?),
        _ => {
            let env = environments(code_of(block.text.lines().next()?))
                .into_iter()
                .next()?
                .1;
            let what = match env.trim_end_matches('*') {
                "figure" | "wrapfigure" => "figure",
                "table" | "tabular" | "longtable" => "table",
                "equation" | "align" | "gather" | "multline" | "[" | "$$" => "formula",
                _ => "block",
            };
            format!("\\LLdelc{{[{what} removed]}}")
        }
    };
    if inner.trim().is_empty() {
        return None;
    }
    let item = if block.is_item() { "\\item " } else { "" };
    Some(format!("{item}{}\n\n", inner.trim()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn known(tex: &str) -> Known {
        let mut k = Known::default();
        k.learn(tex);
        k
    }

    fn words(old: &str, new: &str) -> String {
        mark(old, new, &known(new), Level::Words).text
    }

    /// Removes the markup, which must give back the new source (up to whitespace).
    fn unmark(s: &str) -> String {
        let mut out = String::new();
        let mut i = 0;
        while i < s.len() {
            let rest = &s[i..];
            if let Some(n) = ["\\LLdelc", "\\LLdel"]
                .iter()
                .find(|n| rest.starts_with(**n))
            {
                i = group_end(s, i + n.len()).unwrap();
            } else if let Some(n) = ["\\LLaddc", "\\LLadd"]
                .iter()
                .find(|n| rest.starts_with(**n))
            {
                let end = group_end(s, i + n.len()).unwrap();
                out.push_str(&unmark(&s[i + n.len() + 1..end - 1]));
                i = end;
            } else if rest.starts_with("{\\LLcol%\n") {
                let end = group_end(s, i).unwrap();
                out.push_str(&unmark(&s[i + 9..end - 1]));
                i = end + 2;
            } else {
                let c = rest.chars().next().unwrap();
                out.push(c);
                i += c.len_utf8();
            }
        }
        plain(&out)
    }

    #[test]
    fn edit_scripts() {
        let ops = |a: &str, b: &str| {
            let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
            let ops = script(&a, &b);
            let (mut i, mut j) = (0, 0);
            let mut changes = 0;
            for o in &ops {
                match o {
                    Op::Keep => {
                        assert_eq!(a[i], b[j]);
                        i += 1;
                        j += 1;
                    }
                    Op::Del => i += 1,
                    Op::Add => j += 1,
                }
                changes += usize::from(*o != Op::Keep);
            }
            assert_eq!((i, j), (a.len(), b.len()));
            changes
        };
        assert_eq!(ops("", ""), 0);
        assert_eq!(ops("abc", ""), 3);
        assert_eq!(ops("", "abc"), 3);
        assert_eq!(ops("abcabba", "cbabac"), 5);
        assert_eq!(ops("kitten sitting", "sitting kitten"), 10);
        assert_eq!(ops("xaxbxc", "abc"), 3);
    }

    #[test]
    fn marks_words() {
        assert_eq!(
            words("We use a big model here.\n", "We use a small model here.\n"),
            "We use a \\LLdel{big}\\LLadd{small} model here.\n"
        );
        assert_eq!(words("same text\n", "same\ntext\n"), "same\ntext\n");
        assert_eq!(
            words("See \\cite{a_b}.\n", "See $x_1$.\n"),
            "See \\LLdelc{[a b]}\\LLaddc{$x_1$}.\n"
        );
        assert_eq!(
            words("\\section{Old title}\n", "\\section{New title}\n"),
            "\\section{\\LLdel{Old}\\LLadd{New} title}\n"
        );
    }

    #[test]
    fn deleted_text_is_inert() {
        let new = "Kept paragraph.\n\nEnd.\n";
        let old = "Kept paragraph.\n\nGone \\label{x} with $\\mymacro$ and \\ref{y}.\n\nEnd.\n";
        let out = words(old, new);
        assert!(!out.contains("\\label") && !out.contains("\\mymacro") && !out.contains("\\ref"));
        assert!(
            out.contains("\\LLdel{Gone") && out.contains("[formula]"),
            "{out}"
        );
        assert_eq!(unmark(&out), plain(new));
    }

    #[test]
    fn unsafe_parts_are_not_split() {
        let table = |x: &str| format!("\\begin{{tabular}}{{ll}}\na & {x} \\\\\n\\end{{tabular}}\n");
        let out = words(&table("1"), &table("2"));
        assert!(out.starts_with("{\\LLcol%\n\\begin{tabular}"), "{out}");
        let m = mark(
            "a & 1 \\\\\n",
            "a & 2 \\\\\n",
            &Known::default(),
            Level::Words,
        );
        assert_eq!((m.text.as_str(), m.skipped), ("a & 2 \\\\\n", 1));
        let def = "\\newcommand{\\x}[1]{y#1}\n";
        assert_eq!(words("old\n", def), format!("\\LLdel{{old}}\n\n{def}"));
        let v = "\\begin{verbatim}\n% \\end{itemize} $\n\\end{verbatim}\n";
        assert!(words("", v).contains(v));
        assert_eq!(words("a\n", "\\begin{foo}\nb\n"), "\\begin{foo}\nb\n");
        let skip = words("\\hskip 2pt x\n", "\\hskip 3pt x\n");
        assert!(!skip.contains("\\LLdel{2pt}"), "{skip}");
    }

    #[test]
    fn lists_stay_valid() {
        let old = "\\begin{itemize}\n  \\item one\n  \\item two\n\\end{itemize}\n";
        let new = "\\begin{itemize}\n  \\item two\n  \\item three\n\\end{itemize}\n";
        let out = words(old, new);
        assert!(
            out.starts_with("\\begin{itemize}\n\\item \\LLdel{one}"),
            "{out}"
        );
        assert_eq!(
            unmark(&out).replace("\\item \\item", "\\item"),
            plain(new),
            "{out}"
        );
        assert!(
            out.contains("\\LLadd{three}") && out.contains("\\LLdel{one}"),
            "{out}"
        );
    }

    /// Compiles a document exercising the constructs papers use, at both levels.
    #[test]
    fn marked_documents_compile() {
        if !std::process::Command::new("pdflatex")
            .arg("--version")
            .output()
            .is_ok_and(|o| o.status.success())
        {
            return;
        }
        let old = include_str!("testdata/old.tex");
        let new = include_str!("testdata/new.tex");
        let k = known(new);
        for level in [Level::Words, Level::Paragraphs] {
            let dir =
                std::env::temp_dir().join(format!("ll-markup-{}", crate::util::random_token(8)));
            std::fs::create_dir_all(&dir).unwrap();
            for (name, a, b) in [("fwd", old, new), ("back", new, old), ("all", "", new)] {
                let m = mark(a, b, &k, level);
                assert_eq!(
                    unmark(&m.text)
                        .replace(char::is_whitespace, "")
                        .replace("\\item\\item", "\\item"),
                    b.replace(char::is_whitespace, "")
                        .replace("\\item\\item", "\\item"),
                    "{name} {level:?}\n{}",
                    m.text
                );
                let at = find_code(&m.text, "\\begin{document}").unwrap();
                let tex = format!("{}{PREAMBLE}{}", &m.text[..at], &m.text[at..]);
                std::fs::write(dir.join(format!("{name}.tex")), &tex).unwrap();
                let run = std::process::Command::new("pdflatex")
                    .args(["-interaction=nonstopmode", "-halt-on-error", name])
                    .current_dir(&dir)
                    .output()
                    .unwrap();
                assert!(
                    run.status.success(),
                    "{name} {level:?}\n{}\n{tex}",
                    String::from_utf8_lossy(&run.stdout)
                );
            }
            std::fs::remove_dir_all(dir).unwrap();
        }
    }
}
