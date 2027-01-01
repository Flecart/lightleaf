//! Compilation of LaTeX (folio, or pdflatex through latexmk or a manual rerun pipeline) and
//! Typst projects, plus SyncTeX lookups.
//!
//! Sources are mirrored incrementally into a per-project build directory so auxiliary files
//! never pollute the git repository and reruns stay fast. A global semaphore caps the number
//! of concurrent compiles, keeping the server's load predictable.

use crate::{
    auth::User,
    compile_control::{Budget, GroupKill, Options},
    error::{AppError, AppResult},
    files::walk,
    state::{Role, SharedState},
    util::clean_rel_path,
};
use axum::{
    Json,
    extract::{Path, Query, State},
    http::header,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::HashSet,
    path::{Path as FsPath, PathBuf},
    process::Stdio,
    sync::OnceLock,
    time::{Duration, Instant},
};
use tokio::process::Command;

pub(crate) const MANIFEST: &str = ".lightleaf-sources";

pub(crate) fn which(bin: &str) -> bool {
    std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).any(|p| p.join(bin).is_file()))
        .unwrap_or(false)
}

struct Tools {
    latexmk: bool,
    synctex: bool,
    compilers: Vec<&'static str>,
}

fn tools() -> &'static Tools {
    static T: OnceLock<Tools> = OnceLock::new();
    T.get_or_init(|| Tools {
        latexmk: which("latexmk") && which("perl"),
        synctex: which("synctex"),
        compilers: ["pdflatex", "folio", "typst"]
            .into_iter()
            .filter(|c| which(c))
            .chain(["markdown"])
            .collect(),
    })
}

pub fn available_compilers() -> Vec<&'static str> {
    tools().compilers.clone()
}

/// XeLaTeX, LuaLaTeX and Tectonic are deliberately not supported. Returns the message shown
/// when a project (e.g. one imported from Overleaf) asks for one of them.
pub fn incompatible_engine(c: &str) -> Option<String> {
    let name = match c {
        "xelatex" => "XeLaTeX",
        "lualatex" => "LuaLaTeX",
        "tectonic" => "Tectonic",
        _ => return None,
    };
    Some(format!(
        "{name} is incompatible with Lightleaf. Switch this project to folio or pdflatex \
         (project menu → Settings → Compiler)."
    ))
}

pub fn is_known_compiler(c: &str) -> bool {
    matches!(c, "pdflatex" | "folio" | "typst" | "markdown")
}

/// Compiler for new LaTeX projects: folio when installed, pdflatex otherwise.
pub fn default_latex_compiler() -> &'static str {
    if tools().compilers.contains(&"folio") {
        "folio"
    } else {
        "pdflatex"
    }
}

/// Attached to every pdflatex compile: folio is the LaTeX compiler projects should use.
fn pdflatex_warning() -> Issue {
    let mut message = "pdflatex is deprecated here: switch this project to folio \
                       (project menu → Settings → Compiler)"
        .to_string();
    if !tools().compilers.contains(&"folio") {
        message.push_str(". Folio is not installed on this server yet; ask an administrator.");
    }
    Issue {
        level: "warning",
        file: None,
        line: None,
        message,
        context: String::new(),
    }
}

#[derive(Serialize, Debug, Clone)]
pub struct Issue {
    /// `error`, `warning` or `typesetting`.
    pub(crate) level: &'static str,
    pub(crate) file: Option<String>,
    line: Option<u32>,
    pub(crate) message: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    context: String,
}

/// Mirrors the project working tree into the build dir, copying only files whose source
/// changed since the last sync. The manifest records each source file's size and mtime, so
/// build outputs that share a name with a source file (e.g. a committed `.bbl`) are not
/// clobbered on every compile.
fn sync_tree(src: &FsPath, dst: &FsPath) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    let manifest = dst.join(MANIFEST);
    let old: std::collections::HashMap<String, String> = std::fs::read_to_string(&manifest)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| {
            l.split_once('\t')
                .map(|(p, s)| (p.to_string(), s.to_string()))
        })
        .collect();
    let mut now = Vec::new();
    for (rel, full, meta) in walk(src) {
        let target = dst.join(&rel);
        if meta.is_dir() {
            std::fs::create_dir_all(&target)?;
            continue;
        }
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let stamp = format!("{}:{}", meta.len(), mtime);
        if old.get(&rel) != Some(&stamp) || !target.exists() {
            std::fs::copy(&full, &target)?;
        }
        now.push((rel, stamp));
    }
    let current: HashSet<&str> = now.iter().map(|(r, _)| r.as_str()).collect();
    for stale in old.keys().filter(|k| !current.contains(k.as_str())) {
        let _ = std::fs::remove_file(dst.join(stale));
    }
    now.sort();
    std::fs::write(
        manifest,
        now.iter()
            .map(|(r, s)| format!("{r}\t{s}"))
            .collect::<Vec<_>>()
            .join("\n"),
    )
}

/// The project files mirrored into a build directory by the last [`sync_tree`].
pub(crate) fn manifest_files(build: &FsPath) -> HashSet<String> {
    std::fs::read_to_string(build.join(MANIFEST))
        .unwrap_or_default()
        .lines()
        .filter_map(|l| l.split_once('\t').map(|(p, _)| p.to_string()))
        .collect()
}

pub(crate) struct RunResult {
    pub output: String,
    /// Killed before it finished: the deadline passed, or somebody pressed Stop.
    pub timed_out: bool,
}

pub(crate) async fn run(
    state: &SharedState,
    dir: &FsPath,
    argv: &[String],
    budget: &Budget,
) -> std::io::Result<RunResult> {
    run_env(state, dir, argv, &[], budget).await
}

