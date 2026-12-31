//! arXiv export: a zip with the sources a paper uses plus the `.bbl` arXiv needs instead of
//! running BibTeX, checked by compiling its own contents the way arXiv does (plain pdflatex).
//!
//! The work happens on copies below `<build>/.arxiv`, so neither the project nor the preview's
//! auxiliary files change. The document's folder becomes the root of the archive and files from
//! outside it follow, which matches the search order of an ordinary compile (`tex_workdir`).

use crate::{
    auth::User,
    collab::flush_project,
    compile::{
        Issue, compile_pdflatex, has_documentclass, main_dir, parse_latex_log, project_path, run,
        stem, which,
    },
    compile_control::{Budget, Options, Ticket},
    error::{AppError, AppResult},
    files::walk,
    outputs::attachment,
    state::{Role, SharedState},
    texcomments,
    util::clean_rel_path,
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Write,
    path::Path as FsPath,
    time::{Duration, Instant},
};

const ZIP: &str = ".arxiv.zip";
const WORK: &str = ".arxiv";

/// Left out even when committed: arXiv regenerates them or has no use for them.
const NEVER: [&str; 14] = [
    "aux",
    "log",
    "out",
    "toc",
    "lof",
    "lot",
    "blg",
    "fls",
    "fdb_latexmk",
    "synctex.gz",
    "nav",
    "snm",
    "bcf",
    "run.xml",
];

/// Generated files that arXiv cannot produce itself but the document reads.
const NEEDED: [&str; 5] = ["bbl", "ind", "gls", "acr", "nls"];

fn has_ext(path: &str, exts: &[&str]) -> bool {
    exts.iter()
        .any(|e| path.strip_suffix(e).is_some_and(|s| s.ends_with('.')))
}

fn is_tex(path: &str) -> bool {
    has_ext(path, &["tex", "ltx"])
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct ExportReq {
    strip_comments: bool,
    /// Include files the document never reads.
    all_files: bool,
}

#[derive(Serialize)]
struct FileInfo {
    path: String,
    size: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    main_file: String,
    size: usize,
    files: Vec<FileInfo>,
    left_out: Vec<String>,
    /// The bibliography file inside the archive.
    bbl: Option<String>,
    /// Bytes of comments removed, when asked to.
    stripped_bytes: Option<usize>,
    warnings: Vec<String>,
    check: Check,
}

#[derive(Serialize)]
struct Check {
    /// `ok`, `errors` (a PDF with errors), `failed` (no PDF) or `skipped`.
    status: &'static str,
    message: String,
    issues: Vec<Issue>,
}

/// Where a project file goes in the archive when the document lives in folder `d`.
fn rebase<'a>(d: &str, path: &'a str) -> &'a str {
    if d.is_empty() {
        return path;
    }
    path.strip_prefix(d)
        .and_then(|p| p.strip_prefix('/'))
        .unwrap_or(path)
}

/// Copies the project into `dst` as the archive will lay it out. The document's own folder wins
/// when two files end up with the same name. Returns the files copied.
fn stage(src: &FsPath, dst: &FsPath, main: &str) -> std::io::Result<BTreeSet<String>> {
    let d = main_dir(main);
    let mut out = BTreeSet::new();
    let entries = walk(src);
    let inside = |rel: &str| !d.is_empty() && rebase(d, rel) != rel;
    for own in [true, false] {
        for (rel, full, meta) in &entries {
            let to = rebase(d, rel);
            if !meta.is_file()
                || inside(rel) != own
                || rel.split('/').any(|p| p.starts_with('.'))
                || has_ext(rel, &NEVER)
                || out.contains(to)
            {
                continue;
            }
            let target = dst.join(to);
            if let Some(p) = target.parent() {
                std::fs::create_dir_all(p)?;
            }
            std::fs::copy(full, &target)?;
            out.insert(to.to_string());
        }
    }
    Ok(out)
}

/// The project-relative files a run read, from the recorder file (`.fls`).
fn files_read(fls: &str, root: &FsPath) -> BTreeSet<String> {
    let root = root.to_string_lossy();
    fls.lines()
        .filter_map(|l| l.strip_prefix("INPUT "))
        .filter_map(|p| match p.strip_prefix(&*root) {
            Some(rel) => project_path("", rel),
            None if p.starts_with('/') => None,
            None => project_path("", p),
        })
        .collect()
}

