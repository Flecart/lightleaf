//! In-app notifications: someone mentioned you, replied in a comment thread you take part in, or
//! added you to a project. Shown under the bell; nothing is sent by email.
//!
//! Open editor tabs learn about news over their project's WebSocket (`{"type":"notification"}`,
//! a hint without content, sent only to the user concerned); other pages poll the list.

use crate::{auth::User, error::AppResult, state::SharedState, util::now};
use axum::{Json, extract::State};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};

/// Notifications kept per user; older ones are dropped.
const KEEP: i64 = 200;
/// Notifications returned by the list endpoint.
const SHOWN: i64 = 50;
/// Characters of the comment shown in a notification.
const SNIPPET: usize = 160;

/// A person who can open a project.
pub struct Person {
    pub id: i64,
    pub name: String,
    pub email: String,
}

/// The owner and members of a project.
pub fn people(c: &Connection, project: &str) -> rusqlite::Result<Vec<Person>> {
    c.prepare_cached(
        "SELECT u.id, u.name, u.email FROM users u
         WHERE u.id = (SELECT owner_id FROM projects WHERE id = ?1)
            OR u.id IN (SELECT user_id FROM members WHERE project_id = ?1)",
    )?
    .query_map([project], |r| {
        Ok(Person {
            id: r.get(0)?,
            name: r.get(1)?,
            email: r.get(2)?,
        })
    })?
    .collect()
}

/// Bytes of `rest` taken by `name` at its start, ignoring case, when a word ends there.
fn matches_name(rest: &str, name: &str) -> Option<usize> {
    let mut chars = rest.char_indices();
    let mut end = 0;
    for n in name.chars() {
        let (i, c) = chars.next()?;
        if !c.to_lowercase().eq(n.to_lowercase()) {
            return None;
        }
        end = i + c.len_utf8();
    }
    let boundary = rest[end..]
        .chars()
        .next()
        .is_none_or(|c| !c.is_alphanumeric());
    (end > 0 && boundary).then_some(end)
}

/// The people addressed as `@name` or `@email` in `body`. The longest match wins, so
/// `@Ann Lee` does not also mention Ann; people with the same name are all mentioned.
pub fn mentioned(body: &str, people: &[Person]) -> Vec<i64> {
    let mut out = Vec::new();
    for (at, _) in body.match_indices('@') {
        if body[..at]
            .chars()
            .next_back()
            .is_some_and(char::is_alphanumeric)
        {
            continue;
        }
        let rest = &body[at + 1..];
        let found: Vec<(usize, i64)> = people
            .iter()
            .filter_map(|p| {
                let len = matches_name(rest, p.name.trim()).max(matches_name(rest, &p.email))?;
                Some((len, p.id))
            })
            .collect();
        let longest = found.iter().map(|f| f.0).max();
        for (len, id) in found {
            if Some(len) == longest && !out.contains(&id) {
                out.push(id);
            }
        }
    }
    out
}

struct New<'a> {
    user: i64,
    project: &'a str,
    actor: i64,
    kind: &'a str,
    thread: Option<i64>,
    message: Option<i64>,
}

fn insert(c: &Connection, n: &New) -> rusqlite::Result<()> {
    c.prepare_cached(
        "INSERT INTO notifications (user_id, project_id, actor_id, kind, thread_id, message_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )?
    .execute(params![n.user, n.project, n.actor, n.kind, n.thread, n.message, now()])?;
    c.prepare_cached(
        "DELETE FROM notifications WHERE user_id = ?1 AND id <= (
             SELECT id FROM notifications WHERE user_id = ?1 ORDER BY id DESC LIMIT 1 OFFSET ?2)",
    )?
    .execute(params![n.user, KEEP])?;
    Ok(())
}

