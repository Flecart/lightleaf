//! Markdown projects: every `.md` file is a page, rendered to an HTML fragment that the editor
//! shows in place of the PDF, with the pages it links to and the pages that link back to it.
//!
//! Pages link with `[[wiki links]]` (`[[page]]`, `[[page|label]]`, `[[page#heading]]`, and
//! `![[image.png]]`) or ordinary links to project files (`[text](other.md#heading)`). Wiki
//! links resolve like Obsidian: a path relative to the page, then from the project root, then
//! any file with that name, then any page whose slugified name matches.
//!
//! The HTML is inserted into the app's own page, so it is built to be inert: raw HTML outside a
//! small allowlist is shown as text, links are restricted to http(s)/mailto and project files,
//! and every id gets an `md-` prefix so it cannot collide with the app's. Each block carries an empty
//! `<span data-line="N">` marker naming its source line, which the editor uses to jump between
//! source and preview in both directions.
//!
//! AI edit markup (`\AIadd`, `\AIdel`, `\AIdelmoved`, `\AInote`) uses the LaTeX syntax so the
//! editor's accept/reject tools work unchanged; it is shown as insertions, deletions and notes.

use crate::bibtex::{self, Entry};
use crate::{
    auth::User,
    error::{AppError, AppResult},
    state::{Role, SharedState},
    util::clean_rel_path,
};
use axum::{
    Json,
    extract::{Path, Query, State},
};
use pulldown_cmark::{CowStr, Event, LinkType, Options, Parser, Tag, TagEnd};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};

/// The rendered site of the last build, in the project's build directory.
const SITE_FILE: &str = ".markdown.json";
/// Larger pages are skipped (and reported) rather than rendered.
const MAX_PAGE_BYTES: u64 = 4 << 20;

/// keep: Private-use characters that stand for AI markup while the Markdown parser runs. Any
/// occurrence in the source is replaced first, so only the renderer can produce them.
const OPEN: char = '\u{E000}';
const SEP: char = '\u{E001}';
const CLOSE: char = '\u{E002}';

/// Parsed bibliographies by project path.
type Bibs = HashMap<String, HashMap<String, Entry>>;

/// Larger `.bib` files are not read.
const MAX_BIB_BYTES: u64 = 4 << 20;

fn is_bib(path: &str) -> bool {
    path.to_ascii_lowercase().ends_with(".bib")
}

pub fn is_page(path: &str) -> bool {
    let p = path.to_ascii_lowercase();
    p.ends_with(".md") || p.ends_with(".markdown")
}

/// A problem found while rendering, shown in the logs panel and as an editor diagnostic.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct Issue {
    pub level: String,
    pub file: Option<String>,
    pub line: Option<u32>,
    pub message: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Page {
    pub path: String,
    pub title: String,
    pub html: String,
    /// Pages this page links to, in path order.
    pub links: Vec<String>,
    /// Pages that link to this page, in path order.
    pub backlinks: Vec<String>,
}

#[derive(Serialize, Deserialize, Debug, Default)]
pub struct Site {
    pub pages: Vec<Page>,
    pub issues: Vec<Issue>,
}

impl Site {
    pub fn page(&self, path: &str) -> Option<&Page> {
        self.pages.iter().find(|p| p.path == path)
    }

    fn title(&self, path: &str) -> String {
        self.page(path)
            .map_or_else(|| stem(path), |p| p.title.clone())
    }

    /// A page with its links and backlinks expanded to `{ path, title }` for the client.
    pub fn page_json(&self, page: &Page) -> Value {
        let refs = |ps: &[String]| -> Vec<Value> {
            ps.iter()
                .map(|p| json!({ "path": p, "title": self.title(p) }))
                .collect()
        };
        json!({
            "path": page.path,
            "title": page.title,
            "html": page.html,
            "links": refs(&page.links),
            "backlinks": refs(&page.backlinks),
        })
    }
}

pub struct Urls<'a> {
    pub file: &'a dyn Fn(&str) -> String,
    pub embed: &'a dyn Fn(&str) -> String,
}

/// Renders every page. `files` lists every file of the project (pages included) so links to
/// figures and attachments resolve; `urls` turns a project path into a URL for them.
/// Renders every page in `sources`; `.bib` files among them are the bibliographies pages cite from.
pub fn render_site(files: &[String], sources: &[(String, String)], urls: &Urls) -> Site {
    let index = FileIndex::new(files);
    let bibs: Bibs = sources
        .iter()
        .filter(|(p, _)| is_bib(p))
        .map(|(p, t)| (p.clone(), bibtex::parse(t)))
        .collect();
    let mut site = Site::default();
    for (path, text) in sources.iter().filter(|(p, _)| is_page(p)) {
        let r = render_page(path, text, &index, &bibs, urls);
        site.issues.extend(r.issues);
        site.pages.push(Page {
            path: path.clone(),
            title: r.title,
            html: r.html,
            links: r.links.into_iter().filter(|l| l != path).collect(),
            backlinks: Vec::new(),
        });
    }
    let mut back: HashMap<String, BTreeSet<String>> = HashMap::new();
    for p in &site.pages {
        for l in &p.links {
            back.entry(l.clone()).or_default().insert(p.path.clone());
        }
    }
    for p in &mut site.pages {
        p.backlinks = back
            .remove(&p.path)
            .unwrap_or_default()
            .into_iter()
            .collect();
    }
    site.pages.sort_by(|a, b| a.path.cmp(&b.path));
    site
}

fn stem(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.rsplit_once('.')
        .map_or(name, |(s, _)| if s.is_empty() { name } else { s })
        .to_string()
}

fn dir_of(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(d, _)| d)
}

/// Joins `rel` onto `dir`, resolving `.` and `..`; `None` when it leaves the project.
fn join_path(dir: &str, rel: &str) -> Option<String> {
    let mut parts: Vec<&str> = if rel.starts_with('/') {
        Vec::new()
    } else {
        dir.split('/').filter(|s| !s.is_empty()).collect()
    };
    for seg in rel.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            s => parts.push(s),
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// GitHub-style heading slug: lowercase, spaces to `-`, other punctuation dropped.
pub fn slugify(s: &str) -> String {
    let mut out = String::new();
    for c in s.trim().chars().flat_map(char::to_lowercase) {
        if c.is_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
        } else if c.is_whitespace() {
            out.push('-');
        }
    }
    out
}

fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && let Some(v) = s
                .get(i + 1..i + 3)
                .and_then(|h| u8::from_str_radix(h, 16).ok())
        {
            out.push(v);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| s.to_string())
}

/// Percent-encodes a query parameter value.
pub fn encode_component(s: &str) -> String {
    let mut out = String::new();
    for &b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~/".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn strip_marks(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_open = false;
    for c in s.chars() {
        match c {
            OPEN => in_open = true,
            SEP => in_open = false,
            CLOSE => {}
            _ if in_open => {}
            _ => out.push(c),
        }
    }
    out
}

/// Every project file, with lookups for wiki-link resolution.
struct FileIndex {
    all: HashSet<String>,
    /// Lowercased file name (and, for pages, the name without extension) → paths.
    by_name: HashMap<String, Vec<String>>,
    /// Slug of a page's name without extension → paths.
    by_slug: HashMap<String, Vec<String>>,
}

impl FileIndex {
    fn new(files: &[String]) -> Self {
        let mut by_name: HashMap<String, Vec<String>> = HashMap::new();
        let mut by_slug: HashMap<String, Vec<String>> = HashMap::new();
        for f in files {
            let name = f.rsplit('/').next().unwrap_or(f).to_lowercase();
            by_name.entry(name).or_default().push(f.clone());
            if is_page(f) {
                let s = stem(f);
                by_name.entry(s.to_lowercase()).or_default().push(f.clone());
                by_slug.entry(slugify(&s)).or_default().push(f.clone());
            }
        }
        let sort = |m: &mut HashMap<String, Vec<String>>| {
            for v in m.values_mut() {
                v.sort_by_key(|p| (!is_page(p), p.matches('/').count(), p.clone()));
                v.dedup();
            }
        };
        sort(&mut by_name);
        sort(&mut by_slug);
        FileIndex {
            all: files.iter().cloned().collect(),
            by_name,
            by_slug,
        }
    }

    /// Resolves a wiki-link target written in a page in `dir`.
    fn wiki(&self, dir: &str, name: &str) -> Option<String> {
        let name = name.trim();
        let tries = [join_path(dir, name), join_path("", name)];
        for p in tries.into_iter().flatten() {
            for cand in [p.clone(), format!("{p}.md")] {
                if self.all.contains(&cand) {
                    return Some(cand);
                }
            }
        }
        let base = name.rsplit('/').next().unwrap_or(name).to_lowercase();
        if let Some(v) = self.by_name.get(&base) {
            return v.first().cloned();
        }
        let base_md = format!("{base}.md");
        if let Some(v) = self.by_name.get(&base_md) {
            return v.first().cloned();
        }
        let slug = slugify(&base);
        (!slug.is_empty())
            .then(|| self.by_slug.get(&slug).and_then(|v| v.first().cloned()))
            .flatten()
    }
}

/// Where a link or image points.
#[derive(Debug, PartialEq)]
enum Target {
    Page {
        path: String,
        anchor: Option<String>,
    },
    File(String),
    /// A heading on the same page (already slugified, with the `md-` prefix).
    Anchor(String),
    External(String),
    /// A project path that does not exist.
    Broken(String),
    /// A scheme that is not allowed (`javascript:`, `data:`, ...).
    Unsafe(String),
}

fn anchor_id(a: &str) -> String {
    format!("md-{}", slugify(&percent_decode(a)))
}

fn split_anchor(s: &str) -> (&str, Option<&str>) {
    match s.split_once('#') {
        Some((p, a)) => (p, (!a.is_empty()).then_some(a)),
        None => (s, None),
    }
}