/// Strips comments from every `.tex` file in `dir`. Returns the bytes saved, or why nothing
/// was done.
fn strip_all(dir: &FsPath) -> std::io::Result<Result<usize, &'static str>> {
    let mut texts = Vec::new();
    for (rel, full, meta) in walk(dir) {
        if meta.is_file() && has_ext(&rel, &["tex", "ltx", "sty", "cls"]) {
            texts.push((rel, full.clone(), std::fs::read(&full)?));
        }
    }
    let all: Vec<&[u8]> = texts.iter().map(|(_, _, b)| b.as_slice()).collect();
    let sources: Vec<&[u8]> = texts
        .iter()
        .filter(|(rel, _, _)| is_tex(rel))
        .map(|(_, _, b)| b.as_slice())
        .collect();
    if let Some(why) = texcomments::unsafe_reason(&sources) {
        return Ok(Err(why));
    }
    let envs = texcomments::custom_literal_envs(&all);
    let mut saved = 0;
    for (rel, full, bytes) in &texts {
        if is_tex(rel) {
            let stripped = texcomments::strip(bytes, &envs);
            saved += bytes.len().saturating_sub(stripped.len());
            std::fs::write(full, stripped)?;
        }
    }
    Ok(Ok(saved))
}

fn zip_files(files: &BTreeMap<String, Vec<u8>>) -> anyhow::Result<Vec<u8>> {
    let mut buf = std::io::Cursor::new(Vec::new());
    let mut zw = zip::ZipWriter::new(&mut buf);
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .unix_permissions(0o644);
    for (path, data) in files {
        zw.start_file(path.as_str(), opts)?;
        zw.write_all(data)?;
    }
    zw.finish()?;
    Ok(buf.into_inner())
}

/// Things worth fixing by hand before submitting.
fn advice(files: &BTreeMap<String, Vec<u8>>, main: &str) -> Vec<String> {
    let mut out = Vec::new();
    let odd: Vec<&str> = files
        .keys()
        .filter(|p| {
            !p.chars()
                .all(|c| c.is_ascii_alphanumeric() || "_+-.,=/".contains(c))
        })
        .map(String::as_str)
        .collect();
    if !odd.is_empty() {
        out.push(format!(
            "arXiv only accepts letters, digits and _ + - . , = in file names. Rename: {}",
            odd.join(", ")
        ));
    }
    if files.values().map(Vec::len).sum::<usize>() > 50 * 1024 * 1024 {
        out.push(
            "The files are larger than 50 MB together, which arXiv may refuse. Shrink the figures."
                .into(),
        );
    }
    let mains: Vec<&str> = files
        .iter()
        .filter(|(p, b)| is_tex(p) && *p != main && has_documentclass(&String::from_utf8_lossy(b)))
        .map(|(p, _)| p.as_str())
        .collect();
    if !mains.is_empty() {
        out.push(format!(
            "Other complete documents are included, so arXiv may ask which one is the paper: {}",
            mains.join(", ")
        ));
    }
    let tex: String = files
        .iter()
        .filter(|(p, _)| is_tex(p))
        .map(|(_, b)| {
            String::from_utf8_lossy(b)
                .lines()
                .filter(|l| !l.trim_start().starts_with('%'))
                .fold(String::new(), |s, l| s + l + "\n")
        })
        .collect();
    if tex.contains("{minted}") {
        out.push("minted needs shell escape, which arXiv does not allow. Load it with frozencache, or use listings.".into());
    }
    if tex.contains("\\today") {
        out.push("\\today changes whenever arXiv rebuilds the PDF. Write the date out.".into());
    }
    let notes: usize = [
        "\\todo{", "\\todo[", "\\AI{", "\\AI[", "\\AIadd", "\\AIdel", "\\AInote", "\\ANG",
    ]
    .iter()
    .map(|m| tex.matches(m).count())
    .sum();
    if notes > 0 {
        out.push(format!(
            "{notes} review note(s) or edit suggestion(s) (\\todo, \\AI…, \\ANG) are still in the text."
        ));
    }
    if files
        .iter()
        .any(|(p, b)| has_ext(p, &["bbl"]) && b.windows(8).take(400).any(|w| w == b"biblatex"))
    {
        out.push("The bibliography uses biblatex: its .bbl only works when arXiv's TeX Live has the same biblatex version as this server.".into());
    }
    out
}

