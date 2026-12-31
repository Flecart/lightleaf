//! Word counts for LaTeX, Typst and Markdown projects, in the spirit of texcount.
//!
//! Words are split at white space, `~` and dashes, so "state-of-the-art" is one word. They are
//! counted apart as text, headings, captions and notes (footnotes); formulas are counted but
//! hold no words. Preambles, tables, code, bibliographies and macro definitions do not count.
//! `%TC:ignore` … `%TC:endignore` leaves a passage out.
//!
//! `frontend/src/editor/wordCount.ts` is the same scanner for the live count in the status bar.
//! `e2e/fixtures/wordcount.json` is checked against both: change them together.

use crate::{
    auth::User,
    collab::flush_project,
    compile::{main_dir, project_path, resolve_document, resolve_typst},
    error::{AppError, AppResult},
    files::walk,
    markdown::is_page,
    state::{Role, SharedState},
    util::{clean_rel_path, now},
};
use axum::{
    Json,
    extract::{Path, Query, State},
};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

#[derive(Serialize, Default, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    text: u32,
    headers: u32,
    captions: u32,
    /// Footnotes, endnotes and margin notes.
    notes: u32,
    heading_count: u32,
    float_count: u32,
    inline_math: u32,
    display_math: u32,
}

impl Counts {
    fn add(&mut self, o: &Counts) {
        self.text += o.text;
        self.headers += o.headers;
        self.captions += o.captions;
        self.notes += o.notes;
        self.heading_count += o.heading_count;
        self.float_count += o.float_count;
        self.inline_math += o.inline_math;
        self.display_math += o.display_math;
    }
}

/// Which counter a word goes to. Float bodies (table cells, text in figures) are not counted.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Ctx {
    Text,
    Header,
    Caption,
    Note,
    Float,
}

#[derive(Serialize, Debug)]
pub struct Section {
    title: String,
    /// 0 for a part, 1 for a chapter, 2 for a section, …
    level: u8,
    file: String,
    line: usize,
    /// Words up to the next heading of any level.
    counts: Counts,
}

#[derive(Serialize, Debug)]
pub struct FileCount {
    path: String,
    counts: Counts,
}

/// Looks up project files for `\input` and `#include`: (including file, name) → path and text.
type Loader<'a> = dyn Fn(&str, &str) -> Option<(String, String)> + 'a;

/// A whole-file scanner, one per format.
type Scan<'a> = fn(&mut Counter<'a>, &[char], Ctx);

const MAX_FILES: usize = 500;
const MAX_DEPTH: usize = 40;
const TIME_LIMIT: Duration = Duration::from_millis(if cfg!(test) { 300 } else { 3000 });

struct Counter<'a> {
    load: &'a Loader<'a>,
    files: Vec<FileCount>,
    sections: Vec<Section>,
    missing: Vec<String>,
    /// Files being read, outermost first, to stop inclusion cycles.
    stack: Vec<usize>,
    includes: usize,
    /// Start offsets of the lines of each file on the stack.
    lines: Vec<Vec<usize>>,
    word: bool,
    /// Unbalanced brackets make every lookahead run to the end of the file; a hostile document
    /// must not occupy a thread for longer than this.
    until: Instant,
    ticks: u32,
}

/// Commands whose first `n` brace groups are not text.
fn skipped_args(name: &str) -> Option<usize> {
    Some(match name {
        "label" | "ref" | "eqref" | "autoref" | "cref" | "Cref" | "pageref" | "nameref"
        | "vref" | "includegraphics" | "usepackage" | "RequirePackage" | "documentclass"
        | "bibliography" | "bibliographystyle" | "addbibresource" | "vspace" | "hspace"
        | "pagestyle" | "thispagestyle" | "pagenumbering" | "hypersetup" | "graphicspath"
        | "url" | "nolinkurl" | "path" | "index" | "glossary" | "includeonly" | "color"
        | "textcolor" | "colorbox" | "href" | "raisebox" | "parbox" | "scalebox" | "rotatebox"
        | "phantom" | "hphantom" | "vphantom" | "tag" | "todo" | "missingfigure" | "AI"
        | "AIdel" | "AInote" | "ANG" | "author" | "date" | "affil" | "institute" | "email"
        | "address" | "theoremstyle" | "bibitem" | "cmidrule" | "cline" | "includepdf"
        | "lstinputlisting" | "verbatiminput" | "lstset" | "tikzset" | "pgfplotsset"
        | "usetikzlibrary" | "usetheme" | "captionsetup" | "ensuremath" | "bibinfo"
        | "stepcounter" | "refstepcounter" | "newcounter" => 1,
        "setlength"
        | "addtolength"
        | "setcounter"
        | "addtocounter"
        | "fcolorbox"
        | "multicolumn"
        | "multirow"
        | "resizebox"
        | "rule"
        | "AIdelmoved"
        | "newtheorem"
        | "inputminted"
        | "DeclareMathOperator" => 2,
        "definecolor" => 3,
        _ if name.to_ascii_lowercase().contains("cite") => 1,
        _ => return None,
    })
}

fn section_level(name: &str) -> Option<u8> {
    [
        "part",
        "chapter",
        "section",
        "subsection",
        "subsubsection",
        "paragraph",
        "subparagraph",
    ]
    .iter()
    .position(|n| *n == name)
    .and_then(|i| u8::try_from(i).ok())
}

const LITERAL_ENVS: [&str; 7] = [
    "verbatim",
    "Verbatim",
    "lstlisting",
    "minted",
    "alltt",
    "comment",
    "filecontents",
];
const SKIPPED_ENVS: [&str; 13] = [
    "tikzpicture",
    "pgfpicture",
    "thebibliography",
    "algorithmic",
    "algorithm2e",
    "tabular",
    "tabularx",
    "tabulary",
    "tabbing",
    "array",
    "asy",
    "CCSXML",
    "forest",
];
const FLOAT_ENVS: [&str; 11] = [
    "figure",
    "table",
    "wrapfigure",
    "wraptable",
    "sidewaysfigure",
    "sidewaystable",
    "longtable",
    "SCfigure",
    "algorithm",
    "listing",
    "teaserfigure",
];
const MATH_ENVS: [&str; 10] = [
    "equation",
    "align",
    "alignat",
    "flalign",
    "gather",
    "multline",
    "eqnarray",
    "displaymath",
    "dmath",
    "IEEEeqnarray",
];