/// The URL scheme of `url`, if it has one (`mailto:`, `https:`, ...).
fn scheme(url: &str) -> Option<String> {
    let end = url.find(':')?;
    let s = &url[..end];
    (!s.is_empty()
        && s.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.')))
    .then(|| s.to_ascii_lowercase())
}

fn resolve(index: &FileIndex, page: &str, dest: &str, wiki: bool, image: bool) -> Target {
    let dest = strip_marks(dest);
    let dest = dest.trim();
    let dir = dir_of(page);
    let found = |path: String, anchor: Option<&str>| {
        if is_page(&path) && !image {
            Target::Page {
                path,
                anchor: anchor.map(anchor_id),
            }
        } else {
            Target::File(path)
        }
    };
    if wiki {
        let (name, anchor) = split_anchor(dest);
        if name.trim().is_empty() {
            return anchor.map_or(Target::Broken(dest.into()), |a| {
                Target::Anchor(anchor_id(a))
            });
        }
        return match index.wiki(dir, name) {
            Some(p) => found(p, anchor),
            None => Target::Broken(name.trim().into()),
        };
    }
    if let Some(a) = dest.strip_prefix('#') {
        return Target::Anchor(anchor_id(a));
    }
    if dest.starts_with("//") {
        return Target::External(format!("https:{dest}"));
    }
    if let Some(s) = scheme(dest) {
        let lower = dest.to_ascii_lowercase();
        return match s.as_str() {
            "http" | "https" | "mailto" => Target::External(dest.into()),
            "data" if image && lower.starts_with("data:image/") => Target::External(dest.into()),
            _ => Target::Unsafe(s),
        };
    }
    let (path, anchor) = split_anchor(dest);
    let path = path.split('?').next().unwrap_or(path);
    let decoded = percent_decode(path);
    match join_path(dir, &decoded) {
        Some(p) if index.all.contains(&p) => found(p, anchor),
        Some(p) => Target::Broken(p),
        None => Target::Broken(decoded),
    }
}

const ALLOWED_TAGS: &[&str] = &[
    "div",
    "span",
    "p",
    "figure",
    "figcaption",
    "strong",
    "b",
    "em",
    "i",
    "u",
    "s",
    "small",
    "sub",
    "sup",
    "mark",
    "code",
    "br",
    "hr",
    "ul",
    "ol",
    "li",
    "a",
    "iframe",
    "d-cite",
];
const VOID_TAGS: &[&str] = &["br", "hr"];

#[derive(Debug)]
struct RawTag {
    name: &'static str,
    close: bool,
    attrs: Vec<(String, String)>,
    len: usize,
}

impl RawTag {
    fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
}

fn parse_tag(s: &str) -> Option<RawTag> {
    let b = s.as_bytes();
    let mut i = 1;
    let close = b.get(i) == Some(&b'/');
    if close {
        i += 1;
    }
    let start = i;
    while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'-') {
        i += 1;
    }
    let lower = s.get(start..i)?.to_ascii_lowercase();
    let name = *ALLOWED_TAGS.iter().find(|n| **n == lower)?;
    let mut attrs = Vec::new();
    loop {
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        match b.get(i)? {
            b'>' => break,
            b'/' if b.get(i + 1) == Some(&b'>') && !close => {
                i += 1;
                break;
            }
            _ if close => return None,
            _ => {}
        }
        let k0 = i;
        while i < b.len() && !b[i].is_ascii_whitespace() && !b"=>/\"'".contains(&b[i]) {
            i += 1;
        }
        if i == k0 {
            return None;
        }
        let key = s[k0..i].to_ascii_lowercase();
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        let mut value = String::new();
        if b.get(i) == Some(&b'=') {
            i += 1;
            while i < b.len() && b[i].is_ascii_whitespace() {
                i += 1;
            }
            let q = *b.get(i)?;
            if q == b'"' || q == b'\'' {
                let end = i + 1 + s[i + 1..].find(q as char)?;
                value = s[i + 1..end].to_string();
                i = end + 1;
            } else {
                let v0 = i;
                while i < b.len() && !b[i].is_ascii_whitespace() && b[i] != b'>' {
                    i += 1;
                }
                value = s[v0..i].to_string();
            }
        }
        attrs.push((key, value));
    }
    let len = i + 1;
    if s[..len].contains([OPEN, SEP, CLOSE]) {
        return None;
    }
    // keep: a <d-cite> without keys (prose that mentions the tag) stays literal text.
    if name == "d-cite"
        && !close
        && !attrs
            .iter()
            .any(|(k, v)| k == "key" && v.split(',').any(|x| !x.trim().is_empty()))
    {
        return None;
    }
    Some(RawTag {
        name,
        close,
        attrs,
        len,
    })
}

fn allowed_html(block: &str) -> bool {
    let mut rest = block;
    while let Some(i) = rest.find('<') {
        match parse_tag(&rest[i..]) {
            Some(t) => rest = &rest[i + t.len..],
            None => return false,
        }
    }
    true
}

/// Undo the character references an attribute value commonly carries (`&amp;` in a URL query).
fn unescape_attr(v: &str) -> String {
    v.replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

fn safe_class(c: &str) -> Option<String> {
    let names: Vec<String> = c
        .split_ascii_whitespace()
        .filter(|n| {
            n.len() <= 60
                && n.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        })
        .take(10)
        .map(|n| format!("md-{n}"))
        .collect();
    (!names.is_empty()).then(|| names.join(" "))
}

const BLOCK_TAGS: &[&str] = &["div", "p", "figure", "figcaption", "hr", "ul", "ol", "li"];

fn has_block_html(text: &str) -> bool {
    text.match_indices('<')
        .any(|(i, _)| parse_tag(&text[i..]).is_some_and(|t| BLOCK_TAGS.contains(&t.name)))
}

fn safe_dim(v: &str) -> Option<String> {
    let v = v.trim();
    let (n, pct) = match v.strip_suffix('%') {
        Some(n) => (n, true),
        None => (v.strip_suffix("px").unwrap_or(v), false),
    };
    (!n.is_empty() && n.len() <= 5 && n.bytes().all(|b| b.is_ascii_digit()))
        .then(|| if pct { format!("{n}%") } else { n.to_string() })
}

fn embed_src(src: &str) -> String {
    let src = src.trim();
    if let Some(inner) = src.strip_prefix("{{").and_then(|s| s.strip_suffix("}}")) {
        let inner = inner.trim();
        for q in ['\'', '"'] {
            if let Some(rest) = inner.strip_prefix(q)
                && let Some(end) = rest.find(q)
            {
                return rest[..end].to_string();
            }
        }
    }
    let mut out = String::new();
    let mut rest = src;
    while let Some(i) = rest.find("{{") {
        out.push_str(&rest[..i]);
        rest = rest[i..].find("}}").map_or("", |j| &rest[i + j + 2..]);
    }
    out.push_str(rest);
    out.trim().to_string()
}

fn resolve_embed(index: &FileIndex, page: &str, src: &str) -> Target {
    let src = embed_src(&strip_marks(src));
    match resolve(index, page, &src, false, true) {
        Target::Broken(missing) => {
            let rel = percent_decode(src.split(['?', '#']).next().unwrap_or(""));
            let rel = rel.trim_start_matches('/');
            std::iter::successors(Some(dir_of(page)), |d| (!d.is_empty()).then(|| dir_of(d)))
                .find_map(|d| join_path(d, rel).filter(|p| index.all.contains(p)))
                .map_or(Target::Broken(missing), Target::File)
        }
        Target::External(u) if scheme(&u).as_deref() == Some("data") => {
            Target::Unsafe("data".into())
        }
        t => t,
    }
}

/// AI edit markup kinds, as in the editor's `aiMarkup.ts`.
#[derive(Clone, Copy, Debug, PartialEq)]
enum AiKind {
    Add,
    Del,
    DelMoved,
    Note,
}

#[derive(Debug)]
struct AiMark {
    kind: AiKind,
    tag: String,
    place: String,
}

impl AiMark {
    fn open(&self) -> String {
        let (el, class, label) = match self.kind {
            AiKind::Add => ("ins", "ai-add", "AI addition".to_string()),
            AiKind::Del => ("del", "ai-del", "AI deletion".to_string()),
            AiKind::DelMoved => (
                "del",
                "ai-delmoved",
                format!("AI: moved to {}", strip_marks(&self.place)),
            ),
            AiKind::Note => ("span", "ai-note", "AI note".to_string()),
        };
        let title = if self.tag.is_empty() {
            label
        } else {
            format!("{label} · {}", self.tag)
        };
        format!(
            "<{el} class=\"ai {class}\" title=\"{}\">",
            escape_html(&title)
        )
    }

    fn close(&self) -> &'static str {
        match self.kind {
            AiKind::Add => "</ins>",
            AiKind::Del | AiKind::DelMoved => "</del>",
            AiKind::Note => "</span>",
        }
    }
}

struct RawMark {
    kind: AiKind,
    from: usize,
    to: usize,
    tag: String,
    args: Vec<(usize, usize)>,
}

/// Nesting deeper than this renders the inner marks as plain text, keeping recursion bounded.
const MAX_AI_DEPTH: usize = 16;

/// Matching closing bracket for every `{` and `[`, found in one pass. A backslash escapes the
/// next byte, as in LaTeX; unmatched brackets have no entry.
struct Brackets {
    curly: HashMap<usize, usize>,
    square: HashMap<usize, usize>,
}

impl Brackets {
    fn new(b: &[u8]) -> Self {
        let (mut curly, mut square) = (HashMap::new(), HashMap::new());
        let (mut cs, mut ss) = (Vec::new(), Vec::new());
        let mut j = 0;
        while j < b.len() {
            match b[j] {
                b'\\' => j += 1,
                b'{' => cs.push(j),
                b'[' => ss.push(j),
                b'}' => {
                    if let Some(o) = cs.pop() {
                        curly.insert(o, j);
                    }
                }
                b']' => {
                    if let Some(o) = ss.pop() {
                        square.insert(o, j);
                    }
                }
                _ => {}
            }
            j += 1;
        }
        Brackets { curly, square }
    }
}

fn skip_space(b: &[u8], mut i: usize, hi: usize) -> usize {
    while i < hi && matches!(b[i], b' ' | b'\t' | b'\n') {
        i += 1;
    }
    i
}

