//! Who last changed each line of a file.

use super::{MAX_TEXT, as_text, blob_at, read_blob, resolve_stored, run, version_missing};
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
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Debug, Default, Serialize)]
struct Commit {
    author: String,
    email: String,
    time: i64,
    message: String,
}

#[derive(Debug, Serialize, PartialEq)]
struct Segment {
    /// 1-based first line.
    line: usize,
    count: usize,
    /// `None`: not part of a saved version yet.
    sha: Option<String>,
}

fn parse_incremental(out: &str) -> (Vec<Segment>, BTreeMap<String, Commit>) {
    let mut segments = Vec::new();
    let mut commits: BTreeMap<String, Commit> = BTreeMap::new();
    let mut lines = out.lines();
    while let Some(head) = lines.next() {
        let f: Vec<&str> = head.split(' ').collect();
        let [sha, _, line, count] = f[..] else {
            continue;
        };
        let (Ok(line), Ok(count)) = (line.parse(), count.parse()) else {
            continue;
        };
        let saved = sha.bytes().any(|b| b != b'0');
        let mut commit = Commit::default();
        for l in lines.by_ref() {
            let (key, value) = l.split_once(' ').unwrap_or((l, ""));
            match key {
                "author" => commit.author = value.to_string(),
                "author-mail" => {
                    commit.email = value.trim_matches(['<', '>']).to_string();
                }
                "author-time" => commit.time = value.parse().unwrap_or(0),
                "summary" => commit.message = value.to_string(),
                "filename" => break,
                _ => {}
            }
        }
        if saved && !commit.author.is_empty() {
            commits.entry(sha.to_string()).or_insert(commit);
        }
        segments.push(Segment {
            line,
            count,
            sha: saved.then(|| sha.to_string()),
        });
    }
    segments.sort_by_key(|s| s.line);
    (segments, commits)
}

#[derive(Deserialize)]
pub struct BlameQuery {
    path: String,
    rev: Option<String>,
}

/// Blame of a file at a version, or of the live text when `rev` is absent.
pub async fn blame(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Query(q): Query<BlameQuery>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let path = clean_rel_path(&q.path)?;
    let dir = state.cfg.project_dir(&id);
    let mut args = vec!["blame", "--incremental", "-w"];
    let mut input = None;
    let sha;
    let text = match q.rev.as_deref().filter(|r| *r != "current") {
        Some(rev) => {
            let rev = resolve_stored(&dir, rev)
                .await?
                .ok_or_else(version_missing)?;
            let (blob, size) = blob_at(&dir, &rev.tree, &path)
                .await?
                .ok_or_else(AppError::not_found)?;
            sha = rev.sha.ok_or_else(version_missing)?;
            args.push(&sha);
            if size > MAX_TEXT {
                None
            } else {
                as_text(read_blob(&dir, &blob).await?)
            }
        }
        None => {
            crate::collab::flush_project(&state, &id).await?;
            let full = dir.join(&path);
            let meta = tokio::fs::symlink_metadata(&full)
                .await
                .map_err(|_| AppError::not_found())?;
            if !meta.is_file() {
                return Err(AppError::not_found());
            }
            let text = if meta.len() > MAX_TEXT as u64 {
                None
            } else {
                as_text(tokio::fs::read(&full).await?)
            };
            args.extend(["--contents", "-"]);
            input = text.clone().map(String::into_bytes);
            text
        }
    };
    let Some(text) = text else {
        return Err(AppError::bad(
            "line authors are only available for text files up to 1 MB",
        ));
    };
    args.push("--");
    args.push(&path);
    let out = run(&dir, &args, input, 32 << 20).await?;
    let (segments, commits) = if out.ok {
        parse_incremental(&out.text())
    } else {
        // keep: git blame fails for a file that no commit contains yet: all of it is unsaved.
        let count = text.lines().count();
        (
            vec![Segment {
                line: 1,
                count,
                sha: None,
            }],
            BTreeMap::new(),
        )
    };
    Ok(Json(json!({ "segments": segments, "commits": commits })))
}

#[cfg(test)]
mod tests {
    use super::super::testing::Repo;
    use super::*;

    #[tokio::test]
    async fn blames_saved_and_unsaved_lines() {
        let r = Repo::new().await;
        r.write("a.tex", "one\ntwo\nthree\n");
        let first = r.commit("first").await;
        r.write("a.tex", "one\nTWO\nthree\n");
        let second = r.commit("second").await;
        let out = run(
            &r.0,
            &[
                "blame",
                "--incremental",
                "-w",
                "--contents",
                "-",
                "--",
                "a.tex",
            ],
            Some(b"one\nTWO\nthree\nfour\n".to_vec()),
            1 << 20,
        )
        .await
        .unwrap();
        let (segments, commits) = parse_incremental(&out.text());
        let got: Vec<_> = segments
            .iter()
            .map(|s| (s.line, s.count, s.sha.as_deref()))
            .collect();
        assert_eq!(
            got,
            [
                (1, 1, Some(first.as_str())),
                (2, 1, Some(second.as_str())),
                (3, 1, Some(first.as_str())),
                (4, 1, None),
            ]
        );
        assert_eq!(commits[&second].message, "second");
        assert_eq!(commits.len(), 2);
    }
}