/// [`run`] with extra environment variables.
async fn run_env(
    state: &SharedState,
    dir: &FsPath,
    argv: &[String],
    env: &[(&str, String)],
    budget: &Budget,
) -> std::io::Result<RunResult> {
    let mut full: Vec<String> = state.cfg.compile_wrapper.clone();
    full.extend_from_slice(argv);
    let mut cmd = Command::new(&full[0]);
    cmd.envs(env.iter().map(|(k, v)| (*k, v.as_str())));
    cmd.args(&full[1..])
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // keep: Hardening for TeX: restricted shell escape only, restricted file access, unwrapped logs.
        .env("shell_escape", "p")
        .env("openout_any", "p")
        .env("openin_any", "p")
        .env("max_print_line", "10000")
        .env("error_line", "254")
        .env("half_error_line", "238")
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    let child = cmd.spawn()?;
    let mut group = GroupKill::new(child.id());
    let mut done = std::pin::pin!(child.wait_with_output());
    let out = tokio::select! {
        out = &mut done => Some(out),
        () = tokio::time::sleep_until(budget.deadline.into()) => None,
        () = budget.cancel.cancelled() => None,
    };
    match out {
        Some(out) => {
            group.disarm();
            let out = out?;
            let mut s = String::from_utf8_lossy(&out.stdout).to_string();
            s.push_str(&String::from_utf8_lossy(&out.stderr));
            Ok(RunResult {
                output: s,
                timed_out: false,
            })
        }
        None => {
            group.kill();
            // keep: Wait for the group to be gone, so nothing writes to the build dir once the
            // caller releases its lock.
            let _ = tokio::time::timeout(Duration::from_secs(5), done).await;
            Ok(RunResult {
                output: String::new(),
                timed_out: true,
            })
        }
    }
}

pub(crate) fn stem(main: &str) -> String {
    main.rsplit_once('.')
        .map(|(s, _)| s.to_string())
        .unwrap_or_else(|| main.to_string())
}

/// The main file's directory relative to the project root (`""` for a main file at
/// the root).
pub(crate) fn main_dir(main: &str) -> &str {
    main.rsplit_once('/').map_or("", |(d, _)| d)
}

/// Picks the document to compile: the file focused in the editor when it can be compiled on
/// its own, otherwise the project's main file. A Typst file is a document unless another
/// `.typ` file `#import`s or `#include`s it (chapters and libraries are not); a LaTeX file is
/// one when it has a `\documentclass`. The extension must match the project's compiler.
pub(crate) fn resolve_document(
    src: &FsPath,
    compiler: &str,
    main: String,
    focus: Option<&str>,
) -> String {
    let Some(focus) = focus.filter(|f| *f != main) else {
        return main;
    };
    let Ok(text) = std::fs::read_to_string(src.join(focus)) else {
        return main;
    };
    if compiler == "markdown" {
        return if crate::markdown::is_page(focus) && src.join(focus).is_file() {
            focus.to_string()
        } else {
            main
        };
    }
    let standalone = if compiler == "typst" {
        focus.ends_with(".typ") && !typst_imported(src, focus)
    } else {
        focus.ends_with(".tex") && has_documentclass(&text)
    };
    if standalone { focus.to_string() } else { main }
}

pub(crate) fn has_documentclass(tex: &str) -> bool {
    tex.lines().any(|l| {
        let code = l.split('%').next().unwrap_or("");
        code.contains("\\documentclass")
    })
}

/// Whether any other `.typ` file in the project imports or includes `target`.
fn typst_imported(src: &FsPath, target: &str) -> bool {
    walk(src).into_iter().any(|(rel, full, meta)| {
        rel != target
            && rel.ends_with(".typ")
            && meta.is_file()
            && meta.len() <= 4 << 20
            && std::fs::read_to_string(&full).is_ok_and(|t| {
                typst_deps(&t)
                    .iter()
                    .any(|d| resolve_typst(&rel, d).as_deref() == Some(target))
            })
    })
}

/// The string paths after `import` / `include` keywords, ignoring comments and `@preview`
/// packages.
pub(crate) fn typst_deps(text: &str) -> Vec<&str> {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    let ident = |c: u8| c.is_ascii_alphanumeric() || c == b'_' || c == b'-';
    while i < b.len() {
        match b[i] {
            b'/' if b.get(i + 1) == Some(&b'/') => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if b.get(i + 1) == Some(&b'*') => {
                i = text[i + 2..].find("*/").map_or(b.len(), |e| i + 2 + e + 2);
            }
            b'"' => {
                // keep: Skip string literals so `//` inside them is not taken for a comment.
                i += 1;
                while i < b.len() && b[i] != b'"' && b[i] != b'\n' {
                    i += if b[i] == b'\\' { 2 } else { 1 };
                }
                i += 1;
            }
            c if ident(c) => {
                let start = i;
                while i < b.len() && ident(b[i]) {
                    i += 1;
                }
                let word = &text[start..i];
                if word != "import" && word != "include" {
                    continue;
                }
                let mut j = i;
                while j < b.len() && (b[j] == b' ' || b[j] == b'\t') {
                    j += 1;
                }
                if b.get(j) != Some(&b'"') {
                    continue;
                }
                if let Some(end) = text[j + 1..].find(['"', '\n']) {
                    let path = &text[j + 1..j + 1 + end];
                    if !path.starts_with('@') {
                        out.push(path);
                    }
                    i = j + 1 + end + 1;
                }
            }
            _ => i += 1,
        }
    }
    out
}

/// Resolves a Typst import path written in `from` to a project-relative path: absolute paths
/// start at the project root, the rest at the importing file's directory.
pub(crate) fn resolve_typst(from: &str, path: &str) -> Option<String> {
    let base = if path.starts_with('/') {
        ""
    } else {
        main_dir(from)
    };
    let mut parts: Vec<&str> = base.split('/').filter(|s| !s.is_empty()).collect();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            s => parts.push(s),
        }
    }
    Some(parts.join("/"))
}

/// Like Overleaf (`latexmk -cd`), TeX runs in the main document's folder, so the paths a
/// document uses are relative to it, and its outputs (`<stem>.pdf`, `.log`, `.synctex.gz`,
/// `\include` `.aux` files) land there. The project root follows on the search paths, so
/// paths written from the root keep working as they did before. An explicit `../` is still
/// refused (`openin_any=p`), since it could read outside the project.
/// Returns the folder to run in, the main file's name there, and the environment.
fn tex_workdir(dir: &FsPath, main: &str) -> (PathBuf, String, Vec<(&'static str, String)>) {
    let d = main_dir(main);
    if d.is_empty() {
        return (dir.to_path_buf(), main.to_string(), Vec::new());
    }
    let path = format!(".:{}:", to_root(d));
    let env = ["TEXINPUTS", "BIBINPUTS", "BSTINPUTS"]
        .into_iter()
        .map(|k| (k, path.clone()))
        .collect();
    (dir.join(d), main[d.len() + 1..].to_string(), env)
}

/// The project root seen from the project folder `d`: `..` once per component.
fn to_root(d: &str) -> String {
    d.split('/').map(|_| "..").collect::<Vec<_>>().join("/")
}

/// A path that TeX or SyncTeX reports relative to `base` (a project folder) as a project
/// path, resolving `.` and `..`. `None` if it leaves the project.
pub(crate) fn project_path(base: &str, p: &str) -> Option<String> {
    let mut parts: Vec<&str> = base.split('/').filter(|s| !s.is_empty()).collect();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            seg => parts.push(seg),
        }
    }
    Some(parts.join("/"))
}

