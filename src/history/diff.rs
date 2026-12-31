//! Comparing two versions: the changed files, and the changed lines of one file.

use super::{MAX_TEXT, Rev, as_text, blob_at, read_blob, resolve, run};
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
use std::{collections::HashMap, path::Path as FsPath};

/// Changed files listed for one comparison.
const MAX_FILES: usize = 1000;

#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Changed {
    /// `A`dded, `M`odified, `D`eleted or `R`enamed.
    pub status: char,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    /// Changed lines; `None` for binary files.
    pub added: Option<u32>,
    pub removed: Option<u32>,
}

/// Parses `git diff-tree -r -M -z --raw --numstat`: all raw records, then all numstat records.
fn parse_changes(out: &str) -> Vec<Changed> {
    let mut f = out.split('\0').peekable();
    let mut files: Vec<Changed> = Vec::new();
    while let Some(meta) = f.next_if(|s| s.starts_with(':')) {
        let status = meta
            .rsplit(' ')
            .next()
            .and_then(|s| s.chars().next())
            .unwrap_or('M');
        let Some(first) = f.next() else { break };
        let (old_path, path) = if matches!(status, 'R' | 'C') {
            (Some(first.to_string()), f.next().unwrap_or(first))
        } else {
            (None, first)
        };
        files.push(Changed {
            status: if status == 'T' { 'M' } else { status },
            path: path.to_string(),
            old_path,
            added: None,
            removed: None,
        });
    }
    let mut counts: HashMap<&str, (Option<u32>, Option<u32>)> = HashMap::new();
    while let Some(rec) = f.next() {
        let mut p = rec.splitn(3, '\t');
        let (Some(a), Some(d), Some(path)) = (p.next(), p.next(), p.next()) else {
            continue;
        };
        let path = if path.is_empty() {
            f.next();
            f.next().unwrap_or("")
        } else {
            path
        };
        counts.insert(path, (a.parse().ok(), d.parse().ok()));
    }
    for c in &mut files {
        if let Some((a, d)) = counts.get(c.path.as_str()) {
            (c.added, c.removed) = (*a, *d);
        }
    }
    files
}

/// The files that differ between two trees, and whether the list was cut.
pub async fn changes(dir: &FsPath, from: &str, to: &str) -> AppResult<(Vec<Changed>, bool)> {
    let out = run(
        dir,
        &[
            "diff-tree",
            "-r",
            "-M",
            "-l500",
            "-z",
            "--raw",
            "--numstat",
            "--no-ext-diff",
            "--no-textconv",
            from,
            to,
        ],
        None,
        8 << 20,
    )
    .await?;
    let mut files = parse_changes(&out.text());
    let cut = out.truncated || files.len() > MAX_FILES;
    files.truncate(MAX_FILES);
    Ok((files, cut))
}

#[derive(Deserialize)]
pub struct CompareQuery {
    from: String,
    to: String,
}

pub async fn compare(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Query(q): Query<CompareQuery>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let (from, to): (Rev, Rev) = (
        resolve(&state, &id, &q.from).await?,
        resolve(&state, &id, &q.to).await?,
    );
    let dir = state.cfg.project_dir(&id);
    let (files, cut) = changes(&dir, &from.tree, &to.tree).await?;
    let message = match &to.sha {
        Some(sha) => run(&dir, &["show", "-s", "--format=%B", sha], None, 64 << 10)
            .await?
            .text()
            .trim()
            .to_string(),
        None => String::new(),
    };
    Ok(Json(
        json!({ "from": from, "to": to, "files": files, "cut": cut, "message": message }),
    ))
}

/// A changed region: `old.1` lines from 0-based line `old.0` became `new.1` lines from `new.0`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hunk {
    pub old: (usize, usize),
    pub new: (usize, usize),
}

/// `-12,3` → `(11, 3)`; an empty side names the line before it, so `-12,0` → `(12, 0)`.
fn parse_side(s: &str) -> Option<(usize, usize)> {
    let s = s.get(1..)?;
    let (start, count) = match s.split_once(',') {
        Some((a, b)) => (a.parse::<usize>().ok()?, b.parse().ok()?),
        None => (s.parse::<usize>().ok()?, 1),
    };
    Some((
        if count == 0 {
            start
        } else {
            start.checked_sub(1)?
        },
        count,
    ))
}

fn parse_hunks(diff: &str) -> Vec<Hunk> {
    diff.lines()
        .filter_map(|l| {
            let mut f = l.strip_prefix("@@ ")?.split(' ');
            Some(Hunk {
                old: parse_side(f.next()?)?,
                new: parse_side(f.next()?)?,
            })
        })
        .collect()
}

