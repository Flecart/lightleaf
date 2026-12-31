//! Project-wide search and replace, and the project's headings (quick open's `#` mode).
//!
//! * **Search** runs on the files on disk after flushing the live documents. Matching is per
//!   line. The `regex` crate runs in linear time, and [`Budget`] and the `MAX_*` constants bound
//!   the rest (time, bytes read, matches, line length), so no pattern can tie up the server.
//! * **Replace** applies an explicit list of matches from an earlier search. Each one carries an
//!   *anchor*, a hash of its line and the lines around it; matches whose surroundings changed
//!   since are skipped and reported. Edits go through the CRDT ([`crate::collab::Room::splice`]),
//!   so people typing in the same files keep their changes, and commits before and after make the
//!   whole operation visible in the history and possible to undo there.

use crate::{
    auth::User,
    collab::flush_project,
    error::{AppError, AppResult},
    files::{check_project_size, project_size, walk},
    git::{commit_pending, git_cmd},
    state::{Role, SharedState},
    util::{is_text, sha256_hex},
};
use axum::{
    Json,
    extract::{Path, State},
};
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    ops::Range,
    path::Path as FsPath,
    process::Stdio,
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};
use tokio::{io::AsyncWriteExt, sync::Semaphore};

const MAX_QUERY: usize = 1000;
const MAX_REPLACEMENT: usize = 5000;
const MAX_GLOB: usize = 1000;
const MAX_MATCHES: usize = 2000;
const MAX_BYTES: u64 = 64 * 1024 * 1024;
const MAX_FILE_BYTES: usize = 4 * 1024 * 1024;
/// Longer lines (minified code, embedded data) are not searched, which keeps each step short.
const MAX_LINE: usize = 32 * 1024;
const MAX_CONTEXT: usize = 5;
const MAX_HEADINGS: usize = 5000;
const TIME_LIMIT: Duration = Duration::from_secs(3);
const REGEX_SIZE: usize = 512 * 1024;
/// How often a replace is recomputed for a file that is being edited at the same moment.
const REPLACE_ATTEMPTS: usize = 8;

/// Searches running at once on the whole server.
static SLOTS: LazyLock<Arc<Semaphore>> = LazyLock::new(|| Arc::new(Semaphore::new(4)));

#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Options {
    query: String,
    case_sensitive: bool,
    whole_word: bool,
    regex: bool,
    replacement: Option<String>,
    preserve_case: bool,
}

/// The time a request may spend matching.
struct Budget {
    deadline: Instant,
    exceeded: bool,
}

impl Budget {
    fn new(limit: Duration) -> Self {
        Budget {
            deadline: Instant::now() + limit,
            exceeded: false,
        }
    }

    fn spent(&mut self) -> bool {
        self.exceeded = self.exceeded || Instant::now() >= self.deadline;
        self.exceeded
    }
}

struct Matcher {
    re: Regex,
    opts: Options,
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

impl Matcher {
    fn new(opts: &Options) -> AppResult<Self> {
        if opts.query.is_empty() {
            return Err(AppError::bad("nothing to search for"));
        }
        if opts.query.chars().count() > MAX_QUERY {
            return Err(AppError::bad("the search text is too long"));
        }
        if opts
            .replacement
            .as_ref()
            .is_some_and(|r| r.chars().count() > MAX_REPLACEMENT)
        {
            return Err(AppError::bad("the replacement is too long"));
        }
        let mut pattern = if opts.regex {
            format!("(?:{})", opts.query)
        } else {
            regex::escape(&opts.query)
        };
        if opts.whole_word {
            // keep: only an edge that is a word character needs a boundary, or the whole word `\foo`
            // would not be found in `x\foo`.
            let edge = |c: Option<char>| opts.regex || c.is_some_and(is_word);
            if edge(opts.query.chars().next()) {
                pattern.insert_str(0, r"\b{start-half}");
            }
            if edge(opts.query.chars().last()) {
                pattern.push_str(r"\b{end-half}");
            }
        }
        let re = RegexBuilder::new(&pattern)
            .case_insensitive(!opts.case_sensitive)
            .size_limit(REGEX_SIZE)
            .build()
            .map_err(|e| {
                AppError::bad(match e {
                    regex::Error::CompiledTooBig(_) => {
                        "this regular expression is too large".to_string()
                    }
                    e => {
                        let text = e.to_string();
                        let last = text.lines().last().unwrap_or_default();
                        format!(
                            "invalid regular expression: {}",
                            last.trim_start_matches("error: ")
                        )
                    }
                })
            })?;
        Ok(Matcher {
            re,
            opts: opts.clone(),
        })
    }

