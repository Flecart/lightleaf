//! Marked-up PDF of the changes between two versions.
//!
//! The newer version is written to a scratch directory below the project's build directory, the
//! changes are marked there (by `latexdiff` when it is installed, otherwise by [`markup`]) and
//! the result is compiled in the same sandbox, slots and time limit as any other compile. If
//! the marked document has errors, a more cautious markup is tried. Project sources are only
//! ever read, through git.

use super::{
    diff::{self, Changed},
    diff_dir,
    markup::{self, Known, Level},
    materialise, resolve, text_at, work_dir,
};
use crate::{
    auth::User,
    compile::{LatexRun, compile_latex_in, run_sandboxed, which},
    error::{AppError, AppResult},
    metrics::Metrics,
    state::{Role, SharedState},
    util::{clean_rel_path, sha256_hex},
};
use axum::{
    Json,
    extract::{Path, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::{Path as FsPath, PathBuf},
    time::{Duration, Instant},
};

/// Marked-up PDFs kept per project.
const KEEP: usize = 6;
const MAX_LOG: usize = 200 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Method {
    Latexdiff,
    Builtin(Level),
}

impl Method {
    fn name(self) -> &'static str {
        match self {
            Method::Latexdiff => "latexdiff",
            Method::Builtin(Level::Words) => "words",
            Method::Builtin(Level::Paragraphs) => "paragraphs",
        }
    }
}

#[derive(Deserialize)]
pub struct PdfReq {
    from: String,
    to: String,
}

/// A changed source file of the document.
struct Source {
    path: String,
    old: String,
    new: String,
}

struct Job {
    dir: PathBuf,
    tree: String,
    main: String,
    main_text: String,
    sources: Vec<Source>,
    known: Known,
}

fn valid_key(key: &str) -> bool {
    key.len() == 32 && key.bytes().all(|b| b.is_ascii_hexdigit())
}