/// The TeX command line. Draft mode asks graphicx for frames instead of images from the command
/// line, before the document loads, so no source file has to change.
fn tex_argv(latexmk: bool, main: &str, opts: Options) -> AppResult<Vec<String>> {
    let mut argv: Vec<String> = if latexmk {
        vec!["latexmk".into(), "-pdf".into()]
    } else {
        vec!["pdflatex".into(), "-recorder".into()]
    };
    argv.extend(["-interaction=nonstopmode", "-file-line-error", "-synctex=1"].map(String::from));
    if opts.halt {
        argv.push("-halt-on-error".into());
    } else if latexmk {
        argv.push("-f".into());
    }
    if opts.draft {
        // keep: The name becomes TeX code here (and latexmk expands `%`), so only plain names.
        let plain = |c: char| c.is_alphanumeric() || "-_./+,= ".contains(c);
        if !main.chars().all(plain) {
            return Err(AppError::bad(format!(
                "draft mode needs a main file name without special characters (got '{main}')"
            )));
        }
        let pre = r"\PassOptionsToPackage{draft}{graphics}\PassOptionsToPackage{draft}{graphicx}";
        if latexmk {
            argv.push(format!("-usepretex={pre}"));
        } else {
            argv.push(format!("-jobname={}", stem(main)));
            argv.push(format!("{pre}\\input{{{main}}}"));
            return Ok(argv);
        }
    }
    argv.push(main.to_string());
    Ok(argv)
}

pub(crate) async fn compile_pdflatex(
    state: &SharedState,
    dir: &FsPath,
    main: &str,
    opts: Options,
    budget: &Budget,
) -> AppResult<(String, bool)> {
    let (dir, main, env) = tex_workdir(dir, main);
    let (dir, main) = (dir.as_path(), main.as_str());
    let s = stem(main);
    let mut transcript = String::new();
    if tools().latexmk {
        let argv = tex_argv(true, main, opts)?;
        let r = run_env(state, dir, &argv, &env, budget).await?;
        let log = std::fs::read_to_string(dir.join(format!("{s}.log")))
            .unwrap_or_else(|_| r.output.clone());
        return Ok((log, r.timed_out));
    }
    let tex = tex_argv(false, main, opts)?;
    let mut bib_done = false;
    for pass in 0..4 {
        let r = run_env(state, dir, &tex, &env, budget).await?;
        if r.timed_out {
            let log = std::fs::read(dir.join(format!("{s}.log"))).unwrap_or_default();
            return Ok((String::from_utf8_lossy(&log).into_owned(), true));
        }
        let mut log = std::fs::read_to_string(dir.join(format!("{s}.log"))).unwrap_or(r.output);
        if opts.halt && !dir.join(format!("{s}.pdf")).exists() {
            return Ok((log, false));
        }
        let mut rerun = log.contains("Rerun to get")
            || log.contains("Rerun LaTeX")
            || log.contains("(rerunfilecheck)");
        if !bib_done {
            bib_done = true;
            let aux = std::fs::read_to_string(dir.join(format!("{s}.aux"))).unwrap_or_default();
            if dir.join(format!("{s}.bcf")).exists() && which("biber") {
                let b = run_env(state, dir, &["biber".into(), s.clone()], &env, budget).await?;
                transcript.push_str(&b.output);
                rerun = true;
            } else if aux.contains("\\bibdata") && which("bibtex") {
                let b = run_env(state, dir, &["bibtex".into(), s.clone()], &env, budget).await?;
                transcript.push_str(&b.output);
                rerun = true;
            }
            if dir.join(format!("{s}.idx")).exists() && which("makeindex") {
                let _ = run(
                    state,
                    dir,
                    &["makeindex".into(), format!("{s}.idx")],
                    budget,
                )
                .await?;
                rerun = true;
            }
        }
        if !rerun || pass == 3 {
            if !transcript.is_empty() {
                log.push_str("\n\n[Lightleaf] Bibliography tool output:\n");
                log.push_str(&transcript);
            }
            return Ok((log, false));
        }
    }
    Ok((transcript, false))
}

/// Compiles with folio (<https://github.com/flecart/folio>), a LaTeX compiler written in Rust.
/// Folio handles bibliographies in process and writes SyncTeX with `--synctex`; [`compile`] still
/// checks for the file.
///
/// Folio never hands the document to pdflatex here (`--fallback=never`): which engine runs is the
/// user's choice. On its own that flag makes folio write an approximate PDF and report success, so
/// where pdflatex is installed, a document folio would have handed over fails with an error that
/// says to switch. Without pdflatex there is nothing to switch to, and the approximation stays.
async fn compile_folio(
    state: &SharedState,
    dir: &FsPath,
    main: &str,
    budget: &Budget,
) -> std::io::Result<(String, bool, Vec<Issue>)> {
    let s = stem(main);
    // keep: Outputs of an earlier run with another engine would be mistaken for this run's:
    // a stale .log listed as its output, a stale .synctex.gz for a PDF it does not describe.
    for ext in ["log", "synctex.gz"] {
        let _ = tokio::fs::remove_file(dir.join(format!("{s}.{ext}"))).await;
    }
    let argv = [
        "folio",
        "--color=never",
        "--fallback=never",
        "--synctex",
        "-o",
        &format!("{s}.pdf"),
        main,
    ]
    .map(String::from);
    let r = run(state, dir, &argv, budget).await?;
    let mut issues = parse_folio(&r.output);
    let mut log = r.output;
    if !r.timed_out && tools().compilers.contains(&"pdflatex") {
        let source = tokio::fs::read(dir.join(main)).await.unwrap_or_default();
        let plain = !has_documentclass(&String::from_utf8_lossy(&source));
        if let Some(issue) = folio_unsupported(&log, plain) {
            for ext in ["pdf", "synctex.gz"] {
                let _ = tokio::fs::remove_file(dir.join(format!("{s}.{ext}"))).await;
            }
            log.push_str(&format!("\n[Lightleaf] {}\n", issue.message));
            issues.insert(0, issue);
        }
    }
    Ok((log, r.timed_out, issues))
}