    /// The non-empty matches in a line, as byte ranges.
    fn hits(&self, line: &str, budget: &mut Budget) -> Vec<Range<usize>> {
        let mut out = Vec::new();
        if line.len() > MAX_LINE {
            return out;
        }
        for m in self.re.find_iter(line) {
            if !m.is_empty() {
                out.push(m.range());
            }
            if out.len() > MAX_MATCHES || budget.spent() {
                break;
            }
        }
        out
    }

    /// What the match `hit` of `line` becomes, if a replacement was given.
    fn replaced(&self, line: &str, hit: &Range<usize>) -> Option<String> {
        let template = self.opts.replacement.as_deref()?;
        let text = if self.opts.regex {
            match self.re.captures_at(line, hit.start) {
                Some(caps) => expand(template, &self.re, &caps),
                None => template.to_string(),
            }
        } else {
            template.to_string()
        };
        Some(if self.opts.preserve_case {
            preserve_case(&line[hit.clone()], text)
        } else {
            text
        })
    }
}

/// Expands `$1`, `$&`, `${1}` and `${name}` in a replacement; `$$` is a dollar sign. Unlike
/// `Captures::expand`, a `$` that names no group of the pattern stays as typed, because LaTeX
/// replacements are full of them (`$x$`).
fn expand(template: &str, re: &Regex, caps: &regex::Captures) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(i) = rest.find('$') {
        out.push_str(&rest[..i]);
        rest = &rest[i + 1..];
        if let Some(r) = rest.strip_prefix('$') {
            out.push('$');
            rest = r;
            continue;
        }
        if let Some(r) = rest.strip_prefix('&') {
            out.push_str(&caps[0]);
            rest = r;
            continue;
        }
        if let Some((name, r)) = rest.strip_prefix('{').and_then(|r| r.split_once('}')) {
            let by_name = re
                .capture_names()
                .flatten()
                .any(|n| n == name)
                .then(|| caps.name(name).map_or("", |m| m.as_str()));
            let index = name.parse::<usize>().ok().filter(|n| *n < caps.len());
            let group = by_name.or_else(|| index.map(|n| caps.get(n).map_or("", |m| m.as_str())));
            if let Some(g) = group {
                out.push_str(g);
                rest = r;
                continue;
            }
        }
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count().min(2);
        let group = (1..=digits)
            .rev()
            .filter_map(|n| Some((n, rest[..n].parse::<usize>().ok()?)))
            .find(|(_, g)| *g < caps.len());
        if let Some((n, g)) = group {
            out.push_str(caps.get(g).map_or("", |m| m.as_str()));
            rest = &rest[n..];
        } else {
            out.push('$');
        }
    }
    out.push_str(rest);
    out
}

/// Gives `text` the capitals of the match it replaces: `FOO` → upper case, `Foo` → first letter.
fn preserve_case(matched: &str, text: String) -> String {
    let letters: Vec<char> = matched.chars().filter(|c| c.is_alphabetic()).collect();
    if letters.len() > 1 && letters.iter().all(|c| c.is_uppercase()) {
        return text.to_uppercase();
    }
    if letters.first().is_some_and(|c| c.is_uppercase())
        && let Some(i) = text.find(char::is_alphabetic)
    {
        let first = text[i..].chars().next().unwrap_or_default();
        let after = i + first.len_utf8();
        return format!("{}{}{}", &text[..i], first.to_uppercase(), &text[after..]);
    }
    text
}

/// The include and exclude lists: comma-separated globs such as `*.tex, chapters/, !old.tex`.
struct PathFilter {
    include: Vec<Regex>,
    exclude: Vec<Regex>,
}

impl PathFilter {
    fn new(include: &str, exclude: &str) -> AppResult<Self> {
        let list = |s: &str| -> AppResult<Vec<Regex>> {
            if s.len() > MAX_GLOB {
                return Err(AppError::bad("the file filter is too long"));
            }
            split_globs(s).iter().map(|g| glob(g)).collect()
        };
        Ok(PathFilter {
            include: list(include)?,
            exclude: list(exclude)?,
        })
    }

    fn accepts(&self, path: &str) -> bool {
        (self.include.is_empty() || self.include.iter().any(|r| r.is_match(path)))
            && !self.exclude.iter().any(|r| r.is_match(path))
    }
}

/// Splits at commas outside `{…}`.
fn split_globs(s: &str) -> Vec<String> {
    let mut out = vec![String::new()];
    let mut depth = 0usize;
    for c in s.chars() {
        match c {
            '{' => depth += 1,
            '}' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                out.push(String::new());
                continue;
            }
            _ => {}
        }
        if let Some(last) = out.last_mut() {
            last.push(c);
        }
    }
    out.iter()
        .map(|g| g.trim().trim_start_matches("./").to_string())
        .filter(|g| !g.is_empty())
        .collect()
}

