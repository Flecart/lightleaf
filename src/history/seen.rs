//! "What changed since I last looked": the state of the project each user saw last.
//!
//! The live state is kept as a tree object. A ref per user protects it from `git gc`; refs under
//! `refs/lightleaf/` are hidden from git clients (see `git_cmd`).

use super::{Rev, diff, head, log, resolve_stored, snapshot};
use crate::{
    auth::User,
    error::AppResult,
    git::git,
    state::{Role, SharedState},
};
use axum::{
    Json,
    extract::{Path, State},
};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};

pub async fn mark(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let now: Rev = snapshot(&state, &id).await?;
    let dir = state.cfg.project_dir(&id);
    git(
        &dir,
        &[
            "update-ref",
            &format!("refs/lightleaf/seen/{}", user.id),
            &now.tree,
        ],
    )
    .await?;
    let head = head(&dir).await;
    state
        .db(move |c| {
            c.execute(
                "INSERT INTO history_seen (project_id, user_id, tree, head, seen_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (project_id, user_id)
                 DO UPDATE SET tree = excluded.tree, head = excluded.head, seen_at = excluded.seen_at",
                params![id, user.id, now.tree, head, crate::util::now()],
            )
        })
        .await?;
    Ok(Json(json!({ "ok": true })))
}

/// The changes others made since the user's last visit. `changes` is null on a first visit and
/// when there is nothing new.
pub async fn since(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let pid = id.clone();
    let row: Option<(String, Option<String>, i64)> = state
        .db(move |c| {
            c.prepare_cached(
                "SELECT tree, head, seen_at FROM history_seen WHERE project_id = ?1 AND user_id = ?2",
            )?
            .query_row(params![pid, user.id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()
        })
        .await?;
    let none = Ok(Json(json!({ "changes": null })));
    let Some((tree, base, time)) = row else {
        return none;
    };
    let dir = state.cfg.project_dir(&id);
    let now = snapshot(&state, &id).await?;
    if now.tree == tree || resolve_stored(&dir, &tree).await?.is_none() {
        return none;
    }
    let (files, _) = diff::changes(&dir, &tree, &now.tree).await?;
    let mut people: Vec<(String, String)> = state
        .hub
        .get(&id)
        .map(|r| r.pending_editors())
        .unwrap_or_default();
    if let Some(base) = base {
        for v in log::since(&dir, &base).await? {
            people.push((v.author, v.email));
            people.extend(v.co_authors.into_iter().map(|p| (p.name, p.email)));
        }
    }
    let known = !people.is_empty();
    let mut names: Vec<String> = Vec::new();
    for (name, email) in people {
        if !email.eq_ignore_ascii_case(&user.email) && !names.contains(&name) {
            names.push(name);
        }
    }
    if files.is_empty() || (known && names.is_empty()) {
        return none;
    }
    names.truncate(10);
    Ok(Json(json!({ "changes": {
        "tree": tree,
        "time": time,
        "files": files.len(),
        "added": files.iter().filter_map(|f| f.added).sum::<u32>(),
        "removed": files.iter().filter_map(|f| f.removed).sum::<u32>(),
        "authors": names,
    } })))
}