/// The error for a document outside folio's language, or `None` if folio can typeset it. The
/// conditions are those on which folio's `--fallback=auto` runs pdflatex: no `\documentclass` in
/// the main file (`plain`), an unsupported construct (`W0101` to `W0112`) or class (`W0114`),
/// or text but no page (`E0902`).
/// `W0113`, a construct skipped inside a package, is not one of them.
fn folio_unsupported(output: &str, plain: bool) -> Option<Issue> {
    let mut reasons: Vec<&str> = Vec::new();
    if plain {
        reasons.push("the main file has no \\documentclass");
    }
    for l in output.lines() {
        let Some((code, msg)) = l.split_once('[').and_then(|(_, l)| l.split_once("]: ")) else {
            continue;
        };
        let unsupported = l.starts_with("warning[W")
            && matches!(code[1..].parse(), Ok(101..=112 | 114))
            || l.starts_with("error[E0902]: ");
        if unsupported && !reasons.contains(&msg) {
            reasons.push(msg);
        }
    }
    if reasons.is_empty() {
        return None;
    }
    let more = match reasons.len().saturating_sub(3) {
        0 => String::new(),
        n => format!("; and {n} more"),
    };
    reasons.truncate(3);
    Some(Issue {
        level: "error",
        file: None,
        line: None,
        message: format!(
            "folio cannot typeset this document. To compile it, switch the project to pdflatex \
             (project menu → Settings → Compiler). Reason: {}{more}",
            reasons.join("; ")
        ),
        context: String::new(),
    })
}

/// One LaTeX run outside the normal compile flow (marked-up PDFs, `history/pdf.rs`).
pub(crate) struct LatexRun {
    pub pdf: Option<PathBuf>,
    pub errors: usize,
    pub log: String,
    pub timed_out: bool,
}

/// Compiles `main` in `dir`, a prepared copy of the sources, with pdflatex when it is installed
/// and folio otherwise. The caller holds a compile slot.
pub(crate) async fn compile_latex_in(
    state: &SharedState,
    dir: &FsPath,
    main: &str,
    deadline: Instant,
) -> AppResult<LatexRun> {
    let budget = Budget::until(deadline);
    let (log, timed_out, issues) = if tools().compilers.contains(&"pdflatex") {
        let (log, timed_out) =
            compile_pdflatex(state, dir, main, Options::default(), &budget).await?;
        let issues = parse_latex_log(&log);
        (log, timed_out, issues)
    } else if tools().compilers.contains(&"folio") {
        compile_folio(state, dir, main, &budget).await?
    } else {
        return Err(AppError::bad(
            "no LaTeX compiler is installed on this server",
        ));
    };
    let pdf = dir.join(format!("{}.pdf", stem(main)));
    Ok(LatexRun {
        pdf: pdf.is_file().then_some(pdf),
        errors: issues.iter().filter(|i| i.level == "error").count(),
        log,
        timed_out,
    })
}

/// Runs a tool in the compile sandbox. Returns whether it finished in time.
pub(crate) async fn run_sandboxed(
    state: &SharedState,
    dir: &FsPath,
    argv: &[String],
    deadline: Instant,
) -> std::io::Result<bool> {
    let budget = Budget::until(deadline);
    Ok(!run(state, dir, argv, &budget).await?.timed_out)
}

/// Header line of a folio diagnostic: `error[E0103]: message`, `warning: message`,
/// `fatal: message`. Returns the severity label and the message.
fn folio_header(l: &str) -> Option<(&str, &str)> {
    let (head, msg) = l.split_once(": ")?;
    let (sev, code) = head.split_once('[').unwrap_or((head, "]"));
    let code_ok = code
        .strip_suffix(']')
        .is_some_and(|c| c.chars().all(|c| c.is_ascii_alphanumeric()));
    (matches!(sev, "fatal" | "error" | "warning" | "note") && code_ok).then_some((sev, msg))
}

/// Parses folio's rustc-style diagnostics:
///
/// ```text
/// error[E0103]: `\end{enumerate}` closes `\begin{itemize}`
///  --> main.tex:1:24
///   |
/// 1 | \begin{itemize}\item ok\end{enumerate}
///   |                        ^^^^^^^^^^^^^^^ expected `\end{itemize}`
/// ```
///
/// Notes are informational and stay in the log only.
fn parse_folio(output: &str) -> Vec<Issue> {
    let lines: Vec<&str> = output.lines().collect();
    let mut issues = Vec::new();
    for (i, l) in lines.iter().enumerate() {
        let Some((sev, msg)) = folio_header(l) else {
            continue;
        };
        let level = match sev {
            "fatal" | "error" => "error",
            "warning" => "warning",
            _ => continue,
        };
        let body: Vec<&str> = lines[i + 1..]
            .iter()
            .take_while(|b| !b.trim().is_empty() && folio_header(b).is_none())
            .copied()
            .collect();
        let loc = body
            .iter()
            .find_map(|b| b.trim_start().strip_prefix("--> "));
        let (file, line) = loc
            .and_then(|loc| {
                let mut p = loc.rsplitn(3, ':');
                let _col = p.next();
                let line = p.next()?.parse().ok()?;
                Some((
                    Some(p.next()?.trim_start_matches("./").to_string()),
                    Some(line),
                ))
            })
            .unwrap_or((None, None));
        issues.push(Issue {
            level,
            file,
            line,
            message: msg.to_string(),
            context: body
                .iter()
                .filter(|b| !b.trim_start().starts_with("--> "))
                .copied()
                .collect::<Vec<_>>()
                .join("\n"),
        });
    }
    issues
}

