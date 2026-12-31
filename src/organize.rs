//! Per-user project organisation: coloured tags, pins, archive and trash.
//!
//! Everything here is one user's private view of their project list. Archiving, trashing or
//! tagging a project never touches the project or what other members see, and nothing is ever
//! purged automatically: deleting for good stays an explicit `DELETE /projects/{id}`.

use crate::{
    auth::User,
    collab::flush_project,
    error::{AppError, AppResult},
    state::{Role, SharedState},
    util::now,
};
use axum::{
    Json,
    body::Body,
    extract::{Path, Query, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashMap, path::PathBuf};
use tokio::sync::Semaphore;

const MAX_TAGS: i64 = 100;
const MAX_BULK: usize = 200;
/// Source bytes one bulk download may contain, so a request cannot fill the disk with its archive.
const MAX_BULK_BYTES: u64 = 1024 * 1024 * 1024;
/// Bulk archives being built at the same time, server-wide.
static BULK_SLOTS: Semaphore = Semaphore::const_new(2);

fn collect<T>(
    c: &Connection,
    sql: &str,
    user: i64,
    row: impl FnMut(&rusqlite::Row) -> rusqlite::Result<T>,
) -> rusqlite::Result<Vec<T>> {
    c.prepare_cached(sql)?.query_map([user], row)?.collect()
}

/// Adds `pinned`, `archived`, `trashed`, `tags` and `collaborators` to the rows of the project list.
pub fn decorate(c: &Connection, user: i64, rows: &mut [Value]) -> rusqlite::Result<()> {
    let flags: HashMap<String, (bool, bool, bool)> = collect(
        c,
        "SELECT project_id, pinned, archived, trashed_at IS NOT NULL FROM project_flags WHERE user_id = ?1",
        user,
        |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?, r.get(3)?))),
    )?
    .into_iter()
    .collect();
    let mut tags: HashMap<String, Vec<i64>> = HashMap::new();
    for (pid, tag) in collect(
        c,
        "SELECT pt.project_id, t.id FROM project_tags pt JOIN tags t ON t.id = pt.tag_id
         WHERE t.user_id = ?1 ORDER BY t.name COLLATE NOCASE",
        user,
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
    )? {
        tags.entry(pid).or_default().push(tag);
    }
    let people: HashMap<String, i64> = collect(
        c,
        "SELECT project_id, COUNT(*) FROM members WHERE project_id IN
           (SELECT id FROM projects WHERE owner_id = ?1
            UNION SELECT project_id FROM members WHERE user_id = ?1)
         GROUP BY project_id",
        user,
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?
    .into_iter()
    .collect();
    for row in rows {
        let id = row["id"].as_str().unwrap_or_default().to_string();
        let (pinned, archived, trashed) = flags.get(&id).copied().unwrap_or_default();
        row["pinned"] = json!(pinned);
        row["archived"] = json!(archived);
        row["trashed"] = json!(trashed);
        row["tags"] = json!(tags.remove(&id).unwrap_or_default());
        row["collaborators"] = json!(people.get(&id).copied().unwrap_or(0));
    }
    Ok(())
}

