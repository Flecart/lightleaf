//! Who has access to a project: share links, member roles and ownership.
//!
//! A project can have one *view* and one *edit* link, both off until the owner turns them on.
//! * Tokens are 256 random bits. Requests are matched by the token's SHA-256 hash; the token
//!   itself is kept only sealed with the server key (`secrets.rs`), so that the owner can copy the
//!   link again. A leaked database therefore reveals no working link.
//! * The link is `/#/join/<token>`: the fragment is never sent to a server, and the app passes the
//!   token in request bodies, so it appears in no access log and no `Referer`.
//! * A visitor must be logged in and confirm. Joining makes them a member, and never lowers a role
//!   they already have. Every unusable token gets the same answer, and guesses are rate limited.

use crate::{
    auth::User,
    error::{AppError, AppResult},
    state::{Role, SharedState},
    util::{now, random_token, sha256_hex},
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};

const TOKEN_BYTES: usize = 32;

/// Binds a sealed token to its row, so that a blob copied to another project or role does not open.
fn context(project: &str, role: Role) -> String {
    format!("share-link:{project}:{}", role.as_str())
}

/// Links and invitations give view or edit access, never ownership.
fn member_role(role: &str) -> AppResult<Role> {
    match Role::parse(role) {
        Some(r @ (Role::Viewer | Role::Editor)) => Ok(r),
        _ => Err(AppError::bad("role must be editor or viewer")),
    }
}

fn secrets(state: &SharedState) -> AppResult<&crate::secrets::SecretBox> {
    state
        .secrets
        .get()
        .ok_or_else(|| AppError::conflict("credential storage is not available"))
}

/// Applies a changed role (`None`: access removed) to the user's open editor tabs right away, and
/// has everyone else's reload the member list.
pub fn access_changed(state: &SharedState, project: &str, user: i64, role: Option<Role>) {
    if let Some(room) = state.hub.get(project) {
        room.set_access(user, role);
        room.broadcast_json(json!({ "type": "project" }));
    }
}

/// The links that are on. `token` is null when it cannot be decrypted (the server key was
/// changed): such a link still works, and the owner can reset it.
pub async fn links(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Owner).await?;
    let pid = id.clone();
    let rows: Vec<(String, Vec<u8>, i64)> = state
        .db(move |c| {
            c.prepare_cached(
                "SELECT role, sealed, created_at FROM share_links WHERE project_id = ?1",
            )?
            .query_map([pid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect()
        })
        .await?;
    let secrets = secrets(&state)?;
    let mut out = json!({ "viewer": null, "editor": null });
    for (role, sealed, at) in rows {
        let Some(r) = Role::parse(&role) else {
            continue;
        };
        out[role] =
            json!({ "token": secrets.open(&context(&id, r), &sealed).ok(), "createdAt": at });
    }
    Ok(Json(out))
}

#[derive(Deserialize)]
pub struct LinkReq {
    role: String,
}

/// Turns a link on, or replaces it: the previous link stops working at once.
pub async fn create_link(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Json(req): Json<LinkReq>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Owner).await?;
    let role = member_role(&req.role)?;
    let token = random_token(TOKEN_BYTES);
    let sealed = secrets(&state)?.seal(&context(&id, role), &token);
    let (hash, at) = (sha256_hex(&token), now());
    // keep: the owner is checked again in the statement, so a request racing an ownership transfer
    // cannot leave the former owner with a link they know.
    let n = state
        .db(move |c| {
            c.execute(
                "INSERT INTO share_links (project_id, role, token_hash, sealed, created_at)
                 SELECT id, ?2, ?3, ?4, ?5 FROM projects WHERE id = ?1 AND owner_id = ?6
                 ON CONFLICT (project_id, role) DO UPDATE SET
                   token_hash = excluded.token_hash, sealed = excluded.sealed, created_at = excluded.created_at",
                params![id, role.as_str(), hash, sealed, at, user.id],
            )
        })
        .await?;
    if n == 0 {
        return Err(AppError::forbidden());
    }
    Ok(Json(json!({ "token": token, "createdAt": at })))
}