/// The outermost complete AI marks in `t[lo..hi]`. Unlike LaTeX, Markdown has no `%` comments,
/// so only an escaping backslash (`\\AIadd`) disables a mark.
fn ai_marks(t: &str, lo: usize, hi: usize, br: &Brackets) -> Vec<RawMark> {
    let b = t.as_bytes();
    let close = |m: &HashMap<usize, usize>, j: usize| m.get(&j).copied().filter(|&e| e < hi);
    let mut out = Vec::new();
    let mut i = lo;
    while let Some(k) = t[i..hi].find("\\AI") {
        let from = i + k;
        let rest = &t[from + 1..hi];
        let (kind, len, nargs) = if rest.starts_with("AIdelmoved") {
            (AiKind::DelMoved, 10, 2)
        } else if rest.starts_with("AIadd") {
            (AiKind::Add, 5, 1)
        } else if rest.starts_with("AIdel") {
            (AiKind::Del, 5, 1)
        } else if rest.starts_with("AInote") {
            (AiKind::Note, 6, 1)
        } else {
            i = from + 3;
            continue;
        };
        let after = from + 1 + len;
        i = after;
        if after < hi && (b[after].is_ascii_alphabetic() || b[after] == b'@') {
            continue;
        }
        let slashes = b[lo..from]
            .iter()
            .rev()
            .take_while(|&&c| c == b'\\')
            .count();
        if slashes % 2 == 1 {
            continue;
        }
        let mut j = skip_space(b, after, hi);
        let mut tag = String::new();
        if j < hi && b[j] == b'[' {
            let Some(e) = close(&br.square, j) else {
                continue;
            };
            tag = t[j + 1..e].trim().to_string();
            j = skip_space(b, e + 1, hi);
        }
        let mut args = Vec::new();
        for a in 0..nargs {
            if j >= hi || b[j] != b'{' {
                break;
            }
            let Some(e) = close(&br.curly, j) else {
                break;
            };
            args.push((j + 1, e));
            j = if a + 1 < nargs {
                skip_space(b, e + 1, hi)
            } else {
                e + 1
            };
        }
        if args.len() < nargs {
            continue;
        }
        out.push(RawMark {
            kind,
            from,
            to: j,
            tag,
            args,
        });
        i = j;
    }
    out
}

/// The source with AI marks replaced by placeholder characters, and a map back to source
/// offsets for line numbers.
struct Prepared {
    text: String,
    marks: Vec<AiMark>,
    /// `(offset in text, offset in source)` at the start of each copied run.
    map: Vec<(usize, usize)>,
}

impl Prepared {
    fn new(src: &str) -> Self {
        let clean: String = src
            .chars()
            .map(|c| {
                if matches!(c, OPEN | SEP | CLOSE) {
                    '\u{FFFD}'
                } else {
                    c
                }
            })
            .collect();
        let mut p = Prepared {
            text: String::with_capacity(clean.len()),
            marks: Vec::new(),
            map: Vec::new(),
        };
        let br = Brackets::new(clean.as_bytes());
        p.rewrite(&clean, 0, clean.len(), &br, 0);
        p
    }

    fn copy(&mut self, s: &str, at: usize) {
        if !s.is_empty() {
            self.map.push((self.text.len(), at));
            self.text.push_str(s);
        }
    }

    fn sentinel(&mut self, s: &str, at: usize) {
        self.map.push((self.text.len(), at));
        self.text.push_str(s);
    }

    /// Copies `src[lo..hi]`, replacing AI marks (and, up to `MAX_AI_DEPTH`, marks inside them).
    fn rewrite(&mut self, src: &str, lo: usize, hi: usize, br: &Brackets, depth: usize) {
        if depth >= MAX_AI_DEPTH {
            self.copy(&src[lo..hi], lo);
            return;
        }
        let mut pos = lo;
        for m in ai_marks(src, lo, hi, br) {
            self.copy(&src[pos..m.from], pos);
            let idx = self.marks.len();
            let (bf, bt) = *m.args.last().expect("marks have arguments");
            self.marks.push(AiMark {
                kind: m.kind,
                tag: m.tag,
                place: if m.args.len() > 1 {
                    src[m.args[0].0..m.args[0].1].to_string()
                } else {
                    String::new()
                },
            });
            self.sentinel(&format!("{OPEN}{idx}{SEP}"), m.from);
            self.rewrite(src, bf, bt, br, depth + 1);
            self.sentinel(&CLOSE.to_string(), bt);
            pos = m.to;
        }
        self.copy(&src[pos..hi], pos);
    }

    fn source_offset(&self, off: usize) -> usize {
        let i = self.map.partition_point(|&(t, _)| t <= off);
        match i.checked_sub(1).map(|i| self.map[i]) {
            Some((t, s)) => s + (off - t),
            None => off,
        }
    }
}

struct Rendered {
    title: String,
    html: String,
    links: BTreeSet<String>,
    issues: Vec<Issue>,
}

/// Whether text inside this block is inline content, where AI markup spans can be open.
fn inline_container(tag: &Tag) -> bool {
    matches!(
        tag,
        Tag::Paragraph
            | Tag::Heading { .. }
            | Tag::TableCell
            | Tag::CodeBlock(_)
            | Tag::Item
            | Tag::HtmlBlock
            | Tag::DefinitionListTitle
            | Tag::DefinitionListDefinition
    )
}

fn is_inline_tag(tag: &Tag) -> bool {
    matches!(
        tag,
        Tag::Emphasis
            | Tag::Strong
            | Tag::Strikethrough
            | Tag::Superscript
            | Tag::Subscript
            | Tag::Link { .. }
            | Tag::Image { .. }
    )
}

fn is_inline_end(tag: &TagEnd) -> bool {
    matches!(
        tag,
        TagEnd::Emphasis
            | TagEnd::Strong
            | TagEnd::Strikethrough
            | TagEnd::Superscript
            | TagEnd::Subscript
            | TagEnd::Link
            | TagEnd::Image
    )
}

struct Writer<'a> {
    page: &'a str,
    index: &'a FileIndex,
    urls: &'a Urls<'a>,
    prep: &'a Prepared,
    raw_open: Vec<&'static str>,
    raw_block: bool,
    carry: bool,
    /// Byte offsets of the source's line starts.
    lines: Vec<usize>,
    out: Vec<Event<'a>>,
    /// Inline-container flag for each open block.
    blocks: Vec<bool>,
    /// AI marks open in the source, and how many of them are open in the output.
    ai_open: Vec<usize>,
    ai_emitted: usize,
    /// Whether each open link produced an `<a>`.
    link_stack: Vec<bool>,
    /// Alt text being collected for an image, and its resolved attributes.
    image: Option<(String, String, String)>,
    /// Output index, level, plain text and source offset of the heading being written.
    heading: Option<(usize, u8, String, usize)>,
    in_meta: bool,
    meta: String,
    first_h1: Option<String>,
    slugs: HashMap<String, usize>,
    footnotes: HashMap<String, usize>,
    links: BTreeSet<String>,
    issues: Vec<Issue>,
    bibs: &'a Bibs,
    /// The page's bibliography, once the first citation looked it up (None inside: not found).
    bib: Option<Option<&'a HashMap<String, Entry>>>,
    /// Cited keys in order of first citation; the number of a key is its position + 1.
    cited: Vec<String>,
}

impl<'a> Writer<'a> {
    fn line(&self, off: usize) -> u32 {
        let src = self.prep.source_offset(off);
        self.lines.partition_point(|&l| l <= src) as u32
    }

    fn html(&mut self, s: String) {
        self.out
            .push(Event::InlineHtml(CowStr::Boxed(s.into_boxed_str())));
    }

    fn marker(&mut self, off: usize) {
        let line = self.line(off);
        self.html(format!("<span data-line=\"{line}\"></span>"));
    }

    fn warn(&mut self, off: usize, message: String) {
        let line = self.line(off);
        self.issues.push(Issue {
            level: "warning".into(),
            file: Some(self.page.to_string()),
            line: Some(line),
            message,
        });
    }

    fn close_ai(&mut self) {
        for i in (0..self.ai_emitted).rev() {
            let close = self.prep.marks[self.ai_open[i]].close();
            self.html(close.into());
        }
        self.ai_emitted = 0;
    }

    fn reopen_ai(&mut self) {
        if !self.blocks.last().copied().unwrap_or(false) {
            return;
        }
        while self.ai_emitted < self.ai_open.len() {
            let open = self.prep.marks[self.ai_open[self.ai_emitted]].open();
            self.html(open);
            self.ai_emitted += 1;
        }
    }

    /// Emits text, turning AI placeholders into tags. `code` keeps it inside `<code>`.
    fn text(&mut self, s: &str) {
        if let Some((_, _, alt)) = &mut self.image {
            alt.push_str(&strip_marks(s));
            return;
        }
        if let Some((_, _, h, _)) = &mut self.heading {
            h.push_str(&strip_marks(s));
        }
        let mut rest = s;
        while let Some(i) = rest.find([OPEN, CLOSE]) {
            if i > 0 {
                self.out.push(Event::Text(CowStr::Boxed(rest[..i].into())));
            }
            let c = rest[i..].chars().next().unwrap_or(CLOSE);
            rest = &rest[i + c.len_utf8()..];
            if c == OPEN {
                let end = rest.find(SEP).unwrap_or(rest.len());
                let idx: usize = rest[..end].parse().unwrap_or(usize::MAX);
                rest = rest.get(end + SEP.len_utf8()..).unwrap_or("");
                if idx < self.prep.marks.len() {
                    self.reopen_ai();
                    self.ai_open.push(idx);
                    if self.blocks.last().copied().unwrap_or(false) {
                        let open = self.prep.marks[idx].open();
                        self.html(open);
                        self.ai_emitted += 1;
                    }
                }
            } else if let Some(idx) = self.ai_open.pop() {
                if self.ai_emitted > self.ai_open.len() {
                    let close = self.prep.marks[idx].close();
                    self.html(close.into());
                    self.ai_emitted = self.ai_open.len();
                }
            }
        }
        if !rest.is_empty() {
            self.out.push(Event::Text(CowStr::Boxed(rest.into())));
        }
    }