/// Forgets a user's tags and flags on a project they no longer belong to, so that rejoining later
/// does not bring it back in the trash.
pub fn forget(c: &Connection, project: &str, user: i64) -> rusqlite::Result<()> {
    c.execute(
        "DELETE FROM project_flags WHERE project_id = ?1 AND user_id = ?2",
        params![project, user],
    )?;
    c.execute(
        "DELETE FROM project_tags WHERE project_id = ?1
         AND tag_id IN (SELECT id FROM tags WHERE user_id = ?2)",
        params![project, user],
    )?;
    Ok(())
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct OrganizeReq {
    ids: Vec<String>,
    pinned: Option<bool>,
    archived: Option<bool>,
    trashed: Option<bool>,
    add_tags: Vec<i64>,
    remove_tags: Vec<i64>,
}

/// Applies one change to several projects at once, all or nothing. Returns `false`, changing
/// nothing, when the user has no access to one of them.
fn apply(c: &Connection, user: i64, req: &OrganizeReq) -> rusqlite::Result<bool> {
    let tx = Transaction::new_unchecked(c, TransactionBehavior::Immediate)?;
    for id in &req.ids {
        let member: bool = tx
            .prepare_cached(
                "SELECT EXISTS (SELECT 1 FROM projects WHERE id = ?1 AND owner_id = ?2)
                     OR EXISTS (SELECT 1 FROM members WHERE project_id = ?1 AND user_id = ?2)",
            )?
            .query_row(params![id, user], |r| r.get(0))?;
        if !member {
            return Ok(false);
        }
        tx.prepare_cached(
            "INSERT OR IGNORE INTO project_flags (user_id, project_id) VALUES (?1, ?2)",
        )?
        .execute(params![user, id])?;
        if let Some(on) = req.pinned {
            tx.execute(
                "UPDATE project_flags SET pinned = ?3 WHERE user_id = ?1 AND project_id = ?2",
                params![user, id, on],
            )?;
        }
        if let Some(on) = req.archived {
            tx.execute(
                "UPDATE project_flags SET archived = ?3,
                   trashed_at = CASE WHEN ?3 THEN NULL ELSE trashed_at END
                 WHERE user_id = ?1 AND project_id = ?2",
                params![user, id, on],
            )?;
        }
        if let Some(on) = req.trashed {
            tx.execute(
                "UPDATE project_flags SET trashed_at = ?3,
                   archived = CASE WHEN ?3 IS NULL THEN archived ELSE 0 END
                 WHERE user_id = ?1 AND project_id = ?2",
                params![user, id, on.then(now)],
            )?;
        }
        for tag in &req.add_tags {
            tx.execute(
                "INSERT OR IGNORE INTO project_tags (tag_id, project_id)
                 SELECT id, ?2 FROM tags WHERE id = ?1 AND user_id = ?3",
                params![tag, id, user],
            )?;
        }
        for tag in &req.remove_tags {
            tx.execute(
                "DELETE FROM project_tags WHERE project_id = ?2
                 AND tag_id IN (SELECT id FROM tags WHERE id = ?1 AND user_id = ?3)",
                params![tag, id, user],
            )?;
        }
    }
    tx.commit()?;
    Ok(true)
}

pub async fn organize(
    State(state): State<SharedState>,
    user: User,
    Json(req): Json<OrganizeReq>,
) -> AppResult<Json<Value>> {
    if req.ids.is_empty() || req.ids.len() > MAX_BULK {
        return Err(AppError::bad(format!("choose 1-{MAX_BULK} projects")));
    }
    if req.archived == Some(true) && req.trashed == Some(true) {
        return Err(AppError::bad(
            "a project cannot be archived and in the trash",
        ));
    }
    if state.db(move |c| apply(c, user.id, &req)).await? {
        Ok(Json(json!({ "ok": true })))
    } else {
        Err(AppError::not_found())
    }
}

fn clean_tag(name: &str) -> AppResult<String> {
    let n = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if n.is_empty() || n.chars().count() > 40 {
        return Err(AppError::bad("tag names must be 1-40 characters"));
    }
    Ok(n)
}

/// Colours end up in inline styles, so only `#rrggbb` is accepted.
fn clean_color(color: &str) -> AppResult<String> {
    let hex = color.strip_prefix('#').unwrap_or_default();
    if hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(color.to_ascii_lowercase())
    } else {
        Err(AppError::bad("tag colours must look like #1f8a98"))
    }
}

pub async fn list_tags(State(state): State<SharedState>, user: User) -> AppResult<Json<Value>> {
    let rows = state
        .db(move |c| {
            collect(
                c,
                "SELECT id, name, color FROM tags WHERE user_id = ?1 ORDER BY name COLLATE NOCASE",
                user.id,
                |r| {
                    Ok(
                        json!({ "id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?,
                               "color": r.get::<_, String>(2)? }),
                    )
                },
            )
        })
        .await?;
    Ok(Json(json!(rows)))
}

#[derive(Deserialize)]
pub struct TagReq {
    name: String,
    color: String,
}

fn duplicate_tag() -> AppError {
    AppError::conflict("you already have a tag with that name")
}

pub async fn create_tag(
    State(state): State<SharedState>,
    user: User,
    Json(req): Json<TagReq>,
) -> AppResult<Json<Value>> {
    let (name, color) = (clean_tag(&req.name)?, clean_color(&req.color)?);
    let (n, col) = (name.clone(), color.clone());
    let id: Option<i64> = state
        .db(move |c| {
            c.query_row(
                "INSERT INTO tags (user_id, name, color)
                 SELECT ?1, ?2, ?3 WHERE (SELECT COUNT(*) FROM tags WHERE user_id = ?1) < ?4
                 ON CONFLICT (user_id, name) DO NOTHING RETURNING id",
                params![user.id, n, col, MAX_TAGS],
                |r| r.get(0),
            )
            .optional()
        })
        .await?;
    let id = id.ok_or_else(|| {
        AppError::conflict(format!(
            "you already have a tag with that name (or {MAX_TAGS} tags)"
        ))
    })?;
    Ok(Json(json!({ "id": id, "name": name, "color": color })))
}

