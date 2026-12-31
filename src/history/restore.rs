//! Bringing back a file, or undoing one change, without losing concurrent edits.
//!
//! The live state is committed first, so nothing is overwritten that is not in the history. An
//! open document is then changed through its CRDT in one step ([`crate::collab::Room::replace_open`]),
//! so an edit that arrives meanwhile either survives or makes the attempt start over.

use super::{
    as_text, blob_at,
    diff::{Hunk, hunks},
    read_blob, resolve_stored, run, text_at, version_missing,
};
use crate::{
    auth::User,
    collab::Replaced,
    error::{AppError, AppResult},
    git::{commit_all, commit_pending},
    state::{Role, SharedState},
    util::clean_rel_path,
};
use axum::{
    Json,
    extract::{Path, State},
};
use serde::Deserialize;
use serde_json::{Value, json};

const UPDATE: &str = "Update from web editor";

/// Refuses a path that is, or goes through, a symbolic link: it could leave the project.
async fn check_target(root: &std::path::Path, rel: &str) -> AppResult<()> {
    let mut full = root.to_path_buf();
    for part in rel.split('/') {
        full.push(part);
        if tokio::fs::symlink_metadata(&full)
            .await
            .is_ok_and(|m| m.file_type().is_symlink())
        {
            return Err(AppError::bad("this path is a symbolic link"));
        }
    }
    Ok(())
}

/// Replaces a text file, open or not. With `expected`, returns `false` and changes nothing if
/// an open document no longer has that text. The caller holds the project lock.
async fn write_text(
    state: &SharedState,
    id: &str,
    path: &str,
    expected: Option<&str>,
    text: &str,
) -> AppResult<bool> {
    let root = state.cfg.project_dir(id);
    check_target(&root, path).await?;
    if let Some(room) = state.hub.get(id) {
        match room.replace_open(path, expected, text) {
            Replaced::Done => {
                room.flush_locked().await?;
                return Ok(true);
            }
            Replaced::Changed => return Ok(false),
            Replaced::NotOpen => {}
        }
    }
    let full = root.join(path);
    if let Some(parent) = full.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    tokio::fs::write(full, text).await?;
    Ok(true)
}

#[derive(Deserialize)]
pub struct RestoreReq {
    rev: String,
    path: String,
}

/// Restores one file to its content at a version.
pub async fn file(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Json(req): Json<RestoreReq>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Editor).await?;
    let path = clean_rel_path(&req.path)?;
    let dir = state.cfg.project_dir(&id);
    let rev = resolve_stored(&dir, &req.rev)
        .await?
        .ok_or_else(version_missing)?;
    let (blob, _) = blob_at(&dir, &rev.tree, &path).await?.ok_or_else(|| {
        AppError(
            axum::http::StatusCode::NOT_FOUND,
            format!("“{path}” does not exist in that version"),
        )
    })?;
    let bytes = read_blob(&dir, &blob).await?;
    let lock = state.project_lock(&id);
    let _g = lock.lock().await;
    commit_pending(&state, &id, UPDATE, None).await?;
    if crate::util::is_text(&bytes) {
        let text = String::from_utf8_lossy(&bytes);
        write_text(&state, &id, &path, None, &text).await?;
    } else {
        check_target(&dir, &path).await?;
        let full = dir.join(&path);
        if let Some(parent) = full.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        tokio::fs::write(full, &bytes).await?;
        if let Some(room) = state.hub.get(&id) {
            room.forget(&path);
        }
    }
    let version = rev.sha.as_deref().unwrap_or(&rev.tree);
    let msg = format!("Restore {path} from {}", &version[..8]);
    let room = state.hub.get(&id);
    let changed = commit_all(&dir, room.as_ref(), &msg, Some(&user)).await?;
    crate::files::notify_tree(&state, &id);
    state.touch_project(&id).await;
    Ok(Json(json!({ "changed": changed })))
}

/// Where the lines `new` (start, count) of a version are after `edits` were made to it, or
/// `None` if one of the edits touched them.
fn locate((start, count): (usize, usize), edits: &[Hunk]) -> Option<usize> {
    let end = start + count;
    let mut at = start;
    for e in edits {
        let (s, c) = e.old;
        let same_spot = c == 0 && count == 0 && s == start;
        if same_spot || (s < end && s + c > start) {
            return None;
        }
        if s + c <= start {
            at = (at + e.new.1).checked_sub(c)?;
        }
    }
    Some(at)
}

/// Replaces `count` lines from line `at` with `with`, keeping lines separated.
fn splice(text: &str, at: usize, count: usize, with: &[&str]) -> Option<String> {
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    let tail = lines.get(at + count..)?;
    let mut out = String::with_capacity(text.len() + with.iter().map(|l| l.len()).sum::<usize>());
    for part in lines[..at].iter().chain(with).chain(tail) {
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str(part);
    }
    Some(out)
}