/// Scripts written without spaces, where every character counts as a word.
fn is_cjk(c: char) -> bool {
    matches!(c, '\u{3040}'..='\u{30ff}' | '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}' | '\u{f900}'..='\u{faff}')
}

fn at(s: &[char], i: usize, pat: &str) -> bool {
    let mut n = i;
    for c in pat.chars() {
        if s.get(n) != Some(&c) {
            return false;
        }
        n += 1;
    }
    true
}

fn find(s: &[char], from: usize, end: usize, pat: &str) -> Option<usize> {
    (from..end).find(|&i| at(s, i, pat))
}

fn line_end(s: &[char], i: usize, end: usize) -> usize {
    (i..end).find(|&k| s[k] == '\n').unwrap_or(end)
}

fn skip_space(s: &[char], mut i: usize, end: usize) -> usize {
    while i < end && s[i].is_whitespace() {
        i += 1;
    }
    i
}

/// The index of the bracket closing the one at `i`, ignoring escaped ones.
fn matching(s: &[char], i: usize, end: usize) -> Option<usize> {
    let open = s[i];
    let close = match open {
        '{' => '}',
        '[' => ']',
        _ => ')',
    };
    let mut depth = 0;
    let mut k = i;
    while k < end {
        if s[k] == '\\' {
            k += 1;
        } else if s[k] == open {
            depth += 1;
        } else if s[k] == close {
            depth -= 1;
            if depth == 0 {
                return Some(k);
            }
        }
        k += 1;
    }
    None
}

/// Whether only blanks precede `i` on its line.
fn line_start(s: &[char], i: usize) -> bool {
    s[..i]
        .iter()
        .rev()
        .take_while(|c| **c != '\n')
        .all(|c| c.is_whitespace())
}

/// Skips up to `n` brace groups at `i`, and any `[…]` around them.
fn skip_args(s: &[char], mut i: usize, end: usize, mut n: usize) -> usize {
    loop {
        let k = skip_space(s, i, end);
        let c = if k < end { s[k] } else { return i };
        if c == '[' || (c == '{' && n > 0) {
            let Some(e) = matching(s, k, end) else {
                return i;
            };
            if c == '{' {
                n -= 1;
            }
            i = e + 1;
        } else {
            return i;
        }
    }
}

/// The end of a formula that starts at `i` and is closed by `pat`; a blank line cancels it.
fn math_end(s: &[char], mut i: usize, end: usize, pat: &str) -> Option<usize> {
    while i < end {
        if at(s, i, pat) {
            return Some(i);
        }
        if s[i] == '\\' {
            i += 2;
            continue;
        }
        if s[i] == '\n' && line_end(s, i + 1, end) < end {
            let e = line_end(s, i + 1, end);
            if s[i + 1..e].iter().all(|c| c.is_whitespace()) {
                return None;
            }
        }
        i += 1;
    }
    None
}

