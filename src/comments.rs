//! Comment threads on passages of a file, kept in the database and never in the source.
//!
//! Every member may comment, viewers included: commenting does not touch the project's files.
//! Resolving and deleting other people's threads takes write access.
//!
//! Where a thread points is handled by `comment_anchors`. The open document in the project's
//! `Room` is authoritative while it is loaded; each flush queues fresh anchors in
//! [`RoomComments`], and [`persist`] writes them to the database shortly after. Browsers get the
//! positions as Yjs relative positions (`comment-anchors` messages, on joining a document and
//! whenever the server had to move one) and everything else as whole threads (`comment`).

use crate::{
    auth::User,
    collab::{Room, flush_project},
    comment_anchors::{self, Anchor, Row, Search, Units},
    error::{AppError, AppResult},
    notifications,
    state::{Role, SharedState},
    util::{is_text, join_safe, now},
};
use axum::{
    Json,
    extract::{Path, State},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    ops::Range,
    path::Path as FsPath,
    sync::Mutex,
};
use yrs::{GetString, Transact};

const MAX_BODY_CHARS: usize = 5000;
/// Longest selection (UTF-16 units) a comment can be placed on.
const MAX_SELECTION: u32 = 10_000;
const MAX_THREADS: i64 = 2000;
const MAX_MESSAGES: i64 = 500;

/// Comment bookkeeping of an open project.
#[derive(Default)]
pub struct RoomComments {
    /// Anchors not written to the database yet.
    rows: Mutex<HashMap<i64, Row>>,
    /// Files whose positions browsers have to receive again.
    moved: Mutex<BTreeSet<String>>,
    /// Keeps an older batch of anchors from overwriting a newer one.
    saving: tokio::sync::Mutex<()>,
}

impl RoomComments {
    pub fn queue(&self, path: &str, rows: Vec<Row>, moved: bool) {
        if rows.is_empty() {
            return;
        }
        self.rows
            .lock()
            .unwrap()
            .extend(rows.into_iter().map(|r| (r.id, r)));
        if moved {
            self.moved.lock().unwrap().insert(path.to_string());
        }
    }
}

fn anchors_message(room: &Room, path: &str) -> Option<Value> {
    let anchors = room.with_doc(path, |_, _, a| (!a.is_empty()).then(|| a.to_json()))??;
    Some(json!({ "type": "comment-anchors", "path": path, "anchors": anchors }))
}

/// Sends new positions to the browsers for every file where the server moved one.
pub fn announce_changes(room: &Room) {
    let paths = std::mem::take(&mut *room.comments.moved.lock().unwrap());
    for path in paths {
        if let Some(v) = anchors_message(room, &path) {
            room.broadcast_json(v);
        }
    }
}

/// The stored anchors of a file that is about to be opened.
pub async fn stored(state: &SharedState, room: &Room, path: &str) -> Vec<(i64, Anchor)> {
    persist(state, room).await;
    let (pid, path) = (room.id.clone(), path.to_string());
    state
        .db(move |c| {
            c.prepare_cached(
                "SELECT id, start, line, quote, prefix, suffix, rival, doc_hash FROM comment_threads
                 WHERE project_id = ?1 AND path = ?2",
            )?
            .query_map([pid, path], |r| Ok((r.get(0)?, anchor_from_row(r, 1)?)))?
            .collect()
        })
        .await
        .unwrap_or_else(|e| {
            tracing::warn!("loading comments failed: {}", e.1);
            Vec::new()
        })
}

fn anchor_from_row(r: &rusqlite::Row, i: usize) -> rusqlite::Result<Anchor> {
    Ok(Anchor {
        start: r.get(i)?,
        line: r.get(i + 1)?,
        quote: r.get(i + 2)?,
        prefix: r.get(i + 3)?,
        suffix: r.get(i + 4)?,
        rival: r.get(i + 5)?,
        doc_hash: r.get(i + 6)?,
    })
}

