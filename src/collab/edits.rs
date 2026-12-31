//! Edits to several files at once (project-wide rename, bibliography changes), applied to the
//! CRDT documents rather than to the files on disk.
//!
//! Every edit names the text it expects to replace. All files are checked before any is changed,
//! under the room lock that also orders the updates of connected editors, so an edit computed from
//! a stale copy is refused as a whole and nobody's typing is ever overwritten.

use super::{DocEntry, MAX_DOC_BYTES, MSG_UPDATE, Room, frame};
use crate::{
    auth::User,
    error::{AppError, AppResult},
    util::is_text,
};
use serde::Deserialize;
use std::collections::HashSet;
use yrs::{ReadTxn, Text, Transact};

/// Replaces `old` at `[from, to)` with `insert`. Offsets are UTF-16 units of the current text, as
/// in the browser.
#[derive(Deserialize, Debug, Clone)]
pub struct Edit {
    pub from: usize,
    pub to: usize,
    pub old: String,
    pub insert: String,
}

#[derive(Deserialize, Debug, Clone)]
pub struct FileEdits {
    pub path: String,
    pub edits: Vec<Edit>,
}

fn stale(path: &str) -> AppError {
    AppError::conflict(format!("{path} changed in the meantime"))
}

/// Sorts `edits` last to first and checks them against `text`. Returns the size after the edits.
fn check(path: &str, text: &str, edits: &mut [Edit]) -> AppResult<usize> {
    edits.sort_by_key(|e| std::cmp::Reverse((e.from, e.to)));
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut next = usize::MAX;
    let mut size = text.len();
    for e in edits.iter() {
        if e.from > e.to || e.to > next {
            return Err(AppError::bad("overlapping edits"));
        }
        next = e.from;
        let current = units.get(e.from..e.to).ok_or_else(|| stale(path))?;
        let splits = units
            .get(e.from)
            .is_some_and(|c| (0xDC00..0xE000).contains(c));
        if splits || !current.iter().copied().eq(e.old.encode_utf16()) {
            return Err(stale(path));
        }
        size = size - e.old.len() + e.insert.len();
    }
    Ok(size)
}

impl Room {
    /// Applies all `files` or none of them and sends the changes to connected editors.
    /// Returns the number of files changed. The caller must hold the project lock (so git cannot
    /// replace the files meanwhile) and flush afterwards.
    pub async fn apply_edits(&self, mut files: Vec<FileEdits>, user: &User) -> AppResult<usize> {
        let mut seen = HashSet::new();
        if !files.iter().all(|f| seen.insert(f.path.clone())) {
            return Err(AppError::bad("a file is listed twice"));
        }
        for f in &files {
            if self.inner.lock().unwrap().docs.contains_key(&f.path) {
                continue;
            }
            let full = self.root.join(&f.path);
            let regular = tokio::fs::symlink_metadata(&full)
                .await
                .is_ok_and(|m| m.is_file());
            let bytes = if regular {
                tokio::fs::read(&full).await.ok()
            } else {
                None
            };
            let Some(text) = bytes
                .filter(|b| is_text(b))
                .and_then(|b| String::from_utf8(b).ok())
            else {
                return Err(AppError::bad(format!("{} is not a text file", f.path)));
            };
            self.inner
                .lock()
                .unwrap()
                .docs
                .entry(f.path.clone())
                .or_insert_with(|| DocEntry::new(&text));
        }

        let mut inner = self.inner.lock().unwrap();
        for f in &mut files {
            let entry = inner.docs.get(&f.path).ok_or_else(|| stale(&f.path))?;
            if check(&f.path, &entry.content(), &mut f.edits)? > MAX_DOC_BYTES {
                return Err(AppError::bad(format!("{} would be too large", f.path)));
            }
        }
        let mut changed = 0;
        for f in &files {
            if f.edits.is_empty() {
                continue;
            }
            let Some(entry) = inner.docs.get_mut(&f.path) else {
                continue;
            };
            let before = entry.doc.transact().state_vector();
            {
                let mut txn = entry.doc.transact_mut();
                for e in &f.edits {
                    let (at, len) = (e.from as u32, (e.to - e.from) as u32);
                    if len > 0 {
                        entry.text.remove_range(&mut txn, at, len);
                    }
                    if !e.insert.is_empty() {
                        entry.text.insert(&mut txn, at, &e.insert);
                    }
                }
            }
            entry.dirty = true;
            changed += 1;
            let update = entry.doc.transact().encode_diff_v1(&before);
            let msg = frame(MSG_UPDATE, &f.path, &update);
            for id in entry.subscribers.clone() {
                if let Some(c) = inner.clients.get(&id) {
                    c.tx.send(msg.clone());
                }
            }
        }
        if changed > 0 {
            inner
                .editors
                .insert(user.id, (user.name.clone(), user.email.clone()));
        }
        Ok(changed)
    }

