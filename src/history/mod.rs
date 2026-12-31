//! Version history on top of the project's git repository: a filterable timeline with labels,
//! comparing any two versions (or a version with the live state), per-line blame, restoring
//! files or single changes, a marked-up PDF and "what changed since I last looked".
//!
//! A *revision* in a request is `current` (the live state, unsaved edits included), a commit or
//! tree hash, or `parent:<hash>`. The live state is written as a git tree object (see
//! [`snapshot`]), so every comparison is between two trees and a page can keep using the hash
//! it was given while the project moves on.
//!
//! Hashes are checked to be hexadecimal and paths go through [`clean_rel_path`]; git receives
//! paths after `--` with `--literal-pathspecs`, or as part of a `<hash>:<path>` argument, so
//! nothing from a request can be read as an option or a pattern.

mod blame;
mod diff;
mod log;
mod markup;
mod pdf;
mod restore;
mod seen;

use crate::{
    auth::User,
    error::{AppError, AppResult},
    git::{git, git_cmd, valid_sha},
    state::{Role, SharedState},
    util::clean_rel_path,
};
use axum::{
    Router,
    extract::{Path, Query, State},
    http::header,
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use serde::{Deserialize, Serialize};
use std::{path::Path as FsPath, process::Stdio, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/// No single git query of this module may run longer.
const GIT_TIMEOUT: Duration = Duration::from_secs(30);
/// Larger text files are offered for download instead of being compared line by line.
const MAX_TEXT: usize = 1024 * 1024;

pub fn routes() -> Router<SharedState> {
    Router::new()
        .route("/projects/{id}/versions", get(log::list))
        .route("/projects/{id}/versions/compare", get(diff::compare))
        .route("/projects/{id}/versions/diff", get(diff::file_diff))
        .route("/projects/{id}/versions/tree", get(tree))
        .route("/projects/{id}/versions/file", get(file))
        .route("/projects/{id}/versions/zip", get(zip))
        .route("/projects/{id}/versions/blame", get(blame::blame))
        .route("/projects/{id}/versions/labels", post(log::add_label))
        .route(
            "/projects/{id}/versions/labels/{label}",
            delete(log::remove_label),
        )
        .route("/projects/{id}/versions/restore", post(restore::file))
        .route("/projects/{id}/versions/revert", post(restore::revert))
        .route("/projects/{id}/versions/pdf", post(pdf::create))
        .route("/projects/{id}/versions/pdf/{key}", get(pdf::output))
        .route("/projects/{id}/versions/since", get(seen::since))
        .route("/projects/{id}/versions/seen", post(seen::mark))
}

/// Output of a git command, cut at a limit.
struct Out {
    ok: bool,
    bytes: Vec<u8>,
    truncated: bool,
}

impl Out {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.bytes).into_owned()
    }
}

/// Runs git with optional input, reading at most `max` bytes of output and waiting at most
/// [`GIT_TIMEOUT`].
async fn run(dir: &FsPath, args: &[&str], input: Option<Vec<u8>>, max: usize) -> AppResult<Out> {
    let mut child = git_cmd(dir)
        .arg("--literal-pathspecs")
        .args(args)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    if let (Some(data), Some(mut stdin)) = (input, child.stdin.take()) {
        tokio::spawn(async move {
            let _ = stdin.write_all(&data).await;
        });
    }
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow::anyhow!("no output from git"))?;
    let read = async {
        let mut bytes = Vec::new();
        stdout.take(max as u64 + 1).read_to_end(&mut bytes).await?;
        let truncated = bytes.len() > max;
        if truncated {
            bytes.truncate(max);
            child.kill().await?;
        }
        let ok = child.wait().await?.success() || truncated;
        Ok::<_, std::io::Error>(Out {
            ok,
            bytes,
            truncated,
        })
    };
    match tokio::time::timeout(GIT_TIMEOUT, read).await {
        Ok(out) => Ok(out?),
        Err(_) => Err(AppError(
            axum::http::StatusCode::GATEWAY_TIMEOUT,
            "reading the history took too long".into(),
        )),
    }
}

/// A resolved revision.
#[derive(Clone, Serialize)]
struct Rev {
    tree: String,
    /// The commit, unless this is the live state or a bare tree.
    sha: Option<String>,
    /// The live state of the project, unsaved edits included.
    current: bool,
}