/// Attaches stored anchors to the document a client just joined and returns the positions to
/// send to that client.
pub fn on_join(room: &Room, path: &str, stored: Vec<(i64, Anchor)>) -> Option<Value> {
    if !stored.is_empty() {
        let rows = room.with_doc(path, |doc, text, anchors| {
            let content = text.get_string(&doc.transact());
            anchors.load(doc, text, &content, stored)
        });
        room.comments.queue(path, rows.unwrap_or_default(), false);
    }
    anchors_message(room, path)
}

fn save_rows(c: &Connection, rows: impl Iterator<Item = Row>) -> rusqlite::Result<()> {
    let tx = c.unchecked_transaction()?;
    {
        let mut st = tx.prepare_cached(
            "UPDATE comment_threads SET detached = ?2, start = ?3, line = ?4, quote = ?5, prefix = ?6,
                 suffix = ?7, rival = ?8, doc_hash = ?9 WHERE id = ?1",
        )?;
        for r in rows {
            let a = &r.anchor;
            st.execute(params![
                r.id, r.detached, a.start, a.line, a.quote, a.prefix, a.suffix, a.rival, a.doc_hash
            ])?;
        }
    }
    tx.commit()
}

/// Writes queued anchors to the database.
pub async fn persist(state: &SharedState, room: &Room) {
    let _g = room.comments.saving.lock().await;
    let rows = std::mem::take(&mut *room.comments.rows.lock().unwrap());
    if rows.is_empty() {
        return;
    }
    if let Err(e) = state.db(move |c| save_rows(c, rows.into_values())).await {
        tracing::warn!("saving comment positions of {} failed: {}", room.id, e.1);
    }
}

/// Moves the threads of a renamed file or folder along.
pub async fn renamed(state: &SharedState, project: &str, from: &str, to: &str) -> AppResult<()> {
    let (pid, from, to) = (project.to_string(), from.to_string(), to.to_string());
    state.db(move |c| rename_paths(c, &pid, &from, &to)).await
}

fn rename_paths(c: &Connection, pid: &str, from: &str, to: &str) -> rusqlite::Result<()> {
    c.execute(
        "UPDATE comment_threads SET path = ?3 || substr(path, length(?2) + 1)
         WHERE project_id = ?1 AND (path = ?2 OR substr(path, 1, length(?2) + 1) = ?2 || '/')",
        params![pid, from, to],
    )?;
    Ok(())
}

/// Threads as JSON, all of the project or just one. `missing` is filled in by [`mark_missing`].
fn read_threads(c: &Connection, pid: &str, only: Option<i64>) -> rusqlite::Result<Vec<Value>> {
    let mut messages: HashMap<i64, Vec<Value>> = HashMap::new();
    let mut st = c.prepare_cached(
        "SELECT m.thread_id, m.id, m.user_id, u.name, m.body, m.created_at, m.edited_at
         FROM comment_messages m JOIN comment_threads t ON t.id = m.thread_id
         LEFT JOIN users u ON u.id = m.user_id
         WHERE t.project_id = ?1 AND (?2 IS NULL OR t.id = ?2) ORDER BY m.id",
    )?;
    let mut rows = st.query(params![pid, only])?;
    while let Some(r) = rows.next()? {
        messages.entry(r.get(0)?).or_default().push(json!({
            "id": r.get::<_, i64>(1)?,
            "userId": r.get::<_, Option<i64>>(2)?,
            "name": r.get::<_, Option<String>>(3)?.unwrap_or_else(|| "Deleted user".into()),
            "body": r.get::<_, String>(4)?,
            "createdAt": r.get::<_, i64>(5)?,
            "editedAt": r.get::<_, Option<i64>>(6)?,
        }));
    }
    c.prepare_cached(
        "SELECT t.id, t.path, t.created_by, t.created_at, t.resolved_at, ru.name, t.original, t.detached,
                t.start, t.line, t.quote
         FROM comment_threads t LEFT JOIN users ru ON ru.id = t.resolved_by
         WHERE t.project_id = ?1 AND (?2 IS NULL OR t.id = ?2) ORDER BY t.path, t.start, t.id",
    )?
    .query_map(params![pid, only], |r| {
        let id: i64 = r.get(0)?;
        let detached: bool = r.get(7)?;
        let quote: String = r.get(if detached { 6 } else { 10 })?;
        Ok(json!({
            "id": id,
            "path": r.get::<_, String>(1)?,
            "createdBy": r.get::<_, Option<i64>>(2)?,
            "createdAt": r.get::<_, i64>(3)?,
            "resolvedAt": r.get::<_, Option<i64>>(4)?,
            "resolvedBy": r.get::<_, Option<String>>(5)?,
            "detached": detached,
            "start": r.get::<_, i64>(8)?,
            "line": r.get::<_, i64>(9)?,
            "quote": quote.chars().take(300).collect::<String>(),
            "messages": messages.remove(&id).unwrap_or_default(),
        }))
    })?
    .collect()
}