/// Runs pdflatex on the archive's contents alone, without BibTeX, as arXiv will.
async fn check(state: &SharedState, dir: &FsPath, main: &str, budget: &Budget) -> AppResult<Check> {
    let argv = [
        "pdflatex",
        "-interaction=nonstopmode",
        "-file-line-error",
        main,
    ]
    .map(String::from);
    let mut log = String::new();
    for _ in 0..3 {
        let r = run(state, dir, &argv, budget).await?;
        if r.timed_out {
            return Ok(Check {
                status: "failed",
                message: "The check ran out of time.".into(),
                issues: Vec::new(),
            });
        }
        log = tokio::fs::read(dir.join(format!("{}.log", stem(main))))
            .await
            .map_or(r.output, |b| String::from_utf8_lossy(&b).into_owned());
        if !log.contains("Rerun to get") && !log.contains("Rerun LaTeX") {
            break;
        }
    }
    let mut issues: Vec<Issue> = parse_latex_log(&log)
        .into_iter()
        .filter(|i| {
            i.level == "error"
                || (i.message.contains("undefined") && !i.message.contains("Font shape"))
        })
        .collect();
    issues.sort_by_key(|i| i.level != "error");
    let pdf = dir.join(format!("{}.pdf", stem(main))).exists();
    let (status, message) = match (pdf, issues.is_empty()) {
        (true, true) => ("ok", "The archive compiles on its own with pdflatex."),
        (true, false) => ("errors", "The archive compiles, but with problems:"),
        (false, _) => ("failed", "The archive does not compile with pdflatex:"),
    };
    Ok(Check {
        status,
        message: message.into(),
        issues,
    })
}

fn fresh_dir(dir: &FsPath) -> std::io::Result<()> {
    if dir.exists() {
        std::fs::remove_dir_all(dir)?;
    }
    std::fs::create_dir_all(dir)
}

/// Builds the archive and its report. The caller holds the build lock and a compile slot.
async fn build(
    state: &SharedState,
    id: &str,
    main: &str,
    req: &ExportReq,
    budget: &Budget,
) -> AppResult<Report> {
    let project = state.cfg.project_dir(id);
    let work = state.cfg.project_build_dir(id).join(WORK);
    let src = work.join("src");
    let checked = work.join("check");
    let top = rebase(main_dir(main), main).to_string();
    let mut warnings = Vec::new();

    let (staged, stripped) = {
        let (work, src, main, strip) = (
            work.clone(),
            src.clone(),
            main.to_string(),
            req.strip_comments,
        );
        tokio::task::spawn_blocking(move || -> std::io::Result<_> {
            fresh_dir(&work)?;
            std::fs::create_dir_all(&src)?;
            let staged = stage(&project, &src, &main)?;
            let stripped = strip.then(|| strip_all(&src)).transpose()?;
            Ok((staged, stripped))
        })
        .await
        .map_err(anyhow::Error::from)??
    };
    let stripped_bytes = match stripped {
        Some(Ok(n)) => Some(n),
        Some(Err(why)) => {
            warnings.push(format!("Comments were kept: {why}."));
            None
        }
        None => None,
    };

    let have_tex = which("pdflatex");
    let built = if have_tex {
        compile_pdflatex(state, &src, &top, Options::default(), budget).await?;
        src.join(format!("{}.pdf", stem(&top))).exists()
    } else {
        warnings.push(
            "pdflatex is not installed on this server, so there is no .bbl file and the archive was not checked."
                .into(),
        );
        false
    };

    let (files, left_out) = {
        let (src, top, all) = (src.clone(), top.clone(), req.all_files);
        tokio::task::spawn_blocking(move || -> std::io::Result<_> {
            let fls = std::fs::read_to_string(src.join(format!("{}.fls", stem(&top))))
                .unwrap_or_default();
            let root = std::fs::canonicalize(&src)?;
            let mut read = files_read(&fls, &root);
            read.extend(files_read(&fls, &src));
            let bbl = format!("{}.bbl", stem(&top));
            let mut keep: BTreeSet<String> = if built && !all {
                staged.intersection(&read).cloned().collect()
            } else {
                staged.clone()
            };
            keep.insert(top.clone());
            keep.extend(
                read.iter()
                    .filter(|p| has_ext(p, &NEEDED) && src.join(p).is_file())
                    .cloned(),
            );
            if src.join(&bbl).metadata().is_ok_and(|m| m.len() > 0) {
                keep.insert(bbl);
            }
            // keep: The paper's own PDF from an earlier build must not be submitted next to its source.
            keep.remove(&format!("{}.pdf", stem(&top)));
            let mut files = BTreeMap::new();
            for p in &keep {
                files.insert(p.clone(), std::fs::read(src.join(p))?);
            }
            let left: Vec<String> = staged.difference(&keep).cloned().collect();
            Ok((files, left))
        })
        .await
        .map_err(anyhow::Error::from)??
    };
    warnings.extend(advice(&files, &top));

    let check = if have_tex {
        let (dir, files) = (checked.clone(), files.clone());
        tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            fresh_dir(&dir)?;
            for (p, data) in files {
                let full = dir.join(p);
                if let Some(parent) = full.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(full, data)?;
            }
            Ok(())
        })
        .await
        .map_err(anyhow::Error::from)??;
        check(state, &checked, &top, budget).await?
    } else {
        Check {
            status: "skipped",
            message: "Not checked: pdflatex is not installed on this server.".into(),
            issues: Vec::new(),
        }
    };

    let zip = {
        let files = files.clone();
        tokio::task::spawn_blocking(move || zip_files(&files))
            .await
            .map_err(anyhow::Error::from)??
    };
    tokio::fs::write(state.cfg.project_build_dir(id).join(ZIP), &zip).await?;
    let bbl = format!("{}.bbl", stem(&top));
    Ok(Report {
        bbl: files.contains_key(&bbl).then_some(bbl),
        main_file: top,
        size: zip.len(),
        files: files
            .into_iter()
            .map(|(path, b)| FileInfo {
                path,
                size: b.len(),
            })
            .collect(),
        left_out,
        stripped_bytes,
        warnings,
        check,
    })
}