/// Records who has to hear about a new or edited comment message and returns them. Each person
/// gets at most one notification per message; being mentioned wins over a reply.
pub fn for_message(
    c: &Connection,
    project: &str,
    thread: i64,
    message: i64,
    actor: i64,
    body: &str,
    edited: bool,
) -> rusqlite::Result<Vec<i64>> {
    let people = people(c, project)?;
    let mentions = mentioned(body, &people);
    let already: Vec<i64> = c
        .prepare_cached("SELECT user_id FROM notifications WHERE message_id = ?1")?
        .query_map([message], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    let involved: Vec<i64> = if edited {
        Vec::new()
    } else {
        c.prepare_cached(
            "SELECT user_id FROM comment_messages WHERE thread_id = ?1 AND user_id IS NOT NULL
             UNION SELECT created_by FROM comment_threads WHERE id = ?1 AND created_by IS NOT NULL",
        )?
        .query_map([thread], |r| r.get(0))?
        .collect::<Result<_, _>>()?
    };
    let mut told = Vec::new();
    for p in people {
        if p.id == actor || already.contains(&p.id) {
            continue;
        }
        let kind = if mentions.contains(&p.id) {
            "mention"
        } else if involved.contains(&p.id) {
            "reply"
        } else {
            continue;
        };
        insert(
            c,
            &New {
                user: p.id,
                project,
                actor,
                kind,
                thread: Some(thread),
                message: Some(message),
            },
        )?;
        told.push(p.id);
    }
    Ok(told)
}

/// Call before adding `user` to a project: tells them, unless they were a member already (then
/// only their role changes).
pub fn member_added(c: &Connection, project: &str, user: i64, by: i64) -> rusqlite::Result<()> {
    let known = c
        .query_row(
            "SELECT 1 FROM members WHERE project_id = ?1 AND user_id = ?2",
            params![project, user],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if known || user == by {
        return Ok(());
    }
    insert(
        c,
        &New {
            user,
            project,
            actor: by,
            kind: "added",
            thread: None,
            message: None,
        },
    )
}

/// Tells open tabs that the project's members changed, and the person concerned to look again.
pub fn member_changed(state: &SharedState, project: &str, user: i64) {
    push(state, &[user]);
    if let Some(room) = state.hub.get(project) {
        room.broadcast_json(json!({ "type": "project" }));
    }
}

/// Makes the open editor tabs of these users reload their notifications.
pub fn push(state: &SharedState, users: &[i64]) {
    if !users.is_empty() {
        state
            .hub
            .send_to_users(users, &json!({ "type": "notification" }));
    }
}

/// Only projects the user can still open: leaving a project also hides what was said in it.
const VISIBLE: &str =
    "EXISTS (SELECT 1 FROM projects p WHERE p.id = n.project_id AND (p.owner_id = n.user_id
    OR EXISTS (SELECT 1 FROM members m WHERE m.project_id = p.id AND m.user_id = n.user_id)))";