fn mark_missing(root: &FsPath, threads: &mut [Value]) {
    let mut seen: HashMap<String, bool> = HashMap::new();
    for t in threads {
        let path = t["path"].as_str().unwrap_or_default().to_string();
        let missing = *seen
            .entry(path)
            .or_insert_with_key(|p| !root.join(p).is_file());
        t["missing"] = json!(missing);
    }
}

fn read_text(path: &FsPath) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    is_text(&bytes)
        .then(|| String::from_utf8(bytes).ok())
        .flatten()
}

/// Brings the anchors of files that are not open up to date with the disk, and follows files that
/// were moved outside the editor (git push): a vanished file whose exact content now exists once
/// under another name. Returns changed anchors and moved paths.
fn refresh_from_disk(
    root: &FsPath,
    files: BTreeMap<String, Vec<(i64, Anchor)>>,
) -> (Vec<Row>, Vec<(String, String)>) {
    let (mut rows, mut moves) = (Vec::new(), Vec::new());
    let mut by_hash: Option<HashMap<String, Vec<String>>> = None;
    for (path, threads) in files {
        let full = root.join(&path);
        if !full.is_file() {
            let index = by_hash.get_or_insert_with(|| {
                let mut m: HashMap<String, Vec<String>> = HashMap::new();
                for (rel, full, meta) in crate::files::walk(root) {
                    if meta.is_file()
                        && crate::util::is_text_ext(&rel)
                        && let Some(text) = read_text(&full)
                    {
                        m.entry(comment_anchors::hash(&text)).or_default().push(rel);
                    }
                }
                m
            });
            let target = threads
                .iter()
                .find_map(|(_, a)| index.get(&a.doc_hash))
                .filter(|t| t.len() == 1);
            if let Some(t) = target {
                moves.push((path, t[0].clone()));
            }
            continue;
        }
        let Some(text) = read_text(&full) else {
            continue;
        };
        let hash = comment_anchors::hash(&text);
        if threads.iter().all(|(_, a)| a.doc_hash == hash) {
            continue;
        }
        let units = Units::new(&text);
        for (id, anchor) in threads {
            let found = anchor
                .locate(&units, &hash, Search::Thorough)
                .and_then(|r| Anchor::capture(&units, r, &hash, true));
            rows.push(Row {
                id,
                detached: found.is_none(),
                anchor: found.unwrap_or(anchor),
            });
        }
    }
    (rows, moves)
}

async fn refresh_closed(state: &SharedState, id: &str) -> AppResult<()> {
    let pid = id.to_string();
    let all: Vec<(String, i64, Anchor)> = state
        .db(move |c| {
            c.prepare_cached(
                "SELECT path, id, start, line, quote, prefix, suffix, rival, doc_hash FROM comment_threads
                 WHERE project_id = ?1",
            )?
            .query_map([pid], |r| Ok((r.get(0)?, r.get(1)?, anchor_from_row(r, 2)?)))?
            .collect()
        })
        .await?;
    let room = state.hub.get(id);
    let mut files: BTreeMap<String, Vec<(i64, Anchor)>> = BTreeMap::new();
    for (path, tid, anchor) in all {
        files.entry(path).or_default().push((tid, anchor));
    }
    files.retain(|p, _| {
        !room
            .as_ref()
            .is_some_and(|r| r.with_doc(p, |_, _, _| ()).is_some())
    });
    if files.is_empty() {
        return Ok(());
    }
    let root = state.cfg.project_dir(id);
    let (rows, moves) = tokio::task::spawn_blocking(move || refresh_from_disk(&root, files))
        .await
        .map_err(anyhow::Error::from)?;
    if rows.is_empty() && moves.is_empty() {
        return Ok(());
    }
    let pid = id.to_string();
    state
        .db(move |c| {
            save_rows(c, rows.into_iter())?;
            for (from, to) in moves {
                rename_paths(c, &pid, &from, &to)?;
            }
            Ok(())
        })
        .await
}