/// A glob as a regex. A pattern without `/` matches a file or folder name at any depth, one with
/// `/` a path from the project's top folder; a folder matches everything in it.
fn glob(pattern: &str) -> AppResult<Regex> {
    let p = pattern.trim_end_matches('/').trim_start_matches('/');
    let mut re = String::from(if pattern.trim_end_matches('/').contains('/') {
        "^"
    } else {
        "^(?:.*/)?"
    });
    let mut chars = p.chars().peekable();
    let mut depth = 0usize;
    while let Some(c) = chars.next() {
        match c {
            '*' if chars.next_if_eq(&'*').is_some() => {
                if chars.next_if_eq(&'/').is_some() {
                    re.push_str("(?:.*/)?");
                } else {
                    re.push_str(".*");
                }
            }
            '*' => re.push_str("[^/]*"),
            '?' => re.push_str("[^/]"),
            '{' => {
                depth += 1;
                re.push_str("(?:");
            }
            '}' if depth > 0 => {
                depth -= 1;
                re.push(')');
            }
            ',' if depth > 0 => re.push('|'),
            c => re.push_str(&regex::escape(c.encode_utf8(&mut [0; 4]))),
        }
    }
    re.push_str("(?:/.*)?$");
    RegexBuilder::new(&re)
        .case_insensitive(true)
        .size_limit(REGEX_SIZE)
        .build()
        .map_err(|_| AppError::bad(format!("invalid file filter: {pattern}")))
}

/// The lines of a text with their byte offsets, without line endings.
fn lines_of(text: &str) -> Vec<(usize, &str)> {
    let mut at = 0;
    text.split('\n')
        .map(|l| {
            let start = at;
            at += l.len() + 1;
            (start, l.strip_suffix('\r').unwrap_or(l))
        })
        .collect()
}

/// Identifies a line (0-based) together with its neighbours, to notice changes later.
fn anchor(lines: &[(usize, &str)], i: usize) -> String {
    let get = |j: Option<usize>| j.and_then(|j| lines.get(j)).map_or("\u{0}", |l| l.1);
    let mut hash = sha256_hex(&format!(
        "{}\n{}\n{}",
        get(i.checked_sub(1)),
        get(Some(i)),
        get(Some(i + 1))
    ));
    hash.truncate(16);
    hash
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// At most `max` characters from the start of `s`.
fn head(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s.to_string(),
    }
}