    /// Open a link to `dest`, with `class` (already safe) added to the generated one. False when
    /// the URL was unsafe and nothing was emitted.
    fn link_open(
        &mut self,
        off: usize,
        dest: &str,
        title: &str,
        wiki: bool,
        class: Option<&str>,
    ) -> bool {
        let title = strip_marks(title);
        let t_attr = if title.is_empty() {
            String::new()
        } else {
            format!(" title=\"{}\"", escape_html(&title))
        };
        let tag = match resolve(self.index, self.page, dest, wiki, false) {
            Target::Page { path, anchor } => {
                self.links.insert(path.clone());
                let a = anchor
                    .map(|a| format!(" data-anchor=\"{}\"", escape_html(&a)))
                    .unwrap_or_default();
                format!(
                    "<a class=\"md-page-link\" href=\"{0}\" data-page=\"{0}\"{a}{t_attr}>",
                    escape_html(&path)
                )
            }
            Target::File(path) => format!(
                "<a href=\"{}\" target=\"_blank\" rel=\"noopener\"{t_attr}>",
                escape_html(&(self.urls.file)(&path))
            ),
            Target::Anchor(a) => format!(
                "<a href=\"#{0}\" data-anchor=\"{0}\"{t_attr}>",
                escape_html(&a)
            ),
            Target::External(u) => format!(
                "<a href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer nofollow\"{t_attr}>",
                escape_html(&u)
            ),
            Target::Broken(p) => {
                self.warn(off, format!("broken link: no page or file named '{p}'"));
                format!(
                    "<a class=\"md-broken\" title=\"{}\">",
                    escape_html(&format!("No page or file named '{p}'"))
                )
            }
            Target::Unsafe(s) => {
                self.warn(off, format!("link with a '{s}:' URL removed"));
                return false;
            }
        };
        let tag = match class {
            Some(c) if tag.starts_with("<a class=\"") => {
                tag.replacen("<a class=\"", &format!("<a class=\"{c} "), 1)
            }
            Some(c) => tag.replacen("<a", &format!("<a class=\"{c}\""), 1),
            None => tag,
        };
        self.html(tag);
        true
    }

    fn image_src(&mut self, off: usize, dest: &str, wiki: bool) -> Option<String> {
        match resolve(self.index, self.page, dest, wiki, true) {
            Target::File(p) | Target::Page { path: p, .. } => Some((self.urls.file)(&p)),
            Target::External(u) => Some(u),
            Target::Anchor(_) => None,
            Target::Broken(p) => {
                self.warn(off, format!("missing image '{p}'"));
                None
            }
            Target::Unsafe(s) => {
                self.warn(off, format!("image with a '{s}:' URL removed"));
                None
            }
        }
    }

    fn raw_html(&mut self, s: &str, off: usize) {
        if self.image.is_some() {
            self.text(s);
            return;
        }
        let mut rest = s;
        while let Some(i) = rest.find('<') {
            match parse_tag(&rest[i..]) {
                Some(t) => {
                    if i > 0 {
                        self.text(&rest[..i]);
                    }
                    self.raw_tag(&t, off);
                    rest = &rest[i + t.len..];
                }
                None => {
                    self.text(&rest[..=i]);
                    rest = &rest[i + 1..];
                }
            }
        }
        if !rest.is_empty() {
            self.text(rest);
        }
    }

    fn raw_tag(&mut self, t: &RawTag, off: usize) {
        if t.close {
            if let Some(at) = self.raw_open.iter().rposition(|n| *n == t.name) {
                for n in self.raw_open.split_off(at).into_iter().rev() {
                    self.html(format!("</{n}>"));
                }
            }
            return;
        }
        if t.name == "iframe" {
            let html = self.iframe(t, off);
            self.html(html);
            return;
        }
        if t.name == "d-cite" {
            let html = self.cite(t.attr("key").unwrap_or_default(), off);
            self.html(html);
            return;
        }
        let safe = t.attr("class").and_then(safe_class);
        if t.name == "a" {
            // keep: a link inside a link is invalid HTML; the browser would close the outer one early.
            if !self.link_stack.is_empty() || self.raw_open.contains(&"a") {
                return;
            }
            if let Some(href) = t.attr("href") {
                let title = t.attr("title").map(unescape_attr).unwrap_or_default();
                if self.link_open(off, &unescape_attr(href), &title, false, safe.as_deref()) {
                    self.raw_open.push("a");
                }
                return;
            }
        }
        let class = safe.map(|c| format!(" class=\"{c}\"")).unwrap_or_default();
        self.html(format!("<{}{class}>", t.name));
        if !VOID_TAGS.contains(&t.name) {
            self.raw_open.push(t.name);
        }
    }