async fn threads(state: &SharedState, id: &str, only: Option<i64>) -> AppResult<Vec<Value>> {
    let pid = id.to_string();
    let mut threads = state.db(move |c| read_threads(c, &pid, only)).await?;
    let root = state.cfg.project_dir(id);
    tokio::task::spawn_blocking(move || {
        mark_missing(&root, &mut threads);
        Ok(threads)
    })
    .await
    .map_err(anyhow::Error::from)?
}

/// Sends the current state of a thread to every open tab and returns it.
async fn publish(state: &SharedState, id: &str, tid: i64) -> AppResult<Json<Value>> {
    let thread = threads(state, id, Some(tid))
        .await?
        .pop()
        .ok_or_else(AppError::not_found)?;
    if let Some(room) = state.hub.get(id) {
        room.broadcast_json(json!({ "type": "comment", "thread": thread }));
    }
    Ok(Json(thread))
}

pub async fn list(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    flush_project(&state, &id).await?;
    if let Some(room) = state.hub.get(&id) {
        persist(&state, &room).await;
    }
    refresh_closed(&state, &id).await?;
    Ok(Json(
        json!({ "threads": threads(&state, &id, None).await? }),
    ))
}

/// The selection a comment is placed on. Browsers send Yjs relative positions, which are exact
/// under concurrent edits; API clients may send only the offset (UTF-16) and the text there.
#[derive(Deserialize)]
pub struct Place {
    path: String,
    quote: String,
    #[serde(default)]
    start: u32,
    #[serde(rename = "relStart")]
    rel_start: Option<String>,
    #[serde(rename = "relEnd")]
    rel_end: Option<String>,
}

impl Place {
    fn plain_range(&self) -> Range<u32> {
        self.start..self.start + self.quote.encode_utf16().count() as u32
    }

    /// The anchor for this selection in `content`, if the quoted text is really there.
    fn anchor(&self, content: &str, range: &Range<u32>) -> Option<Anchor> {
        let units = Units::new(content);
        let bytes = units.byte_of(range.start)?..units.byte_of(range.end)?;
        (content.get(bytes.clone())? == self.quote)
            .then(|| Anchor::capture(&units, bytes, &comment_anchors::hash(content), true))
            .flatten()
    }
}

/// Checks a selection against the current text. The caller holds the project lock.
async fn place(state: &SharedState, id: &str, p: &mut Place) -> AppResult<Anchor> {
    if p.quote.trim().is_empty() {
        return Err(AppError::bad("select some text to comment on"));
    }
    if p.quote.encode_utf16().count() as u32 > MAX_SELECTION || p.start > u32::MAX / 2 {
        return Err(AppError::bad("the selection is too long for a comment"));
    }
    let (rel, full) = join_safe(&state.cfg.project_dir(id), &p.path)?;
    p.path = rel;
    let live = state.hub.get(id).and_then(|room| {
        room.with_doc(&p.path, |doc, text, _| {
            let range = match (&p.rel_start, &p.rel_end) {
                (Some(s), Some(e)) => comment_anchors::resolve_encoded(doc, s, e)?,
                _ => p.plain_range(),
            };
            p.anchor(&text.get_string(&doc.transact()), &range)
        })
    });
    let anchor = match live {
        Some(found) => found,
        None => {
            let meta = tokio::fs::symlink_metadata(&full)
                .await
                .map_err(|_| AppError::not_found())?;
            if !meta.is_file() {
                return Err(AppError::not_found());
            }
            let bytes = tokio::fs::read(&full).await?;
            let text = String::from_utf8(bytes).map_err(|_| AppError::bad("not a text file"))?;
            p.anchor(&text, &p.plain_range())
        }
    };
    anchor.ok_or_else(|| AppError::conflict("the text changed meanwhile, select it again"))
}