fn read_list(c: &Connection, user: i64) -> rusqlite::Result<Value> {
    let unread: i64 = c
        .prepare_cached(&format!(
            "SELECT COUNT(*) FROM notifications n WHERE n.user_id = ?1 AND n.read_at IS NULL AND {VISIBLE}"
        ))?
        .query_row([user], |r| r.get(0))?;
    let items = c
        .prepare_cached(&format!(
            "SELECT n.id, n.kind, n.project_id, pr.name, u.name, n.thread_id, t.path, m.body, n.created_at,
                    n.read_at IS NOT NULL
             FROM notifications n
             JOIN projects pr ON pr.id = n.project_id
             LEFT JOIN users u ON u.id = n.actor_id
             LEFT JOIN comment_threads t ON t.id = n.thread_id
             LEFT JOIN comment_messages m ON m.id = n.message_id
             WHERE n.user_id = ?1 AND {VISIBLE} ORDER BY n.id DESC LIMIT ?2"
        ))?
        .query_map(params![user, SHOWN], |r| {
            let body: Option<String> = r.get(7)?;
            Ok(json!({
                "id": r.get::<_, i64>(0)?,
                "kind": r.get::<_, String>(1)?,
                "projectId": r.get::<_, String>(2)?,
                "projectName": r.get::<_, String>(3)?,
                "actor": r.get::<_, Option<String>>(4)?,
                "threadId": r.get::<_, Option<i64>>(5)?,
                "path": r.get::<_, Option<String>>(6)?,
                "snippet": body.map(|b| b.chars().take(SNIPPET).collect::<String>()),
                "createdAt": r.get::<_, i64>(8)?,
                "read": r.get::<_, bool>(9)?,
            }))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(json!({ "unread": unread, "items": items }))
}

pub async fn list(State(state): State<SharedState>, user: User) -> AppResult<Json<Value>> {
    Ok(Json(state.db(move |c| read_list(c, user.id)).await?))
}

/// Which notifications to mark as read: one, those of one comment thread, or (neither) all.
#[derive(Deserialize)]
pub struct ReadReq {
    id: Option<i64>,
    thread: Option<i64>,
}

pub async fn mark_read(
    State(state): State<SharedState>,
    user: User,
    Json(req): Json<ReadReq>,
) -> AppResult<Json<Value>> {
    let uid = user.id;
    let (changed, list) = state
        .db(move |c| {
            let n = c.execute(
                "UPDATE notifications SET read_at = ?2 WHERE user_id = ?1 AND read_at IS NULL
                 AND (?3 IS NULL OR id = ?3) AND (?4 IS NULL OR thread_id = ?4)",
                params![uid, now(), req.id, req.thread],
            )?;
            Ok((n, read_list(c, uid)?))
        })
        .await?;
    if changed > 0 {
        push(&state, &[uid]);
    }
    Ok(Json(list))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn person(id: i64, name: &str, email: &str) -> Person {
        Person {
            id,
            name: name.into(),
            email: email.into(),
        }
    }

    #[test]
    fn finds_mentions() {
        let p = [
            person(1, "Ann", "ann@x.org"),
            person(2, "Ann Lee", "lee@x.org"),
            person(3, "José", "jose@x.org"),
            person(4, "Ann", "ann2@x.org"),
        ];
        let m = |s: &str| mentioned(s, &p);
        assert_eq!(m("@Ann Lee please look"), [2]);
        assert_eq!(m("@ann, look"), [1, 4]);
        assert_eq!(m("(@ann2@x.org)"), [4]);
        assert_eq!(m("hi @JOSÉ! and @Ann Lee."), [3, 2]);
        assert_eq!(
            m("@Annette, mail ann@ann.org, @, @nobody"),
            Vec::<i64>::new()
        );
        assert_eq!(m("@Ann Lee @Ann Lee"), [2]);
    }

    fn db() -> Connection {
        let c = crate::db::open(std::path::Path::new(":memory:")).unwrap();
        c.execute_batch(
            "INSERT INTO users (id, email, name, password_hash, created_at) VALUES
                 (1,'o@x','Owner','',0), (2,'v@x','Vera','',0), (3,'e@x','Ed','',0), (4,'s@x','Stranger','',0);
             INSERT INTO projects (id, name, owner_id, created_at, updated_at) VALUES ('p','P',1,0,0);
             INSERT INTO members VALUES ('p',2,'viewer'), ('p',3,'editor');
             INSERT INTO comment_threads (id, project_id, path, created_by, created_at, original, start, line, quote, prefix, suffix, doc_hash)
                 VALUES (7,'p','main.tex',1,0,'q',0,1,'q','','','');
             INSERT INTO comment_messages (id, thread_id, user_id, body, created_at) VALUES (1,7,1,'first',0), (2,7,3,'re',0);",
        )
        .unwrap();
        c
    }

    fn unread(c: &Connection, user: i64) -> i64 {
        read_list(c, user).unwrap()["unread"].as_i64().unwrap()
    }

    #[test]
    fn a_message_notifies_participants_and_mentioned_members_once() {
        let c = db();
        let told = for_message(&c, "p", 7, 2, 3, "@Vera @Owner @Ed @Stranger", false).unwrap();
        assert_eq!(told, [1, 2]);
        let kind = |u| read_list(&c, u).unwrap()["items"][0]["kind"].clone();
        assert_eq!((kind(1), kind(2)), (json!("mention"), json!("mention")));
        assert!(
            for_message(&c, "p", 7, 2, 3, "@Vera again", true)
                .unwrap()
                .is_empty()
        );
        assert_eq!(for_message(&c, "p", 7, 1, 1, "done", false).unwrap(), [3]);
        assert_eq!(kind(3), json!("reply"));
        assert_eq!(unread(&c, 4), 0);
    }

    #[test]
    fn leaving_a_project_hides_its_notifications_and_old_ones_are_dropped() {
        let c = db();
        member_added(&c, "p", 2, 1).unwrap();
        assert_eq!(unread(&c, 2), 0, "already a member: only the role changes");
        member_added(&c, "p", 4, 1).unwrap();
        assert_eq!(unread(&c, 4), 0, "not visible before the membership exists");
        c.execute("INSERT INTO members VALUES ('p',4,'viewer')", [])
            .unwrap();
        assert_eq!(unread(&c, 4), 1);
        c.execute("DELETE FROM members WHERE user_id = 2", [])
            .unwrap();
        for_message(&c, "p", 7, 2, 1, "@Vera", false).unwrap();
        assert_eq!(unread(&c, 2), 0);
        for _ in 0..KEEP + 20 {
            let n = New {
                user: 4,
                project: "p",
                actor: 1,
                kind: "added",
                thread: None,
                message: None,
            };
            insert(&c, &n).unwrap();
        }
        assert_eq!(unread(&c, 4), KEEP);
    }
}