    /// The page's bibliography: the `bibliography:` front matter file, looked up from the page's
    /// folder upwards and then in `assets/bibliography/` (the al-folio layout). Warns once.
    fn bibliography(&mut self, off: usize) -> Option<&'a HashMap<String, Entry>> {
        if let Some(b) = self.bib {
            return b;
        }
        let name = meta_value(&self.meta, "bibliography");
        let found = name.as_deref().and_then(|name| {
            let mut dir = dir_of(self.page);
            loop {
                if let Some(b) = join_path(dir, name).and_then(|p| self.bibs.get(&p)) {
                    return Some(b);
                }
                if dir.is_empty() {
                    break;
                }
                dir = dir_of(dir);
            }
            join_path("assets/bibliography", name).and_then(|p| self.bibs.get(&p))
        });
        match (&name, found) {
            (None, _) => self.warn(
                off,
                "citation without a bibliography: add `bibliography: refs.bib` to the front matter"
                    .into(),
            ),
            (Some(n), None) => self.warn(off, format!("bibliography '{n}' not found")),
            _ => {}
        }
        self.bib = Some(found);
        found
    }

    /// `[1, 2]` for `<d-cite key="a,b">`: numbered by first citation, linked to the reference list.
    fn cite(&mut self, keys: &str, off: usize) -> String {
        let bib = self.bibliography(off);
        let mut parts = Vec::new();
        for key in keys.split(',').map(str::trim).filter(|k| !k.is_empty()) {
            match bib.and_then(|b| b.get(key)) {
                Some(e) => {
                    let n = match self.cited.iter().position(|k| k == key) {
                        Some(i) => i + 1,
                        None => {
                            self.cited.push(key.to_string());
                            self.cited.len()
                        }
                    };
                    parts.push(format!(
                        "<a href=\"#md-cite-{n}\" data-anchor=\"md-cite-{n}\" title=\"{}\">{n}</a>",
                        escape_html(&cite_hint(e))
                    ));
                }
                None => {
                    if bib.is_some() {
                        self.warn(off, format!("unknown citation key '{key}'"));
                    }
                    parts.push(format!(
                        "<a class=\"md-broken\" title=\"{}\">?</a>",
                        escape_html(&format!("No bibliography entry '{key}'"))
                    ));
                }
            }
        }
        format!("<span class=\"md-cite\">[{}]</span>", parts.join(", "))
    }

    /// The numbered list of cited entries, after the page's content.
    fn references(&mut self) {
        let Some(Some(bib)) = self.bib else { return };
        if self.cited.is_empty() {
            return;
        }
        let mut html = String::from("<section class=\"md-references\"><h2>References</h2><ol>");
        for (i, key) in self.cited.iter().enumerate() {
            if let Some(e) = bib.get(key) {
                html.push_str(&format!(
                    "<li id=\"md-cite-{}\">{}</li>",
                    i + 1,
                    reference(e)
                ));
            }
        }
        html.push_str("</ol></section>");
        self.html(html);
    }

    fn finish_carry(&mut self) {
        if self.carry {
            self.carry = false;
            self.close_raw();
            self.close_ai();
            self.html("</div>".into());
        }
    }

    fn close_raw(&mut self) {
        while let Some(n) = self.raw_open.pop() {
            self.html(format!("</{n}>"));
        }
    }

    fn iframe(&mut self, t: &RawTag, off: usize) -> String {
        let src = t.attr("src").unwrap_or("");
        match resolve_embed(self.index, self.page, src) {
            Target::File(path) => {
                let mut attrs = String::new();
                for k in ["width", "height"] {
                    if let Some(v) = t.attr(k).and_then(safe_dim) {
                        attrs.push_str(&format!(" {k}=\"{v}\""));
                    }
                }
                if let Some(title) = t.attr("title").map(strip_marks) {
                    attrs.push_str(&format!(" title=\"{}\"", escape_html(&title)));
                }
                // keep: no src until the viewer presses play, so animations do not start by themselves.
                // keep: only the renderer emits data-src / data-embed-play (page attributes are never copied).
                format!(
                    "<span class=\"md-embed-wrap\"><iframe class=\"md-embed\" data-src=\"{}\" sandbox=\"allow-scripts\" referrerpolicy=\"no-referrer\"{attrs}></iframe>\
                     <button type=\"button\" class=\"md-embed-play\" data-embed-play title=\"Run {}\">▶ Run</button></span>",
                    escape_html(&(self.urls.embed)(&path)),
                    escape_html(&path)
                )
            }
            Target::External(u) => {
                self.warn(
                    off,
                    format!(
                        "embedded page '{u}' is shown as a link: only project files are embedded"
                    ),
                );
                format!(
                    "<a class=\"md-embed-link\" href=\"{0}\" target=\"_blank\" rel=\"noopener noreferrer nofollow\">{0}</a>",
                    escape_html(&u)
                )
            }
            Target::Unsafe(s) => {
                self.warn(off, format!("iframe with a '{s}:' URL removed"));
                String::new()
            }
            Target::Broken(p) | Target::Page { path: p, .. } | Target::Anchor(p) => {
                self.warn(off, format!("missing embedded file '{p}'"));
                format!(
                    "<span class=\"md-broken\">[embedded file {}]</span>",
                    escape_html(&p)
                )
            }
        }
    }

    fn start(&mut self, tag: Tag<'a>, range: std::ops::Range<usize>) {
        let off = range.start;
        if self.image.is_some() {
            return;
        }
        if is_inline_tag(&tag) {
            match tag {
                Tag::Link {
                    link_type,
                    dest_url,
                    title,
                    ..
                } => {
                    let wiki = matches!(link_type, LinkType::WikiLink { .. });
                    let emitted = self.link_open(off, &dest_url, &title, wiki, None);
                    self.link_stack.push(emitted);
                }
                Tag::Image {
                    link_type,
                    dest_url,
                    title,
                    ..
                } => {
                    let wiki = matches!(link_type, LinkType::WikiLink { .. });
                    let src = self.image_src(off, &dest_url, wiki).unwrap_or_default();
                    self.image = Some((src, strip_marks(&title), String::new()));
                }
                t => self.out.push(Event::Start(t)),
            }
            return;
        }
        if self.carry {
            let continues = match &tag {
                Tag::Paragraph => true,
                Tag::HtmlBlock => allowed_html(&self.prep.text[range.clone()]),
                _ => false,
            };
            if continues {
                self.carry = false;
                self.raw_block = true;
                self.blocks.push(true);
                self.marker(off);
                return;
            }
            self.finish_carry();
        }
        self.close_ai();
        let inline = inline_container(&tag);
        match tag {
            Tag::MetadataBlock(_) => {
                self.in_meta = true;
                return;
            }
            Tag::Heading { level, .. } => {
                self.heading = Some((self.out.len(), level as u8, String::new(), off));
            }
            Tag::Paragraph if has_block_html(&self.prep.text[range.clone()]) => {
                self.raw_block = true;
                self.html("<div class=\"md-html\">".into());
            }
            Tag::HtmlBlock => {
                self.raw_block = allowed_html(&self.prep.text[range]);
                let open = if self.raw_block {
                    "<div class=\"md-html\">"
                } else {
                    "<pre class=\"md-raw\">"
                };
                self.html(open.into());
            }
            Tag::FootnoteDefinition(name) => {
                let n = self.footnote(&name);
                self.html(format!(
                    "<div class=\"footnote-definition\" id=\"md-fn-{}\"><sup class=\"footnote-definition-label\">{n}</sup>",
                    escape_html(&slugify(&name))
                ));
            }
            t => self.out.push(Event::Start(t)),
        }
        self.blocks.push(inline);
        if inline && self.heading.is_none() {
            self.marker(off);
        }
        self.reopen_ai();
    }

    fn footnote(&mut self, name: &str) -> usize {
        let n = self.footnotes.len() + 1;
        *self.footnotes.entry(name.to_string()).or_insert(n)
    }

    fn end(&mut self, tag: TagEnd) {
        if let Some((src, title, alt)) = &self.image {
            if tag == TagEnd::Image {
                let t_attr = if title.is_empty() {
                    String::new()
                } else {
                    format!(" title=\"{}\"", escape_html(title))
                };
                let html = if src.is_empty() {
                    format!(
                        "<span class=\"md-broken\">[{}]</span>",
                        escape_html(if alt.is_empty() { "image" } else { alt })
                    )
                } else {
                    format!(
                        "<img src=\"{}\" alt=\"{}\"{t_attr} loading=\"lazy\">",
                        escape_html(src),
                        escape_html(alt)
                    )
                };
                self.image = None;
                self.html(html);
            }
            return;
        }
        if is_inline_end(&tag) {
            if tag == TagEnd::Link {
                if self.link_stack.pop().unwrap_or(false) {
                    self.html("</a>".into());
                }
            } else {
                self.out.push(Event::End(tag));
            }
            return;
        }
        if tag == TagEnd::MetadataBlock(pulldown_cmark::MetadataBlockKind::YamlStyle)
            || tag == TagEnd::MetadataBlock(pulldown_cmark::MetadataBlockKind::PlusesStyle)
        {
            self.in_meta = false;
            return;
        }
        self.finish_carry();
        if self.raw_block
            && !self.raw_open.is_empty()
            && matches!(tag, TagEnd::Paragraph | TagEnd::HtmlBlock)
        {
            self.raw_block = false;
            self.carry = true;
            self.blocks.pop();
            return;
        }
        self.close_raw();
        self.close_ai();
        self.blocks.pop();
        match tag {
            TagEnd::Heading(_) => {
                if let Some((at, level, text, start)) = self.heading.take() {
                    let mut slug = slugify(&text);
                    let n = self.slugs.entry(slug.clone()).or_insert(0);
                    if *n > 0 {
                        slug = format!("{slug}-{n}");
                    }
                    *n += 1;
                    if level == 1 && self.first_h1.is_none() {
                        self.first_h1 = Some(text.trim().to_string());
                    }
                    let line = self.line(start);
                    let open = format!(
                        "<h{level} id=\"md-{}\"><span data-line=\"{line}\"></span>",
                        escape_html(&slug)
                    );
                    self.out
                        .insert(at, Event::InlineHtml(CowStr::Boxed(open.into_boxed_str())));
                    self.html(format!("</h{level}>"));
                }
            }
            TagEnd::Paragraph if self.raw_block => {
                self.raw_block = false;
                self.html("</div>".into());
            }
            TagEnd::HtmlBlock => {
                let close = if self.raw_block { "</div>" } else { "</pre>" };
                self.raw_block = false;
                self.html(close.into());
            }
            TagEnd::FootnoteDefinition => self.html("</div>".into()),
            t => self.out.push(Event::End(t)),
        }
        self.reopen_ai();
    }

    fn event(&mut self, ev: Event<'a>, range: std::ops::Range<usize>) {
        match ev {
            Event::Start(tag) => self.start(tag, range),
            Event::End(tag) => self.end(tag),
            Event::Text(t) if self.in_meta => self.meta.push_str(&t),
            Event::Html(t) if self.raw_block => self.raw_html(&t, range.start),
            Event::InlineHtml(t) => self.raw_html(&t, range.start),
            Event::Text(t) | Event::Html(t) => self.text(&t),
            Event::Code(c) => {
                if self.image.is_some() {
                    self.text(&c);
                    return;
                }
                self.html("<code>".into());
                self.text(&c);
                self.html("</code>".into());
            }
            Event::InlineMath(m) => self.out.push(Event::InlineMath(strip_marks(&m).into())),
            Event::DisplayMath(m) => self.out.push(Event::DisplayMath(strip_marks(&m).into())),
            Event::FootnoteReference(name) => {
                let n = self.footnote(&name);
                self.html(format!(
                    "<sup class=\"footnote-reference\"><a href=\"#md-fn-{0}\" data-anchor=\"md-fn-{0}\">{n}</a></sup>",
                    escape_html(&slugify(&name))
                ));
            }
            Event::SoftBreak | Event::HardBreak => {
                if self.image.is_some() {
                    self.text(" ");
                    return;
                }
                self.out.push(ev);
                if self.heading.is_none() {
                    self.marker(range.end);
                }
            }
            Event::Rule | Event::TaskListMarker(_) => self.out.push(ev),
        }
    }
}

/// "Smith et al., 2020. Title": the hover text of a citation.
fn cite_hint(e: &Entry) -> String {
    let names = e
        .get("author")
        .or(e.get("editor"))
        .map(bibtex::names)
        .unwrap_or_default();
    let who = match names.as_slice() {
        [] => String::new(),
        [a] => bibtex::last_name(a).to_string(),
        [a, b] => format!("{} and {}", bibtex::last_name(a), bibtex::last_name(b)),
        [a, ..] => format!("{} et al.", bibtex::last_name(a)),
    };
    let year = entry_year(e).unwrap_or_default();
    let head = [who, year]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(", ");
    match e.get("title") {
        Some(t) if head.is_empty() => t.to_string(),
        Some(t) => format!("{head}. {t}"),
        None => head,
    }
}

fn entry_year(e: &Entry) -> Option<String> {
    e.get("year")
        .map(str::to_string)
        .or_else(|| e.get("date").map(|d| d.chars().take(4).collect()))
}