fn too_many(msg: impl Into<String>) -> AppError {
    AppError(StatusCode::TOO_MANY_REQUESTS, msg.into())
}

fn stopped(ticket: &Ticket) -> AppResult<()> {
    if ticket.cancel.is_cancelled() {
        return Err(AppError::conflict("the export was stopped"));
    }
    Ok(())
}

/// Builds the archive; [`download`] hands it out. Counts as a compile for limits and for Stop.
pub async fn export(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    body: Option<Json<ExportReq>>,
) -> AppResult<Json<Report>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let req = body.map(|b| b.0).unwrap_or_default();
    let ticket = state.compiles.register(&id, user.id);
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
            "arXiv takes LaTeX sources; for this project, submit the PDF",
        ));
    }
    let main = clean_rel_path(&main)?;
    let _user_slot = state
        .limits
        .user_compile_slot(user.id)
        .ok_or_else(|| too_many("you already have compiles running — wait for them to finish"))?;
    let build_lock = state.project_lock(&format!("build:{id}"));
    let _b = tokio::select! {
        guard = build_lock.lock() => guard,
        () = ticket.cancel.cancelled() => return Err(AppError::conflict("the export was stopped")),
    };
    let uid = user.id.to_string();
    if let Some(wait) = state.limits.compiles_per_user.blocked(&uid) {
        return Err(too_many(format!(
            "compile limit reached — try again in {wait} s"
        )));
    }
    state.limits.compiles_per_user.hit(&uid);
    flush_project(&state, &id).await?;
    if !state.cfg.project_dir(&id).join(&main).is_file() {
        return Err(AppError::bad(format!(
            "main file '{main}' does not exist — set it in the project menu"
        )));
    }
    let _permit = tokio::select! {
        permit = state.compile_slots.acquire() => permit.map_err(anyhow::Error::from)?,
        () = ticket.cancel.cancelled() => return Err(AppError::conflict("the export was stopped")),
    };
    let budget = ticket
        .budget(Instant::now() + Duration::from_secs(state.cfg.compile_timeout_secs.max(1) * 2));
    let result = build(&state, &id, &main, &req, &budget).await;
    let _ = tokio::fs::remove_dir_all(state.cfg.project_build_dir(&id).join(WORK)).await;
    stopped(&ticket)?;
    Ok(Json(result?))
}