pub async fn delete_link(
    State(state): State<SharedState>,
    user: User,
    Path((id, role)): Path<(String, String)>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Owner).await?;
    let role = member_role(&role)?;
    state
        .db(move |c| {
            c.execute(
                "DELETE FROM share_links WHERE project_id = ?1 AND role = ?2",
                params![id, role.as_str()],
            )
        })
        .await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct JoinReq {
    token: String,
}

/// What a valid link leads to, as seen by one user.
#[derive(Debug, PartialEq)]
struct Invite {
    project: String,
    name: String,
    owner: String,
    /// The role the link gives.
    role: String,
    /// The role the user has already.
    current: Option<String>,
}

fn find(c: &Connection, hash: &str, user: i64) -> rusqlite::Result<Option<Invite>> {
    c.prepare_cached(
        "SELECT p.id, p.name, u.name, s.role, CASE WHEN p.owner_id = ?2 THEN 'owner' ELSE m.role END
         FROM share_links s JOIN projects p ON p.id = s.project_id JOIN users u ON u.id = p.owner_id
         LEFT JOIN members m ON m.project_id = p.id AND m.user_id = ?2
         WHERE s.token_hash = ?1",
    )?
    .query_row(params![hash, user], |r| {
        Ok(Invite {
            project: r.get(0)?,
            name: r.get(1)?,
            owner: r.get(2)?,
            role: r.get(3)?,
            current: r.get(4)?,
        })
    })
    .optional()
}

/// Adds the user to the project behind the link and returns it with the role they end up with.
fn redeem(c: &Connection, hash: &str, user: i64) -> rusqlite::Result<Option<(String, String)>> {
    let tx = Transaction::new_unchecked(c, TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT INTO members (project_id, user_id, role)
         SELECT s.project_id, ?2, s.role FROM share_links s JOIN projects p ON p.id = s.project_id
         WHERE s.token_hash = ?1 AND p.owner_id <> ?2
         ON CONFLICT (project_id, user_id) DO UPDATE SET role = excluded.role
         WHERE excluded.role = 'editor'",
        params![hash, user],
    )?;
    let Some(inv) = find(&tx, hash, user)? else {
        return Ok(None);
    };
    tx.execute(
        "UPDATE project_flags SET trashed_at = NULL WHERE project_id = ?1 AND user_id = ?2",
        params![inv.project, user],
    )?;
    tx.commit()?;
    Ok(Some((inv.project, inv.current.unwrap_or(inv.role))))
}

fn bad_link() -> AppError {
    AppError(
        StatusCode::NOT_FOUND,
        "This link is not valid. It may have been turned off or replaced; ask for a new one."
            .into(),
    )
}

/// The hash to look up. Failed lookups are counted per user by `miss`, and too many block further
/// tries, valid or not.
fn check(state: &SharedState, user: &User, req: &JoinReq) -> AppResult<String> {
    if let Some(secs) = state.limits.join_failures.blocked(&user.id.to_string()) {
        return Err(AppError(
            StatusCode::TOO_MANY_REQUESTS,
            format!("too many invalid links; try again in {secs} seconds"),
        ));
    }
    Ok(sha256_hex(req.token.trim()))
}

fn miss(state: &SharedState, user: &User) -> AppError {
    state.limits.join_failures.hit(&user.id.to_string());
    bad_link()
}

/// Shows what a link leads to, so the visitor can decide. Changes nothing.
pub async fn preview(
    State(state): State<SharedState>,
    user: User,
    Json(req): Json<JoinReq>,
) -> AppResult<Json<Value>> {
    let hash = check(&state, &user, &req)?;
    let uid = user.id;
    let inv = state
        .db(move |c| find(c, &hash, uid))
        .await?
        .ok_or_else(|| miss(&state, &user))?;
    Ok(Json(json!({
        "name": inv.name,
        "owner": inv.owner,
        "role": inv.role,
        "currentRole": inv.current,
        "id": inv.current.is_some().then_some(inv.project),
    })))
}