/// At most `max` characters from the end of `s`.
fn tail(s: &str, max: usize) -> String {
    match s.char_indices().rev().nth(max) {
        Some((i, c)) => format!("…{}", &s[i + c.len_utf8()..]),
        None => s.to_string(),
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Match {
    /// 1-based.
    line: usize,
    /// UTF-16 offset in the line, as the editor counts.
    col: usize,
    len: usize,
    anchor: String,
    before: String,
    text: String,
    after: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    replacement: Option<String>,
}

#[derive(Serialize, Debug)]
struct FileMatches {
    path: String,
    matches: Vec<Match>,
    /// Lines around the matches: number and text.
    context: Vec<(usize, String)>,
}

#[derive(Serialize, Debug, Default)]
struct Outcome {
    files: Vec<FileMatches>,
    total: usize,
    /// Stopped at a limit: there may be more matches.
    truncated: bool,
}

fn search_text(
    m: &Matcher,
    text: &str,
    context: usize,
    max: usize,
    budget: &mut Budget,
) -> (Vec<Match>, Vec<(usize, String)>) {
    let lines = lines_of(text);
    let mut matches = Vec::new();
    let mut hit_lines = BTreeSet::new();
    for (i, (_, line)) in lines.iter().enumerate() {
        if budget.spent() || matches.len() >= max {
            break;
        }
        let hits = m.hits(line, budget);
        if hits.is_empty() {
            continue;
        }
        hit_lines.insert(i);
        let anchor = anchor(&lines, i);
        for hit in hits.into_iter().take(max - matches.len()) {
            matches.push(Match {
                line: i + 1,
                col: utf16_len(&line[..hit.start]),
                len: utf16_len(&line[hit.clone()]),
                anchor: anchor.clone(),
                before: tail(line[..hit.start].trim_start(), 20),
                text: head(&line[hit.clone()], 200),
                after: head(&line[hit.end..], 160),
                replacement: m.replaced(line, &hit).map(|r| head(&r, 200)),
            });
        }
    }
    let around: BTreeSet<usize> = hit_lines
        .iter()
        .flat_map(|i| i.saturating_sub(context)..(i + context + 1).min(lines.len()))
        .filter(|i| !hit_lines.contains(i))
        .collect();
    let context = around
        .into_iter()
        .map(|i| (i + 1, head(lines[i].1, 200)))
        .collect();
    (matches, context)
}

fn read_text(path: &FsPath) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    if !is_text(&bytes) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn search_dir(root: &FsPath, m: &Matcher, filter: &PathFilter, context: usize) -> Outcome {
    let mut out = Outcome::default();
    let mut budget = Budget::new(TIME_LIMIT);
    let mut bytes = 0;
    for (path, full, meta) in walk(root) {
        if !meta.is_file() || meta.len() > MAX_FILE_BYTES as u64 || !filter.accepts(&path) {
            continue;
        }
        bytes += meta.len();
        if out.total >= MAX_MATCHES || bytes > MAX_BYTES || budget.spent() {
            out.truncated = true;
            break;
        }
        let Some(text) = read_text(&full) else {
            continue;
        };
        let room = MAX_MATCHES - out.total;
        let (matches, context) = search_text(m, &text, context, room, &mut budget);
        if matches.is_empty() {
            continue;
        }
        out.truncated |= matches.len() >= room;
        out.total += matches.len();
        out.files.push(FileMatches {
            path,
            matches,
            context,
        });
    }
    out.truncated |= budget.exceeded;
    out
}

/// Runs bounded matching work on the blocking pool: one at a time per user, a few at a time on
/// the server. The guards travel with the work, so a client that disconnects frees nothing early.
async fn run<T: Send + 'static>(
    state: &SharedState,
    user: &User,
    f: impl FnOnce() -> T + Send + 'static,
) -> AppResult<T> {
    let mine = state
        .project_lock(&format!("search-user-{}", user.id))
        .lock_owned()
        .await;
    let slot = SLOTS.clone().acquire_owned().await?;
    Ok(tokio::task::spawn_blocking(move || {
        let _guards = (mine, slot);
        f()
    })
    .await?)
}

#[derive(Deserialize)]
pub struct SearchReq {
    #[serde(flatten)]
    opts: Options,
    #[serde(default)]
    include: String,
    #[serde(default)]
    exclude: String,
    #[serde(default)]
    context: usize,
}

pub async fn search(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Json(req): Json<SearchReq>,
) -> AppResult<Json<serde_json::Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let matcher = Matcher::new(&req.opts)?;
    let filter = PathFilter::new(&req.include, &req.exclude)?;
    flush_project(&state, &id).await?;
    let root = state.cfg.project_dir(&id);
    let context = req.context.min(MAX_CONTEXT);
    let out = run(&state, &user, move || {
        search_dir(&root, &matcher, &filter, context)
    })
    .await?;
    Ok(Json(serde_json::to_value(out)?))
}

/// One match to replace, as returned by a search.
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Target {
    path: String,
    line: usize,
    col: usize,
    anchor: String,
}

#[derive(Deserialize)]
pub struct ReplaceReq {
    #[serde(flatten)]
    opts: Options,
    targets: Vec<Target>,
}

#[derive(Default)]
struct Plan {
    /// Ascending byte ranges of the text and what they become.
    edits: Vec<(Range<usize>, String)>,
    stale: Vec<Target>,
}