/// Heading text without markup, for the section list.
fn plain_title(s: &[char]) -> String {
    let mut out = String::new();
    let mut i = 0;
    while i < s.len() {
        match s[i] {
            '\\' if s.get(i + 1).is_some_and(|c| c.is_ascii_alphabetic()) => {
                let start = i + 1;
                i = start;
                while i < s.len() && s[i].is_ascii_alphabetic() {
                    i += 1;
                }
                let name: String = s[start..i].iter().collect();
                if let Some(n) = skipped_args(&name) {
                    i = skip_args(s, i, s.len(), n);
                } else if s.get(i) != Some(&'{') && name.ends_with("TeX") {
                    out.push_str(&name);
                }
                continue;
            }
            '\\' | '{' | '}' | '*' | '`' => {}
            '~' => out.push(' '),
            c => out.push(c),
        }
        i += 1;
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl<'a> Counter<'a> {
    fn expired(&mut self) -> bool {
        self.ticks = self.ticks.wrapping_add(1);
        self.ticks.is_multiple_of(64) && Instant::now() > self.until
    }

    fn bump(&mut self, f: impl Fn(&mut Counts)) {
        if let Some(i) = self.stack.last() {
            f(&mut self.files[*i].counts);
        }
        if let Some(s) = self.sections.last_mut() {
            f(&mut s.counts);
        }
    }

    fn count_word(&mut self, ctx: Ctx) {
        self.bump(|c| match ctx {
            Ctx::Text => c.text += 1,
            Ctx::Header => c.headers += 1,
            Ctx::Caption => c.captions += 1,
            Ctx::Note => c.notes += 1,
            Ctx::Float => {}
        });
    }

    /// Handles a character that is not markup.
    fn char(&mut self, c: char, ctx: Ctx) {
        if c.is_whitespace() || matches!(c, '~' | '–' | '—') {
            self.word = false;
        } else if is_cjk(c) {
            self.count_word(ctx);
            self.word = false;
        } else if c.is_alphanumeric() && !self.word {
            self.count_word(ctx);
            self.word = true;
        }
    }

    /// `--` and `---` separate words; a single hyphen joins them.
    fn dashes(&mut self, s: &[char], i: usize, end: usize) -> usize {
        let mut k = i;
        while k < end && s[k] == '-' {
            k += 1;
        }
        if k - i > 1 {
            self.word = false;
        }
        k
    }

    fn heading(&mut self, title: &[char], level: Option<u8>, offset: usize) {
        if let Some(level) = level {
            let lines = self.lines.last().map_or(&[][..], Vec::as_slice);
            let file = self.stack.last().map_or("", |i| &self.files[*i].path);
            self.sections.push(Section {
                title: plain_title(title),
                level,
                file: file.to_string(),
                line: lines.partition_point(|&l| l <= offset).max(1),
                counts: Counts::default(),
            });
        }
        self.bump(|c| c.heading_count += 1);
    }

    fn include(&mut self, name: &str, ctx: Ctx, scan: Scan<'a>) {
        self.word = false;
        let from = self
            .stack
            .last()
            .map(|i| self.files[*i].path.clone())
            .unwrap_or_default();
        match (self.load)(&from, name) {
            Some((path, text)) => self.file(&path, &text, ctx, scan),
            None => {
                if !self.missing.iter().any(|m| m == name) {
                    self.missing.push(name.to_string());
                }
            }
        }
        self.word = false;
    }

    fn file(&mut self, path: &str, text: &str, ctx: Ctx, scan: Scan<'a>) {
        if self.stack.iter().any(|i| self.files[*i].path == path) || self.includes >= MAX_FILES {
            return;
        }
        self.includes += 1;
        let at = self
            .files
            .iter()
            .position(|f| f.path == path)
            .unwrap_or_else(|| {
                self.files.push(FileCount {
                    path: path.to_string(),
                    counts: Counts::default(),
                });
                self.files.len() - 1
            });
        let s: Vec<char> = text.chars().collect();
        self.lines.push(
            std::iter::once(0)
                .chain(
                    s.iter()
                        .enumerate()
                        .filter(|(_, c)| **c == '\n')
                        .map(|(i, _)| i + 1),
                )
                .collect(),
        );
        self.stack.push(at);
        self.word = false;
        scan(self, &s, ctx);
        self.stack.pop();
        self.lines.pop();
    }

    fn latex_file(&mut self, s: &[char], ctx: Ctx) {
        let mut body = 0;
        while let Some(i) = find(s, body, s.len(), "\\begin{document}") {
            body = i + 1;
            let line = s[..i].iter().rposition(|c| *c == '\n').map_or(0, |p| p + 1);
            if s[line..i].contains(&'%') {
                continue;
            }
            let mut t = 0;
            while let Some(k) = find(s, t, i, "\\title") {
                t = k + 6;
                if !s[t].is_ascii_alphabetic() {
                    self.latex(s, k, (skip_args(s, t, i, 1) + 1).min(i), ctx, 0);
                }
            }
            self.word = false;
            self.latex(s, i + "\\begin{document}".len(), s.len(), ctx, 0);
            return;
        }
        self.latex(s, 0, s.len(), ctx, 0);
    }

    /// Scans `s[i..end]`. Returns true once `\end{document}` is reached.
    fn latex(&mut self, s: &[char], mut i: usize, end: usize, ctx: Ctx, depth: usize) -> bool {
        while i < end && !self.expired() {
            match s[i] {
                '%' => {
                    if at(s, i, "%TC:ignore") {
                        i = find(s, i, end, "%TC:endignore").unwrap_or(end);
                    }
                    i = (line_end(s, i, end) + 1).min(end);
                    while i < end && matches!(s[i], ' ' | '\t') {
                        i += 1;
                    }
                }
                '\\' => match self.command(s, i, end, ctx, depth) {
                    Some(next) => i = next,
                    None => return true,
                },
                '$' => {
                    let pat = if at(s, i, "$$") { "$$" } else { "$" };
                    match math_end(s, i + pat.len(), end, pat) {
                        Some(e) => {
                            self.math(pat == "$$");
                            i = e + pat.len();
                        }
                        None => i += 1,
                    }
                }
                '&' => {
                    self.word = false;
                    i += 1;
                }
                '-' => i = self.dashes(s, i, end),
                c => {
                    self.char(c, ctx);
                    i += 1;
                }
            }
        }
        false
    }

    fn math(&mut self, display: bool) {
        self.word = false;
        self.bump(|c| {
            if display {
                c.display_math += 1;
            } else {
                c.inline_math += 1;
            }
        });
    }

    /// Handles the command at `s[i]`; returns where to go on, or `None` at `\end{document}`.
    fn command(
        &mut self,
        s: &[char],
        i: usize,
        end: usize,
        ctx: Ctx,
        depth: usize,
    ) -> Option<usize> {
        let mut j = i + 1;
        while j < end && (s[j].is_ascii_alphabetic() || s[j] == '@') {
            j += 1;
        }
        if j == i + 1 {
            return Some(self.symbol(s, i, end));
        }
        let name: String = s[i + 1..j].iter().collect();
        if j < end && s[j] == '*' {
            j += 1;
        }
        let group = |from: usize| -> Option<(usize, usize)> {
            let k = skip_space(s, from, end);
            if k < end && s[k] == '{' {
                matching(s, k, end).map(|e| (k + 1, e))
            } else {
                None
            }
        };
        let level = section_level(&name);
        match name.as_str() {
            "begin" => return self.environment(s, j, end, depth),
            "end" => {
                self.word = false;
                if let Some((a, b)) = group(j) {
                    if at(s, a, "document}") {
                        return None;
                    }
                    return Some(b + 1);
                }
            }
            "verb" | "lstinline" | "mintinline" => {
                if name == "mintinline" {
                    j = skip_args(s, j, end, 1);
                } else if name == "lstinline" {
                    j = skip_args(s, j, end, 0);
                }
                if j < end {
                    let close = if s[j] == '{' { '}' } else { s[j] };
                    let stop = line_end(s, j, end);
                    j = (j + 1..stop).find(|&k| s[k] == close).unwrap_or(stop);
                    return Some((j + 1).min(end));
                }
            }
            "iffalse" => {
                self.word = false;
                let mut nested = 1;
                let mut k = j;
                while k < end {
                    if at(s, k, "\\fi") && !s.get(k + 3).is_some_and(char::is_ascii_alphabetic) {
                        nested -= 1;
                        if nested == 0 {
                            return Some(k + 3);
                        }
                    } else if at(s, k, "\\if") {
                        nested += 1;
                    }
                    k += 1;
                }
                return Some(end);
            }
            "title" | "subtitle" | "frametitle" | "framesubtitle" => {
                if let Some(e) = self.part(
                    s,
                    skip_args(s, j, end, 0),
                    end,
                    Ctx::Header,
                    depth,
                    |c, t| {
                        c.heading(t, None, 0);
                    },
                ) {
                    return Some(e);
                }
            }
            _ if level.is_some() => {
                self.word = false;
                if let Some(e) = self.part(
                    s,
                    skip_args(s, j, end, 0),
                    end,
                    Ctx::Header,
                    depth,
                    |c, t| {
                        c.heading(t, level, i);
                    },
                ) {
                    self.word = false;
                    return Some(e);
                }
            }
            "caption" | "captionof" | "subcaption" | "captionbox" => {
                let from = skip_args(s, j, end, usize::from(name == "captionof"));
                if let Some(e) = self.part(s, from, end, Ctx::Caption, depth, |_, _| {}) {
                    return Some(e);
                }
            }
            "footnote" | "footnotetext" | "endnote" | "thanks" | "marginpar" | "sidenote" => {
                let word = self.word;
                let e = self.part(s, skip_args(s, j, end, 0), end, Ctx::Note, depth, |_, _| {});
                self.word = word;
                if let Some(e) = e {
                    return Some(e);
                }
            }
            "input" | "include" | "subfile" | "import" | "subimport" => {
                let mut arg = String::new();
                let mut next = j;
                if let Some((a, b)) = group(j) {
                    arg.extend(&s[a..b]);
                    next = b + 1;
                    if name.ends_with("import")
                        && let Some((a, b)) = group(next)
                    {
                        arg.push('/');
                        arg.extend(&s[a..b]);
                        next = b + 1;
                    }
                } else if name == "input" {
                    let a = skip_space(s, j, end);
                    next = (a..end).find(|&k| s[k].is_whitespace()).unwrap_or(end);
                    arg.extend(&s[a..next]);
                }
                self.include(arg.trim().trim_matches('"'), ctx, Self::latex_file);
                return Some(next);
            }
            "newcommand"
            | "renewcommand"
            | "providecommand"
            | "DeclareRobustCommand"
            | "newenvironment"
            | "renewenvironment"
            | "NewDocumentCommand"
            | "RenewDocumentCommand"
            | "NewDocumentEnvironment" => {
                let mut k = skip_space(s, j, end);
                if k < end && s[k] == '\\' {
                    k += 1;
                    while k < end && (s[k].is_ascii_alphabetic() || s[k] == '@') {
                        k += 1;
                    }
                    j = k;
                }
                return Some(skip_args(s, j, end, 4));
            }
            "def" | "gdef" | "edef" | "xdef" => {
                if let Some(k) = (j..end).find(|&k| s[k] == '{') {
                    return Some(matching(s, k, end).map_or(end, |e| e + 1));
                }
            }
            "let" => return Some(line_end(s, j, end)),
            "ss" | "ae" | "oe" | "AE" | "OE" | "o" | "O" | "l" | "L" | "aa" | "AA" | "i" | "j" => {
                self.char('x', ctx);
                return Some(skip_space(s, j, end));
            }
            "c" | "v" | "u" | "H" | "k" | "r" | "b" | "d" | "t" => {
                return Some(skip_space(s, j, end));
            }
            "LaTeX" | "TeX" | "LaTeXe" | "BibTeX" => {
                self.char('x', ctx);
                return Some(j);
            }
            "gls" | "Gls" | "glspl" | "Glspl" | "ac" | "acs" | "acl" | "acp" => {
                self.char('x', ctx);
                return Some(skip_args(s, j, end, 1));
            }
            "item" => {
                self.word = false;
                return Some(j);
            }
            _ => {
                if let Some(n) = skipped_args(&name) {
                    if name == "ensuremath" {
                        self.math(false);
                    }
                    return Some(skip_args(s, j, end, n));
                }
            }
        }
        while j < end && s[j] == '[' {
            match matching(s, j, end) {
                Some(e) => j = e + 1,
                None => break,
            }
        }
        if j >= end || s[j] != '{' {
            self.word = false;
        }
        Some(j)
    }

    /// Counts the brace group at `from` in another context. Returns the index after it.
    fn part(
        &mut self,
        s: &[char],
        from: usize,
        end: usize,
        ctx: Ctx,
        depth: usize,
        before: impl Fn(&mut Self, &[char]),
    ) -> Option<usize> {
        let k = skip_space(s, from, end);
        if k >= end || s[k] != '{' || depth >= MAX_DEPTH {
            return None;
        }
        let e = matching(s, k, end)?;
        before(self, &s[k + 1..e]);
        self.word = false;
        self.latex(s, k + 1, e, ctx, depth + 1);
        self.word = false;
        Some(e + 1)
    }

    /// `\` followed by something other than a letter.
    fn symbol(&mut self, s: &[char], i: usize, end: usize) -> usize {
        let Some(&c) = s.get(i + 1).filter(|_| i + 1 < end) else {
            return end;
        };
        match c {
            '(' | '[' => {
                let pat = if c == '(' { "\\)" } else { "\\]" };
                if let Some(e) = math_end(s, i + 2, end, pat) {
                    self.math(c == '[');
                    return e + 2;
                }
            }
            '\\' => {
                self.word = false;
                if at(s, i + 2, "[") {
                    return skip_args(s, i + 2, end, 0);
                }
            }
            ',' | ';' | ':' | '!' | '>' => self.word = false,
            c if c.is_whitespace() => self.word = false,
            _ => {}
        }
        i + 2
    }

    fn environment(&mut self, s: &[char], j: usize, end: usize, depth: usize) -> Option<usize> {
        self.word = false;
        let k = skip_space(s, j, end);
        let Some(e) = (k < end && s[k] == '{')
            .then(|| matching(s, k, end))
            .flatten()
        else {
            return Some(j);
        };
        let full: String = s[k + 1..e].iter().collect();
        let name = full.trim_end_matches('*');
        let body = e + 1;
        let close = |nested: bool| -> (usize, usize) {
            let (b, x) = (format!("\\begin{{{full}}}"), format!("\\end{{{full}}}"));
            let mut open = 1;
            let mut k = body;
            while k < end {
                if s[k] == '\\' {
                    if at(s, k, &x) {
                        open -= 1;
                        if open == 0 {
                            return (k, k + x.chars().count());
                        }
                    } else if nested && at(s, k, &b) {
                        open += 1;
                    }
                }
                k += 1;
            }
            (end, end)
        };
        if LITERAL_ENVS.contains(&name) {
            return Some(close(false).1);
        }
        if SKIPPED_ENVS.contains(&name) {
            return Some(close(true).1);
        }
        if MATH_ENVS.contains(&name) || name == "math" {
            self.math(name != "math");
            return Some(close(false).1);
        }
        if FLOAT_ENVS.contains(&name) && depth < MAX_DEPTH {
            let (stop, next) = close(true);
            self.bump(|c| c.float_count += 1);
            self.latex(s, body, stop, Ctx::Float, depth + 1);
            self.word = false;
            return Some(next);
        }
        if name == "frame" {
            let from = skip_args(s, body, end, 0);
            if from < end && s[from] == '{' {
                let e = self.part(s, from, end, Ctx::Header, depth, |c, t| {
                    c.heading(t, None, 0)
                });
                return Some(e.unwrap_or(from));
            }
            return Some(from);
        }
        let args = match name {
            "minipage" | "multicols" | "column" | "spacing" | "otherlanguage" | "textblock" => 1,
            "adjustwidth" | "list" => 2,
            _ => 0,
        };
        Some(skip_args(s, body, end, args))
    }

    fn typst_file(&mut self, s: &[char], ctx: Ctx) {
        self.typst(s, 0, s.len(), ctx, 0);
    }

    fn typst(&mut self, s: &[char], mut i: usize, end: usize, ctx: Ctx, depth: usize) {
        while i < end && !self.expired() {
            let c = s[i];
            if let Some(e) = typst_skip(s, i, end) {
                i = e;
                continue;
            }
            match c {
                '$' => match math_end(s, i + 1, end, "$") {
                    Some(e) => {
                        let display = s[i + 1].is_whitespace() && s[e - 1].is_whitespace();
                        self.math(display);
                        i = e + 1;
                    }
                    None => i += 1,
                },
                '\\' => {
                    if s.get(i + 1).is_none_or(|c| c.is_whitespace()) {
                        self.word = false;
                    }
                    i += 2;
                }
                '@' if s.get(i + 1).is_some_and(|c| c.is_alphanumeric()) && !self.word => {
                    i = label_end(s, i + 1, end);
                    if i < end && s[i] == '[' {
                        i = matching(s, i, end).map_or(end, |e| e + 1);
                    }
                }
                '=' if line_start(s, i) => {
                    let mut k = i;
                    while k < end && s[k] == '=' {
                        k += 1;
                    }
                    if k < end && s[k] == ' ' && depth < MAX_DEPTH {
                        let e = line_end(s, k, end);
                        let level = u8::try_from(k - i).unwrap_or(9).min(9) + 1;
                        let stop = find(s, k, e, " <").unwrap_or(e);
                        self.heading(&s[k..stop], Some(level), i);
                        self.word = false;
                        self.typst(s, k, e, Ctx::Header, depth + 1);
                        self.word = false;
                        i = e;
                    } else {
                        i = k;
                    }
                }
                '#' => i = self.typst_code(s, i + 1, end, ctx, depth),
                '-' => i = self.dashes(s, i, end),
                _ => {
                    self.char(c, ctx);
                    i += 1;
                }
            }
        }
    }

    /// An expression after `#`. Only content blocks (`[…]`) hold words.
    fn typst_code(&mut self, s: &[char], i: usize, end: usize, ctx: Ctx, depth: usize) -> usize {
        if i >= end {
            return end;
        }
        if matches!(s[i], '{' | '(') {
            return matching(s, i, end).map_or(end, |e| e + 1);
        }
        let mut j = i;
        while j < end && (s[j].is_alphanumeric() || matches!(s[j], '_' | '-' | '.')) {
            j += 1;
        }
        while j > i && s[j - 1] == '.' {
            j -= 1;
        }
        let name: String = s[i..j].iter().collect();
        match name.as_str() {
            "" => return i,
            "let" | "set" | "show" | "import" => return statement_end(s, j, end),
            "include" => {
                let q = skip_space(s, j, end);
                if q < end && s[q] == '"' {
                    let e = (q + 1..end).find(|&k| s[k] == '"').unwrap_or(end);
                    let path: String = s[q + 1..e].iter().collect();
                    self.include(&path, ctx, Self::typst_file);
                    return (e + 1).min(end);
                }
                return statement_end(s, j, end);
            }
            "if" | "for" | "while" => {
                return (j..end)
                    .find(|&k| matches!(s[k], '[' | '{' | '\n'))
                    .unwrap_or(end);
            }
            "context" => return j,
            _ => {}
        }
        let ctx = match name.as_str() {
            "footnote" => Ctx::Note,
            "figure" => {
                self.bump(|c| c.float_count += 1);
                Ctx::Float
            }
            _ => ctx,
        };
        let skip = matches!(
            name.as_str(),
            "table" | "bibliography" | "cite" | "image" | "raw"
        );
        let word = self.word;
        while j < end && matches!(s[j], '(' | '[') {
            let Some(e) = matching(s, j, end) else {
                return j + 1;
            };
            if !skip && depth < MAX_DEPTH {
                if s[j] == '[' {
                    if ctx == Ctx::Note || ctx == Ctx::Float {
                        self.word = false;
                    }
                    self.typst(s, j + 1, e, ctx, depth + 1);
                } else {
                    self.typst_args(s, j + 1, e, ctx, depth);
                }
            }
            j = e + 1;
        }
        if name == "footnote" {
            self.word = word;
        }
        j
    }

    fn typst_args(&mut self, s: &[char], mut i: usize, end: usize, ctx: Ctx, depth: usize) {
        while i < end {
            if s[i] == '"' {
                i = string_end(s, i, end);
            } else if s[i] == '[' {
                let e = matching(s, i, end).unwrap_or(end);
                let before: String = s[..i]
                    .iter()
                    .rev()
                    .skip_while(|c| c.is_whitespace())
                    .take(8)
                    .collect();
                let ctx = if before == ":noitpac" {
                    Ctx::Caption
                } else {
                    ctx
                };
                self.word = false;
                self.typst(s, i + 1, e, ctx, depth + 1);
                self.word = false;
                i = e + 1;
            } else {
                i += 1;
            }
        }
    }

    fn markdown_file(&mut self, s: &[char], ctx: Ctx) {
        let mut i = 0;
        let first: String = s[..line_end(s, 0, s.len())].iter().collect();
        if first.trim_end() == "---" {
            let mut k = line_end(s, 0, s.len()) + 1;
            while k < s.len() {
                let e = line_end(s, k, s.len());
                let l: String = s[k..e].iter().collect();
                k = e + 1;
                if matches!(l.trim_end(), "---" | "...") {
                    i = k.min(s.len());
                    break;
                }
            }
        }
        self.markdown(s, i, s.len(), ctx, 0);
    }

    fn markdown(&mut self, s: &[char], mut i: usize, end: usize, ctx: Ctx, depth: usize) {
        while i < end && !self.expired() {
            let c = s[i];
            if depth == 0 && matches!(c, '#' | '`' | '~' | '[') && line_start(s, i) {
                let e = line_end(s, i, end);
                let run = s[i..e].iter().take_while(|x| **x == c).count();
                if c == '#' && run <= 6 && s.get(i + run) == Some(&' ') {
                    let level = u8::try_from(run).unwrap_or(6) + 1;
                    self.heading(&s[i + run..e], Some(level), i);
                    self.word = false;
                    self.markdown(s, i + run, e, Ctx::Header, 1);
                    self.word = false;
                    i = e;
                    continue;
                }
                if (c == '`' || c == '~') && run >= 3 {
                    i = fence_end(s, e, end, c, run);
                    continue;
                }
                if c == '['
                    && let Some(b) = matching(s, i, e)
                    && s.get(b + 1) == Some(&':')
                {
                    if s[i + 1] == '^' {
                        self.word = false;
                        self.markdown(s, b + 2, e, Ctx::Note, 1);
                    }
                    self.word = false;
                    i = e;
                    continue;
                }
            }
            if at(s, i, "http://") || at(s, i, "https://") {
                i = (i..end)
                    .find(|&k| s[k].is_whitespace() || s[k] == ')')
                    .unwrap_or(end);
                continue;
            }
            match c {
                '`' => {
                    let run = s[i..end].iter().take_while(|x| **x == '`').count();
                    let pat = "`".repeat(run);
                    i = math_end(s, i + run, end, &pat).unwrap_or(i) + run;
                }
                '$' => {
                    let pat = if at(s, i, "$$") { "$$" } else { "$" };
                    let from = i + pat.len();
                    let close = math_end(s, from, end, pat).filter(|&e| {
                        pat == "$$"
                            || (e > from
                                && !s[from].is_whitespace()
                                && !s[e - 1].is_whitespace()
                                && !s.get(e + 1).is_some_and(char::is_ascii_digit))
                    });
                    match close {
                        Some(e) => {
                            self.math(pat == "$$");
                            i = e + pat.len();
                        }
                        None => i += 1,
                    }
                }
                '<' if at(s, i, "<!--") => {
                    i = find(s, i, end, "-->").map_or(end, |e| e + 3);
                }
                '<' if s
                    .get(i + 1)
                    .is_some_and(|c| c.is_ascii_alphabetic() || *c == '/') =>
                {
                    i = (i..end).find(|&k| s[k] == '>').map_or(i + 1, |e| e + 1);
                }
                '!' if at(s, i, "![[") => {
                    i = find(s, i, end, "]]").map_or(end, |e| e + 2);
                }
                '!' if at(s, i, "![") => match matching(s, i + 1, end) {
                    Some(e) if depth < MAX_DEPTH => {
                        self.word = false;
                        self.markdown(s, i + 2, e, Ctx::Caption, depth + 1);
                        self.word = false;
                        i = e;
                    }
                    _ => i += 1,
                },
                '[' if at(s, i, "[[") => {
                    let e = find(s, i, end, "]]").unwrap_or(end);
                    i = (i..e).find(|&k| s[k] == '|').unwrap_or(i + 1) + 1;
                }
                '[' if at(s, i, "[^") => i = matching(s, i, end).map_or(i, |e| e) + 1,
                ']' if at(s, i, "](") || at(s, i, "][") => {
                    i = matching(s, i + 1, end).map_or(i, |e| e) + 1;
                }
                '\\' => {
                    let mut j = i + 1;
                    while j < end && s[j].is_ascii_alphabetic() {
                        j += 1;
                    }
                    let name: String = s[i + 1..j].iter().collect();
                    i = match name.as_str() {
                        "AIadd" => skip_args(s, j, end, 0),
                        "AIdel" | "AInote" | "ANG" | "AI" => skip_args(s, j, end, 1),
                        "AIdelmoved" => skip_args(s, j, end, 2),
                        _ => i + 2,
                    };
                }
                '|' => {
                    self.word = false;
                    i += 1;
                }
                '-' => i = self.dashes(s, i, end),
                _ => {
                    self.char(c, ctx);
                    i += 1;
                }
            }
        }
    }
}

/// The end of the closing fence that matches an opening one of `run` × `c` whose line ends at `e`.
fn fence_end(s: &[char], mut e: usize, end: usize, c: char, run: usize) -> usize {
    while e < end {
        let from = e + 1;
        e = line_end(s, from.min(end), end);
        let k = skip_space(s, from.min(end), e);
        if s[k..e].iter().take_while(|x| **x == c).count() >= run {
            return e;
        }
    }
    end
}

fn string_end(s: &[char], i: usize, end: usize) -> usize {
    let mut k = i + 1;
    while k < end && s[k] != '"' {
        k += if s[k] == '\\' { 2 } else { 1 };
    }
    (k + 1).min(end)
}

fn label_end(s: &[char], mut i: usize, end: usize) -> usize {
    while i < end && (s[i].is_alphanumeric() || matches!(s[i], '_' | '-' | ':' | '.')) {
        i += 1;
    }
    i
}

/// The end of a comment, raw text, URL or label at `i`, none of which holds words.
fn typst_skip(s: &[char], i: usize, end: usize) -> Option<usize> {
    if at(s, i, "http://") || at(s, i, "https://") {
        return Some(
            (i..end)
                .find(|&k| s[k].is_whitespace() || matches!(s[k], ']' | ')'))
                .unwrap_or(end),
        );
    }
    if at(s, i, "//") {
        return Some(line_end(s, i, end));
    }
    if at(s, i, "/*") {
        let mut depth = 0;
        let mut k = i;
        while k < end {
            if at(s, k, "/*") {
                depth += 1;
                k += 2;
            } else if at(s, k, "*/") {
                depth -= 1;
                k += 2;
                if depth == 0 {
                    return Some(k);
                }
            } else {
                k += 1;
            }
        }
        return Some(end);
    }
    if s[i] == '`' {
        let pat = if at(s, i, "```") { "```" } else { "`" };
        return Some(find(s, i + pat.len(), end, pat).map_or(end, |e| e + pat.len()));
    }
    if s[i] == '<' {
        let e = label_end(s, i + 1, end);
        return (e > i + 1 && e < end && s[e] == '>').then_some(e + 1);
    }
    None
}

/// Where a `#let`/`#set`/`#show`/`#import` ends: the end of the line or `;`, outside brackets.
fn statement_end(s: &[char], mut i: usize, end: usize) -> usize {
    while i < end {
        match s[i] {
            '"' => i = string_end(s, i, end),
            '(' | '[' | '{' => i = matching(s, i, end).map_or(end, |e| e + 1),
            '\n' | ';' => return i,
            _ => i += 1,
        }
    }
    end
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    main_file: String,
    format: &'static str,
    total: Counts,
    sections: Vec<Section>,
    files: Vec<FileCount>,
    /// Included files that do not exist.
    missing: Vec<String>,
    goal: Option<Goal>,
}

/// Counts the documents in `mains`. Files they include are found through `load`.
fn count(format: &'static str, mains: &[String], load: &Loader) -> Report {
    let mut c = Counter {
        load,
        files: Vec::new(),
        sections: Vec::new(),
        missing: Vec::new(),
        stack: Vec::new(),
        includes: 0,
        lines: Vec::new(),
        word: false,
        until: Instant::now() + TIME_LIMIT,
        ticks: 0,
    };
    let scan: Scan<'_> = match format {
        "typst" => Counter::typst_file,
        "markdown" => Counter::markdown_file,
        _ => Counter::latex_file,
    };
    for main in mains {
        if let Some((path, text)) = load("", main) {
            c.sections.push(Section {
                title: String::new(),
                level: 0,
                file: path.clone(),
                line: 1,
                counts: Counts::default(),
            });
            c.file(&path, &text, Ctx::Text, scan);
        }
    }
    let mut total = Counts::default();
    c.files.iter().for_each(|f| total.add(&f.counts));
    c.sections
        .retain(|s| !s.title.is_empty() || s.counts != Counts::default());
    Report {
        main_file: mains.first().cloned().unwrap_or_default(),
        format,
        total,
        sections: c.sections,
        files: c.files,
        missing: c.missing,
        goal: None,
    }
}

/// The project paths `\input{name}` or `#include "name"` in `from` may mean, best first.
fn candidates(format: &str, main: &str, from: &str, name: &str) -> Vec<String> {
    if format == "typst" {
        return resolve_typst(from, name).into_iter().collect();
    }
    if from.is_empty() {
        return vec![name.to_string()];
    }
    [main_dir(main), main_dir(from), ""]
        .into_iter()
        .flat_map(|base| {
            [
                project_path(base, &format!("{name}.tex")),
                project_path(base, name),
            ]
        })
        .flatten()
        .collect()
}

#[derive(Deserialize)]
pub struct CountQuery {
    /// The file open in the editor, counted instead of the main file when it is a document of
    /// its own (as for compiling).
    #[serde(default)]
    focus: Option<String>,
}

pub async fn get(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Query(q): Query<CountQuery>,
) -> AppResult<Json<Report>> {
    state.require(&id, user.id, Role::Viewer).await?;
    flush_project(&state, &id).await?;
    let pid = id.clone();
    let (compiler, main, goal): (String, String, Option<Goal>) = state
        .db(move |c| {
            let goal = c
                .prepare_cached("SELECT words, kind, scope FROM word_goals WHERE project_id = ?1")?
                .query_row([&pid], |r| {
                    Ok(Goal {
                        words: r.get(0)?,
                        kind: r.get(1)?,
                        scope: r.get(2)?,
                    })
                })
                .optional()?;
            c.query_row(
                "SELECT compiler, main_file FROM projects WHERE id = ?1",
                [&pid],
                |r| Ok((r.get(0)?, r.get(1)?, goal)),
            )
        })
        .await?;
    let focus = q
        .focus
        .filter(|f| !f.is_empty())
        .map(|f| clean_rel_path(&f))
        .transpose()?;
    let root = state.cfg.project_dir(&id);
    let mut report = tokio::task::spawn_blocking(move || {
        let format = match compiler.as_str() {
            "typst" => "typst",
            "markdown" => "markdown",
            _ => "latex",
        };
        let files: HashMap<String, std::path::PathBuf> = walk(&root)
            .into_iter()
            .filter(|(_, _, m)| m.is_file() && m.len() <= 4 << 20)
            .map(|(rel, full, _)| (rel, full))
            .collect();
        let main = resolve_document(&root, &compiler, main, focus.as_deref());
        let mut mains = vec![main.clone()];
        if format == "markdown" {
            let mut pages: Vec<_> = files
                .keys()
                .filter(|p| is_page(p) && **p != main)
                .cloned()
                .collect();
            pages.sort();
            mains.extend(pages);
        }
        let load = |from: &str, name: &str| {
            candidates(format, &main, from, name)
                .into_iter()
                .find_map(|p| {
                    let bytes = std::fs::read(files.get(&p)?).ok()?;
                    Some((p, String::from_utf8_lossy(&bytes).into_owned()))
                })
        };
        count(format, &mains, &load)
    })
    .await
    .map_err(anyhow::Error::from)?;
    report.goal = goal;
    Ok(Json(report))
}

/// A project's word goal, shared by its members.
#[derive(Serialize, Deserialize)]
pub struct Goal {
    words: u32,
    /// `target` (write at least) or `limit` (stay below).
    kind: String,
    /// `text`, or `all` to include headings, captions and notes.
    scope: String,
}

pub async fn set_goal(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Json(goal): Json<Goal>,
) -> AppResult<Json<serde_json::Value>> {
    state.require(&id, user.id, Role::Editor).await?;
    if !matches!(goal.kind.as_str(), "target" | "limit")
        || !matches!(goal.scope.as_str(), "text" | "all")
        || goal.words > 10_000_000
    {
        return Err(AppError::bad("invalid word goal"));
    }
    state
        .db(move |c| {
            if goal.words == 0 {
                return c.execute("DELETE FROM word_goals WHERE project_id = ?1", [id]);
            }
            c.execute(
                "INSERT INTO word_goals (project_id, words, kind, scope, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(project_id) DO UPDATE SET
                    words = excluded.words, kind = excluded.kind, scope = excluded.scope,
                    updated_at = excluded.updated_at",
                rusqlite::params![id, goal.words, goal.kind, goal.scope, now()],
            )
        })
        .await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(format: &'static str, files: &[(&str, &str)]) -> Report {
        let main = files[0].0.to_string();
        let load = |from: &str, name: &str| {
            candidates(format, &main, from, name)
                .into_iter()
                .find_map(|p| {
                    let (_, t) = files.iter().find(|(f, _)| *f == p)?;
                    Some((p, (*t).to_string()))
                })
        };
        count(format, std::slice::from_ref(&main), &load)
    }

    #[derive(Deserialize)]
    struct Case {
        name: String,
        format: String,
        src: String,
        expect: [u32; 6],
    }

    /// The same cases run against the TypeScript twin in `e2e/tests/compile-tools.spec.ts`.
    #[test]
    fn shared_fixtures() {
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../e2e/fixtures/wordcount.json")).unwrap();
        let mut wrong = Vec::new();
        for c in cases {
            let format = match c.format.as_str() {
                "typst" => "typst",
                "markdown" => "markdown",
                _ => "latex",
            };
            let t = run(format, &[("main", &c.src)]).total;
            let got = [
                t.text,
                t.headers,
                t.captions,
                t.notes,
                t.inline_math,
                t.display_math,
            ];
            if got != c.expect {
                wrong.push(format!("{}: {got:?}, expected {:?}", c.name, c.expect));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn follows_inputs_and_reports_sections() {
        let r = run(
            "latex",
            &[
                (
                    "doc/main.tex",
                    "\\title{My paper}\n\\begin{document}\nlead words\n\\input{ch/one}\n\\input{shared}\n\\include{gone}\n\\end{document} no",
                ),
                (
                    "doc/ch/one.tex",
                    "\\section{First \\emph{one}}\nabc def ghi\n\n\\subsection{Sub}\nx\\input{main}",
                ),
                ("shared.tex", "s t"),
            ],
        );
        assert_eq!(
            (r.total.text, r.total.headers),
            (8, 5),
            "{r:?}",
            r = r.files
        );
        assert_eq!(r.missing, ["gone"]);
        let s: Vec<_> = r
            .sections
            .iter()
            .map(|s| {
                (
                    s.title.as_str(),
                    s.level,
                    s.file.as_str(),
                    s.line,
                    s.counts.text,
                )
            })
            .collect();
        assert_eq!(
            s,
            [
                ("", 0, "doc/main.tex", 1, 2),
                ("First one", 2, "doc/ch/one.tex", 1, 3),
                ("Sub", 3, "doc/ch/one.tex", 4, 3),
            ]
        );
        assert_eq!(r.files.len(), 3);
        assert_eq!(r.files[1].counts.text, 4);
    }

    #[test]
    fn follows_typst_includes() {
        let r = run(
            "typst",
            &[
                ("a/main.typ", "= Title\nhello\n#include \"b.typ\"\n"),
                ("a/b.typ", "== Sub <x>\none two"),
            ],
        );
        assert_eq!((r.total.text, r.total.headers), (3, 2));
        assert_eq!(r.sections.last().unwrap().title, "Sub");
    }

    #[test]
    fn survives_hostile_input() {
        let started = Instant::now();
        run("latex", &[("m", &"\\section{".repeat(200_000))]);
        assert!(
            started.elapsed() < TIME_LIMIT * 40,
            "generous, as CI runs this next to other work"
        );
        let deep = "\\footnote{".repeat(5000);
        run("latex", &[("m", &deep)]);
        run("typst", &[("m", &"#x[".repeat(5000))]);
        run("markdown", &[("m", &"![".repeat(2000))]);
        for f in ["latex", "typst", "markdown"] {
            for t in [
                "\\", "$", "\\[", "%", "#", "`", "<", "[", "@", "=", "\\verb", "\\begin{",
                "\\title", "/*", "$$ x", "$ ", "$ $",
            ] {
                run(f, &[("m", t)]);
            }
        }
    }
}