/// The changed regions between two blobs.
pub async fn hunks(dir: &FsPath, old: &str, new: &str) -> AppResult<Vec<Hunk>> {
    if old == new {
        return Ok(Vec::new());
    }
    let out = run(
        dir,
        &[
            "diff",
            "--histogram",
            "--unified=0",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--text",
            old,
            new,
        ],
        None,
        8 << 20,
    )
    .await?;
    if !out.ok || out.truncated {
        return Err(AppError::bad("this file is too large to compare"));
    }
    Ok(parse_hunks(&out.text()))
}

#[derive(Deserialize)]
pub struct DiffQuery {
    from: String,
    to: String,
    path: String,
    /// The file's name in `from`, when it was renamed.
    old: Option<String>,
}

/// Both texts of a file and the regions that differ; the browser lays them out.
pub async fn file_diff(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Query(q): Query<DiffQuery>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let path = clean_rel_path(&q.path)?;
    let old_path = q
        .old
        .as_deref()
        .map(clean_rel_path)
        .transpose()?
        .unwrap_or_else(|| path.clone());
    let from = resolve(&state, &id, &q.from).await?;
    let to = resolve(&state, &id, &q.to).await?;
    let dir = state.cfg.project_dir(&id);
    let a = blob_at(&dir, &from.tree, &old_path).await?;
    let b = blob_at(&dir, &to.tree, &path).await?;
    if a.is_none() && b.is_none() {
        return Err(AppError::not_found());
    }
    let sizes = json!({ "oldSize": a.as_ref().map(|x| x.1), "newSize": b.as_ref().map(|x| x.1) });
    let with = |kind: &str| {
        let mut v = sizes.clone();
        v["kind"] = kind.into();
        Ok(Json(v))
    };
    if [&a, &b]
        .iter()
        .any(|x| x.as_ref().is_some_and(|x| x.1 > MAX_TEXT))
    {
        return with("large");
    }
    let mut texts = [None, None];
    for (slot, side) in texts.iter_mut().zip([&a, &b]) {
        if let Some((blob, _)) = side {
            match as_text(read_blob(&dir, blob).await?) {
                Some(t) => *slot = Some(t),
                None => return with("binary"),
            }
        }
    }
    let hunks = match (&a, &b) {
        (Some((x, _)), Some((y, _))) => hunks(&dir, x, y).await?,
        _ => Vec::new(),
    };
    let [old, new] = texts;
    let mut v = sizes;
    v["kind"] = "text".into();
    v["old"] = json!(old);
    v["new"] = json!(new);
    v["hunks"] = json!(hunks);
    Ok(Json(v))
}

#[cfg(test)]
mod tests {
    use super::super::testing::Repo;
    use super::*;

    #[test]
    fn hunk_headers() {
        let d = "diff --git a/x b/x\n@@ -3 +3,2 @@ ctx\n-a\n+b\n+c\n@@ -9,0 +11 @@\n+z\n@@ -1,2 +0,0 @@\n-@@ -1 +1 @@\n";
        assert_eq!(
            parse_hunks(d),
            [
                Hunk {
                    old: (2, 1),
                    new: (2, 2)
                },
                Hunk {
                    old: (9, 0),
                    new: (10, 1)
                },
                Hunk {
                    old: (0, 2),
                    new: (0, 0)
                },
            ]
        );
    }

    #[tokio::test]
    async fn lists_renames_binaries_and_odd_names() {
        let r = Repo::new().await;
        let body: String = (0..30).map(|i| format!("line {i}\n")).collect();
        r.write("a.tex", &body);
        r.write("gone.tex", "bye\n");
        r.write("bin.png", "\0one");
        let a = r.commit("a").await;
        std::fs::rename(r.0.join("a.tex"), r.0.join("b é\t.tex")).unwrap();
        std::fs::remove_file(r.0.join("gone.tex")).unwrap();
        r.write("bin.png", "\0two");
        r.write("-new.tex", "x\ny\n");
        let b = r.commit("b").await;
        let (files, cut) = changes(&r.0, &a, &b).await.unwrap();
        assert!(!cut);
        let get = |p: &str| files.iter().find(|f| f.path == p).unwrap();
        assert_eq!(files.len(), 4);
        assert_eq!(
            (get("-new.tex").status, get("-new.tex").added),
            ('A', Some(2))
        );
        assert_eq!(get("gone.tex").status, 'D');
        assert_eq!(get("bin.png").added, None);
        let moved = get("b é\t.tex");
        assert_eq!(
            (moved.status, moved.old_path.as_deref()),
            ('R', Some("a.tex"))
        );
        assert_eq!(moved.added, Some(0));
    }
}