/// Finds the targets in the current text. Those that are no longer there exactly as the user saw
/// them are stale.
fn plan(m: &Matcher, text: &str, targets: &[Target], budget: &mut Budget) -> Plan {
    let lines = lines_of(text);
    let mut by_line: BTreeMap<usize, Vec<&Target>> = BTreeMap::new();
    for t in targets {
        by_line.entry(t.line).or_default().push(t);
    }
    let mut out = Plan::default();
    for (number, wanted) in by_line {
        let line = number
            .checked_sub(1)
            .and_then(|i| Some((i, *lines.get(i)?)));
        let Some((i, (start, line))) = line else {
            out.stale.extend(wanted.into_iter().cloned());
            continue;
        };
        let current = anchor(&lines, i);
        let mut hits: BTreeMap<usize, Range<usize>> = if budget.spent() {
            BTreeMap::new()
        } else {
            m.hits(line, budget)
                .into_iter()
                .map(|h| (utf16_len(&line[..h.start]), h))
                .collect()
        };
        let mut edits = Vec::new();
        for t in wanted {
            let hit = if t.anchor == current {
                hits.remove(&t.col)
            } else {
                None
            };
            match hit.and_then(|h| Some((m.replaced(line, &h)?, h))) {
                Some((new, h)) => edits.push((start + h.start..start + h.end, new)),
                None => out.stale.push(t.clone()),
            }
        }
        edits.sort_by_key(|(r, _)| r.start);
        out.edits.extend(edits);
    }
    out
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// Those of `paths` that git leaves out of commits (tracked files never are).
async fn git_ignored(
    root: &FsPath,
    paths: impl Iterator<Item = &String>,
) -> AppResult<HashSet<String>> {
    let input: String = paths.flat_map(|p| [p.as_str(), "\0"]).collect();
    if input.is_empty() {
        return Ok(HashSet::new());
    }
    let mut child = git_cmd(root)
        .args(["check-ignore", "-z", "--stdin"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| anyhow::anyhow!("git has no stdin"))?;
    let feed = async move { stdin.write_all(input.as_bytes()).await };
    let (fed, out) = tokio::join!(feed, child.wait_with_output());
    let out = out?;
    // keep: 1 means that no path is ignored; anything else must not pass for "nothing ignored".
    if fed.is_err() || !matches!(out.status.code(), Some(0 | 1)) {
        return Err(anyhow::anyhow!("git check-ignore failed").into());
    }
    Ok(String::from_utf8_lossy(&out.stdout)
        .split('\0')
        .filter(|p| !p.is_empty())
        .map(String::from)
        .collect())
}

pub async fn replace(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Json(req): Json<ReplaceReq>,
) -> AppResult<Json<serde_json::Value>> {
    state.require(&id, user.id, Role::Editor).await?;
    let Some(replacement) = req.opts.replacement.clone() else {
        return Err(AppError::bad("no replacement given"));
    };
    if req.targets.is_empty() {
        return Err(AppError::bad("no matches selected"));
    }
    if req.targets.len() > MAX_MATCHES {
        return Err(AppError::bad(format!(
            "at most {MAX_MATCHES} matches can be replaced at once"
        )));
    }
    let matcher = Arc::new(Matcher::new(&req.opts)?);
    let mut by_path: BTreeMap<String, Vec<Target>> = BTreeMap::new();
    for t in req.targets {
        by_path.entry(t.path.clone()).or_default().push(t);
    }
    let what = format!(
        "“{}” → “{}”",
        head(&req.opts.query, 40).replace(char::is_control, " "),
        head(&replacement, 40).replace(char::is_control, " ")
    );

    let root = state.cfg.project_dir(&id);
    let lock = state.project_lock(&id);
    let _g = lock.lock().await;
    commit_pending(&state, &id, &format!("Before replace {what}"), Some(&user)).await?;

    // keep: only regular files found by walking the project are touched, never a path through a symlink.
    let known: HashSet<String> = {
        let root = root.clone();
        tokio::task::spawn_blocking(move || {
            walk(&root)
                .into_iter()
                .filter(|(_, _, m)| m.is_file())
                .map(|(p, _, _)| p)
                .collect()
        })
        .await?
    };
    let ignored = git_ignored(&root, by_path.keys().filter(|p| known.contains(*p))).await?;
    let mut size = project_size(&root).await;
    let mut files = Vec::new();
    let mut stale = Vec::new();
    let mut skipped = Vec::new();
    let mut replaced = 0;
    let deadline = Instant::now() + 2 * TIME_LIMIT;
    'files: for (path, targets) in by_path {
        if !known.contains(&path) {
            stale.extend(targets);
            continue;
        }
        if ignored.contains(&path) {
            skipped.push(json!({ "path": path, "reason": "git ignores this file, so the change could not be undone" }));
            continue;
        }
        for _ in 0..REPLACE_ATTEMPTS {
            let room = state.hub.room(&id, root.clone());
            let anchors = if room.with_doc(&path, |_, _, _| ()).is_none() {
                crate::comments::stored(&state, &room, &path).await
            } else {
                Vec::new()
            };
            let Some((room, text)) = state.hub.checkout(&id, &root, &path).await else {
                break;
            };
            // keep: somebody who opens the file next relies on whoever loaded it for its comments.
            crate::comments::on_join(&room, &path, anchors);
            let (m, wanted) = (matcher.clone(), targets.clone());
            let (text, plan) = run(&state, &user, move || {
                let mut budget = Budget {
                    deadline,
                    exceeded: false,
                };
                let plan = plan(&m, &text, &wanted, &mut budget);
                (text, plan)
            })
            .await?;
            if plan.edits.is_empty() {
                break;
            }
            let removed: usize = plan.edits.iter().map(|(r, _)| r.len()).sum();
            let added: usize = plan.edits.iter().map(|(_, s)| s.len()).sum();
            let grown = size + added as u64;
            if text.len() - removed + added > MAX_FILE_BYTES
                || (added > removed && check_project_size(&state, grown - removed as u64).is_err())
            {
                skipped.push(json!({ "path": path, "reason": "the result would be too large" }));
                continue 'files;
            }
            if room.splice(&path, &text, &plan.edits) {
                size = grown.saturating_sub(removed as u64);
                replaced += plan.edits.len();
                files.push(json!({ "path": path, "count": plan.edits.len() }));
                stale.extend(plan.stale);
                continue 'files;
            }
        }
        stale.extend(targets);
    }

    if replaced > 0 {
        let message = format!(
            "Replace {what} ({} in {})",
            plural(replaced, "match", "matches"),
            plural(files.len(), "file", "files")
        );
        // keep: the edits are already in the live documents, so a failed commit only delays them.
        if let Err(e) = commit_pending(&state, &id, &message, Some(&user)).await {
            tracing::warn!("commit after replace in {id} failed: {}", e.1);
        }
        state.touch_project(&id).await;
        if let Some(room) = state.hub.get(&id) {
            room.broadcast_json(json!({ "type": "tree" }));
        }
    }
    Ok(Json(json!({
        "replaced": replaced, "files": files, "stale": stale, "skipped": skipped
    })))
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Heading {
    path: String,
    line: usize,
    /// Same scale as the editor's outline (`outline` in `lang.ts`).
    level: usize,
    title: String,
}

static LATEX_HEADING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:[^%\\]|\\.)*?\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(?:\[[^\]]*\])?\s*\{(.*)$")
        .expect("valid pattern")
});