pub(crate) fn parse_latex_log(log: &str) -> Vec<Issue> {
    let lines: Vec<&str> = log.lines().collect();
    let mut issues: Vec<Issue> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let l = lines[i];
        // keep: file:line: message   (thanks to -file-line-error)
        if let Some((file, rest)) = split_file_line(l) {
            let (line, msg) = rest;
            let ctx = lines
                .get(i + 1..(i + 3).min(lines.len()))
                .map(|c| c.join("\n"))
                .unwrap_or_default();
            issues.push(Issue {
                level: "error",
                file: Some(file),
                line: Some(line),
                message: msg.to_string(),
                context: ctx,
            });
        } else if let Some(msg) = l.strip_prefix("! ") {
            let mut line = None;
            for next in lines.iter().skip(i + 1).take(12) {
                if let Some(n) = next.strip_prefix("l.") {
                    line = n
                        .split(|c: char| !c.is_ascii_digit())
                        .next()
                        .and_then(|d| d.parse().ok());
                    break;
                }
            }
            issues.push(Issue {
                level: "error",
                file: None,
                line,
                message: msg.to_string(),
                context: String::new(),
            });
        } else if l.contains("Warning:")
            && (l.starts_with("LaTeX")
                || l.starts_with("Package")
                || l.starts_with("Class")
                || l.starts_with("pdfTeX"))
        {
            let mut msg = l.to_string();
            let mut j = i + 1;
            while j < lines.len()
                && !lines[j].trim().is_empty()
                && lines[j].starts_with(' ')
                && j < i + 6
            {
                msg.push(' ');
                msg.push_str(lines[j].trim());
                j += 1;
            }
            let line = msg
                .split("input line ")
                .nth(1)
                .and_then(|r| r.split(|c: char| !c.is_ascii_digit()).next())
                .and_then(|d| d.parse().ok());
            issues.push(Issue {
                level: "warning",
                file: None,
                line,
                message: msg,
                context: String::new(),
            });
        } else if l.starts_with("Overfull \\") || l.starts_with("Underfull \\") {
            let line = l
                .split(" at line")
                .nth(1)
                .map(|r| r.trim_start_matches('s').trim())
                .and_then(|r| r.split(|c: char| !c.is_ascii_digit()).next())
                .and_then(|d| d.parse().ok());
            issues.push(Issue {
                level: "typesetting",
                file: None,
                line,
                message: l.to_string(),
                context: String::new(),
            });
        }
        i += 1;
    }
    let mut seen = HashSet::new();
    issues.retain(|is| seen.insert((is.level, is.line, is.message.clone())));
    issues
}

fn split_file_line(l: &str) -> Option<(String, (u32, &str))> {
    let mut parts = l.splitn(3, ':');
    let file = parts.next()?;
    let line = parts.next()?;
    let msg = parts.next()?.trim();
    if file.is_empty()
        || file.contains(' ')
        || !file.contains('.')
        || line.is_empty()
        || !line.chars().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    let file = file.trim_start_matches("./").to_string();
    Some((file, (line.parse().ok()?, msg)))
}

fn parse_typst(output: &str) -> Vec<Issue> {
    output
        .lines()
        .filter_map(|l| {
            let (level, idx, sep) = if let Some(i) = l.find(": error: ") {
                ("error", i, ": error: ")
            } else {
                let i = l.find(": warning: ")?;
                ("warning", i, ": warning: ")
            };
            let loc = &l[..idx];
            let msg = &l[idx + sep.len()..];
            let mut p = loc.rsplitn(3, ':');
            let _col = p.next();
            let line = p.next().and_then(|n| n.parse().ok());
            let file = p.next().map(|f| f.trim_start_matches("./").to_string());
            Some(Issue {
                level,
                file,
                line,
                message: msg.to_string(),
                context: String::new(),
            })
        })
        .collect()
}

#[derive(Deserialize, Default)]
pub struct CompileReq {
    #[serde(default)]
    pub main_file: Option<String>,
    /// The file open in the editor; compiled instead of the main file when it is a
    /// standalone document (see [`resolve_document`]).
    #[serde(default)]
    pub focus: Option<String>,
    #[serde(flatten)]
    pub options: Options,
}