/// Starts following a new anchor in the open document and tells the browsers.
fn track(state: &SharedState, id: &str, path: &str, tid: i64, anchor: Anchor) {
    if let Some(room) = state.hub.get(id) {
        let rows = room.with_doc(path, |doc, text, anchors| {
            anchors.remove(tid);
            let content = text.get_string(&doc.transact());
            anchors.load(doc, text, &content, vec![(tid, anchor)])
        });
        room.comments.queue(path, rows.unwrap_or_default(), true);
        announce_changes(&room);
    }
}

fn clean_body(body: &str) -> AppResult<String> {
    let b = body.trim();
    if b.is_empty() {
        return Err(AppError::bad("the comment is empty"));
    }
    if b.chars().count() > MAX_BODY_CHARS {
        return Err(AppError::bad(format!(
            "comments can have at most {MAX_BODY_CHARS} characters"
        )));
    }
    Ok(b.to_string())
}

#[derive(Deserialize)]
pub struct CreateReq {
    body: String,
    #[serde(flatten)]
    place: Place,
}

pub async fn create(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Json(mut req): Json<CreateReq>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let body = clean_body(&req.body)?;
    let lock = state.project_lock(&id);
    let guard = lock.lock().await;
    let anchor = place(&state, &id, &mut req.place).await?;
    let (pid, path, a, uid) = (id.clone(), req.place.path.clone(), anchor.clone(), user.id);
    let created = state
        .db(move |c| {
            let n: i64 = c.query_row(
                "SELECT COUNT(*) FROM comment_threads WHERE project_id = ?1",
                [&pid],
                |r| r.get(0),
            )?;
            if n >= MAX_THREADS {
                return Ok(None);
            }
            let tx = c.unchecked_transaction()?;
            tx.execute(
                "INSERT INTO comment_threads (project_id, path, created_by, created_at, original, start, line,
                     quote, prefix, suffix, rival, doc_hash)
                 VALUES (?1, ?2, ?3, ?4, ?7, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    pid, path, uid, now(), a.start, a.line, a.quote, a.prefix, a.suffix, a.rival, a.doc_hash
                ],
            )?;
            let tid = tx.last_insert_rowid();
            let told = add_message(&tx, &pid, tid, uid, &body)?;
            tx.commit()?;
            Ok(Some((tid, told)))
        })
        .await?;
    let Some((tid, told)) = created else {
        return Err(AppError::conflict(format!(
            "this project has {MAX_THREADS} comment threads already; delete some first"
        )));
    };
    track(&state, &id, &req.place.path, tid, anchor);
    let thread = publish(&state, &id, tid).await?;
    drop(guard);
    notifications::push(&state, &told);
    Ok(thread)
}

fn add_message(
    c: &Connection,
    pid: &str,
    tid: i64,
    user: i64,
    body: &str,
) -> rusqlite::Result<Vec<i64>> {
    c.execute(
        "INSERT INTO comment_messages (thread_id, user_id, body, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![tid, user, body, now()],
    )?;
    let mid = c.last_insert_rowid();
    notifications::for_message(c, pid, tid, mid, user, body, false)
}

struct ThreadInfo {
    path: String,
    created_by: Option<i64>,
    /// Messages in the thread, and how many of them other people wrote.
    messages: i64,
    others: i64,
}

async fn thread_info(state: &SharedState, id: &str, tid: i64, user: i64) -> AppResult<ThreadInfo> {
    let pid = id.to_string();
    state
        .db(move |c| {
            c.query_row(
                "SELECT t.path, t.created_by, COUNT(m.id), COALESCE(SUM(m.user_id IS NOT ?3), 0)
                 FROM comment_threads t LEFT JOIN comment_messages m ON m.thread_id = t.id
                 WHERE t.id = ?1 AND t.project_id = ?2 GROUP BY t.id",
                params![tid, pid, user],
                |r| {
                    Ok(ThreadInfo {
                        path: r.get(0)?,
                        created_by: r.get(1)?,
                        messages: r.get(2)?,
                        others: r.get(3)?,
                    })
                },
            )
            .optional()
        })
        .await?
        .ok_or_else(AppError::not_found)
}

