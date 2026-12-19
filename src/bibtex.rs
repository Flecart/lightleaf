//! A small BibTeX reader for citations in Markdown pages: entries by key, with their fields turned
//! into plain text. It is forgiving (junk between entries is skipped, a broken entry ends the
//! file) and linear in the input, since `.bib` files come from project members.

use std::collections::HashMap;

/// One entry: its type (`article`, lowercased) and fields (names lowercased, values as plain text).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Entry {
    pub kind: String,
    pub fields: HashMap<String, String>,
}

impl Entry {
    pub fn get(&self, name: &str) -> Option<&str> {
        self.fields
            .get(name)
            .map(String::as_str)
            .filter(|v| !v.is_empty())
    }
}

/// Parse `text` into entries by key. Later duplicates are ignored, as BibTeX does.
pub fn parse(text: &str) -> HashMap<String, Entry> {
    let mut out = HashMap::new();
    let mut strings: HashMap<String, String> = HashMap::new();
    let mut p = Reader { s: text, i: 0 };
    while let Some(at) = p.s[p.i..].find('@') {
        p.i += at + 1;
        let kind = p.ident().to_ascii_lowercase();
        p.space();
        let close = match p.peek() {
            Some('{') => '}',
            Some('(') => ')',
            _ => continue,
        };
        p.i += 1;
        match kind.as_str() {
            "" => {}
            "comment" | "preamble" => {
                p.i -= 1;
                if p.skip_group().is_none() {
                    break;
                }
            }
            "string" => {
                if let Some((name, value)) = p.field(&strings) {
                    strings.insert(name, value);
                }
                p.space();
                if p.peek() == Some(close) {
                    p.i += 1;
                }
            }
            _ => {
                p.space();
                let k0 = p.i;
                while let Some(c) = p.peek() {
                    if c == ',' || c == close || c.is_whitespace() {
                        break;
                    }
                    p.i += c.len_utf8();
                }
                let key = p.s[k0..p.i].to_string();
                let mut entry = Entry {
                    kind,
                    fields: HashMap::new(),
                };
                loop {
                    p.space();
                    match p.peek() {
                        Some(',') => p.i += 1,
                        Some(c) if c == close => {
                            p.i += 1;
                            break;
                        }
                        None => break,
                        _ => match p.field(&strings) {
                            Some((name, value)) => {
                                entry.fields.insert(name, value);
                            }
                            None => break,
                        },
                    }
                }
                if !key.is_empty() {
                    out.entry(key).or_insert(entry);
                }
            }
        }
    }
    out
}

struct Reader<'a> {
    s: &'a str,
    i: usize,
}

impl Reader<'_> {
    fn peek(&self) -> Option<char> {
        self.s[self.i..].chars().next()
    }

    fn space(&mut self) {
        while let Some(c) = self.peek() {
            if !c.is_whitespace() {
                break;
            }
            self.i += c.len_utf8();
        }
    }

    fn ident(&mut self) -> &str {
        let i0 = self.i;
        while let Some(c) = self.peek() {
            if !(c.is_ascii_alphanumeric() || "_-:.+/".contains(c)) {
                break;
            }
            self.i += 1;
        }
        &self.s[i0..self.i]
    }

    /// Skip a `{…}` or `(…)` group starting at the cursor; its inner text, or None if unclosed.
    fn skip_group(&mut self) -> Option<&str> {
        let open = self.peek()?;
        let close = if open == '(' { ')' } else { '}' };
        let start = self.i + 1;
        let mut depth = 0usize;
        for (j, c) in self.s[self.i..].char_indices() {
            if c == open || (open == '(' && c == '{') {
                depth += 1;
            } else if c == close || (open == '(' && c == '}') {
                depth -= 1;
                if depth == 0 {
                    let end = self.i + j;
                    self.i = end + 1;
                    return Some(&self.s[start..end]);
                }
            }
        }
        self.i = self.s.len();
        None
    }

    /// `name = value # value …`; None when the text is not a field.
    fn field(&mut self, strings: &HashMap<String, String>) -> Option<(String, String)> {
        self.space();
        let name = self.ident().to_ascii_lowercase();
        if name.is_empty() {
            return None;
        }
        self.space();
        if self.peek() != Some('=') {
            return None;
        }
        self.i += 1;
        let mut value = String::new();
        loop {
            self.space();
            match self.peek()? {
                '{' => value.push_str(self.skip_group()?),
                '"' => {
                    let start = self.i + 1;
                    let mut depth = 0usize;
                    let mut end = None;
                    for (j, c) in self.s[start..].char_indices() {
                        match c {
                            '{' => depth += 1,
                            '}' => depth = depth.saturating_sub(1),
                            '"' if depth == 0 => {
                                end = Some(start + j);
                                break;
                            }
                            _ => {}
                        }
                    }
                    let Some(end) = end else {
                        self.i = self.s.len();
                        return None;
                    };
                    value.push_str(&self.s[start..end]);
                    self.i = end + 1;
                }
                _ => {
                    let word = self.ident().to_ascii_lowercase();
                    if word.is_empty() {
                        return None;
                    }
                    value.push_str(strings.get(&word).map_or(word.as_str(), String::as_str));
                }
            }
            self.space();
            if self.peek() == Some('#') {
                self.i += 1;
            } else {
                break;
            }
        }
        if name == "author" || name == "editor" {
            value = protect_braced_spaces(&value);
        }
        Some((name, plain(&value)))
    }
}