pub async fn compile(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    body: Option<Json<CompileReq>>,
) -> AppResult<Json<serde_json::Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let ticket = state.compiles.register(&id, user.id);
    let pid = id.clone();
    let (compiler, main_file): (String, String) = state
        .db(move |c| {
            c.query_row(
                "SELECT compiler, main_file FROM projects WHERE id = ?1",
                [pid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
        })
        .await?;
    let req = body.map(|b| b.0).unwrap_or_default();
    let main = match req.main_file {
        Some(m) if !m.is_empty() => clean_rel_path(&m)?,
        _ => clean_rel_path(&main_file)?,
    };
    let focus = match req.focus {
        Some(f) if !f.is_empty() => Some(clean_rel_path(&f)?),
        _ => None,
    };
    if let Some(msg) = incompatible_engine(&compiler) {
        return Err(AppError::bad(msg));
    }
    if !tools().compilers.contains(&compiler.as_str()) {
        return Err(AppError::bad(format!(
            "compiler '{compiler}' is not installed on this server"
        )));
    }
    let opts = req.options.supported(&compiler);
    let src = state.cfg.project_dir(&id);
    let build = state.cfg.project_build_dir(&id);
    let main = {
        let (s, c) = (src.clone(), compiler.clone());
        tokio::task::spawn_blocking(move || resolve_document(&s, &c, main, focus.as_deref()))
            .await
            .map_err(anyhow::Error::from)?
    };
    if !src.join(&main).is_file() {
        return Err(AppError::bad(format!(
            "main file '{main}' does not exist — set it in the project menu"
        )));
    }

    // keep: Fairness: one user cannot fill the global compile queue.
    let _user_slot = state.limits.user_compile_slot(user.id).ok_or_else(|| {
        crate::metrics::Metrics::inc(&state.metrics.compiles_rejected);
        AppError(
            axum::http::StatusCode::TOO_MANY_REQUESTS,
            "you already have compiles running — wait for them to finish".into(),
        )
    })?;

    let arrived = Instant::now();
    let build_lock = state.project_lock(&format!("build:{id}"));
    let _b = tokio::select! {
        guard = build_lock.lock() => guard,
        () = ticket.cancel.cancelled() => return Ok(Json(ticket.stopped_result(&main))),
    };
    // keep: Coalescing: if a compile of the same document started after this request arrived, it
    // already includes every edit this request could have wanted, so reuse its result. With
    // auto-compile and several collaborators, a burst of N requests costs at most two compiles.
    let key = format!("{id}\0{compiler}\0{main}\0{}", opts.key());
    if let Some(result) = state.recent_compile(&key, arrived) {
        crate::metrics::Metrics::inc(&state.metrics.compiles_coalesced);
        return Ok(Json(result));
    }
    if let Some(wait) = state.limits.compiles_per_user.blocked(&user.id.to_string()) {
        crate::metrics::Metrics::inc(&state.metrics.compiles_rejected);
        return Err(AppError(
            axum::http::StatusCode::TOO_MANY_REQUESTS,
            format!("compile limit reached — try again in {wait} s"),
        ));
    }
    state.limits.compiles_per_user.hit(&user.id.to_string());
    let started = Instant::now();
    if compiler == "markdown" {
        let result = crate::markdown::compile(&state, &id, &main).await?;
        state.remember_compile(key, started, result.clone());
        return Ok(Json(result));
    }
    {
        let lock = state.project_lock(&id);
        let _g = lock.lock().await;
        if let Some(room) = state.hub.get(&id) {
            room.flush_locked().await?;
        }
        let (s, b) = (src.clone(), build.clone());
        tokio::task::spawn_blocking(move || {
            if opts.clean {
                crate::compile_control::clean_build(&b)?;
            }
            sync_tree(&s, &b)
        })
        .await
        .map_err(anyhow::Error::from)??;
    }
    let _permit = tokio::select! {
        permit = state.compile_slots.acquire() => permit.map_err(anyhow::Error::from)?,
        () = ticket.cancel.cancelled() => {
            let result = ticket.stopped_result(&main);
            state.remember_compile(key, started, result.clone());
            return Ok(Json(result));
        }
    };
    let compile_started = Instant::now();
    let budget =
        ticket.budget(compile_started + Duration::from_secs(state.cfg.compile_timeout_secs));
    let s = stem(&main);
    let pdf = build.join(format!("{s}.pdf"));
    let _ = tokio::fs::remove_file(&pdf).await;

    let (log, timed_out, issues) = if compiler == "typst" {
        let r = run(
            &state,
            &build,
            &[
                "typst",
                "compile",
                "--root",
                ".",
                "--diagnostic-format",
                "short",
                &main,
                &format!("{s}.pdf"),
            ]
            .map(String::from),
            &budget,
        )
        .await?;
        let issues = parse_typst(&r.output);
        (r.output, r.timed_out, issues)
    } else if compiler == "folio" {
        compile_folio(&state, &build, &main, &budget).await?
    } else {
        let (log, t) = compile_pdflatex(&state, &build, &main, opts, &budget).await?;
        let mut issues = parse_latex_log(&log);
        // keep: TeX ran in the main file's folder (tex_workdir) and names files from there.
        for is in &mut issues {
            if let Some(f) = is.file.take() {
                is.file = Some(project_path(main_dir(&main), &f).unwrap_or(f));
            }
        }
        issues.insert(0, pdflatex_warning());
        (log, t, issues)
    };
    if timed_out {
        let b = build.clone();
        tokio::task::spawn_blocking(move || {
            let sources = manifest_files(&b);
            crate::compile_control::drop_partial_aux(&b, &sources);
        })
        .await
        .map_err(anyhow::Error::from)?;
    }
    if ticket.cancel.is_cancelled() {
        crate::metrics::Metrics::inc(&state.metrics.compiles_stopped);
        let result = ticket.stopped_result(&main);
        state.remember_compile(key, started, result.clone());
        return Ok(Json(result));
    }
    let elapsed = compile_started.elapsed().as_millis() as u64;
    let ok = tokio::fs::metadata(&pdf).await.is_ok();
    if ok {
        tokio::fs::copy(&pdf, build.join(".output.pdf")).await?;
        // keep: SyncTeX lookups go to the document shown, which need not be the main file.
        tokio::fs::write(build.join(".output.main"), &main).await?;
    }
    let mut full_log = log;
    if timed_out {
        full_log.push_str(&format!(
            "\n\n[Lightleaf] Compilation timed out after {}s.\n",
            state.cfg.compile_timeout_secs
        ));
    }
    tokio::fs::write(build.join(".output.log"), &full_log).await?;
    let has_errors = issues.iter().any(|i| i.level == "error");
    let status = if timed_out {
        "timeout"
    } else if ok && !has_errors {
        "success"
    } else if ok {
        "errors"
    } else {
        "failure"
    };
    state.metrics.record_compile(status, elapsed);
    let result = json!({
        "status": status,
        "durationMs": elapsed,
        "pdf": if ok { Some(format!("/api/projects/{id}/output/output.pdf?t={}", crate::util::now_ms())) } else { None },
        "issues": issues,
        "log": full_log,
        "synctex": tools().synctex
            && match compiler.as_str() {
                "typst" => false,
                // keep: a document folio cannot typeset has none
                "folio" => build.join(format!("{s}.synctex.gz")).exists(),
                _ => true,
            },
        "mainFile": main,
        "options": opts,
    });
    if opts.clean {
        // keep: A build from scratch also answers everyone waiting for an ordinary one.
        let plain = Options {
            clean: false,
            ..opts
        }
        .key();
        state.remember_compile(
            format!("{id}\0{compiler}\0{main}\0{plain}"),
            started,
            result.clone(),
        );
    }
    state.remember_compile(key, started, result.clone());
    Ok(Json(result))
}

pub async fn output(
    State(state): State<SharedState>,
    user: User,
    Path((id, name)): Path<(String, String)>,
) -> AppResult<Response> {
    state.require(&id, user.id, Role::Viewer).await?;
    let (file, mime) = match name.as_str() {
        "output.pdf" => (".output.pdf", "application/pdf"),
        "output.log" => (".output.log", "text/plain; charset=utf-8"),
        _ => return Err(AppError::not_found()),
    };
    let bytes = tokio::fs::read(state.cfg.project_build_dir(&id).join(file))
        .await
        .map_err(|_| AppError::not_found())?;
    Ok((
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, "private, max-age=3600"),
        ],
        bytes,
    )
        .into_response())
}