pub async fn join(
    State(state): State<SharedState>,
    user: User,
    Json(req): Json<JoinReq>,
) -> AppResult<Json<Value>> {
    let hash = check(&state, &user, &req)?;
    let uid = user.id;
    let (id, role) = state
        .db(move |c| redeem(c, &hash, uid))
        .await?
        .ok_or_else(|| miss(&state, &user))?;
    access_changed(&state, &id, uid, Role::parse(&role));
    Ok(Json(json!({ "id": id, "role": role })))
}

pub async fn set_role(
    State(state): State<SharedState>,
    user: User,
    Path((id, uid)): Path<(String, i64)>,
    Json(req): Json<LinkReq>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Owner).await?;
    let role = member_role(&req.role)?;
    let pid = id.clone();
    let n = state
        .db(move |c| {
            c.execute(
                "UPDATE members SET role = ?3 WHERE project_id = ?1 AND user_id = ?2",
                params![pid, uid, role.as_str()],
            )
        })
        .await?;
    if n == 0 {
        return Err(AppError::not_found());
    }
    access_changed(&state, &id, uid, Some(role));
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferReq {
    user_id: i64,
}

#[derive(Debug, PartialEq)]
enum Transfer {
    Done,
    /// The caller is not (or no longer) the owner.
    NotOwner,
    NotMember,
    /// The new owner already owns as many projects as the server allows.
    Quota,
}

/// Makes member `to` the owner and `from` an editor.
///
/// The former owner's personal grants end here: the git remote token is theirs, and a new owner
/// could otherwise point it at any repository on the same host; and they know the share links, which
/// would let them back in after being removed. The remote's URL stays, without a token.
fn transfer_owner(
    c: &Connection,
    project: &str,
    from: i64,
    to: i64,
    max_projects: usize,
) -> rusqlite::Result<Transfer> {
    let tx = Transaction::new_unchecked(c, TransactionBehavior::Immediate)?;
    let owner: Option<i64> = tx
        .query_row(
            "SELECT owner_id FROM projects WHERE id = ?1",
            [project],
            |r| r.get(0),
        )
        .optional()?;
    if owner != Some(from) {
        return Ok(Transfer::NotOwner);
    }
    let owned: i64 = tx.query_row(
        "SELECT COUNT(*) FROM projects WHERE owner_id = ?1",
        [to],
        |r| r.get(0),
    )?;
    let member = tx.execute(
        "DELETE FROM members WHERE project_id = ?1 AND user_id = ?2",
        params![project, to],
    )?;
    if member == 0 {
        return Ok(Transfer::NotMember);
    }
    if max_projects > 0 && owned as usize >= max_projects {
        return Ok(Transfer::Quota);
    }
    tx.execute(
        "UPDATE projects SET owner_id = ?2 WHERE id = ?1",
        params![project, to],
    )?;
    tx.execute(
        "INSERT INTO members (project_id, user_id, role) VALUES (?1, ?2, 'editor')",
        params![project, from],
    )?;
    tx.execute("DELETE FROM share_links WHERE project_id = ?1", [project])?;
    tx.execute(
        "DELETE FROM remote_credentials WHERE project_id = ?1",
        [project],
    )?;
    tx.commit()?;
    Ok(Transfer::Done)
}