#[derive(Deserialize)]
pub struct RevertReq {
    from: String,
    to: String,
    path: String,
    old: Option<String>,
    hunk: Hunk,
}

fn stale() -> AppError {
    AppError::conflict(
        "this change can no longer be reverted on its own: the same lines were edited since",
    )
}

/// Undoes one changed region of the comparison `from`..`to` in the live file. Later edits
/// elsewhere in the file are kept; if they touch the region, nothing happens.
pub async fn revert(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Json(req): Json<RevertReq>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Editor).await?;
    let path = clean_rel_path(&req.path)?;
    let old_path = req.old.as_deref().map(clean_rel_path).transpose()?;
    let dir = state.cfg.project_dir(&id);
    let from = resolve_stored(&dir, &req.from)
        .await?
        .ok_or_else(version_missing)?;
    let to = resolve_stored(&dir, &req.to)
        .await?
        .ok_or_else(version_missing)?;
    let old_path = old_path.as_deref().unwrap_or(&path);
    let not_text = || AppError::bad("only changes to text files can be reverted one by one");
    let (a, _) = blob_at(&dir, &from.tree, old_path)
        .await?
        .ok_or_else(not_text)?;
    let (b, _) = blob_at(&dir, &to.tree, &path).await?.ok_or_else(not_text)?;
    let old = text_at(&dir, &from.tree, old_path)
        .await?
        .ok_or_else(not_text)?;
    if !hunks(&dir, &a, &b).await?.contains(&req.hunk) {
        return Err(AppError::bad("no such change between these versions"));
    }
    let with: Vec<&str> = old
        .split_inclusive('\n')
        .skip(req.hunk.old.0)
        .take(req.hunk.old.1)
        .collect();

    let lock = state.project_lock(&id);
    let _g = lock.lock().await;
    for _ in 0..5 {
        commit_pending(&state, &id, UPDATE, None).await?;
        if let Some(room) = state.hub.get(&id) {
            room.flush_locked().await?;
        }
        check_target(&dir, &path).await?;
        let live = tokio::fs::read(dir.join(&path))
            .await
            .ok()
            .and_then(as_text)
            .ok_or_else(|| {
                AppError::conflict(format!(
                    "“{path}” no longer exists; restore the file instead"
                ))
            })?;
        let blob = run(
            &dir,
            &["hash-object", "-w", "--no-filters", "--stdin"],
            Some(live.clone().into_bytes()),
            4096,
        )
        .await?
        .text();
        let edits = hunks(&dir, &b, blob.trim()).await?;
        let at = locate(req.hunk.new, &edits).ok_or_else(stale)?;
        let text = splice(&live, at, req.hunk.new.1, &with).ok_or_else(stale)?;
        if !write_text(&state, &id, &path, Some(&live), &text).await? {
            continue;
        }
        let room = state.hub.get(&id);
        let msg = format!("Revert a change in {path}");
        commit_all(&dir, room.as_ref(), &msg, Some(&user)).await?;
        state.touch_project(&id).await;
        return Ok(Json(json!({ "ok": true })));
    }
    Err(AppError::conflict(
        "someone is editing this file right now, try again in a moment",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(os: usize, oc: usize, ns: usize, nc: usize) -> Hunk {
        Hunk {
            old: (os, oc),
            new: (ns, nc),
        }
    }

    #[test]
    fn locates_lines_after_later_edits() {
        assert_eq!(locate((5, 2), &[]), Some(5));
        assert_eq!(locate((5, 2), &[h(0, 1, 0, 3), h(9, 1, 11, 0)]), Some(7));
        assert_eq!(locate((5, 2), &[h(1, 3, 1, 0)]), Some(2));
        assert_eq!(locate((5, 2), &[h(5, 0, 5, 1)]), Some(6), "insertion above");
        assert_eq!(locate((5, 2), &[h(7, 0, 7, 1)]), Some(5), "insertion below");
        assert_eq!(locate((5, 2), &[h(6, 0, 6, 1)]), None, "insertion inside");
        assert_eq!(locate((5, 2), &[h(6, 1, 6, 1)]), None);
        assert_eq!(locate((5, 0), &[h(5, 0, 5, 1)]), None, "both insert here");
        assert_eq!(locate((5, 0), &[h(4, 2, 4, 1)]), None, "surroundings gone");
        assert_eq!(locate((5, 0), &[h(5, 1, 5, 1)]), Some(5));
    }

    #[test]
    fn splices_lines() {
        assert_eq!(
            splice("a\nb\nc\n", 1, 1, &["x\n", "y\n"]).unwrap(),
            "a\nx\ny\nc\n"
        );
        assert_eq!(splice("a\nb", 2, 0, &["c\n"]).unwrap(), "a\nb\nc\n");
        assert_eq!(splice("a\nc\n", 1, 0, &["b"]).unwrap(), "a\nb\nc\n");
        assert_eq!(splice("a\n", 0, 1, &[]).unwrap(), "");
        assert!(splice("a\n", 0, 3, &[]).is_none());
    }
}