/// The PDF shown, the build folder, and the document it was compiled from.
async fn main_pdf(state: &SharedState, id: &str) -> AppResult<(PathBuf, PathBuf, String)> {
    if !tools().synctex {
        return Err(AppError::bad("synctex is not installed"));
    }
    let build = std::fs::canonicalize(state.cfg.project_build_dir(id))
        .map_err(|_| AppError::not_found())?;
    let main = match tokio::fs::read_to_string(build.join(".output.main")).await {
        Ok(m) => clean_rel_path(&m)?,
        Err(_) => {
            let pid = id.to_string();
            state
                .db(move |c| {
                    c.query_row("SELECT main_file FROM projects WHERE id = ?1", [pid], |r| {
                        r.get(0)
                    })
                })
                .await?
        }
    };
    Ok((build.join(format!("{}.pdf", stem(&main))), build, main))
}

#[derive(Deserialize)]
pub struct PdfPos {
    page: u32,
    h: f64,
    v: f64,
}

/// PDF position → source location (double click in the PDF).
pub async fn synctex_from_pdf(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Query(q): Query<PdfPos>,
) -> AppResult<Json<serde_json::Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let (pdf, build, _) = main_pdf(&state, &id).await?;
    let out = Command::new("synctex")
        .args([
            "edit",
            "-o",
            &format!("{}:{:.2}:{:.2}:{}", q.page, q.h, q.v, pdf.display()),
        ])
        .current_dir(&build)
        .output()
        .await?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut file = None;
    let mut line = None;
    for l in text.lines() {
        if let Some(f) = l.strip_prefix("Input:") {
            let f = f.trim();
            let rel = f
                .strip_prefix(&*build.to_string_lossy())
                .unwrap_or(f)
                .trim_start_matches('/');
            // keep: `main/./part.tex`, or `main/../root.tex` for a file found on the root fallback.
            file = Some(project_path("", rel).unwrap_or_else(|| rel.to_string()));
        } else if let Some(n) = l.strip_prefix("Line:") {
            line = n.trim().parse::<u32>().ok();
            break;
        }
    }
    match (file, line) {
        (Some(f), Some(l)) => Ok(Json(json!({ "file": f, "line": l }))),
        _ => Err(AppError::not_found()),
    }
}

#[derive(Deserialize)]
pub struct CodePos {
    file: String,
    line: u32,
    #[serde(default)]
    column: u32,
}