/// Spaces inside braces become non-breaking, so `{The Washington Post}` stays one name (as in
/// BibTeX) after the braces are dropped: [`names`] and [`last_name`] split on plain spaces only.
fn protect_braced_spaces(v: &str) -> String {
    let mut depth = 0usize;
    v.chars()
        .map(|c| {
            match c {
                '{' => depth += 1,
                '}' => depth = depth.saturating_sub(1),
                ' ' if depth > 0 => return '\u{a0}',
                _ => {}
            }
            c
        })
        .collect()
}

/// LaTeX in a field value as plain text: braces dropped, accents and a few symbols converted,
/// other commands reduced to their argument, whitespace collapsed.
pub fn plain(v: &str) -> String {
    let mut out = String::with_capacity(v.len());
    let mut chars = v.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '{' | '}' => {}
            '~' => out.push(' '),
            '-' if chars.peek() == Some(&'-') => {
                chars.next();
                if chars.peek() == Some(&'-') {
                    chars.next();
                    out.push('—');
                } else {
                    out.push('–');
                }
            }
            '\\' => {
                let Some(&n) = chars.peek() else { break };
                if n.is_ascii_alphabetic() {
                    let mut name = String::new();
                    while let Some(&a) = chars.peek() {
                        if !a.is_ascii_alphabetic() {
                            break;
                        }
                        name.push(a);
                        chars.next();
                    }
                    match name.as_str() {
                        "ss" => out.push('ß'),
                        "o" => out.push('ø'),
                        "O" => out.push('Ø'),
                        "aa" => out.push('å'),
                        "ae" => out.push('æ'),
                        "l" => out.push('ł'),
                        "i" => out.push('ı'),
                        "c" | "v" | "u" | "H" | "k" | "r" => {
                            if let Some(b) = accent_base(&mut chars) {
                                out.push_str(&accent(&name, b));
                            }
                            continue;
                        }
                        _ => {}
                    }
                    if chars.peek() == Some(&' ') {
                        chars.next();
                    }
                } else {
                    chars.next();
                    match n {
                        '\'' | '`' | '"' | '^' | '~' | '=' | '.' => {
                            if let Some(b) = accent_base(&mut chars) {
                                out.push_str(&accent(&n.to_string(), b));
                            }
                        }
                        '\\' => out.push(' '),
                        _ => out.push(n),
                    }
                }
            }
            '\u{a0}' => out.push(c),
            c if c.is_whitespace() => {
                if !out.ends_with(' ') {
                    out.push(' ');
                }
            }
            c => out.push(c),
        }
    }
    out.trim().to_string()
}

/// The letter an accent command applies to: `{e}`, ` e`, `e`, or the dotless `\i` / `\j`.
fn accent_base(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) -> Option<char> {
    while chars.peek().is_some_and(|c| *c == ' ' || *c == '{') {
        chars.next();
    }
    match chars.next()? {
        '\\' => match chars.next()? {
            'i' => Some('i'),
            'j' => Some('j'),
            c => Some(c),
        },
        c => Some(c),
    }
}

/// `base` with the accent `cmd` (`'`, `"`, `c`, `v`, …), as a precomposed letter where one exists.
fn accent(cmd: &str, base: char) -> String {
    let mark = match cmd {
        "'" => '\u{301}',
        "`" => '\u{300}',
        "\"" => '\u{308}',
        "^" => '\u{302}',
        "~" => '\u{303}',
        "=" => '\u{304}',
        "." => '\u{307}',
        "c" => '\u{327}',
        "v" => '\u{30C}',
        "u" => '\u{306}',
        "H" => '\u{30B}',
        "k" => '\u{328}',
        "r" => '\u{30A}',
        _ => return base.to_string(),
    };
    let composed = COMPOSED
        .iter()
        .find(|(b, m, _)| *b == base && *m == mark)
        .map(|(_, _, c)| *c);
    composed.map_or_else(|| format!("{base}{mark}"), |c| c.to_string())
}