#[derive(Deserialize)]
pub struct BodyReq {
    body: String,
}

pub async fn reply(
    State(state): State<SharedState>,
    user: User,
    Path((id, tid)): Path<(String, i64)>,
    Json(req): Json<BodyReq>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let body = clean_body(&req.body)?;
    if thread_info(&state, &id, tid, user.id).await?.messages >= MAX_MESSAGES {
        return Err(AppError::conflict("this thread is full, start a new one"));
    }
    let pid = id.clone();
    let told = state
        .db(move |c| {
            let tx = c.unchecked_transaction()?;
            let told = add_message(&tx, &pid, tid, user.id, &body)?;
            tx.commit()?;
            Ok(told)
        })
        .await?;
    let thread = publish(&state, &id, tid).await?;
    notifications::push(&state, &told);
    Ok(thread)
}

#[derive(Deserialize)]
pub struct ResolveReq {
    resolved: bool,
}

pub async fn resolve(
    State(state): State<SharedState>,
    user: User,
    Path((id, tid)): Path<(String, i64)>,
    Json(req): Json<ResolveReq>,
) -> AppResult<Json<Value>> {
    let role = state.require(&id, user.id, Role::Viewer).await?;
    let info = thread_info(&state, &id, tid, user.id).await?;
    if !role.can_write() && info.created_by != Some(user.id) {
        return Err(AppError::forbidden());
    }
    state
        .db(move |c| {
            c.execute(
                "UPDATE comment_threads SET resolved_at = ?2, resolved_by = ?3 WHERE id = ?1",
                params![tid, req.resolved.then(now), req.resolved.then_some(user.id)],
            )
        })
        .await?;
    publish(&state, &id, tid).await
}

/// Places a thread on a new selection, usually after its text was deleted.
pub async fn reattach(
    State(state): State<SharedState>,
    user: User,
    Path((id, tid)): Path<(String, i64)>,
    Json(mut req): Json<Place>,
) -> AppResult<Json<Value>> {
    let role = state.require(&id, user.id, Role::Viewer).await?;
    let info = thread_info(&state, &id, tid, user.id).await?;
    if !role.can_write() && info.created_by != Some(user.id) {
        return Err(AppError::forbidden());
    }
    let lock = state.project_lock(&id);
    let guard = lock.lock().await;
    let anchor = place(&state, &id, &mut req).await?;
    if let Some(room) = state.hub.get(&id) {
        room.with_doc(&info.path, |_, _, a| a.remove(tid));
        persist(&state, &room).await;
    }
    let (path, row) = (
        req.path.clone(),
        Row {
            id: tid,
            anchor: anchor.clone(),
            detached: false,
        },
    );
    state
        .db(move |c| {
            c.execute(
                "UPDATE comment_threads SET path = ?2, original = ?3 WHERE id = ?1",
                params![tid, path, row.anchor.quote],
            )?;
            save_rows(c, std::iter::once(row))
        })
        .await?;
    track(&state, &id, &req.path, tid, anchor);
    let thread = publish(&state, &id, tid).await?;
    drop(guard);
    Ok(thread)
}

async fn delete_thread(state: &SharedState, id: &str, tid: i64, path: &str) -> AppResult<()> {
    state
        .db(move |c| c.execute("DELETE FROM comment_threads WHERE id = ?1", [tid]))
        .await?;
    if let Some(room) = state.hub.get(id) {
        room.with_doc(path, |_, _, a| a.remove(tid));
        room.broadcast_json(json!({ "type": "comment-deleted", "id": tid }));
    }
    Ok(())
}

/// Deletes a thread. Without write access only one's own thread, and only while nobody else has
/// replied, so a viewer cannot erase what others wrote.
pub async fn remove(
    State(state): State<SharedState>,
    user: User,
    Path((id, tid)): Path<(String, i64)>,
) -> AppResult<Json<Value>> {
    let role = state.require(&id, user.id, Role::Viewer).await?;
    let info = thread_info(&state, &id, tid, user.id).await?;
    if !role.can_write() && (info.created_by != Some(user.id) || info.others > 0) {
        return Err(AppError::forbidden());
    }
    delete_thread(&state, &id, tid, &info.path).await?;
    Ok(Json(json!({ "ok": true })))
}

