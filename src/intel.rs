//! Server side of the editor's project index (`frontend/src/intel/`): the sources of a project in
//! one conditional request, and edits that span several files.
//!
//! The index itself (labels, citations, commands, …) is built in the browser, which has to scan the
//! open document on every pause in typing anyway. The server only sends file texts, and only those
//! that changed since the client's last request, so keeping the index fresh costs one directory
//! walk however large the project is.

use crate::{
    auth::User,
    collab::{edits::FileEdits, flush_project},
    error::{AppError, AppResult},
    files::{check_project_size, notify_tree, project_size, walk},
    state::{Role, SharedState},
    util::{clean_rel_path, is_text, refuse_symlinks},
};
use axum::{
    Json,
    extract::{Path, State},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{collections::HashMap, path::Path as FsPath, time::UNIX_EPOCH};

/// Files with these extensions can define or use labels, citations and commands.
const SOURCE_EXTS: [&str; 9] = [
    "tex", "ltx", "sty", "cls", "bib", "bbl", "typ", "tikz", "pgf",
];
/// Files beyond these limits are left out of the index (and reported as such).
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 16 * 1024 * 1024;
/// Files and edits one request may change.
const MAX_FILES: usize = 2000;
const MAX_EDITS: usize = 50_000;

#[derive(Deserialize)]
pub struct SourcesReq {
    /// Tag of each file the client already has, by path.
    #[serde(default)]
    have: HashMap<String, String>,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Source {
    path: String,
    tag: String,
    /// Absent when the client's copy is current.
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
}

#[derive(Serialize)]
pub struct Sources {
    files: Vec<Source>,
    /// Source files left out because of the size limits.
    skipped: Vec<String>,
}

fn collect(root: &FsPath, have: &HashMap<String, String>) -> Sources {
    let mut files = Vec::new();
    let mut skipped = Vec::new();
    let mut total = 0;
    for (path, full, meta) in walk(root) {
        let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
        if !meta.is_file() || !SOURCE_EXTS.contains(&ext.as_str()) {
            continue;
        }
        total += meta.len();
        if meta.len() > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES {
            total -= meta.len();
            skipped.push(path);
            continue;
        }
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos());
        let tag = format!("{mtime:x}-{:x}", meta.len());
        let text = if have.get(&path) == Some(&tag) {
            None
        } else {
            match std::fs::read(&full) {
                Ok(b) if is_text(&b) => Some(String::from_utf8(b).unwrap_or_default()),
                _ => {
                    skipped.push(path);
                    continue;
                }
            }
        };
        files.push(Source { path, tag, text });
    }
    Sources { files, skipped }
}

/// `POST /api/projects/{id}/sources`: every source file, with its text unless the client has it.
pub async fn sources(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Json(req): Json<SourcesReq>,
) -> AppResult<Json<Sources>> {
    state.require(&id, user.id, Role::Viewer).await?;
    flush_project(&state, &id).await?;
    let root = state.cfg.project_dir(&id);
    let out = tokio::task::spawn_blocking(move || collect(&root, &req.have))
        .await
        .map_err(anyhow::Error::from)?;
    Ok(Json(out))
}

#[derive(Deserialize)]
pub struct EditsReq {
    files: Vec<FileEdits>,
}

/// `POST /api/projects/{id}/edits`: changes several files, all or none. 409 when a file no longer
/// has the text an edit expects; the client then refreshes its copy and computes the edits again.
pub async fn edits(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Json(mut req): Json<EditsReq>,
) -> AppResult<Json<serde_json::Value>> {
    state.require(&id, user.id, Role::Editor).await?;
    let count: usize = req.files.iter().map(|f| f.edits.len()).sum();
    if req.files.len() > MAX_FILES || count > MAX_EDITS {
        return Err(AppError::bad("too many changes at once"));
    }
    for f in &mut req.files {
        f.path = clean_rel_path(&f.path)?;
    }
    let root = state.cfg.project_dir(&id);
    if state.cfg.max_project_bytes > 0 {
        let (mut added, mut removed) = (0u64, 0u64);
        for e in req.files.iter().flat_map(|f| &f.edits) {
            added += e.insert.len() as u64;
            removed += e.old.len() as u64;
        }
        if added > removed {
            check_project_size(&state, project_size(&root).await + added - removed)?;
        }
    }
    let changed = {
        let lock = state.project_lock(&id);
        let _g = lock.lock().await;
        for f in &req.files {
            refuse_symlinks(&root, &f.path).await?;
            let room = state.hub.room(&id, root.clone());
            if room.with_doc(&f.path, |_, _, _| ()).is_some() {
                continue;
            }
            // keep: whoever loads a document loads its comments, or they would lose their place.
            let anchors = crate::comments::stored(&state, &room, &f.path).await;
            if let Some((room, _)) = state.hub.checkout(&id, &root, &f.path).await {
                crate::comments::on_join(&room, &f.path, anchors);
            }
        }
        let room = state.hub.room(&id, root);
        let changed = room.apply_edits(req.files, &user).await?;
        room.flush_locked().await?;
        changed
    };
    if changed > 0 {
        notify_tree(&state, &id);
        state.touch_project(&id).await;
    }
    Ok(Json(json!({ "files": changed, "edits": count })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sends_only_changed_sources() {
        let dir = std::env::temp_dir().join(format!("ll-intel-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(dir.join("ch")).unwrap();
        std::fs::write(dir.join("main.tex"), "\\input{ch/a}").unwrap();
        std::fs::write(dir.join("ch/a.tex"), "A").unwrap();
        std::fs::write(dir.join("notes.txt"), "no").unwrap();
        std::fs::write(dir.join("bad.bib"), [0xff, 0xfe, 0]).unwrap();
        let first = collect(&dir, &HashMap::new());
        let paths: Vec<_> = first.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["ch/a.tex", "main.tex"]);
        assert_eq!(first.skipped, ["bad.bib"]);
        assert_eq!(first.files[0].text.as_deref(), Some("A"));

        let have = first.files.into_iter().map(|f| (f.path, f.tag)).collect();
        std::fs::write(dir.join("ch/a.tex"), "AB").unwrap();
        let second = collect(&dir, &have);
        assert_eq!(second.files[0].text.as_deref(), Some("AB"));
        assert_eq!(second.files[1].text, None);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