pub async fn download(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
) -> AppResult<Response> {
    state.require(&id, user.id, Role::Viewer).await?;
    let bytes = tokio::fs::read(state.cfg.project_build_dir(&id).join(ZIP))
        .await
        .map_err(|_| AppError::not_found())?;
    let name: String = state
        .db(move |c| {
            c.query_row("SELECT name FROM projects WHERE id = ?1", [id], |r| {
                r.get(0)
            })
        })
        .await?;
    let name = format!("{}-arxiv.zip", name.replace([' ', '/'], "_"));
    Ok((attachment(&name, "application/zip"), bytes).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("ll-arxiv-{tag}-{}", std::process::id()));
        fresh_dir(&d).unwrap();
        d
    }

    #[test]
    fn stages_the_main_folder_at_the_root() {
        let d = tmp("stage");
        let src = d.join("p");
        for (p, t) in [
            ("shared.sty", "root"),
            ("fig/a.png", "root"),
            ("paper/main.tex", "m"),
            ("paper/fig/a.png", "own"),
            ("paper/main.aux", "x"),
            (".gitignore", "x"),
            ("paper/.hidden/x.tex", "x"),
        ] {
            let f = src.join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, t).unwrap();
        }
        let out = d.join("out");
        let files = stage(&src, &out, "paper/main.tex").unwrap();
        assert_eq!(
            files.into_iter().collect::<Vec<_>>(),
            ["fig/a.png", "main.tex", "shared.sty"]
        );
        assert_eq!(std::fs::read(out.join("fig/a.png")).unwrap(), b"own");
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn reads_the_recorder_file() {
        let fls = "PWD /w\nINPUT /usr/share/x.sty\nINPUT ./ch/a.tex\nINPUT main.tex\nINPUT /w/fig.pdf\nOUTPUT main.log\nINPUT ../../etc/x\n";
        assert_eq!(
            files_read(fls, FsPath::new("/w"))
                .into_iter()
                .collect::<Vec<_>>(),
            ["ch/a.tex", "fig.pdf", "main.tex"]
        );
    }

    #[test]
    fn warns_about_common_problems() {
        let mut f = BTreeMap::new();
        f.insert(
            "main.tex".to_string(),
            b"\\documentclass{a}\\usepackage[x]{minted}\\today \\todo{x}\n% \\todo{no}".to_vec(),
        );
        f.insert("my fig.png".into(), vec![]);
        f.insert("old.tex".into(), b"\\documentclass{a}".to_vec());
        let w = advice(&f, "main.tex").join("\n");
        for s in [
            "my fig.png",
            "old.tex",
            "minted",
            "\\today",
            "1 review note",
        ] {
            assert!(w.contains(s), "{s}: {w}");
        }
        f.clear();
        f.insert("main.tex".into(), b"\\documentclass{a}".to_vec());
        assert!(advice(&f, "main.tex").is_empty());
    }

    /// Exports a small paper and compiles the result, end to end through the handlers' core.
    #[tokio::test]
    async fn exported_archive_compiles() {
        if !which("pdflatex") || !which("bibtex") {
            return;
        }
        let d = tmp("e2e");
        let mut cfg = crate::config::Config::from_env();
        cfg.data_dir = d.clone();
        let conn = crate::db::open(&d.join("t.db")).unwrap();
        let state: SharedState = std::sync::Arc::new(crate::state::AppState::new(cfg, vec![conn]));
        let p = state.cfg.project_dir("abc");
        for (f, t) in [
            (
                "paper/main.tex",
                "\\documentclass{article}\n% SECRET\n\\begin{document}\n100\\% \\verb|%d| \\cite{k}\n\\input{intro}% SECRET\n\\input{shared}\n\\bibliographystyle{plain}\\bibliography{refs}\n\\end{document}\nSECRET\n",
            ),
            ("paper/intro.tex", "Intro.\n"),
            ("paper/unused.tex", "SECRET\n"),
            ("shared.tex", "Shared.\n"),
            (
                "paper/refs.bib",
                "@article{k, title={T}, author={A, B}, journal={J}, year={2000}}\n",
            ),
        ] {
            let f = p.join(f);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, t).unwrap();
        }
        let budget = Budget {
            deadline: Instant::now() + Duration::from_secs(60),
            cancel: tokio_util::sync::CancellationToken::new(),
        };
        let req = ExportReq {
            strip_comments: true,
            all_files: false,
        };
        let r = build(&state, "abc", "paper/main.tex", &req, &budget)
            .await
            .unwrap();
        assert_eq!(r.check.status, "ok", "{:?}", r.check.issues);
        assert_eq!(r.bbl.as_deref(), Some("main.bbl"));
        assert_eq!(r.left_out, ["refs.bib", "unused.tex"]);
        assert!(r.stripped_bytes.unwrap() > 0);
        let zip = std::fs::read(state.cfg.project_build_dir("abc").join(ZIP)).unwrap();
        let mut a = zip::ZipArchive::new(std::io::Cursor::new(zip)).unwrap();
        let mut names = Vec::new();
        for i in 0..a.len() {
            let mut f = a.by_index(i).unwrap();
            let mut text = String::new();
            std::io::Read::read_to_string(&mut f, &mut text).unwrap();
            assert!(!text.contains("SECRET"), "{text}");
            names.push(f.name().unwrap().to_string());
        }
        assert_eq!(names, ["intro.tex", "main.bbl", "main.tex", "shared.tex"]);
        std::fs::remove_dir_all(d).unwrap();
    }
}