pub async fn create(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Json(req): Json<PdfReq>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let pid = id.clone();
    let (compiler, main): (String, String) = state
        .db(move |c| {
            c.query_row(
                "SELECT compiler, main_file FROM projects WHERE id = ?1",
                [pid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
        })
        .await?;
    if matches!(compiler.as_str(), "typst" | "markdown") {
        return Err(AppError::bad(
            "marked-up PDFs are only available for LaTeX projects",
        ));
    }
    let main = clean_rel_path(&main)?;
    let from = resolve(&state, &id, &req.from).await?;
    let to = resolve(&state, &id, &req.to).await?;
    let latexdiff = which("latexdiff");
    let key = sha256_hex(&format!(
        "{}\0{}\0{main}\0{latexdiff}\0{}",
        from.tree,
        to.tree,
        env!("CARGO_PKG_VERSION")
    ))[..32]
        .to_string();

    let _user_slot = state.limits.user_compile_slot(user.id).ok_or_else(|| {
        Metrics::inc(&state.metrics.compiles_rejected);
        AppError(
            StatusCode::TOO_MANY_REQUESTS,
            "you already have compiles running — wait for them to finish".into(),
        )
    })?;
    let lock = state.project_lock(&format!("diff:{id}"));
    let _g = lock.lock().await;
    let store = diff_dir(&state, &id);
    if let Ok(saved) = tokio::fs::read(store.join(format!("{key}.json"))).await
        && store.join(format!("{key}.pdf")).is_file()
        && let Ok(v) = serde_json::from_slice::<Value>(&saved)
    {
        return Ok(Json(v));
    }
    let limit = &state.limits.compiles_per_user;
    if let Some(wait) = limit.blocked(&user.id.to_string()) {
        Metrics::inc(&state.metrics.compiles_rejected);
        return Err(AppError(
            StatusCode::TOO_MANY_REQUESTS,
            format!("compile limit reached — try again in {wait} s"),
        ));
    }
    limit.hit(&user.id.to_string());

    let dir = state.cfg.project_dir(&id);
    let (files, _) = diff::changes(&dir, &from.tree, &to.tree).await?;
    let (job, unmarked) = prepare(&dir, &from.tree, &to.tree, &main, &files).await?;
    let _permit = state
        .compile_slots
        .acquire()
        .await
        .map_err(anyhow::Error::from)?;
    let started = Instant::now();
    let work = work_dir(&state, &id, "work");
    let res = attempts(&state, &job, &work, latexdiff, started).await;
    let elapsed = started.elapsed().as_millis() as u64;
    let stored = match res {
        Ok((run, method, skipped)) => {
            let status = match (&run.pdf, run.timed_out, run.errors) {
                (None, true, _) => "timeout",
                (None, false, _) => "failure",
                (Some(_), _, 0) => "success",
                _ => "errors",
            };
            state.metrics.record_compile(status, elapsed);
            let mut log = run.log;
            if log.len() > MAX_LOG {
                let mut cut = log.len() - MAX_LOG;
                while !log.is_char_boundary(cut) {
                    cut += 1;
                }
                log.drain(..cut);
            }
            let result = json!({
                "status": status,
                "pdf": run.pdf.as_ref().map(|_| format!("/api/projects/{id}/versions/pdf/{key}")),
                "method": method.name(),
                "errors": run.errors,
                "skipped": skipped,
                "unmarked": unmarked,
                "durationMs": elapsed,
                "log": log,
            });
            match &run.pdf {
                Some(pdf) => keep(&store, &key, pdf, &result).await.map(|()| result),
                None => Ok(result),
            }
        }
        Err(e) => Err(e),
    };
    let _ = tokio::fs::remove_dir_all(&work).await;
    stored.map(Json)
}

/// Stores a finished PDF and drops the oldest ones.
async fn keep(store: &FsPath, key: &str, pdf: &FsPath, result: &Value) -> AppResult<()> {
    tokio::fs::copy(pdf, store.join(format!("{key}.pdf"))).await?;
    tokio::fs::write(store.join(format!("{key}.json")), result.to_string()).await?;
    let mut saved = Vec::new();
    let mut entries = tokio::fs::read_dir(store).await?;
    while let Some(e) = entries.next_entry().await? {
        let path = e.path();
        if path.extension().is_some_and(|x| x == "pdf")
            && let Ok(time) = e.metadata().await.and_then(|m| m.modified())
        {
            saved.push((time, path));
        }
    }
    saved.sort();
    for (_, path) in saved.iter().rev().skip(KEEP) {
        let _ = tokio::fs::remove_file(path).await;
        let _ = tokio::fs::remove_file(path.with_extension("json")).await;
    }
    Ok(())
}

/// Collects the changed `.tex` files that are part of the document body, and lists the other
/// changed files, whose changes the PDF cannot show.
async fn prepare(
    dir: &FsPath,
    from: &str,
    to: &str,
    main: &str,
    files: &[Changed],
) -> AppResult<(Job, Vec<String>)> {
    let main_text = text_at(dir, to, main)
        .await?
        .ok_or_else(|| AppError::bad(format!("“{main}” does not exist in the newer version")))?;
    if markup::find_code(&main_text, "\\begin{document}").is_none() {
        return Err(AppError::bad(format!(
            "“{main}” has no \\begin{{document}}; set the main document in the project menu"
        )));
    }
    let mut known = Known::default();
    let reached = body_files(dir, to, main, &main_text, &mut known).await?;
    let mut sources = Vec::new();
    let mut unmarked = Vec::new();
    for f in files {
        if f.status == 'D' || (f.added == Some(0) && f.removed == Some(0)) {
            continue;
        }
        let new = if reached.contains(&f.path) {
            text_at(dir, to, &f.path).await?
        } else {
            None
        };
        let Some(new) = new else {
            unmarked.push(f.path.clone());
            continue;
        };
        let old_path = f.old_path.as_deref().unwrap_or(&f.path);
        let old = text_at(dir, from, old_path).await?.unwrap_or_default();
        sources.push(Source {
            path: f.path.clone(),
            old,
            new,
        });
    }
    let job = Job {
        dir: dir.to_path_buf(),
        tree: to.to_string(),
        main: main.to_string(),
        main_text,
        sources,
        known,
    };
    Ok((job, unmarked))
}

/// Arguments of `\input`, `\include` and `\subfile` in `tex`, comments ignored.
fn inputs(tex: &str) -> Vec<String> {
    let mut out = Vec::new();
    for cmd in ["\\input", "\\include", "\\subfile"] {
        let mut rest = tex;
        while let Some(i) = markup::find_code(rest, cmd) {
            rest = &rest[i + cmd.len()..];
            let arg = rest.trim_start_matches(' ');
            let name = match arg.strip_prefix('{') {
                Some(a) => a.split(['}', '\n']).next().unwrap_or(""),
                None if arg.len() < rest.len() => arg.split_whitespace().next().unwrap_or(""),
                None => continue,
            };
            if !name.is_empty() {
                out.push(name.trim().to_string());
            }
        }
    }
    out
}

/// The main file and everything its body inputs, directly or not. Files used only in the
/// preamble are left out: markup there would not compile.
async fn body_files(
    dir: &FsPath,
    tree: &str,
    main: &str,
    main_text: &str,
    known: &mut Known,
) -> AppResult<HashSet<String>> {
    known.learn(main_text);
    let begin = markup::find_code(main_text, "\\begin{document}").unwrap_or(0);
    let folder = main.rsplit_once('/').map_or("", |(d, _)| d);
    let mut reached = HashSet::from([main.to_string()]);
    let mut preamble = inputs(&main_text[..begin]);
    let mut queue = inputs(&main_text[begin..]);
    for (names, body) in [(&mut preamble, false), (&mut queue, true)] {
        while let Some(name) = names.pop() {
            if reached.len() > 200 {
                break;
            }
            for base in [folder, ""] {
                let joined = format!("{base}/{name}");
                let Ok(path) = clean_rel_path(&joined) else {
                    continue;
                };
                let path = if path.ends_with(".tex") {
                    path
                } else {
                    format!("{path}.tex")
                };
                if reached.contains(&path) {
                    break;
                }
                if let Some(text) = text_at(dir, tree, &path).await? {
                    known.learn(&text);
                    if body {
                        names.extend(inputs(&text));
                        reached.insert(path);
                    }
                    break;
                }
            }
        }
    }
    Ok(reached)
}

/// Inserts `preamble` before `\begin{document}`.
fn with_preamble(tex: &str, preamble: &str) -> String {
    let at = markup::find_code(tex, "\\begin{document}").unwrap_or(0);
    format!("{}\n{preamble}\n{}", &tex[..at], &tex[at..])
}

/// Tries the markups from the most detailed to the most cautious and returns the first that
/// compiles without errors, or else the one with the fewest.
async fn attempts(
    state: &SharedState,
    job: &Job,
    work: &FsPath,
    latexdiff: bool,
    started: Instant,
) -> AppResult<(LatexRun, Method, usize)> {
    let total = Duration::from_secs(state.cfg.compile_timeout_secs);
    let mut methods = vec![
        Method::Builtin(Level::Words),
        Method::Builtin(Level::Paragraphs),
    ];
    if latexdiff && !job.sources.is_empty() {
        methods.insert(0, Method::Latexdiff);
    }
    let mut best: Option<(LatexRun, Method, usize)> = None;
    let last = methods.len() - 1;
    for (i, method) in methods.into_iter().enumerate() {
        let left = total.saturating_sub(started.elapsed());
        if left < Duration::from_secs(1) {
            break;
        }
        // keep: half of what is left, so a markup that makes TeX loop leaves time for the next.
        let deadline = Instant::now() + if i == last { left } else { left / 2 };
        let dest = work.join(method.name());
        materialise(&job.dir, &job.tree, &dest).await?;
        let skipped = match method {
            Method::Latexdiff => {
                if !run_latexdiff(state, job, &dest, deadline).await? {
                    continue;
                }
                0
            }
            Method::Builtin(level) => write_builtin(job, &dest, level).await?,
        };
        let run = compile_latex_in(state, &dest, &job.main, deadline).await?;
        let clean = run.pdf.is_some() && run.errors == 0;
        let better = best
            .as_ref()
            .is_none_or(|(b, _, _)| (run.pdf.is_none(), run.errors) < (b.pdf.is_none(), b.errors));
        if better {
            best = Some((run, method, skipped));
        }
        if clean {
            break;
        }
    }
    best.ok_or_else(|| AppError::bad("marking up the changes took too long"))
}

async fn write_builtin(job: &Job, dest: &FsPath, level: Level) -> AppResult<usize> {
    let mut skipped = 0;
    let mut main = job.main_text.clone();
    for s in &job.sources {
        let m = markup::mark(&s.old, &s.new, &job.known, level);
        skipped += m.skipped;
        if s.path == job.main {
            main = m.text;
        } else {
            tokio::fs::write(dest.join(&s.path), m.text).await?;
        }
    }
    let main = with_preamble(&main, markup::PREAMBLE);
    tokio::fs::write(dest.join(&job.main), main).await?;
    Ok(skipped)
}

/// Marks the changed files with latexdiff, inside the compile sandbox. `false` if it failed.
///
/// `--flatten` is not used: it would read whatever file an `\input` names, while TeX itself is
/// confined to the project. Every file is compared on its own instead.
async fn run_latexdiff(
    state: &SharedState,
    job: &Job,
    dest: &FsPath,
    deadline: Instant,
) -> AppResult<bool> {
    const OLD: &str = "lightleaf-old.tex";
    const NEW: &str = "lightleaf-new.tex";
    const OUT: &str = "lightleaf-out.tex";
    let diff = async |old: &str, new: &str| -> AppResult<Option<String>> {
        tokio::fs::write(dest.join(OLD), old).await?;
        tokio::fs::write(dest.join(NEW), new).await?;
        let _ = tokio::fs::remove_file(dest.join(OUT)).await;
        let script = format!("exec latexdiff --encoding=utf8 {OLD} {NEW} > {OUT} 2>/dev/null");
        let argv = ["sh", "-c", &script].map(String::from);
        if !run_sandboxed(state, dest, &argv, deadline).await? {
            return Ok(None);
        }
        let out = tokio::fs::read_to_string(dest.join(OUT))
            .await
            .unwrap_or_default();
        Ok((!out.trim().is_empty()).then_some(out))
    };
    let mut main_done = false;
    for s in &job.sources {
        if s.path == job.main {
            if markup::find_code(&s.old, "\\begin{document}").is_none() {
                return Ok(false);
            }
            main_done = true;
        }
        if s.new.trim().is_empty() {
            continue;
        }
        let Some(out) = diff(&s.old, &s.new).await? else {
            return Ok(false);
        };
        tokio::fs::write(dest.join(&s.path), out).await?;
    }
    if !main_done {
        // keep: only a changed main file gets latexdiff's preamble by itself, so take it from a
        // comparison of two tiny documents.
        let tiny = |w: &str| {
            format!("\\documentclass{{article}}\n\\begin{{document}}\n{w}\n\\end{{document}}\n")
        };
        let Some(out) = diff(&tiny("a"), &tiny("b")).await? else {
            return Ok(false);
        };
        let (Some(a), Some(b)) = (
            out.find("%DIF PREAMBLE"),
            markup::find_code(&out, "\\begin{document}"),
        ) else {
            return Ok(false);
        };
        let main = with_preamble(&job.main_text, out.get(a..b).unwrap_or(""));
        tokio::fs::write(dest.join(&job.main), main).await?;
    }
    for f in [OLD, NEW, OUT] {
        let _ = tokio::fs::remove_file(dest.join(f)).await;
    }
    Ok(true)
}

pub async fn output(
    State(state): State<SharedState>,
    user: User,
    Path((id, key)): Path<(String, String)>,
) -> AppResult<Response> {
    state.require(&id, user.id, Role::Viewer).await?;
    if !valid_key(&key) {
        return Err(AppError::not_found());
    }
    let bytes = tokio::fs::read(diff_dir(&state, &id).join(format!("{key}.pdf")))
        .await
        .map_err(|_| AppError::not_found())?;
    Ok((
        [
            (header::CONTENT_TYPE, "application/pdf"),
            (header::CACHE_CONTROL, "private, max-age=3600"),
        ],
        bytes,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::super::testing::Repo;
    use super::*;

    #[test]
    fn finds_inputs() {
        let tex = "\\input{a}\n% \\input{b}\n\\include{sec/c.tex} \\input d\n\\includegraphics{x}\n\\inputencoding{y}\n";
        assert_eq!(inputs(tex), ["a", "d", "sec/c.tex"]);
    }

    #[test]
    fn keys() {
        assert!(valid_key(&"a1".repeat(16)));
        assert!(!valid_key("../../../../etc/passwd"));
    }

    #[tokio::test]
    async fn only_body_files_are_marked() {
        let r = Repo::new().await;
        r.write(
            "p/main.tex",
            "\\input{macros}\n\\begin{document}\n\\input{sec/one}\n\\end{document}\n",
        );
        r.write("p/macros.tex", "\\newcommand{\\x}{y}\n");
        r.write("p/sec/one.tex", "text \\input{p/two}\n");
        r.write("p/two.tex", "two\n");
        r.write("notes.tex", "n\n");
        let a = r.commit("a").await;
        for f in ["p/macros.tex", "p/sec/one.tex", "p/two.tex", "notes.tex"] {
            r.write(f, "changed\n");
        }
        r.write("p/sec/one.tex", "text2 \\input{p/two}\n");
        let b = r.commit("b").await;
        let (files, _) = diff::changes(&r.0, &a, &b).await.unwrap();
        let (job, unmarked) = prepare(&r.0, &a, &b, "p/main.tex", &files).await.unwrap();
        let mut marked: Vec<_> = job.sources.iter().map(|s| s.path.as_str()).collect();
        marked.sort_unstable();
        assert_eq!(marked, ["p/sec/one.tex", "p/two.tex"]);
        assert_eq!(unmarked, ["notes.tex", "p/macros.tex"]);
    }
}