/// Writes the live state (after flushing open documents) as a tree object, without touching the
/// index or creating a commit. The caller holds the project lock.
async fn snapshot_locked(state: &SharedState, id: &str) -> AppResult<Rev> {
    if let Some(room) = state.hub.get(id) {
        room.flush_locked().await?;
    }
    let dir = state.cfg.project_dir(id);
    let git_dir = dir.join(".git");
    let index = git_dir.join("lightleaf-index");
    let _ = tokio::fs::remove_file(git_dir.join("lightleaf-index.lock")).await;
    if tokio::fs::copy(git_dir.join("index"), &index)
        .await
        .is_err()
    {
        let _ = tokio::fs::remove_file(&index).await;
    }
    let step = async |args: &[&str]| -> anyhow::Result<String> {
        let out = git_cmd(&dir)
            .args(args)
            .env("GIT_INDEX_FILE", &index)
            .stdin(Stdio::null())
            .output()
            .await?;
        if !out.status.success() {
            anyhow::bail!("git: {}", String::from_utf8_lossy(&out.stderr).trim());
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    step(&["add", "-A"]).await?;
    let tree = step(&["write-tree"]).await?;
    let _ = tokio::fs::remove_file(&index).await;
    Ok(Rev {
        tree,
        sha: None,
        current: true,
    })
}

async fn snapshot(state: &SharedState, id: &str) -> AppResult<Rev> {
    let lock = state.project_lock(id);
    let _g = lock.lock().await;
    snapshot_locked(state, id).await
}

async fn rev_parse(dir: &FsPath, spec: &str) -> AppResult<Option<String>> {
    let out = run(
        dir,
        &["rev-parse", "--verify", "--quiet", "--end-of-options", spec],
        None,
        4096,
    )
    .await?;
    let s = out.text().trim().to_string();
    Ok((out.ok && valid_sha(&s).is_ok()).then_some(s))
}

/// Resolves a revision that is not the live state. `Ok(None)`: no such object.
async fn resolve_stored(dir: &FsPath, rev: &str) -> AppResult<Option<Rev>> {
    let (sha, parent) = match rev.strip_prefix("parent:") {
        Some(s) => (s, true),
        None => (rev, false),
    };
    valid_sha(sha)?;
    let commit = rev_parse(dir, &format!("{sha}^{{commit}}")).await?;
    if parent {
        let Some(commit) = commit else {
            return Ok(None);
        };
        let Some(parent) = rev_parse(dir, &format!("{commit}^1^{{commit}}")).await? else {
            return Ok(Some(Rev {
                tree: EMPTY_TREE.into(),
                sha: None,
                current: false,
            }));
        };
        let tree = rev_parse(dir, &format!("{parent}^{{tree}}")).await?;
        return Ok(tree.map(|tree| Rev {
            tree,
            sha: Some(parent),
            current: false,
        }));
    }
    let tree = rev_parse(dir, &format!("{sha}^{{tree}}")).await?;
    Ok(tree.map(|tree| Rev {
        tree,
        sha: commit,
        current: false,
    }))
}

async fn resolve(state: &SharedState, id: &str, rev: &str) -> AppResult<Rev> {
    if rev == "current" {
        return snapshot(state, id).await;
    }
    resolve_stored(&state.cfg.project_dir(id), rev)
        .await?
        .ok_or_else(version_missing)
}

fn version_missing() -> AppError {
    AppError(
        axum::http::StatusCode::NOT_FOUND,
        "this version no longer exists".into(),
    )
}

/// The blob at `path` in `tree`, with its size. Folders and submodules are not blobs.
async fn blob_at(dir: &FsPath, tree: &str, path: &str) -> AppResult<Option<(String, usize)>> {
    let Some(blob) = rev_parse(dir, &format!("{tree}:{path}")).await? else {
        return Ok(None);
    };
    let info = run(
        dir,
        &["cat-file", "--batch-check"],
        Some(format!("{blob}\n").into_bytes()),
        4096,
    )
    .await?
    .text();
    let mut f = info.split_whitespace().skip(1);
    if f.next() != Some("blob") {
        return Ok(None);
    }
    Ok(f.next().and_then(|s| s.parse().ok()).map(|n| (blob, n)))
}

async fn read_blob(dir: &FsPath, blob: &str) -> AppResult<Vec<u8>> {
    let out = run(dir, &["cat-file", "blob", blob], None, usize::MAX >> 1).await?;
    if out.ok {
        Ok(out.bytes)
    } else {
        Err(AppError::not_found())
    }
}

/// The text of a file in a tree: `None` when it is missing, binary or larger than [`MAX_TEXT`].
async fn text_at(dir: &FsPath, tree: &str, path: &str) -> AppResult<Option<String>> {
    match blob_at(dir, tree, path).await? {
        Some((blob, size)) if size <= MAX_TEXT => Ok(as_text(read_blob(dir, &blob).await?)),
        _ => Ok(None),
    }
}

fn as_text(bytes: Vec<u8>) -> Option<String> {
    if bytes.contains(&0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

/// Writes the files of `tree` below `dest`. Symbolic links become plain files holding their
/// target, so nothing outside `dest` can be reached through them.
async fn materialise(dir: &FsPath, tree: &str, dest: &FsPath) -> AppResult<()> {
    tokio::fs::create_dir_all(dest).await?;
    let dest = std::path::absolute(dest)?;
    let index = dest.with_extension("index");
    let prefix = format!("--prefix={}/", dest.display());
    let mut res = Ok(());
    for args in [
        &["read-tree", tree][..],
        &["checkout-index", "-a", "-f", "-q", &prefix],
    ] {
        let out = git_cmd(dir)
            .args(["-c", "core.symlinks=false"])
            .args(args)
            .env("GIT_INDEX_FILE", &index)
            .stdin(Stdio::null())
            .output()
            .await?;
        if !out.status.success() {
            res = Err(anyhow::anyhow!("git: {}", String::from_utf8_lossy(&out.stderr)).into());
            break;
        }
    }
    let _ = tokio::fs::remove_file(&index).await;
    res
}

#[derive(Deserialize)]
struct RevQuery {
    rev: String,
}

#[derive(Serialize)]
struct TreeEntry {
    path: String,
    size: u64,
}

/// Files of the project at a version.
async fn tree(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Query(q): Query<RevQuery>,
) -> AppResult<axum::Json<serde_json::Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let rev = resolve(&state, &id, &q.rev).await?;
    let out = run(
        &state.cfg.project_dir(&id),
        &["ls-tree", "-r", "-l", "-z", &rev.tree],
        None,
        4 << 20,
    )
    .await?;
    let text = out.text();
    let files: Vec<TreeEntry> = text
        .split('\0')
        .filter_map(|l| {
            let (meta, path) = l.split_once('\t')?;
            let size = meta.split_whitespace().nth(3)?.parse().ok()?;
            Some(TreeEntry {
                path: path.to_string(),
                size,
            })
        })
        .collect();
    Ok(axum::Json(
        serde_json::json!({ "rev": rev, "files": files, "truncated": out.truncated }),
    ))
}

#[derive(Deserialize)]
struct FileQuery {
    rev: String,
    path: String,
}

/// The raw content of a file at a version.
async fn file(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Query(q): Query<FileQuery>,
) -> AppResult<Response> {
    state.require(&id, user.id, Role::Viewer).await?;
    let path = clean_rel_path(&q.path)?;
    let rev = resolve(&state, &id, &q.rev).await?;
    let dir = state.cfg.project_dir(&id);
    let (blob, _) = blob_at(&dir, &rev.tree, &path)
        .await?
        .ok_or_else(AppError::not_found)?;
    let (mime, csp) = crate::files::served_type(&path);
    let cache = if rev.current {
        "no-cache"
    } else {
        "private, max-age=3600"
    };
    let mut res = (
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, cache.into()),
        ],
        read_blob(&dir, &blob).await?,
    )
        .into_response();
    if let Some(csp) = csp {
        res.headers_mut().insert(
            header::CONTENT_SECURITY_POLICY,
            header::HeaderValue::from_static(csp),
        );
    }
    Ok(res)
}

/// The whole project at a version, as a zip laid out like the normal download.
async fn zip(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Query(q): Query<RevQuery>,
) -> AppResult<Response> {
    state.require(&id, user.id, Role::Viewer).await?;
    let rev = resolve(&state, &id, &q.rev).await?;
    let pid = id.clone();
    let name: String = state
        .db(move |c| {
            c.query_row("SELECT name FROM projects WHERE id = ?1", [pid], |r| {
                r.get(0)
            })
        })
        .await?;
    let work = work_dir(&state, &id, "zip");
    let made = materialise(&state.cfg.project_dir(&id), &rev.tree, &work).await;
    let root = work.clone();
    let zipped = match made {
        Ok(()) => tokio::task::spawn_blocking(move || {
            crate::overleaf::export_zip(&root, |rel, data| {
                rel == ".gitignore" && data == crate::projects::GITIGNORE.as_bytes()
            })
        })
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r)
        .map_err(AppError::from),
        Err(e) => Err(e),
    };
    let _ = tokio::fs::remove_dir_all(&work).await;
    let safe: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    let version = rev.sha.as_deref().unwrap_or(&rev.tree);
    Ok((
        [
            (header::CONTENT_TYPE, "application/zip".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{safe}-{}.zip\"", &version[..8]),
            ),
        ],
        zipped?,
    )
        .into_response())
}