/// Source location → PDF position (jump to PDF).
pub async fn synctex_from_code(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Query(q): Query<CodePos>,
) -> AppResult<Json<serde_json::Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let (pdf, build, main) = main_pdf(&state, &id).await?;
    let rel = clean_rel_path(&q.file)?;
    // keep: SyncTeX keeps the name TeX opened: `<main folder>/x.tex`, or `<main folder>/../x.tex` for a
    // file found on the project-root fallback (see tex_workdir). Try both.
    let d = main_dir(&main);
    let mut inputs = vec![build.join(&rel)];
    if !d.is_empty() {
        inputs.push(build.join(d).join(to_root(d)).join(&rel));
    }
    let mut out = None;
    for input in inputs {
        let o = Command::new("synctex")
            .args([
                "view",
                "-i",
                &format!("{}:{}:{}", q.line, q.column, input.display()),
                "-o",
                &pdf.to_string_lossy(),
            ])
            .current_dir(&build)
            .output()
            .await?;
        let found = String::from_utf8_lossy(&o.stdout).contains("Page:");
        out = Some(o);
        if found {
            break;
        }
    }
    let out = out.expect("at least one candidate");
    let text = String::from_utf8_lossy(&out.stdout);
    let mut res = serde_json::Map::new();
    for l in text.lines() {
        if let Some((k, v)) = l.split_once(':') {
            let key = match k {
                "Page" => "page",
                "h" => "h",
                "v" => "v",
                "W" => "width",
                "H" => "height",
                _ => continue,
            };
            if let Ok(n) = v.trim().parse::<f64>() {
                res.insert(key.to_string(), json!(n));
            }
            if k == "H" {
                break;
            }
        }
    }
    if res.contains_key("page") {
        Ok(Json(serde_json::Value::Object(res)))
    } else {
        Err(AppError::not_found())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tex_runs_in_the_main_folder_like_overleaf() {
        assert_eq!(main_dir("main.tex"), "");
        assert_eq!(main_dir("paper/neurips/main.tex"), "paper/neurips");
        let root = FsPath::new("/p");
        let (cwd, file, env) = tex_workdir(root, "main.tex");
        assert_eq!((cwd.as_path(), file.as_str()), (root, "main.tex"));
        assert!(env.is_empty());
        let (cwd, file, env) = tex_workdir(root, "paper/neurips/main.tex");
        assert_eq!(cwd, FsPath::new("/p/paper/neurips"));
        assert_eq!(file, "main.tex");
        assert_eq!(env.len(), 3);
        assert!(env.iter().all(|(_, v)| v == ".:../..:"), "{env:?}");
    }

    #[test]
    fn maps_tex_paths_back_to_the_project() {
        assert_eq!(
            project_path("archive", "./doc.tex").as_deref(),
            Some("archive/doc.tex")
        );
        assert_eq!(
            project_path("archive", "../shared.tex").as_deref(),
            Some("shared.tex")
        );
        assert_eq!(
            project_path("", "archive/./x.tex").as_deref(),
            Some("archive/x.tex")
        );
        assert_eq!(
            project_path("", "a/b/../../c.tex").as_deref(),
            Some("c.tex")
        );
        assert_eq!(project_path("a", "../../etc/passwd"), None);
    }

    #[test]
    fn options_reach_the_tex_command_line() {
        let none = Options::default();
        let argv = tex_argv(false, "main.tex", none).unwrap();
        assert_eq!(argv.last().unwrap(), "main.tex");
        assert!(
            !argv
                .iter()
                .any(|a| a.contains("halt") || a.contains("draft"))
        );
        assert!(
            tex_argv(true, "main.tex", none)
                .unwrap()
                .contains(&"-f".into())
        );

        let both = Options {
            draft: true,
            halt: true,
            clean: false,
        };
        let argv = tex_argv(false, "my main.tex", both).unwrap();
        assert!(argv.contains(&"-halt-on-error".into()));
        assert!(argv.contains(&"-jobname=my main".into()));
        assert!(
            argv.last()
                .unwrap()
                .ends_with(r"{draft}{graphicx}\input{my main.tex}")
        );
        let argv = tex_argv(true, "main.tex", both).unwrap();
        assert!(!argv.contains(&"-f".into()));
        assert!(argv.iter().any(|a| a.starts_with(r"-usepretex=\Pass")));
        assert_eq!(argv.last().unwrap(), "main.tex");
        assert!(tex_argv(false, r"a}\b.tex", both).is_err());
    }

    #[test]
    fn finds_typst_imports() {
        let t = "#import \"lib/a.typ\": x\n#include \"ch1.typ\"\n// #include \"old.typ\"\n\
                 /* #include \"gone.typ\" */ #link(\"https://x//y\")\n#import \"@preview/cetz:0.3.0\"\n\
                 #{ include \"ch2.typ\" }\n#let imported = 1";
        assert_eq!(typst_deps(t), ["lib/a.typ", "ch1.typ", "ch2.typ"]);
        assert_eq!(
            resolve_typst("doc/main.typ", "ch1.typ").as_deref(),
            Some("doc/ch1.typ")
        );
        assert_eq!(
            resolve_typst("doc/main.typ", "/ch1.typ").as_deref(),
            Some("ch1.typ")
        );
        assert_eq!(
            resolve_typst("doc/main.typ", "../x.typ").as_deref(),
            Some("x.typ")
        );
        assert_eq!(resolve_typst("main.typ", "../x.typ"), None);
    }

    #[test]
    fn compiles_focused_document_or_falls_back() {
        let dir = std::env::temp_dir().join(format!("ll-resolve-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("ch")).unwrap();
        let w = |p: &str, t: &str| std::fs::write(dir.join(p), t).unwrap();
        w("main.typ", "#include \"ch/one.typ\"");
        w("ch/one.typ", "#import \"../lib.typ\": *\n= One");
        w("lib.typ", "#let x = 1");
        w("slides.typ", "= Slides");
        w("main.tex", "\\documentclass{article}");
        w("part.tex", "% \\documentclass{article}\n\\section{A}");
        let r = |c: &str, f: &str| resolve_document(&dir, c, "main".into(), Some(f));
        assert_eq!(r("typst", "slides.typ"), "slides.typ");
        assert_eq!(r("typst", "ch/one.typ"), "main");
        assert_eq!(r("typst", "lib.typ"), "main");
        assert_eq!(r("typst", "main.tex"), "main");
        assert_eq!(r("typst", "missing.typ"), "main");
        assert_eq!(r("pdflatex", "main.tex"), "main.tex");
        assert_eq!(r("folio", "part.tex"), "main");
        assert_eq!(r("pdflatex", "slides.typ"), "main");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn xelatex_and_lualatex_are_incompatible() {
        for c in ["xelatex", "lualatex", "tectonic"] {
            let m = incompatible_engine(c).unwrap();
            assert!(
                m.contains("incompatible with Lightleaf") && m.contains("folio or pdflatex"),
                "{m}"
            );
            assert!(!is_known_compiler(c));
        }
        assert!(
            incompatible_engine("pdflatex").is_none() && incompatible_engine("folio").is_none()
        );
    }

    #[test]
    fn parses_file_line_errors() {
        let log = "./main.tex:12: Undefined control sequence.\nl.12 \\foo\n\nLaTeX Warning: Reference `x' on page 1 undefined on input line 7.\n\nOverfull \\hbox (1.0pt too wide) in paragraph at lines 3--4\n";
        let is = parse_latex_log(log);
        assert_eq!(is[0].file.as_deref(), Some("main.tex"));
        assert_eq!(is[0].line, Some(12));
        assert!(is.iter().any(|i| i.level == "warning" && i.line == Some(7)));
        assert!(
            is.iter()
                .any(|i| i.level == "typesetting" && i.line == Some(3))
        );
    }

    #[test]
    fn parses_typst() {
        let is = parse_typst(
            "main.typ:3:5: error: unknown variable: foo\nchap/a.typ:10:1: warning: unused",
        );
        assert_eq!(is.len(), 2);
        assert_eq!(is[0].line, Some(3));
        assert_eq!(is[1].file.as_deref(), Some("chap/a.typ"));
    }

    #[test]
    fn parses_folio() {
        let out = "\
note: an informational line
error[E0103]: `\\end{enumerate}` closes `\\begin{itemize}`
 --> ./main.tex:12:24
  |
12 | \\begin{itemize}\\item ok\\end{enumerate}
  |                        ^^^^^^^^^^^^^^^ expected `\\end{itemize}`

warning[W0201]: unknown package `foo`; ignored

note[N0001]: just so you know

fatal: cannot read `x.tex`: No such file or directory
main.tex: 2 error(s), 1 warning(s)
";
        let is = parse_folio(out);
        assert_eq!(is.len(), 3, "{is:?}");
        assert_eq!(is[0].level, "error");
        assert_eq!(is[0].file.as_deref(), Some("main.tex"));
        assert_eq!(is[0].line, Some(12));
        assert!(is[0].context.contains("^^^"));
        assert!(!is[0].context.contains("-->"));
        assert_eq!((is[1].level, is[1].line), ("warning", None));
        assert_eq!(is[1].message, "unknown package `foo`; ignored");
        assert_eq!(is[2].level, "error");
        assert!(is[2].message.starts_with("cannot read"));
    }

    #[test]
    fn folio_reports_documents_it_cannot_typeset() {
        let out = "\
warning[W0101]: `\\catcode` is not supported (catcode change)
 --> main.tex:3:1
warning[W0101]: `\\catcode` is not supported (catcode change)
 --> main.tex:4:1
warning[W0114]: document class `foo` has no native module
";
        let issue = folio_unsupported(out, false).unwrap();
        assert_eq!(issue.level, "error");
        assert!(issue.message.contains("switch the project to pdflatex"));
        assert_eq!(issue.message.matches("catcode change").count(), 1);
        assert!(issue.message.contains("class `foo`"));

        let fine = "\
warning[W0001]: unknown command `\\x`
warning[W0113]: skipped a construct of package `p`
error[E0103]: mismatched
";
        assert!(folio_unsupported(fine, false).is_none());
        assert!(folio_unsupported("", true).is_some());
        assert!(folio_unsupported("error[E0902]: no page", false).is_some());
    }
}