pub async fn transfer(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Json(req): Json<TransferReq>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Owner).await?;
    let to = req.user_id;
    // keep: waits for a running pull or push, which uses the token that is about to be dropped.
    let lock = state.project_lock(&id);
    let _g = lock.lock().await;
    let (pid, from, max) = (id.clone(), user.id, state.cfg.max_projects_per_user);
    match state
        .db(move |c| transfer_owner(c, &pid, from, to, max))
        .await?
    {
        Transfer::Done => {}
        Transfer::NotOwner => return Err(AppError::forbidden()),
        Transfer::NotMember => {
            return Err(AppError::bad(
                "only a member of the project can become its owner",
            ));
        }
        Transfer::Quota => {
            return Err(AppError::conflict(
                "that person already owns as many projects as this server allows",
            ));
        }
    }
    crate::remote::drop_url_credentials(&state.cfg.project_dir(&id)).await?;
    access_changed(&state, &id, from, Some(Role::Editor));
    access_changed(&state, &id, to, Some(Role::Owner));
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::organize::tests::test_db;

    fn link(c: &Connection, role: &str, token: &str) {
        c.execute(
            "INSERT INTO share_links (project_id, role, token_hash, sealed, created_at) VALUES ('p', ?1, ?2, x'00', 0)",
            [role, &sha256_hex(token)],
        )
        .unwrap();
    }

    fn role(c: &Connection, user: i64) -> Option<String> {
        c.query_row(
            "SELECT role FROM members WHERE project_id = 'p' AND user_id = ?1",
            [user],
            |r| r.get(0),
        )
        .optional()
        .unwrap()
    }

    #[test]
    fn joining_gives_the_links_role_and_never_downgrades() {
        let c = test_db();
        link(&c, "viewer", "v");
        link(&c, "editor", "e");
        let (v, e) = (sha256_hex("v"), sha256_hex("e"));
        let ok = |r: &str| Some(("p".to_string(), r.to_string()));
        assert_eq!(redeem(&c, &v, 3).unwrap(), ok("viewer"));
        assert_eq!(redeem(&c, &e, 3).unwrap(), ok("editor"), "upgrade");
        assert_eq!(redeem(&c, &v, 3).unwrap(), ok("editor"), "no downgrade");
        assert_eq!(redeem(&c, &v, 2).unwrap(), ok("editor"));
        assert_eq!(redeem(&c, &v, 1).unwrap(), ok("owner"));
        assert_eq!(role(&c, 1), None, "the owner gets no member row");
    }

    #[test]
    fn unknown_and_disabled_tokens_do_nothing() {
        let c = test_db();
        assert_eq!(redeem(&c, &sha256_hex("v"), 3).unwrap(), None);
        link(&c, "viewer", "v");
        assert_eq!(find(&c, &sha256_hex("x"), 3).unwrap(), None);
        assert_eq!(
            find(&c, &sha256_hex("v"), 3).unwrap().unwrap().current,
            None
        );
        c.execute("DELETE FROM share_links", []).unwrap();
        assert_eq!(redeem(&c, &sha256_hex("v"), 3).unwrap(), None);
        assert_eq!(role(&c, 3), None);
    }

    #[test]
    fn transfer_swaps_roles_and_drops_the_old_owners_grants() {
        let c = test_db();
        link(&c, "editor", "e");
        c.execute(
            "INSERT INTO remote_credentials VALUES ('p', 'h', 'git', x'00', 1, 0)",
            [],
        )
        .unwrap();
        let count = |t: &str| -> i64 {
            c.query_row(&format!("SELECT COUNT(*) FROM {t}"), [], |r| r.get(0))
                .unwrap()
        };
        assert_eq!(
            transfer_owner(&c, "p", 2, 2, 0).unwrap(),
            Transfer::NotOwner
        );
        assert_eq!(
            transfer_owner(&c, "p", 1, 3, 0).unwrap(),
            Transfer::NotMember
        );
        assert_eq!(count("remote_credentials"), 1);
        assert_eq!(transfer_owner(&c, "p", 1, 2, 0).unwrap(), Transfer::Done);
        assert_eq!((count("remote_credentials"), count("share_links")), (0, 0));
        assert_eq!(
            (role(&c, 1).as_deref(), role(&c, 2)),
            (Some("editor"), None)
        );
        assert_eq!(
            transfer_owner(&c, "p", 1, 2, 0).unwrap(),
            Transfer::NotOwner
        );
        assert_eq!(transfer_owner(&c, "p", 2, 1, 1).unwrap(), Transfer::Quota);
        assert_eq!(role(&c, 1).as_deref(), Some("editor"), "rolled back");
    }

    #[test]
    fn links_never_grant_ownership() {
        assert!(member_role("owner").is_err() && member_role("").is_err());
        assert_eq!(member_role("viewer").unwrap(), Role::Viewer);
    }
}