/// Fails unless the message belongs to the thread and was written by the user.
async fn own_message(state: &SharedState, tid: i64, mid: i64, user: i64) -> AppResult<()> {
    let author: Option<Option<i64>> = state
        .db(move |c| {
            c.query_row(
                "SELECT user_id FROM comment_messages WHERE id = ?1 AND thread_id = ?2",
                [mid, tid],
                |r| r.get(0),
            )
            .optional()
        })
        .await?;
    match author {
        None => Err(AppError::not_found()),
        Some(a) if a == Some(user) => Ok(()),
        Some(_) => Err(AppError::forbidden()),
    }
}

pub async fn edit_message(
    State(state): State<SharedState>,
    user: User,
    Path((id, tid, mid)): Path<(String, i64, i64)>,
    Json(req): Json<BodyReq>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let body = clean_body(&req.body)?;
    thread_info(&state, &id, tid, user.id).await?;
    own_message(&state, tid, mid, user.id).await?;
    let pid = id.clone();
    let told = state
        .db(move |c| {
            c.execute(
                "UPDATE comment_messages SET body = ?2, edited_at = ?3 WHERE id = ?1",
                params![mid, body, now()],
            )?;
            notifications::for_message(c, &pid, tid, mid, user.id, &body, true)
        })
        .await?;
    let thread = publish(&state, &id, tid).await?;
    notifications::push(&state, &told);
    Ok(thread)
}

