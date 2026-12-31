//! Removes comments from LaTeX sources without changing what they typeset, for publishing them.
//!
//! The rule is to leave text alone whenever its meaning is in doubt: `\%`, `\verb|%|`, URLs and
//! verbatim-like environments keep every byte, and a project that changes what `%` means
//! (see [`unsafe_reason`]) is not touched at all. A comment that follows text keeps its bare
//! `%`, because that `%` also swallows the line break and the next line's indentation.

use std::collections::HashSet;

/// Environments whose body is literal text, besides names that [`is_literal_env`] recognises.
const LITERAL: [&str; 9] = [
    "alltt",
    "filecontents",
    "filecontents*",
    "asy",
    "asydef",
    "sagesilent",
    "sageblock",
    "luacode*",
    "semiverbatim",
];

/// Whether `%` may be literal inside `\begin{name}`. Generous on purpose: a false positive only
/// leaves a comment in place.
fn is_literal_env(name: &str, extra: &HashSet<String>) -> bool {
    let n = name.to_ascii_lowercase();
    LITERAL.contains(&name)
        || extra.contains(name)
        || ["verb", "listing", "code", "mint", "python", "lua"]
            .iter()
            .any(|w| n.contains(w))
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// The `{…}` group starting at or after `i` (blanks skipped): its content and the index after it.
fn group(b: &[u8], mut i: usize) -> Option<(&[u8], usize)> {
    while b.get(i).is_some_and(u8::is_ascii_whitespace) {
        i += 1;
    }
    if b.get(i) != Some(&b'{') {
        return None;
    }
    let start = i + 1;
    let mut depth = 0;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 1,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some((&b[start..i], i + 1));
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// Every position right after `\name` in `b` (whole control words only).
fn after_command<'a>(b: &'a [u8], name: &'a str) -> impl Iterator<Item = usize> + 'a {
    let n = name.len() + 1;
    (0..b.len().saturating_sub(n - 1)).filter_map(move |i| {
        (b[i] == b'\\'
            && &b[i + 1..i + n] == name.as_bytes()
            && !b.get(i + n).is_some_and(u8::is_ascii_alphabetic))
        .then_some(i + n)
    })
}

/// Environments the sources define on top of verbatim or listings, and `comment` when the
/// project gives that name a meaning of its own.
pub fn custom_literal_envs(sources: &[&[u8]]) -> HashSet<String> {
    let mut out = HashSet::new();
    for b in sources {
        for cmd in [
            "lstnewenvironment",
            "DefineVerbatimEnvironment",
            "RecustomVerbatimEnvironment",
            "newtcblisting",
            "NewTCBListing",
            "DeclareTCBListing",
            "includecomment",
        ] {
            for i in after_command(b, cmd) {
                if let Some((name, _)) = group(b, i) {
                    out.insert(String::from_utf8_lossy(name).into_owned());
                }
            }
        }
        for cmd in [
            "newenvironment",
            "renewenvironment",
            "NewDocumentEnvironment",
            "NewEnviron",
        ] {
            for i in after_command(b, cmd) {
                let i = if b.get(i) == Some(&b'*') { i + 1 } else { i };
                let Some((name, end)) = group(b, i) else {
                    continue;
                };
                let body = &b[end..(end + 600).min(b.len())];
                let literal = ["erbatim", "lst@", "lstlisting", "minted", "comment"]
                    .iter()
                    .any(|w| find(body, w.as_bytes()).is_some());
                if literal || name == b"comment" {
                    out.insert(String::from_utf8_lossy(name).into_owned());
                }
            }
        }
    }
    out
}

/// Why comments cannot be told from text in these sources, if so.
pub fn unsafe_reason(sources: &[&[u8]]) -> Option<&'static str> {
    for b in sources {
        for cmd in [
            "MakeShortVerb",
            "DefineShortVerb",
            "lstMakeShortInline",
            "newmintinline",
        ] {
            if after_command(b, cmd).next().is_some() {
                return Some("the project defines its own verbatim shorthand");
            }
        }
        for i in after_command(b, "catcode") {
            let rest = &b[i..(i + 6).min(b.len())];
            if find(rest, b"%").is_some() || find(rest, b"37").is_some() {
                return Some("the project changes the meaning of the % character");
            }
        }
        if find(b, br"\@makeother\%").is_some() {
            return Some("the project changes the meaning of the % character");
        }
        for cmd in [
            "NewDocumentCommand",
            "DeclareDocumentCommand",
            "RenewDocumentCommand",
            "ProvideDocumentCommand",
        ] {
            for i in after_command(b, cmd) {
                let spec = group(b, i).and_then(|(_, end)| group(b, end));
                if spec.is_some_and(|(s, _)| s.contains(&b'v')) {
                    return Some("the project defines a command with a verbatim argument");
                }
            }
        }
    }
    None
}

/// What one line of ordinary LaTeX turned out to be.
enum Line {
    Keep,
    /// The comment starts at this byte.
    CommentAt(usize),
    /// `\begin{name}` of a literal environment.
    Literal(String),
    /// `\end{document}` ends at this byte.
    End(usize),
}

fn scan_line(line: &[u8], extra: &HashSet<String>) -> Line {
    let mut i = 0;
    while i < line.len() {
        match line[i] {
            b'%' => return Line::CommentAt(i),
            b'\\' => {
                let start = i + 1;
                let mut j = start;
                while line.get(j).is_some_and(u8::is_ascii_alphabetic) {
                    j += 1;
                }
                if j == start {
                    i += 2;
                    continue;
                }
                match &line[start..j] {
                    b"verb" | b"lstinline" | b"mintinline" | b"Verb" | b"spverb" => {
                        match skip_inline_literal(line, start, j) {
                            Some(end) => i = end,
                            None => return Line::Keep,
                        }
                    }
                    b"url" | b"href" | b"path" | b"nolinkurl" | b"burl" | b"urlstyle" => {
                        match group(line, j) {
                            Some((_, end)) => i = end,
                            None if line[j..].iter().all(u8::is_ascii_whitespace) => i = j,
                            None => return Line::Keep,
                        }
                    }
                    b"begin" => {
                        if let Some((name, end)) = group(line, j) {
                            let name = String::from_utf8_lossy(name).into_owned();
                            if name == "comment" || is_literal_env(&name, extra) {
                                return Line::Literal(name);
                            }
                            i = end;
                        } else {
                            i = j;
                        }
                    }
                    b"end" => {
                        if let Some((b"document", end)) = group(line, j) {
                            return Line::End(end);
                        }
                        i = j;
                    }
                    _ => i = j,
                }
            }
            _ => i += 1,
        }
    }
    Line::Keep
}

/// The end of `\verb|…|`, `\lstinline[…]{…}` or `\mintinline[…]{lang}|…|`, whose name spans
/// `start..j`. `None` when it does not end on this line.
fn skip_inline_literal(line: &[u8], start: usize, mut j: usize) -> Option<usize> {
    let name = &line[start..j];
    if line.get(j) == Some(&b'*') {
        j += 1;
    }
    if name != b"verb" && line.get(j) == Some(&b'[') {
        j += line[j..].iter().position(|&c| c == b']')? + 1;
    }
    if name == b"mintinline" {
        j = group(line, j)?.1;
    }
    let delim = *line.get(j)?;
    if name != b"verb" && delim == b'{' {
        return Some(group(line, j)?.1);
    }
    let len = line[j + 1..].iter().position(|&c| c == delim)?;
    Some(j + 1 + len + 1)
}

/// `src` without its comments, without `comment` environments and without anything after
/// `\end{document}`. `extra` comes from [`custom_literal_envs`].
pub fn strip(src: &[u8], extra: &HashSet<String>) -> Vec<u8> {
    let mut out = Vec::with_capacity(src.len());
    let mut literal: Option<String> = None;
    let mut dropping = false;
    for (n, line) in src.split_inclusive(|&c| c == b'\n').enumerate() {
        if let Some(env) = &literal {
            let ends = find(line, format!("\\end{{{env}}}").as_bytes()).is_some();
            if !dropping {
                out.extend_from_slice(line);
            }
            if ends {
                literal = None;
                dropping = false;
            }
            continue;
        }
        match scan_line(line, extra) {
            Line::Keep => out.extend_from_slice(line),
            Line::End(end) => {
                out.extend_from_slice(&line[..end]);
                out.push(b'\n');
                return out;
            }
            Line::Literal(env) => {
                let end = format!("\\end{{{env}}}");
                // keep: comment.sty only recognises the markers alone on their lines; anything else
                // stays, as does an environment that never ends.
                let own = env == "comment"
                    && !extra.contains("comment")
                    && line.trim_ascii() == b"\\begin{comment}"
                    && closes_alone(src, out_of(src, line), end.as_bytes());
                if own {
                    dropping = true;
                } else {
                    out.extend_from_slice(line);
                }
                if find(line, end.as_bytes()).is_none() {
                    literal = Some(env);
                }
            }
            Line::CommentAt(at) => {
                let before = &line[..at];
                if before.iter().all(u8::is_ascii_whitespace) {
                    if n == 0 && line[at..].starts_with(b"%&") {
                        out.extend_from_slice(line);
                    }
                    continue;
                }
                out.extend_from_slice(&line[..=at]);
                let eol: &[u8] = if line.ends_with(b"\r\n") {
                    b"\r\n"
                } else if line.ends_with(b"\n") {
                    b"\n"
                } else {
                    b""
                };
                out.extend_from_slice(eol);
            }
        }
    }
    out
}

/// The offset just after `line`, a subslice of `src`.
fn out_of(src: &[u8], line: &[u8]) -> usize {
    line.as_ptr() as usize - src.as_ptr() as usize + line.len()
}

/// Whether the first line at or after `from` that contains `end` consists of it alone.
fn closes_alone(src: &[u8], from: usize, end: &[u8]) -> bool {
    src[from..]
        .split(|&c| c == b'\n')
        .find(|l| find(l, end).is_some())
        .is_some_and(|l| l.trim_ascii() == end)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(src: &str) -> String {
        let b = src.as_bytes();
        String::from_utf8(strip(b, &custom_literal_envs(&[b]))).unwrap()
    }

    #[test]
    fn removes_comments_but_not_percent_signs() {
        assert_eq!(s("a % secret\nb\n"), "a %\nb\n");
        assert_eq!(s("a\n  % secret\nb"), "a\nb");
        assert_eq!(s("50\\% off % secret\n"), "50\\% off %\n");
        assert_eq!(s("line\\\\% secret\r\nx"), "line\\\\%\r\nx");
        assert_eq!(s("\\foo{%\n  x}% secret"), "\\foo{%\n  x}%");
        assert_eq!(s("%&latex\n%&no\nx"), "%&latex\nx");
        assert_eq!(s("né % é\nü\n"), "né %\nü\n");
    }

    #[test]
    fn keeps_literal_text() {
        for keep in [
            "\\verb|100%| and \\verb*+%+ done\n",
            "\\url{http://x.y/a%20b} \\href{http://x/%7E}{t}\n",
            "\\lstinline[language=C]{a % b} \\mintinline{c}|%d|\n",
            "\\begin{verbatim}\n% keep\n\\end{verbatim}\n",
            "\\begin{lstlisting}[language=TeX]\nx % keep\n\\end{lstlisting}\n",
            "\\begin{Verbatim}\n\\end{verbatim} % keep\n\\end{Verbatim}\n",
            "\\begin{minted}{matlab}\n% keep\n\\end{minted}\n",
            "\\verb|unclosed % keep\n",
        ] {
            assert_eq!(s(keep), keep);
        }
        assert_eq!(
            s("\\begin{verbatim}\n%k\n\\end{verbatim}\n% gone\n"),
            "\\begin{verbatim}\n%k\n\\end{verbatim}\n"
        );
        let custom = "\\lstnewenvironment{prog}{}{}\n\\begin{prog}\n% keep\n\\end{prog}\n";
        assert_eq!(s(custom), custom);
        let custom = "\\newenvironment{shout}{\\verbatim}{\\endverbatim}\n\\begin{shout}\n% keep\n\\end{shout}\n";
        assert_eq!(s(custom), custom);
    }

    #[test]
    fn drops_comment_environments_and_the_tail() {
        assert_eq!(
            s("a\n\\begin{comment}\nsecret\n\\end{comment}\nb\n\\end{document} x\nsecret"),
            "a\nb\n\\end{document}\n"
        );
        let shown = "\\includecomment{comment}\n\\begin{comment}\nshown\n\\end{comment}\n";
        assert_eq!(s(shown), shown);
        let open = "\\begin{comment}\nnever closed\n";
        assert_eq!(s(open), open);
        let inline = "\\begin{comment}\nx\ny \\end{comment} z\n";
        assert_eq!(s(inline), inline);
        assert_eq!(s("% \\end{document}\nrest\n"), "rest\n");
    }

    #[test]
    fn spots_projects_it_must_not_touch() {
        let r = |t: &str| unsafe_reason(&[t.as_bytes()]).is_some();
        assert!(r("\\MakeShortVerb{\\|}"));
        assert!(r("\\catcode`\\%=12"));
        assert!(r("\\catcode37=12"));
        assert!(r("\\NewDocumentCommand{\\code}{v}{x}"));
        assert!(!r("\\catcode`\\@=11 \\NewDocumentCommand{\\x}{m o}{v}"));
        assert!(!r("\\usepackage{graphicx} 50\\%"));
    }
}