pub async fn update_tag(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<i64>,
    Json(req): Json<TagReq>,
) -> AppResult<Json<Value>> {
    let (name, color) = (clean_tag(&req.name)?, clean_color(&req.color)?);
    let (changed, exists) = state
        .db(move |c| {
            let n = c.execute(
                "UPDATE OR IGNORE tags SET name = ?3, color = ?4 WHERE id = ?1 AND user_id = ?2",
                params![id, user.id, name, color],
            )?;
            let exists: bool = c.query_row(
                "SELECT EXISTS (SELECT 1 FROM tags WHERE id = ?1 AND user_id = ?2)",
                params![id, user.id],
                |r| r.get(0),
            )?;
            Ok((n > 0, exists))
        })
        .await?;
    match (changed, exists) {
        (true, _) => Ok(Json(json!({ "ok": true }))),
        (false, true) => Err(duplicate_tag()),
        (false, false) => Err(AppError::not_found()),
    }
}

/// Deletes a tag; the projects that had it stay.
pub async fn delete_tag(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<i64>,
) -> AppResult<Json<Value>> {
    let n = state
        .db(move |c| {
            c.execute(
                "DELETE FROM tags WHERE id = ?1 AND user_id = ?2",
                params![id, user.id],
            )
        })
        .await?;
    if n == 0 {
        return Err(AppError::not_found());
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct BulkQuery {
    /// Comma-separated project ids.
    ids: String,
}

/// A folder name for `project` that is valid on every OS and not in `used` yet (which ignores
/// case, like Windows and macOS do).
fn folder_name(project: &str, used: &mut Vec<String>) -> String {
    let clean: String = project
        .chars()
        .map(|c| {
            if c.is_control() || "/\\:*?\"<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let base = match clean.trim_matches(|c: char| c == '.' || c.is_whitespace()) {
        "" => "project",
        b => b,
    };
    let mut name = base.to_string();
    let mut n = 2;
    while used.contains(&name.to_lowercase()) {
        name = format!("{base} ({n})");
        n += 1;
    }
    used.push(name.to_lowercase());
    name
}

/// Removes the temporary archive if building or opening it fails.
struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Downloads several projects as one zip with a folder per project. The archive is built in a
/// temporary file and streamed, so its size does not cost memory.
pub async fn download(
    State(state): State<SharedState>,
    user: User,
    Query(q): Query<BulkQuery>,
) -> AppResult<Response> {
    let ids: Vec<String> = q
        .ids
        .split(',')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if ids.is_empty() || ids.len() > MAX_BULK {
        return Err(AppError::bad(format!("choose 1-{MAX_BULK} projects")));
    }
    let _slot = BULK_SLOTS.acquire().await.map_err(anyhow::Error::from)?;
    let mut used = Vec::new();
    let mut dirs = Vec::new();
    let mut total = 0;
    for id in ids {
        state.require(&id, user.id, Role::Viewer).await?;
        flush_project(&state, &id).await?;
        let dir = state.cfg.project_dir(&id);
        total += crate::files::project_size(&dir).await;
        if total > MAX_BULK_BYTES {
            return Err(AppError(
                StatusCode::PAYLOAD_TOO_LARGE,
                "these projects are too large for one archive; download fewer at a time".into(),
            ));
        }
        let name: String = state
            .db(move |c| {
                c.query_row("SELECT name FROM projects WHERE id = ?1", [id], |r| {
                    r.get(0)
                })
            })
            .await?;
        dirs.push((folder_name(&name, &mut used), dir));
    }
    let path = state
        .cfg
        .data_dir
        .join(format!("tmp-{}.zip", uuid::Uuid::new_v4().simple()));
    let file = tokio::task::spawn_blocking(move || -> anyhow::Result<std::fs::File> {
        let tmp = TempFile(path);
        crate::overleaf::export_folders(&dirs, std::fs::File::create(&tmp.0)?, |rel, data| {
            rel == ".gitignore" && data == crate::projects::GITIGNORE.as_bytes()
        })?;
        Ok(std::fs::File::open(&tmp.0)?)
    })
    .await
    .map_err(anyhow::Error::from)??;
    let len = file.metadata()?.len();
    let body = Body::from_stream(tokio_util::io::ReaderStream::new(
        tokio::fs::File::from_std(file),
    ));
    Ok((
        [
            (header::CONTENT_TYPE, "application/zip".to_string()),
            (header::CONTENT_LENGTH, len.to_string()),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"projects.zip\"".to_string(),
            ),
        ],
        body,
    )
        .into_response())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Users 1-3 and project `p`, owned by 1 with editor 2.
    pub(crate) fn test_db() -> Connection {
        let c = crate::db::open(std::path::Path::new(":memory:")).unwrap();
        c.execute_batch(
            "INSERT INTO users (id, email, name, password_hash, created_at) VALUES
               (1, 'a@x', 'A', '', 0), (2, 'b@x', 'B', '', 0), (3, 'c@x', 'C', '', 0);
             INSERT INTO projects (id, name, owner_id, created_at, updated_at) VALUES
               ('p', 'P', 1, 0, 0), ('q', 'Q', 1, 0, 0);
             INSERT INTO members VALUES ('p', 2, 'editor');
             INSERT INTO tags (id, user_id, name, color) VALUES
               (10, 1, 'Mine', '#112233'), (20, 2, 'Theirs', '#445566');",
        )
        .unwrap();
        c
    }

    fn row(c: &Connection, user: i64) -> Value {
        let mut rows = [json!({ "id": "p" })];
        decorate(c, user, &mut rows).unwrap();
        let [r] = rows;
        r
    }

    fn change(ids: &[&str]) -> OrganizeReq {
        OrganizeReq {
            ids: ids.iter().map(ToString::to_string).collect(),
            ..OrganizeReq::default()
        }
    }

    #[test]
    fn trash_and_archive_are_exclusive_and_per_user() {
        let c = test_db();
        let mut r = change(&["p"]);
        r.archived = Some(true);
        r.pinned = Some(true);
        assert!(apply(&c, 1, &r).unwrap());
        assert_eq!(row(&c, 1)["archived"], true);
        let mut r = change(&["p"]);
        r.trashed = Some(true);
        assert!(apply(&c, 1, &r).unwrap());
        let mine = row(&c, 1);
        assert_eq!(
            (&mine["archived"], &mine["trashed"], &mine["pinned"]),
            (&json!(false), &json!(true), &json!(true))
        );
        let theirs = row(&c, 2);
        assert_eq!(theirs["trashed"], false);
        assert_eq!(theirs["collaborators"], 1);
        r.trashed = Some(false);
        assert!(apply(&c, 1, &r).unwrap());
        assert_eq!(row(&c, 1)["trashed"], false);
    }

    #[test]
    fn bulk_changes_need_access_to_every_project() {
        let c = test_db();
        let mut r = change(&["p", "q"]);
        r.trashed = Some(true);
        assert!(!apply(&c, 2, &r).unwrap(), "2 is not a member of q");
        assert_eq!(row(&c, 2)["trashed"], false, "nothing was changed");
        assert!(!apply(&c, 3, &change(&["p"])).unwrap());
        assert!(!apply(&c, 1, &change(&["missing"])).unwrap());
    }

    #[test]
    fn only_own_tags_can_be_assigned() {
        let c = test_db();
        let mut r = change(&["p"]);
        r.add_tags = vec![10, 20];
        assert!(apply(&c, 1, &r).unwrap());
        assert_eq!(row(&c, 1)["tags"], json!([10]));
        assert_eq!(row(&c, 2)["tags"], json!([]));
        assert!(apply(&c, 2, &r).unwrap());
        r.remove_tags = vec![10];
        r.add_tags.clear();
        assert!(apply(&c, 2, &r).unwrap());
        assert_eq!(row(&c, 1)["tags"], json!([10]), "2 cannot remove 1's tag");
        forget(&c, "p", 1).unwrap();
        assert_eq!(row(&c, 1)["tags"], json!([]));
        assert_eq!(row(&c, 2)["tags"], json!([20]));
    }

    #[test]
    fn validates_tags() {
        assert_eq!(clean_tag("  to   do ").unwrap(), "to do");
        assert!(clean_tag(" ").is_err() && clean_tag(&"x".repeat(41)).is_err());
        assert_eq!(clean_color("#AABBCC").unwrap(), "#aabbcc");
        for bad in ["red", "#abc", "#12345g", "#1234567", "url(x)", ""] {
            assert!(clean_color(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn folder_names_are_safe_and_unique() {
        let mut used = Vec::new();
        assert_eq!(folder_name("My: paper/v2", &mut used), "My_ paper_v2");
        assert_eq!(folder_name("Thesis", &mut used), "Thesis");
        assert_eq!(folder_name("thesis", &mut used), "thesis (2)");
        assert_eq!(folder_name("..", &mut used), "project");
    }
}