/// The text up to the brace that closes a group opened just before `s`.
fn balanced(s: &str) -> &str {
    let mut depth = 1;
    let mut escaped = false;
    for (i, c) in s.char_indices() {
        match c {
            _ if escaped => {
                escaped = false;
                continue;
            }
            '\\' => escaped = true,
            '{' => depth += 1,
            '}' => depth -= 1,
            _ => {}
        }
        if depth == 0 {
            return &s[..i];
        }
    }
    s
}

fn headings_of(path: &str, text: &str) -> Vec<Heading> {
    let ext = path.rsplit('.').next().unwrap_or_default().to_lowercase();
    let mut out = Vec::new();
    let mut push = |line: usize, level: usize, title: &str| {
        let title = title.trim();
        if !title.is_empty() {
            out.push(Heading {
                path: path.to_string(),
                line: line + 1,
                level,
                title: head(title, 200),
            });
        }
    };
    let marked = |l: &str, mark: char| {
        let level = l.chars().take_while(|c| *c == mark).count();
        l[level..]
            .starts_with([' ', '\t'])
            .then(|| (level, l[level..].trim().to_string()))
            .filter(|(n, _)| *n > 0)
    };
    match ext.as_str() {
        "tex" | "ltx" => {
            for (i, (_, l)) in lines_of(text).iter().enumerate() {
                if l.len() > MAX_LINE || !l.contains('\\') {
                    continue;
                }
                if let Some(c) = LATEX_HEADING.captures(l) {
                    let level = match &c[1] {
                        "part" => 0,
                        "chapter" => 1,
                        "section" => 2,
                        "subsection" => 3,
                        "subsubsection" => 4,
                        _ => 5,
                    };
                    push(i, level, balanced(&c[2]));
                }
            }
        }
        "typ" => {
            for (i, (_, l)) in lines_of(text).iter().enumerate() {
                if let Some((level, title)) = marked(l, '=') {
                    push(i, level, &title);
                }
            }
        }
        "md" | "markdown" => {
            let mut fence: Option<String> = None;
            for (i, (_, l)) in lines_of(text).iter().enumerate() {
                let t = l.trim_start();
                let run = ['`', '~']
                    .iter()
                    .map(|c| t.chars().take_while(|x| x == c).collect::<String>())
                    .find(|r| r.len() >= 3);
                match (&fence, run) {
                    (Some(open), Some(r)) if r.starts_with(open.as_str()) => fence = None,
                    (None, Some(r)) => fence = Some(r),
                    (None, None) => {
                        if let Some((level @ 1..=6, title)) = marked(l, '#') {
                            push(i, level, title.trim_end_matches('#'));
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    out
}

/// Every heading of the project's LaTeX, Typst and Markdown files.
pub async fn headings(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
) -> AppResult<Json<Vec<Heading>>> {
    state.require(&id, user.id, Role::Viewer).await?;
    flush_project(&state, &id).await?;
    let root = state.cfg.project_dir(&id);
    let out = run(&state, &user, move || {
        let mut out = Vec::new();
        let mut budget = Budget::new(TIME_LIMIT);
        for (path, full, meta) in walk(&root) {
            let lower = path.to_lowercase();
            let source = [".tex", ".ltx", ".typ", ".md", ".markdown"]
                .iter()
                .any(|e| lower.ends_with(e));
            if !source || !meta.is_file() || meta.len() > MAX_FILE_BYTES as u64 {
                continue;
            }
            if out.len() >= MAX_HEADINGS || budget.spent() {
                break;
            }
            if let Some(text) = read_text(&full) {
                out.extend(headings_of(&path, &text));
            }
        }
        out.truncate(MAX_HEADINGS);
        out
    })
    .await?;
    Ok(Json(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn finds_what_git_ignores() {
        let root = std::env::temp_dir().join(format!("ll-ignore-{}", crate::util::random_token(6)));
        std::fs::create_dir_all(&root).unwrap();
        crate::git::git(&root, &["init", "-q"]).await.unwrap();
        std::fs::write(root.join(".gitignore"), "*.log\n").unwrap();
        let paths = ["a.tex", "é x.log", "b.log"].map(String::from);
        let found = git_ignored(&root, paths.iter()).await.unwrap();
        assert_eq!(found, HashSet::from(["é x.log".into(), "b.log".into()]));
        let none = git_ignored(&root, paths[..1].iter()).await.unwrap();
        assert!(none.is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }

    fn opts(query: &str) -> Options {
        Options {
            query: query.into(),
            ..Options::default()
        }
    }

    fn matcher(o: Options) -> Matcher {
        Matcher::new(&o).unwrap_or_else(|e| panic!("{}", e.1))
    }

    fn budget() -> Budget {
        Budget::new(Duration::from_secs(60))
    }

    fn found(o: Options, text: &str) -> Vec<(usize, usize, String)> {
        search_text(&matcher(o), text, 0, 100, &mut budget())
            .0
            .into_iter()
            .map(|m| (m.line, m.col, m.text))
            .collect()
    }

    /// Replaces every match except those on the `keep` lines, as the endpoint does.
    fn replace_all(o: Options, text: &str, keep: &[usize]) -> String {
        let m = matcher(o);
        let targets: Vec<Target> = search_text(&m, text, 0, 100, &mut budget())
            .0
            .into_iter()
            .filter(|x| !keep.contains(&x.line))
            .map(|x| Target {
                path: String::new(),
                line: x.line,
                col: x.col,
                anchor: x.anchor,
            })
            .collect();
        let p = plan(&m, text, &targets, &mut budget());
        assert_eq!(p.stale, vec![]);
        let mut out = text.to_string();
        for (r, new) in p.edits.into_iter().rev() {
            out.replace_range(r, &new);
        }
        out
    }

    #[test]
    fn literal_search_escapes_and_counts_utf16() {
        let text = "a.c abc\r\n😀 A.C\n";
        assert_eq!(
            found(opts("a.c"), text),
            [(1, 0, "a.c".into()), (2, 3, "A.C".into())]
        );
        let o = Options {
            case_sensitive: true,
            ..opts("a.c")
        };
        assert_eq!(found(o, text).len(), 1);
    }

    #[test]
    fn whole_words_only_need_boundaries_at_word_characters() {
        let word = |q: &str| Options {
            whole_word: true,
            ..opts(q)
        };
        assert_eq!(found(word("net"), "net nets subnet net.").len(), 2);
        assert_eq!(found(word("\\foo"), "x\\foo \\foobar").len(), 1);
        let re = Options {
            regex: true,
            ..word("nets?")
        };
        assert_eq!(found(re, "net nets netsy").len(), 2);
    }

    #[test]
    fn rejects_bad_patterns_with_a_short_message() {
        let bad = |q: &str| {
            let o = Options {
                regex: true,
                ..opts(q)
            };
            Matcher::new(&o).err().expect("an error").1
        };
        assert_eq!(bad("(a"), "invalid regular expression: unclosed group");
        assert!(bad(r"(?=a)").contains("look-around"));
        assert!(bad(r"(\w{500}){500}").contains("too large"));
        assert!(Matcher::new(&opts("")).is_err());
        assert!(Matcher::new(&opts(&"x".repeat(MAX_QUERY + 1))).is_err());
    }

    #[test]
    fn hostile_patterns_stop_at_the_time_limit() {
        let text = format!("{}\n", "a".repeat(MAX_LINE - 1)).repeat(120);
        let m = matcher(Options {
            regex: true,
            ..opts(r"(?:a+)+b|a*a*a*a*c|[^z]{40}z")
        });
        let started = Instant::now();
        let mut b = Budget::new(Duration::from_millis(200));
        let (matches, _) = search_text(&m, &text, 0, 100, &mut b);
        assert!(matches.is_empty());
        assert!(started.elapsed() < Duration::from_secs(20));
    }

    #[test]
    fn empty_matches_and_huge_lines_are_ignored() {
        let re = Options {
            regex: true,
            ..opts("x*")
        };
        assert_eq!(found(re, "axxb"), [(1, 1, "xx".into())]);
        assert!(found(opts("a"), &"a".repeat(MAX_LINE + 1)).is_empty());
    }

    #[test]
    fn replacements_expand_groups_but_keep_latex_dollars() {
        let re = |q: &str, r: &str| Options {
            regex: true,
            replacement: Some(r.into()),
            ..opts(q)
        };
        assert_eq!(
            replace_all(
                re(r"\\cite\{(\w+)\}", r"\citep{$1}"),
                r"\cite{a} \cite{b}",
                &[]
            ),
            r"\citep{a} \citep{b}"
        );
        assert_eq!(
            replace_all(re("(x)", "$x$ $$ $9 $10 ${1}y $&"), "x", &[]),
            "$x$ $ $9 x0 xy x"
        );
        assert_eq!(replace_all(re("(?P<n>a)|b", "[${n}]"), "ab", &[]), "[a][]");
        let literal = Options {
            replacement: Some("$1".into()),
            ..opts("x")
        };
        assert_eq!(replace_all(literal, "axb", &[]), "a$1b");
    }

    #[test]
    fn replacement_can_follow_the_case_of_the_match() {
        let o = Options {
            replacement: Some("model".into()),
            preserve_case: true,
            ..opts("network")
        };
        assert_eq!(
            replace_all(o, "Network network NETWORK", &[]),
            "Model model MODEL"
        );
    }

    #[test]
    fn replaces_only_selected_matches_and_reports_stale_ones() {
        let o = Options {
            replacement: Some("ü😀".into()),
            ..opts("foo")
        };
        let text = "foo é foo\r\nfoo\nend foo";
        assert_eq!(
            replace_all(o.clone(), text, &[2]),
            "ü😀 é ü😀\r\nfoo\nend ü😀"
        );

        let m = matcher(o);
        let targets: Vec<Target> = search_text(&m, text, 0, 100, &mut budget())
            .0
            .into_iter()
            .map(|x| Target {
                path: String::new(),
                line: x.line,
                col: x.col,
                anchor: x.anchor,
            })
            .collect();
        let edited = "foo é foo\r\nfoo\nend, foo";
        let p = plan(&m, edited, &targets, &mut budget());
        assert_eq!(p.edits.len(), 2);
        assert_eq!(p.stale.iter().map(|t| t.line).collect::<Vec<_>>(), [2, 3]);
    }

    #[test]
    fn context_lines_exclude_the_matching_lines() {
        let m = matcher(opts("hit"));
        let (_, ctx) = search_text(&m, "a\nb\nhit\nc\nhit\nd\ne", 1, 100, &mut budget());
        assert_eq!(ctx.iter().map(|c| c.0).collect::<Vec<_>>(), [2, 4, 6]);
    }

    #[test]
    fn filters_paths_with_globs() {
        let ok = |inc: &str, exc: &str, p: &str| {
            PathFilter::new(inc, exc)
                .unwrap_or_else(|e| panic!("{}", e.1))
                .accepts(p)
        };
        assert!(ok("", "", "a/b.tex"));
        assert!(ok("*.tex", "", "a/B.TEX"));
        assert!(!ok("*.tex", "", "a/b.text"));
        assert!(ok("*.{tex,bib}, *.md", "", "refs.bib"));
        assert!(ok("chapters", "", "chapters/one/a.tex"));
        assert!(!ok("chapters/*.tex", "", "chapters/one/a.tex"));
        assert!(ok("chapters/**/*.tex", "", "chapters/a.tex"));
        assert!(!ok("*.tex", "old/", "x/old/a.tex"));
        assert!(!ok("/main.tex", "", "sub/main.tex"));
        assert!(PathFilter::new("{a", "").is_err());
    }

    #[test]
    fn finds_headings_in_all_source_formats() {
        let titles = |p: &str, t: &str| {
            headings_of(p, t)
                .into_iter()
                .map(|h| (h.line, h.level, h.title))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            titles(
                "a.tex",
                "% \\section{No}\n\\section*{A \\emph{b} c}\\label{x}\n50\\% \\subsection[s]{D}"
            ),
            [(2, 2, "A \\emph{b} c".into()), (3, 3, "D".into())]
        );
        assert_eq!(
            titles("a.md", "# A #\n```\n# no\n```\n#tag\n## B"),
            [(1, 1, "A".into()), (6, 2, "B".into())]
        );
        assert_eq!(
            titles("a.typ", "= A\n=B\n=== C"),
            [(1, 1, "A".into()), (3, 3, "C".into())]
        );
    }
}