/// Deletes one's own message; the thread goes with its last message.
pub async fn delete_message(
    State(state): State<SharedState>,
    user: User,
    Path((id, tid, mid)): Path<(String, i64, i64)>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let info = thread_info(&state, &id, tid, user.id).await?;
    own_message(&state, tid, mid, user.id).await?;
    if info.messages <= 1 {
        delete_thread(&state, &id, tid, &info.path).await?;
        return Ok(Json(json!({ "ok": true })));
    }
    state
        .db(move |c| c.execute("DELETE FROM comment_messages WHERE id = ?1", [mid]))
        .await?;
    publish(&state, &id, tid).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn anchored(text: &str, quote: &str) -> Anchor {
        let at = text.find(quote).unwrap();
        let hash = comment_anchors::hash(text);
        Anchor::capture(&Units::new(text), at..at + quote.len(), &hash, true).unwrap()
    }

    fn db() -> Connection {
        let c = crate::db::open(FsPath::new(":memory:")).unwrap();
        c.execute_batch(
            "INSERT INTO users (id, email, name, password_hash, created_at) VALUES (1,'o@x','Owner','',0), (2,'b@x','Bob','',0);
             INSERT INTO projects (id, name, owner_id, created_at, updated_at) VALUES ('p','P',1,0,0), ('q','Q',1,0,0);",
        )
        .unwrap();
        for (id, project, path) in [
            (1, "p", "ch/a.tex"),
            (2, "p", "ch/b/c.tex"),
            (3, "p", "chapter.tex"),
            (4, "q", "ch/a.tex"),
            (5, "p", "CH/a.tex"),
        ] {
            c.execute(
                "INSERT INTO comment_threads (id, project_id, path, created_by, created_at, original, start, line, quote, prefix, suffix, doc_hash)
                 VALUES (?1, ?2, ?3, 2, 0, 'orig', 0, 1, 'now', '', '', '')",
                params![id, project, path],
            )
            .unwrap();
            c.execute(
                "INSERT INTO comment_messages (thread_id, user_id, body, created_at) VALUES (?1, 2, 'hi', 0)",
                [id],
            )
            .unwrap();
        }
        c
    }

    fn paths(c: &Connection) -> Vec<String> {
        c.prepare("SELECT path FROM comment_threads ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    #[test]
    fn renaming_moves_threads_of_files_and_folders() {
        let c = db();
        rename_paths(&c, "p", "ch", "parts/x").unwrap();
        rename_paths(&c, "p", "chapter.tex", "intro.tex").unwrap();
        assert_eq!(
            paths(&c),
            [
                "parts/x/a.tex",
                "parts/x/b/c.tex",
                "intro.tex",
                "ch/a.tex",
                "CH/a.tex"
            ]
        );
    }

    #[test]
    fn threads_survive_their_author_and_detached_ones_show_the_original_text() {
        let c = db();
        c.execute("DELETE FROM users WHERE id = 2", []).unwrap();
        let mut row = Row {
            id: 1,
            anchor: anchored("some words here", "words"),
            detached: false,
        };
        save_rows(&c, std::iter::once(row.clone())).unwrap();
        let t = &read_threads(&c, "p", Some(1)).unwrap()[0];
        assert_eq!(t["messages"][0]["name"], "Deleted user");
        assert_eq!((&t["quote"], &t["start"]), (&json!("words"), &json!(5)));
        row.detached = true;
        save_rows(&c, std::iter::once(row)).unwrap();
        assert_eq!(read_threads(&c, "p", Some(1)).unwrap()[0]["quote"], "orig");
        assert_eq!(read_threads(&c, "p", None).unwrap().len(), 4);
    }

    #[test]
    fn closed_files_are_refreshed_from_disk() {
        let root = std::env::temp_dir().join(format!("ll-comments-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("new")).unwrap();
        let old = "Intro text that stays.\nThe commented sentence is here.\nThe end of it.\n";
        std::fs::write(root.join("same.tex"), old).unwrap();
        std::fs::write(root.join("changed.tex"), format!("% new line\n{old}")).unwrap();
        std::fs::write(root.join("cut.tex"), "Intro text that stays.\n").unwrap();
        std::fs::write(root.join("new/moved.tex"), "moved file\n").unwrap();
        std::fs::write(root.join("twin1.tex"), "twin\n").unwrap();
        std::fs::write(root.join("twin2.tex"), "twin\n").unwrap();
        let a = anchored(old, "commented sentence");
        let files = BTreeMap::from([
            ("same.tex".to_string(), vec![(1, a.clone())]),
            ("changed.tex".to_string(), vec![(2, a.clone())]),
            ("cut.tex".to_string(), vec![(3, a.clone())]),
            (
                "moved.tex".to_string(),
                vec![(4, anchored("moved file\n", "file"))],
            ),
            ("gone.tex".to_string(), vec![(5, anchored("lost", "lost"))]),
            (
                "twin.tex".to_string(),
                vec![(6, anchored("twin\n", "twin"))],
            ),
        ]);
        let (rows, moves) = refresh_from_disk(&root, files);
        std::fs::remove_dir_all(&root).unwrap();
        assert_eq!(
            moves,
            [("moved.tex".to_string(), "new/moved.tex".to_string())]
        );
        assert_eq!(rows.iter().map(|r| r.id).collect::<Vec<_>>(), [2, 3]);
        assert_eq!((rows[0].detached, rows[0].anchor.line), (false, 3));
        assert!(rows[1].detached && rows[1].anchor == a);
    }

    #[test]
    fn a_selection_must_match_the_text_it_quotes() {
        let place = |start, quote: &str| Place {
            path: "a.tex".into(),
            quote: quote.into(),
            start,
            rel_start: None,
            rel_end: None,
        };
        let text = "😀 one two";
        let ok = place(3, "one");
        assert_eq!(ok.anchor(text, &ok.plain_range()).unwrap().start, 3);
        for p in [
            place(4, "one"),
            place(1, "one"),
            place(900, "one"),
            place(7, "two!"),
        ] {
            assert!(p.anchor(text, &p.plain_range()).is_none());
        }
    }

    #[test]
    fn bodies_are_trimmed_and_limited() {
        assert_eq!(clean_body("  hi \n").unwrap(), "hi");
        assert!(clean_body(" \n ").is_err());
        assert!(clean_body(&"é".repeat(MAX_BODY_CHARS)).is_ok());
        assert!(clean_body(&"é".repeat(MAX_BODY_CHARS + 1)).is_err());
    }
}