/// The precomposed letters BibTeX files most often spell with accent commands.
const COMPOSED: &[(char, char, char)] = &[
    ('a', '\u{301}', 'á'),
    ('e', '\u{301}', 'é'),
    ('i', '\u{301}', 'í'),
    ('ı', '\u{301}', 'í'),
    ('o', '\u{301}', 'ó'),
    ('u', '\u{301}', 'ú'),
    ('y', '\u{301}', 'ý'),
    ('c', '\u{301}', 'ć'),
    ('n', '\u{301}', 'ń'),
    ('s', '\u{301}', 'ś'),
    ('z', '\u{301}', 'ź'),
    ('E', '\u{301}', 'É'),
    ('A', '\u{301}', 'Á'),
    ('a', '\u{300}', 'à'),
    ('e', '\u{300}', 'è'),
    ('i', '\u{300}', 'ì'),
    ('o', '\u{300}', 'ò'),
    ('u', '\u{300}', 'ù'),
    ('a', '\u{308}', 'ä'),
    ('e', '\u{308}', 'ë'),
    ('i', '\u{308}', 'ï'),
    ('o', '\u{308}', 'ö'),
    ('u', '\u{308}', 'ü'),
    ('A', '\u{308}', 'Ä'),
    ('O', '\u{308}', 'Ö'),
    ('U', '\u{308}', 'Ü'),
    ('a', '\u{302}', 'â'),
    ('e', '\u{302}', 'ê'),
    ('i', '\u{302}', 'î'),
    ('o', '\u{302}', 'ô'),
    ('u', '\u{302}', 'û'),
    ('a', '\u{303}', 'ã'),
    ('n', '\u{303}', 'ñ'),
    ('o', '\u{303}', 'õ'),
    ('c', '\u{327}', 'ç'),
    ('C', '\u{327}', 'Ç'),
    ('c', '\u{30C}', 'č'),
    ('s', '\u{30C}', 'š'),
    ('z', '\u{30C}', 'ž'),
    ('r', '\u{30C}', 'ř'),
    ('e', '\u{30C}', 'ě'),
    ('C', '\u{30C}', 'Č'),
    ('S', '\u{30C}', 'Š'),
    ('Z', '\u{30C}', 'Ž'),
    ('a', '\u{30A}', 'å'),
    ('o', '\u{30B}', 'ő'),
    ('u', '\u{30B}', 'ű'),
];

/// Authors (or editors) as display names, "First Last", from `A and B and C`.
pub fn names(field: &str) -> Vec<String> {
    field
        .split(" and ")
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(|n| match n.split_once(',') {
            Some((last, first)) => {
                let first = first.split(',').next_back().unwrap_or(first).trim();
                if first.is_empty() {
                    last.trim().to_string()
                } else {
                    format!("{first} {}", last.trim())
                }
            }
            None => n.to_string(),
        })
        .collect()
}

/// The last name of a display name from [`names`].
pub fn last_name(name: &str) -> &str {
    name.rsplit(' ').next().unwrap_or(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_entries_and_skips_junk() {
        let text = "% Cite as [[@key]] or user@example.org, then: @ junk\n\
            @string{ jmlr = \"Journal of ML\" }\n\
            @comment{ ignored @article{fake, title={no}} }\n\
            @Article{smith2020,\n  Title = {{The {B}est} Paper},\n  author = \"Smith, John and Jane Doe and M{\\\"u}ller, Kurt\",\n\
              journal = jmlr # \" (online)\",\n  year = 2020,\n  pages = {1--10},\n}\n\
            @misc( dup, title = {first} )\n@misc{dup, title={second}}\n\
            @book{x, title = {Caf\\'e na\\\"\\i{}ve \\c{c}a \\v{S}koda \\ss{} \\&~Co},}\n\
            @article{broken, title = {never closed";
        let bib = parse(text);
        let s = &bib["smith2020"];
        assert_eq!(s.kind, "article");
        assert_eq!(s.get("title"), Some("The Best Paper"));
        assert_eq!(s.get("journal"), Some("Journal of ML (online)"));
        assert_eq!(s.get("year"), Some("2020"));
        assert_eq!(s.get("pages"), Some("1–10"));
        assert_eq!(
            names(s.get("author").unwrap()),
            ["John Smith", "Jane Doe", "Kurt Müller"]
        );
        assert_eq!(bib["dup"].get("title"), Some("first"));
        let org = parse("@misc{o, author = {{The Washington Post} and {van Berg}, Jan}}");
        let names = names(org["o"].get("author").unwrap());
        assert_eq!(last_name(&names[0]), "The\u{a0}Washington\u{a0}Post");
        assert_eq!(last_name(&names[1]), "van\u{a0}Berg");
        assert_eq!(bib["x"].get("title"), Some("Café naïve ça Škoda ß & Co"));
        assert!(!bib.contains_key("fake") && !bib.contains_key("key"));
        assert_eq!(bib["broken"].get("title"), None);
    }

    #[test]
    fn junk_never_panics_and_stays_linear() {
        for s in [
            "@",
            "@{",
            "@a{",
            "@a{k,",
            "@a{k, t=",
            "@a{k, t={",
            "@a{k,t=\"x",
            "é@ü{ö,ä=ß}",
            "@a{k,=}",
        ] {
            parse(s);
        }
        let big = "@a{k, t = {".repeat(20_000);
        let started = std::time::Instant::now();
        parse(&big);
        parse(&"@".repeat(200_000));
        assert!(started.elapsed().as_secs() < 2);
    }
}