/// Files of this module below the project's build directory, never inside the project.
fn diff_dir(state: &SharedState, id: &str) -> std::path::PathBuf {
    state.cfg.project_build_dir(id).join(".diff")
}

/// A fresh scratch directory path; the caller removes it.
fn work_dir(state: &SharedState, id: &str, kind: &str) -> std::path::PathBuf {
    diff_dir(state, id).join(format!("{kind}-{}", crate::util::random_token(8)))
}

/// The newest commit, `None` in a repository without commits.
async fn head(dir: &FsPath) -> Option<String> {
    git(dir, &["rev-parse", "--verify", "--quiet", "HEAD"])
        .await
        .ok()
        .map(|s| s.trim().to_string())
}

#[cfg(test)]
pub(crate) mod testing {
    use super::*;
    use std::path::PathBuf;

    /// A temporary repository, removed on drop.
    pub struct Repo(pub PathBuf);

    impl Repo {
        pub async fn new() -> Repo {
            let dir =
                std::env::temp_dir().join(format!("ll-history-{}", crate::util::random_token(8)));
            crate::git::init_repo(&dir).await.unwrap();
            Repo(dir)
        }

        pub fn write(&self, path: &str, content: &str) {
            let full = self.0.join(path);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, content).unwrap();
        }

        pub async fn commit(&self, msg: &str) -> String {
            crate::git::commit_all(&self.0, None, msg, None)
                .await
                .unwrap();
            head(&self.0).await.unwrap()
        }
    }

    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn resolves_revisions() {
        let r = Repo::new().await;
        r.write("a.tex", "one\n");
        let first = r.commit("first").await;
        r.write("a.tex", "two\n");
        let second = r.commit("second").await;
        let d = &r.0;
        let a = resolve_stored(d, &first).await.unwrap().unwrap();
        let p = resolve_stored(d, &format!("parent:{second}"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(p.sha.as_deref(), Some(first.as_str()));
        assert_eq!(a.tree, p.tree);
        let root = resolve_stored(d, &format!("parent:{first}"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(root.tree, EMPTY_TREE);
        let tree = resolve_stored(d, &a.tree).await.unwrap().unwrap();
        assert!(tree.sha.is_none());
        assert!(resolve_stored(d, "deadbeef").await.unwrap().is_none());
        for bad in ["--output=x", "HEAD", "main", "parent:--all", "", "ab"] {
            assert!(resolve_stored(d, bad).await.is_err(), "{bad}");
        }
        let (blob, size) = blob_at(d, &a.tree, "a.tex").await.unwrap().unwrap();
        assert_eq!(size, 4);
        assert_eq!(read_blob(d, &blob).await.unwrap(), b"one\n");
        assert!(blob_at(d, &a.tree, "b.tex").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn materialises_a_version() {
        let r = Repo::new().await;
        r.write("sec/a.tex", "one\n");
        let sha = r.commit("first").await;
        r.write("sec/a.tex", "two\n");
        let out = r.0.join("out");
        materialise(&r.0, &sha, &out).await.unwrap();
        assert_eq!(
            std::fs::read_to_string(out.join("sec/a.tex")).unwrap(),
            "one\n"
        );
        assert_eq!(
            std::fs::read_to_string(r.0.join("sec/a.tex")).unwrap(),
            "two\n"
        );
    }
}