    /// The current text of a loaded document.
    #[cfg(test)]
    fn text_of(&self, path: &str) -> Option<String> {
        Some(self.inner.lock().unwrap().docs.get(path)?.content())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::collab::Hub;

    fn edit(from: usize, old: &str, insert: &str) -> Edit {
        Edit {
            from,
            to: from + old.encode_utf16().count(),
            old: old.into(),
            insert: insert.into(),
        }
    }

    fn file(path: &str, edits: Vec<Edit>) -> FileEdits {
        FileEdits {
            path: path.into(),
            edits,
        }
    }

    #[tokio::test]
    async fn applies_all_files_or_none() {
        let dir = std::env::temp_dir().join(format!("ll-edits-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.tex"), "é😀 \\label{x} \\ref{x}").unwrap();
        std::fs::write(dir.join("b.tex"), "\\ref{x}").unwrap();
        std::fs::write(dir.join("c.bin"), [0u8, 1, 2]).unwrap();
        let room = Hub::default().room("p", dir.clone());
        let user = User {
            id: 1,
            email: "a@b.c".into(),
            name: "A".into(),
            is_admin: false,
        };

        let stale = room
            .apply_edits(
                vec![
                    file("a.tex", vec![edit(11, "x", "long")]),
                    file("b.tex", vec![edit(5, "y", "long")]),
                ],
                &user,
            )
            .await;
        assert_eq!(stale.unwrap_err().0, axum::http::StatusCode::CONFLICT);
        assert_eq!(room.text_of("a.tex").unwrap(), "é😀 \\label{x} \\ref{x}");

        let n = room
            .apply_edits(
                vec![
                    file("a.tex", vec![edit(11, "x", "long"), edit(19, "x", "long")]),
                    file("b.tex", vec![edit(5, "x", "long")]),
                ],
                &user,
            )
            .await
            .unwrap();
        assert_eq!(n, 2);
        room.flush_locked().await.unwrap();
        let read = |p: &str| std::fs::read_to_string(dir.join(p)).unwrap();
        assert_eq!(read("a.tex"), "é😀 \\label{long} \\ref{long}");
        assert_eq!(read("b.tex"), "\\ref{long}");
        assert_eq!(room.take_editors().len(), 1);

        for bad in [
            vec![file("b.tex", vec![edit(0, "\\ref", ""), edit(2, "ef", "")])],
            vec![file("b.tex", vec![]), file("b.tex", vec![])],
            vec![file("c.bin", vec![])],
            vec![file("missing.tex", vec![])],
        ] {
            let e = room.apply_edits(bad, &user).await.unwrap_err();
            assert_eq!(e.0, axum::http::StatusCode::BAD_REQUEST);
        }
        let split = room
            .apply_edits(vec![file("a.tex", vec![edit(2, "", "z")])], &user)
            .await;
        assert_eq!(split.unwrap_err().0, axum::http::StatusCode::CONFLICT);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
