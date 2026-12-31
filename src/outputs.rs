//! Files a compile generated (`.log`, `.aux`, `.bbl`, `.synctex.gz`, …): listing and download.
//!
//! The build directory also holds copies of the sources and Lightleaf's own dot files, one of
//! which is a secret (the embed token). Downloads therefore go through the listing: only a path
//! that [`list_outputs`] returns is served, as an attachment with an inert content type.

use crate::{
    auth::User,
    compile::manifest_files,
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
use std::path::Path as FsPath;

/// Extensions only a compile produces. A committed file of this kind (such as a `.bbl`) is
/// listed too, because the build has its own version of it.
const GENERATED: [&str; 24] = [
    "aux",
    "bbl",
    "bcf",
    "blg",
    "fdb_latexmk",
    "fls",
    "glg",
    "glo",
    "gls",
    "idx",
    "ilg",
    "ind",
    "ist",
    "loa",
    "lof",
    "log",
    "lot",
    "nav",
    "out",
    "run.xml",
    "snm",
    "synctex.gz",
    "toc",
    "vrb",
];

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Output {
    path: String,
    size: u64,
    /// Unix seconds.
    modified: u64,
}

fn is_generated_ext(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    GENERATED
        .iter()
        .any(|e| name.strip_suffix(e).is_some_and(|s| s.ends_with('.')))
}

/// The regular files in `build` that a compile wrote. Symlinks and anything below or named with
/// a leading dot are left out.
pub fn list_outputs(build: &FsPath) -> Vec<Output> {
    let sources = manifest_files(build);
    walk(build)
        .into_iter()
        .filter(|(rel, _, meta)| {
            meta.is_file()
                && !rel.split('/').any(|part| part.starts_with('.'))
                && (!sources.contains(rel) || is_generated_ext(rel))
        })
        .map(|(path, _, meta)| Output {
            path,
            size: meta.len(),
            modified: meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_secs()),
        })
        .collect()
}

pub async fn list(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
) -> AppResult<Json<Vec<Output>>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let build = state.cfg.project_build_dir(&id);
    let files = tokio::task::spawn_blocking(move || list_outputs(&build))
        .await
        .map_err(anyhow::Error::from)?;
    Ok(Json(files))
}

/// Reads `rel` if it is one of the listed outputs.
fn read_output(build: &FsPath, rel: &str) -> AppResult<Vec<u8>> {
    let rel = clean_rel_path(rel)?;
    if !list_outputs(build).iter().any(|o| o.path == rel) {
        return Err(AppError::not_found());
    }
    let root = std::fs::canonicalize(build)?;
    let full = std::fs::canonicalize(root.join(&rel)).map_err(|_| AppError::not_found())?;
    if !full.starts_with(&root) {
        return Err(AppError::not_found());
    }
    Ok(std::fs::read(full)?)
}

/// Response headers for handing out bytes nobody has vetted: a download that no browser renders.
pub fn attachment(name: &str, mime: &'static str) -> [(header::HeaderName, String); 4] {
    let base = name.rsplit('/').next().unwrap_or(name);
    let ascii: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "-_.".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let utf8 = crate::markdown::encode_component(base);
    [
        (header::CONTENT_TYPE, mime.to_string()),
        (
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{utf8}"),
        ),
        (
            header::CONTENT_SECURITY_POLICY,
            "sandbox; default-src 'none'".into(),
        ),
        (header::CACHE_CONTROL, "private, no-cache".into()),
    ]
}

#[derive(Deserialize)]
pub struct FileQuery {
    path: String,
}

pub async fn download(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Query(q): Query<FileQuery>,
) -> AppResult<Response> {
    state.require(&id, user.id, Role::Viewer).await?;
    let build = state.cfg.project_build_dir(&id);
    let rel = q.path.clone();
    let bytes = tokio::task::spawn_blocking(move || read_output(&build, &rel))
        .await
        .map_err(anyhow::Error::from)??;
    let mime = if bytes.contains(&0) || std::str::from_utf8(&bytes).is_err() {
        "application/octet-stream"
    } else {
        "text/plain; charset=utf-8"
    };
    Ok((attachment(&q.path, mime), bytes).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serves_generated_files_and_nothing_else() {
        let root = std::env::temp_dir().join(format!("ll-outputs-{}", std::process::id()));
        let build = root.join("build");
        std::fs::create_dir_all(build.join("ch")).unwrap();
        std::fs::write(root.join("secret"), "s").unwrap();
        for f in [
            "main.tex",
            "main.log",
            "main.bbl",
            "fig.pdf",
            "main.pdf",
            "main.synctex.gz",
            "ch/a.aux",
            ".embed-token",
        ] {
            std::fs::write(build.join(f), f).unwrap();
        }
        std::fs::write(
            build.join(crate::compile::MANIFEST),
            "main.tex\t1:1\nmain.bbl\t1:1\nfig.pdf\t1:1",
        )
        .unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("secret"), build.join("link.log")).unwrap();
        let names: Vec<_> = list_outputs(&build).into_iter().map(|o| o.path).collect();
        assert_eq!(
            names,
            [
                "ch/a.aux",
                "main.bbl",
                "main.log",
                "main.pdf",
                "main.synctex.gz"
            ]
        );
        assert_eq!(read_output(&build, "ch/a.aux").unwrap(), b"ch/a.aux");
        for bad in [
            "../secret",
            "ch/../../secret",
            "/etc/passwd",
            "link.log",
            ".embed-token",
            "main.tex",
            ".lightleaf-sources",
            "ch",
            "",
        ] {
            assert!(read_output(&build, bad).is_err(), "{bad}");
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}