/// One reference list item: authors (year). Title (linked). Venue.
fn reference(e: &Entry) -> String {
    let mut out = String::new();
    let names = e
        .get("author")
        .or(e.get("editor"))
        .map(bibtex::names)
        .unwrap_or_default();
    if !names.is_empty() {
        let who = match names.as_slice() {
            [a] => a.clone(),
            [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
            [] => String::new(),
        };
        out.push_str(&escape_html(&who));
    }
    if let Some(y) = entry_year(e) {
        out.push_str(&format!(" ({})", escape_html(&y)));
    }
    if !out.is_empty() {
        out.push_str(". ");
    }
    let title = escape_html(e.get("title").unwrap_or("Untitled"));
    let link = e
        .get("url")
        .filter(|u| matches!(scheme(u).as_deref(), Some("http" | "https")))
        .map(str::to_string)
        .or_else(|| {
            e.get("doi").map(|d| {
                let d = d.trim_start_matches("https://doi.org/");
                format!(
                    "https://doi.org/{}",
                    encode_component(d).replace("%2F", "/")
                )
            })
        });
    match link {
        Some(u) => out.push_str(&format!(
            "<a href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer nofollow\">{title}</a>.",
            escape_html(&u)
        )),
        None => out.push_str(&format!("{title}.")),
    }
    let venue = [
        "journal",
        "booktitle",
        "howpublished",
        "publisher",
        "institution",
        "school",
    ]
    .iter()
    .find_map(|f| e.get(f))
    .map(str::to_string)
    .or_else(|| {
        e.get("eprint").map(|id| {
            let archive = e.get("archiveprefix").unwrap_or("arXiv");
            format!("{archive}:{id}")
        })
    });
    if let Some(v) = venue {
        out.push_str(&format!(" <em>{}</em>.", escape_html(&v)));
    }
    out
}

/// A plain `key: value` from YAML front matter, without quotes.
fn meta_value(meta: &str, key: &str) -> Option<String> {
    meta.lines().find_map(|l| {
        let v = l.strip_prefix(key)?.strip_prefix(':')?.trim();
        let v = v
            .strip_prefix('"')
            .and_then(|v| v.strip_suffix('"'))
            .or_else(|| v.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')))
            .unwrap_or(v);
        (!v.is_empty()).then(|| v.to_string())
    })
}

/// `title:` from YAML front matter, without quotes.
fn meta_title(meta: &str) -> Option<String> {
    meta_value(meta, "title")
}

fn render_page(path: &str, src: &str, index: &FileIndex, bibs: &Bibs, urls: &Urls) -> Rendered {
    let prep = Prepared::new(src);
    let mut lines = vec![0];
    lines.extend(src.match_indices('\n').map(|(i, _)| i + 1));
    let opts = Options::ENABLE_TABLES
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS
        | Options::ENABLE_MATH
        | Options::ENABLE_WIKILINKS;
    let mut w = Writer {
        page: path,
        index,
        urls,
        prep: &prep,
        raw_open: Vec::new(),
        raw_block: false,
        carry: false,
        lines,
        out: Vec::new(),
        blocks: Vec::new(),
        ai_open: Vec::new(),
        ai_emitted: 0,
        link_stack: Vec::new(),
        image: None,
        heading: None,
        in_meta: false,
        meta: String::new(),
        first_h1: None,
        slugs: HashMap::new(),
        footnotes: HashMap::new(),
        links: BTreeSet::new(),
        issues: Vec::new(),
        bibs,
        bib: None,
        cited: Vec::new(),
    };
    for (ev, range) in Parser::new_ext(&prep.text, opts).into_offset_iter() {
        w.event(ev, range);
    }
    w.finish_carry();
    w.close_ai();
    w.references();
    let mut html = String::new();
    pulldown_cmark::html::push_html(&mut html, w.out.into_iter());
    Rendered {
        title: meta_title(&w.meta)
            .or(w.first_h1.filter(|t| !t.is_empty()))
            .unwrap_or_else(|| stem(path)),
        html,
        links: w.links,
        issues: w.issues,
    }
}

/// Reads and renders a project's pages (blocking).
fn build_site(src: &std::path::Path, project: &str, token: &str) -> Site {
    let mut files = Vec::new();
    let mut sources = Vec::new();
    let mut skipped = Vec::new();
    for (rel, full, meta) in crate::files::walk(src) {
        if !meta.is_file() {
            continue;
        }
        if is_bib(&rel) && meta.len() <= MAX_BIB_BYTES {
            if let Ok(text) = std::fs::read_to_string(&full) {
                sources.push((rel.clone(), text));
            }
        }
        if is_page(&rel) {
            if meta.len() > MAX_PAGE_BYTES {
                skipped.push(rel.clone());
            } else if let Ok(text) = std::fs::read_to_string(&full) {
                sources.push((rel.clone(), text));
            }
        }
        files.push(rel);
    }
    files.sort();
    sources.sort();
    let file = |p: &str| format!("/api/projects/{project}/file?path={}", encode_component(p));
    let embed = |p: &str| {
        format!(
            "/api/projects/{project}/embed/{token}/{}",
            encode_component(p)
        )
    };
    let urls = Urls {
        file: &file,
        embed: &embed,
    };
    let mut site = render_site(&files, &sources, &urls);
    for s in skipped {
        site.issues.push(Issue {
            level: "warning".into(),
            file: Some(s),
            line: None,
            message: "page larger than 4 MiB, not rendered".into(),
        });
    }
    site
}

/// Renders the project and returns the compile result for `main`, the page to show.
pub async fn compile(state: &SharedState, id: &str, main: &str) -> AppResult<Value> {
    let started = std::time::Instant::now();
    let src = state.cfg.project_dir(id);
    let build = state.cfg.project_build_dir(id);
    let site = {
        let lock = state.project_lock(id);
        let _g = lock.lock().await;
        if let Some(room) = state.hub.get(id) {
            room.flush_locked().await?;
        }
        let pid = id.to_string();
        let dir = build.clone();
        tokio::task::spawn_blocking(move || -> std::io::Result<Site> {
            let token = crate::files::embed_token(&dir)?;
            Ok(build_site(&src, &pid, &token))
        })
        .await
        .map_err(anyhow::Error::from)??
    };
    tokio::fs::create_dir_all(&build).await?;
    let tmp = build.join(format!("{SITE_FILE}.tmp"));
    tokio::fs::write(
        &tmp,
        serde_json::to_vec(&site).map_err(anyhow::Error::from)?,
    )
    .await?;
    tokio::fs::rename(&tmp, build.join(SITE_FILE)).await?;
    let elapsed = started.elapsed().as_millis() as u64;
    let links: usize = site.pages.iter().map(|p| p.links.len()).sum();
    let log = format!(
        "Rendered {} page(s) with {links} link(s) between them; {} warning(s).\n{}",
        site.pages.len(),
        site.issues.len(),
        site.issues
            .iter()
            .map(|i| format!(
                "{}:{}: {}\n",
                i.file.as_deref().unwrap_or(""),
                i.line.unwrap_or(0),
                i.message
            ))
            .collect::<String>()
    );
    state.metrics.record_compile("success", elapsed);
    Ok(json!({
        "status": "success",
        "durationMs": elapsed,
        "pdf": null,
        "issues": site.issues,
        "log": log,
        "synctex": false,
        "mainFile": main,
        "markdown": {
            "page": site.page(main).map(|p| site.page_json(p)),
            "pages": site.pages.iter().map(|p| json!({ "path": p.path, "title": p.title })).collect::<Vec<_>>(),
        },
    }))
}

#[derive(Deserialize)]
pub struct PageQuery {
    path: String,
}

/// One page of the last build, for following links in the preview without a rebuild.
pub async fn page(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Query(q): Query<PageQuery>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let path = clean_rel_path(&q.path)?;
    let bytes = tokio::fs::read(state.cfg.project_build_dir(&id).join(SITE_FILE))
        .await
        .map_err(|_| AppError::not_found())?;
    let site: Site = serde_json::from_slice(&bytes).map_err(anyhow::Error::from)?;
    let page = site.page(&path).ok_or_else(AppError::not_found)?;
    Ok(Json(site.page_json(page)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn site(pages: &[(&str, &str)], extra: &[&str]) -> Site {
        let mut files: Vec<String> = pages.iter().map(|(p, _)| p.to_string()).collect();
        files.extend(extra.iter().map(|s| s.to_string()));
        let sources: Vec<(String, String)> = pages
            .iter()
            .map(|(p, t)| (p.to_string(), t.to_string()))
            .collect();
        render_site(
            &files,
            &sources,
            &Urls {
                file: &|p| format!("/f?path={}", encode_component(p)),
                embed: &|p| format!("/e/t/{}", encode_component(p)),
            },
        )
    }

    fn html(src: &str) -> String {
        site(&[("page.md", src)], &[]).pages[0].html.clone()
    }

    #[test]
    fn wiki_links_resolve_and_backlinks_follow() {
        let s = site(
            &[
                (
                    "index.md",
                    "# Home\nSee [[hello-world]], [[Notes/Ideas|ideas]] and [[about#Who I am]].",
                ),
                (
                    "posts/hello-world.md",
                    "# Hello\nBack to [home](../index.md).",
                ),
                ("Notes/Ideas.md", "Ideas"),
                ("about.md", "---\ntitle: \"About me\"\n---\n## Who I am\n"),
            ],
            &[],
        );
        let index = s.page("index.md").unwrap();
        assert_eq!(index.title, "Home");
        assert_eq!(
            index.links,
            ["Notes/Ideas.md", "about.md", "posts/hello-world.md"]
        );
        assert!(
            index.html.contains(r#"data-page="posts/hello-world.md""#),
            "{}",
            index.html
        );
        assert!(
            index.html.contains(r#"data-anchor="md-who-i-am""#),
            "{}",
            index.html
        );
        assert!(index.html.contains(">ideas</a>"));
        let post = s.page("posts/hello-world.md").unwrap();
        assert_eq!(post.links, ["index.md"]);
        assert_eq!(post.backlinks, ["index.md"]);
        assert_eq!(s.page("about.md").unwrap().title, "About me");
        assert!(
            s.page("about.md")
                .unwrap()
                .html
                .contains(r#"<h2 id="md-who-i-am">"#)
        );
        assert_eq!(
            s.page("index.md").unwrap().backlinks,
            ["posts/hello-world.md"]
        );
        assert!(s.issues.is_empty(), "{:?}", s.issues);
        let j = s.page_json(post);
        assert_eq!(j["backlinks"][0]["title"], "Home");
    }

    #[test]
    fn wiki_links_by_name_slug_and_relative_path() {
        let idx = FileIndex::new(&[
            "a/x.md".into(),
            "b/x.md".into(),
            "deep/My Page.md".into(),
            "img/pic.png".into(),
        ]);
        assert_eq!(idx.wiki("b", "x").as_deref(), Some("b/x.md"));
        assert_eq!(idx.wiki("", "x").as_deref(), Some("a/x.md"));
        assert_eq!(idx.wiki("", "my page").as_deref(), Some("deep/My Page.md"));
        assert_eq!(idx.wiki("", "my-page").as_deref(), Some("deep/My Page.md"));
        assert_eq!(idx.wiki("", "pic.png").as_deref(), Some("img/pic.png"));
        assert_eq!(idx.wiki("", "nothing"), None);
    }

    #[test]
    fn broken_links_are_warnings_with_lines() {
        let s = site(
            &[("p.md", "one\n\ntwo [[missing]]\nthree [x](gone.md)")],
            &[],
        );
        let lines: Vec<_> = s
            .issues
            .iter()
            .map(|i| (i.line, i.level.as_str()))
            .collect();
        assert_eq!(lines, [(Some(3), "warning"), (Some(4), "warning")]);
        assert!(s.pages[0].html.contains("md-broken"));
        assert!(s.pages[0].links.is_empty());
    }

    #[test]
    fn output_is_inert() {
        let h = html(
            "<script>alert(1)</script>\n\nHi <img src=x onerror=alert(1)> [a](javascript:alert(1)) \
             [b](JaVaScRiPt:x) ![c](data:text/html,x) [d](https://ok.example/?q=\"x)",
        );
        assert!(!h.contains("<script"), "{h}");
        assert!(!h.contains("<img src=x"), "{h}");
        assert!(h.contains("&lt;script&gt;"), "{h}");
        assert!(!h.to_lowercase().contains("javascript:"), "{h}");
        assert!(!h.contains("data:text"), "{h}");
        assert!(
            h.contains(r#"href="https://ok.example/?q=%22x""#) || h.contains("&quot;x"),
            "{h}"
        );
        assert!(h.contains(r#"rel="noopener noreferrer nofollow""#), "{h}");
        let s = site(&[("p.md", "[a](javascript:alert(1))")], &[]);
        assert_eq!(s.issues.len(), 1);
    }

    const FIGURE: &str = "<div class=\"l-page\">\n  <iframe src=\"{{ 'assets/html/fig/anim.html' | relative_url }}\" frameborder=\"0\" scrolling=\"no\" height=\"480px\" width=\"100%\"></iframe>\n</div>\n<div class=\"fig-caption\"><strong>Figure 1.</strong> A caption. Press Space to pause.</div>";

    fn figure(src: &str) -> Site {
        site(
            &[("blog/post.md", src)],
            &["blog/assets/html/fig/anim.html"],
        )
    }

    #[test]
    fn figure_html_and_iframes_pass_through() {
        let iframe = r#"<iframe class="md-embed" data-src="/e/t/blog/assets/html/fig/anim.html" sandbox="allow-scripts" referrerpolicy="no-referrer" width="100%" height="480"></iframe><button type="button" class="md-embed-play" data-embed-play"#;
        for src in [
            format!("Intro.\n\n{FIGURE}\n\nAfter."),
            format!("Intro.\n\n\\AIadd[fig1]{{{FIGURE}}}\n- item\n\nAfter."),
            format!("Intro.\n\n\\AIadd[fig1]{{{FIGURE}}}\n\nAfter."),
        ] {
            let s = figure(&src);
            let h = &s.pages[0].html;
            assert!(s.issues.is_empty(), "{:?}", s.issues);
            assert!(h.contains(iframe), "{h}");
            let page = h.split(r#"<div class="md-l-page">"#).nth(1).unwrap_or("");
            assert!(
                page.split("</div>").next().unwrap().contains("<iframe"),
                "{h}"
            );
            assert!(
                h.contains(r#"<div class="md-fig-caption"><strong>Figure 1.</strong> A caption."#),
                "{h}"
            );
            assert!(
                h.split("<p>")
                    .skip(1)
                    .all(|p| !p.split("</p>").next().unwrap().contains("<div")),
                "{h}"
            );
            assert!(!h.contains("&lt;") && !h.contains("md-raw"), "{h}");
            assert!(
                !h.contains("frameborder") && !h.contains("relative_url"),
                "{h}"
            );
            assert_eq!(
                h.matches("<div").count(),
                h.matches("</div>").count(),
                "{h}"
            );
        }
    }

    #[test]
    fn embed_sources_resolve() {
        let s = site(
            &[(
                "blog/post.md",
                "<iframe src=\"/assets/a.html\"></iframe>\n\n<iframe src=\"{{ site.baseurl }}/assets/a.html\"></iframe>\n\n<iframe src=\"../top.html\"></iframe>",
            )],
            &["blog/assets/a.html", "top.html"],
        );
        let h = &s.pages[0].html;
        assert_eq!(
            h.matches(r#"data-src="/e/t/blog/assets/a.html""#).count(),
            2,
            "{h}"
        );
        assert!(h.contains(r#"data-src="/e/t/top.html""#), "{h}");
        assert!(s.issues.is_empty(), "{:?}", s.issues);
    }

    #[test]
    fn html_lists_and_links_render() {
        let s = site(
            &[
                (
                    "post.md",
                    "<div class=\"tldr\">\n<div class=\"tldr-title\">TL;DR</div>\n<p class=\"tldr-lead\">A law works when:</p>\n<ul class=\"tldr-list\">\n\
                     <li><a class=\"tldr-tag t1\" href=\"#1-self-enforcing\">1. Self-enforcing</a><strong>Point to an equilibrium.</strong> Text.</li>\n\
                     <li><a href=\"other.md\">other</a> <a href=\"https://x.example/?a=1&amp;b=2\">x</a> <a href=\"javascript:alert(1)\">bad</a> <code>c</code></li>\n\
                     </ul>\n</div>\n\n## 1. Self-enforcing\n\nBody.",
                ),
                ("other.md", "# Other"),
            ],
            &[],
        );
        let page = |p: &str| s.pages.iter().find(|x| x.path == p).unwrap();
        let h = &page("post.md").html;
        assert!(!h.contains("&lt;") && !h.contains("md-raw"), "{h}");
        assert!(h.contains(r#"<ul class="md-tldr-list">"#), "{h}");
        assert!(
            h.contains(r##"<a class="md-tldr-tag md-t1" href="#md-1-self-enforcing" data-anchor="md-1-self-enforcing">1. Self-enforcing</a><strong>"##),
            "{h}"
        );
        assert!(h.contains(r#"id="md-1-self-enforcing""#), "{h}");
        assert!(h.contains(r#"class="md-page-link" href="other.md""#), "{h}");
        assert!(
            h.contains(r#"href="https://x.example/?a=1&amp;b=2""#),
            "{h}"
        );
        assert!(!h.contains("javascript:") && h.contains(" bad "), "{h}");
        assert!(h.contains("<code>c</code>"), "{h}");
        assert_eq!(
            page("other.md").backlinks.len(),
            1,
            "{:?}",
            page("other.md")
        );
        for t in ["div", "ul", "li", "a", "p"] {
            assert_eq!(
                h.matches(&format!("<{t}>")).count() + h.matches(&format!("<{t} ")).count(),
                h.matches(&format!("</{t}>")).count(),
                "{t}: {h}"
            );
        }
    }

    #[test]
    fn citations_number_link_and_list_references() {
        let bib = "% Cite with <d-cite key=\"...\"></d-cite> or [[@key]].\n\
            @article{smith2020, author = {Smith, John and Doe, Jane and Roe, Rick}, title = {{Deep} Things}, journal = {J. Things}, year = 2020, doi = {10.1/x y}}\n\
            @misc{solo, author = {Ann Lee}, title = {Solo <script>alert(1)</script>}, url = {javascript:alert(1)}, date = {2021-05-01}}\n\
            @misc{web, title = {A Page}, url = {https://example.org/p?a=1&b=2}, eprint = {2601.00001}, archiveprefix = {arXiv}}";
        let s = site(
            &[
                (
                    "posts/post.md",
                    "---\ntitle: Post\nbibliography: refs.bib\n---\n\n\
                     # Heading <d-cite key=\"web\"></d-cite>\n\n\
                     First <d-cite key=\"smith2020, solo\"></d-cite>, again <d-cite key=\"smith2020\"></d-cite>, \
                     missing <d-cite key=\"nope\"></d-cite>.\n\n\
                     \\AIadd{Added <d-cite key=\"web\"></d-cite>.} The bare <d-cite> tag is text.\n",
                ),
                (
                    "posts/nobib.md",
                    "Cite <d-cite key=\"a\"></d-cite> and <d-cite key=\"b\"></d-cite>.",
                ),
                (
                    "posts/lost.md",
                    "---\nbibliography: gone.bib\n---\n\nCite <d-cite key=\"a\"></d-cite>.",
                ),
                ("refs.bib", bib),
            ],
            &[],
        );
        let page = |p: &str| s.pages.iter().find(|x| x.path == p).unwrap();
        let h = &page("posts/post.md").html;
        assert_eq!(s.pages.len(), 3, "bib files are not pages");
        assert!(
            h.contains(r#"<h1 id="md-heading">"#),
            "cite kept out of the slug: {h}"
        );
        assert_eq!(page("posts/post.md").title, "Post");
        assert!(
            h.contains(r##"<span class="md-cite">[<a href="#md-cite-2" data-anchor="md-cite-2" title="Smith et al., 2020. Deep Things">2</a>, <a href="#md-cite-3""##),
            "{h}"
        );
        assert!(
            h.contains(r##"again <span class="md-cite">[<a href="#md-cite-2""##),
            "{h}"
        );
        assert!(
            h.contains(
                r#"<a class="md-broken" title="No bibliography entry &#39;nope&#39;">?</a>"#
            ),
            "{h}"
        );
        assert!(
            h.contains(r##"<ins class="ai ai-add""##)
                && h.contains(r##"Added <span class="md-cite">[<a href="#md-cite-1""##),
            "{h}"
        );
        assert!(h.contains("The bare &lt;d-cite&gt; tag is text."), "{h}");
        let refs = h
            .split("<section class=\"md-references\">")
            .nth(1)
            .expect("references");
        assert!(
            refs.contains(r#"<li id="md-cite-1"><a href="https://example.org/p?a=1&amp;b=2""#),
            "{refs}"
        );
        assert!(refs.contains("<em>arXiv:2601.00001</em>"), "{refs}");
        assert!(refs.contains(r#"<li id="md-cite-2">John Smith, Jane Doe and Rick Roe (2020). <a href="https://doi.org/10.1/x%20y""#), "{refs}");
        assert!(refs.contains("<em>J. Things</em>"), "{refs}");
        assert!(
            refs.contains(r#"<li id="md-cite-3">Ann Lee (2021). Solo &lt;script&gt;"#),
            "{refs}"
        );
        assert!(!h.contains("javascript:") && !h.contains("<script"), "{h}");
        assert_eq!(refs.matches("<li").count(), 3, "{refs}");
        let warnings: Vec<_> = s
            .issues
            .iter()
            .map(|i| (i.file.clone().unwrap_or_default(), i.message.clone()))
            .collect();
        assert!(
            warnings.contains(&("posts/post.md".into(), "unknown citation key 'nope'".into())),
            "{warnings:?}"
        );
        assert_eq!(
            warnings
                .iter()
                .filter(|(f, _)| f == "posts/nobib.md")
                .count(),
            1,
            "{warnings:?}"
        );
        assert!(
            warnings.contains(&(
                "posts/lost.md".into(),
                "bibliography 'gone.bib' not found".into()
            )),
            "{warnings:?}"
        );
        assert!(!page("posts/nobib.md").html.contains("md-references"));
    }

    #[test]
    fn raw_html_stays_inert() {
        let s = figure(
            "<iframe src=\"assets/html/fig/anim.html\" onload=\"alert(1)\" srcdoc=\"<script>alert(1)</script>\" sandbox=\"allow-same-origin allow-scripts\" style=\"x\" height=\"1;x\"></iframe>\n\n\
             <iframe src=\"javascript:alert(1)\"></iframe>\n\n<iframe src=\"https://evil.example/\"></iframe>\n\n<iframe src=\"nope.html\"></iframe>\n\n\
             x <div class=\"a\" onclick=\"alert(1)\" id=\"app\" style=\"color:red\">y</div> <div class=\"a&quot;b\"> <span \u{E000}0\u{E001}>z</span>\n\n\
             </div></div></span> <details open>d</details> <div x='>'>w</div>",
        );
        let h = &s.pages[0].html;
        assert_eq!(h.matches("<iframe").count(), 1, "{h}");
        assert!(
            h.contains(r#"sandbox="allow-scripts" referrerpolicy"#),
            "{h}"
        );
        for bad in [
            "onload",
            "srcdoc=",
            "allow-same-origin",
            "style=",
            "onclick",
            "id=\"app\"",
            "<details",
            "javascript:",
            "<a class=\"a&quot;",
        ] {
            assert!(!h.contains(bad), "{bad}: {h}");
        }
        assert!(
            h.contains(r#"<a class="md-embed-link" href="https://evil.example/""#),
            "{h}"
        );
        assert!(h.contains("md-broken"), "{h}");
        assert!(h.contains(r#"<div class="md-a">y</div>"#), "{h}");
        assert!(h.contains("<div>"), "{h}");
        assert_eq!(
            h.matches("<div").count(),
            h.matches("</div>").count(),
            "{h}"
        );
        assert_eq!(
            h.matches("<span").count(),
            h.matches("</span>").count(),
            "{h}"
        );
        assert_eq!(s.issues.len(), 3, "{:?}", s.issues);
    }

    #[test]
    fn images_point_at_project_files() {
        let s = site(
            &[(
                "posts/p.md",
                "![a pic](<../img/a b.png>) ![[a b.png]] ![x](nope.png)",
            )],
            &["img/a b.png"],
        );
        let h = &s.pages[0].html;
        assert_eq!(
            h.matches(r#"src="/f?path=img/a%20b.png""#).count(),
            2,
            "{h}"
        );
        assert!(h.contains(r#"alt="a pic""#));
        assert_eq!(s.issues.len(), 1);
    }

    #[test]
    fn line_markers_follow_the_source() {
        let h = html("# Title\n\npara one\nstill para\n\n- item\n- item2\n\n```\ncode\n```\n");
        for n in [1, 3, 4, 6, 7, 9] {
            assert!(h.contains(&format!(r#"data-line="{n}""#)), "line {n}: {h}");
        }
        let h = html("---\ntitle: T\n---\n\nText");
        assert!(h.contains(r#"data-line="5""#), "{h}");
        assert!(!h.contains("title: T"), "{h}");
    }

    #[test]
    fn ids_are_prefixed_and_unique() {
        let h = html("# A\n# A\nNote[^1]\n\n[^1]: The note");
        assert!(
            h.contains(r#"id="md-a""#) && h.contains(r#"id="md-a-1""#),
            "{h}"
        );
        assert!(
            h.contains(r##"href="#md-fn-1""##) && h.contains(r#"id="md-fn-1""#),
            "{h}"
        );
    }

    #[test]
    fn ai_markup_renders_as_edits() {
        let h = html(r"Keep \AIadd[gpt]{**new** text} and \AIdel{old} \AInote{check}.");
        assert!(h.contains(r#"<ins class="ai ai-add" title="AI addition · gpt"><strong>new</strong> text</ins>"#), "{h}");
        assert!(
            h.contains(r#"<del class="ai ai-del" title="AI deletion">old</del>"#),
            "{h}"
        );
        assert!(
            h.contains(r#"<span class="ai ai-note" title="AI note">check</span>"#),
            "{h}"
        );
        assert!(!h.contains('\u{E000}') && !h.contains("AIadd"), "{h}");
    }

    #[test]
    fn ai_markup_spanning_blocks_stays_balanced() {
        let h = html("\\AIdelmoved[x]{Section 2}{First para.\n\nSecond para.}\n\nAfter.");
        assert_eq!(
            h.matches("<del").count(),
            h.matches("</del>").count(),
            "{h}"
        );
        assert!(h.contains("First para.</del>"), "{h}");
        assert!(h.contains(r#"title="AI: moved to Section 2 · x""#), "{h}");
        assert!(
            h.contains("<p><span data-line=\"5\"></span>After.</p>"),
            "{h}"
        );
        let h = html("\\AIadd{# Heading\n\n- a\n- b}");
        assert_eq!(
            h.matches("<ins").count(),
            h.matches("</ins>").count(),
            "{h}"
        );
    }

    #[test]
    fn ai_markup_edge_cases() {
        assert!(html(r"\\AIadd{x}").contains("AIadd{x}"));
        assert!(html(r"\AIaddition{x}").contains("AIaddition"));
        let h = html(r"\AIadd{outer \AIdel{inner} end} `\AInote{c}`");
        assert!(h.contains(r#"<ins class="ai ai-add" title="AI addition">outer <del class="ai ai-del" title="AI deletion">inner</del> end</ins>"#), "{h}");
        assert!(
            h.contains(r#"<code><span class="ai ai-note" title="AI note">c</span></code>"#),
            "{h}"
        );
        let h = html("a \u{E000}0\u{E001}b\u{E002} [[x\u{E000}]]");
        assert!(
            !h.contains("<ins") && !h.contains("<del") && !h.contains('\u{E000}'),
            "{h}"
        );
        let h = html("Line one\n\\AIadd{added\nline} three\nfour");
        assert!(h.contains(r#"data-line="4""#), "{h}");
    }

    /// Pathological pages must stay linear and must not overflow the stack: a panic in the
    /// render aborts the whole server in release builds.
    #[test]
    fn hostile_ai_markup_is_cheap() {
        let time = |src: String| {
            let t = std::time::Instant::now();
            let h = html(&src);
            (t.elapsed(), h)
        };
        let (small, _) = time("\\AIadd{".repeat(20_000));
        let (large, _) = time("\\AIadd{".repeat(80_000));
        assert!(
            large < small * 8 + std::time::Duration::from_millis(200),
            "{small:?} vs {large:?}"
        );
        let n = 50_000;
        let (_, h) = time(format!("{}x{}", "\\AIadd{".repeat(n), "}".repeat(n)));
        assert_eq!(
            h.matches("<ins").count(),
            MAX_AI_DEPTH,
            "nested marks are capped"
        );
        assert_eq!(h.matches("<ins").count(), h.matches("</ins>").count());
        let (_, h) = time("\\AIadd[".repeat(30_000) + &"]".repeat(30_000));
        assert!(!h.contains("<ins"));
        for src in [
            ">".repeat(100_000),
            "[".repeat(100_000),
            "[[".repeat(50_000),
            "![".repeat(50_000),
            "*a".repeat(50_000),
            (0..2_000)
                .map(|i| format!("{}- x\n", "  ".repeat(i)))
                .collect(),
        ] {
            let (t, _) = time(src);
            assert!(t < std::time::Duration::from_secs(5), "{t:?}");
        }
    }

    /// Random mixes of macros, brackets, placeholders and multibyte text never panic and always
    /// produce balanced edit tags.
    #[test]
    fn random_ai_markup_never_breaks() {
        let parts = [
            "\\AIadd",
            "\\AIdel",
            "\\AIdelmoved",
            "\\AInote",
            "[t]",
            "{",
            "}",
            "[",
            "]",
            "\\",
            "\\\\",
            "\u{E000}",
            "\u{E001}",
            "\u{E002}",
            "é",
            "日本",
            "\n",
            "\n\n",
            "# ",
            "- ",
            "> ",
            "`",
            "**",
            "[[",
            "]]",
            "(",
            ")",
            "x",
            " ",
            "%",
            "$",
            "|",
            "---\n",
            "[^1]",
        ];
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        for _ in 0..3000 {
            let mut src = String::new();
            for _ in 0..(seed % 60) {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                src.push_str(parts[(seed % parts.len() as u64) as usize]);
            }
            let h = html(&src);
            for (open, close) in [
                ("<ins", "</ins>"),
                ("<del", "</del>"),
                ("<span class=\"ai", "</span>"),
            ] {
                assert!(
                    h.matches(open).count() <= h.matches(close).count(),
                    "{open} in {src:?}: {h}"
                );
            }
            assert_eq!(
                h.matches("<ins").count(),
                h.matches("</ins>").count(),
                "{src:?}: {h}"
            );
            assert_eq!(
                h.matches("<del").count(),
                h.matches("</del>").count(),
                "{src:?}: {h}"
            );
            assert!(
                !h.contains(['\u{E000}', '\u{E001}', '\u{E002}']),
                "{src:?}: {h}"
            );
        }
    }

    #[test]
    fn paths_and_schemes() {
        assert_eq!(join_path("a/b", "../c.md").as_deref(), Some("a/c.md"));
        assert_eq!(join_path("a", "/c.md").as_deref(), Some("c.md"));
        assert_eq!(join_path("", "../x"), None);
        assert_eq!(scheme("mailto:x@y").as_deref(), Some("mailto"));
        assert_eq!(scheme("dir/a:b.md"), None);
        assert_eq!(slugify("Hello, World!  2"), "hello-world--2");
        assert_eq!(encode_component("a b/é&"), "a%20b/%C3%A9%26");
        assert_eq!(meta_title("date: x\ntitle: 'Hi'\n").as_deref(), Some("Hi"));
    }
}
