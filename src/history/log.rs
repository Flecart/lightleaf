//! The timeline: versions with filters and paging, and the labels attached to them.

use super::{Rev, head, resolve, run, snapshot, version_missing};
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
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashMap, path::Path as FsPath};

/// Commits looked at for one timeline; older ones are reported as cut off.
const MAX_COMMITS: usize = 20_000;
const PAGE: usize = 50;

#[derive(Debug, Serialize, Clone)]
pub struct Person {
    pub name: String,
    pub email: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub sha: String,
    pub author: String,
    pub email: String,
    pub time: i64,
    pub message: String,
    pub co_authors: Vec<Person>,
    pub merge: bool,
    pub files: u32,
    pub added: u32,
    pub removed: u32,
    /// In a file's history: the file's name at this version.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub labels: Vec<Label>,
}

#[derive(Debug, Serialize, Clone)]
pub struct Label {
    pub id: i64,
    pub name: String,
    pub by: Option<String>,
    pub time: i64,
}

impl Version {
    fn by(&self, email: &str) -> bool {
        self.email.eq_ignore_ascii_case(email)
            || self
                .co_authors
                .iter()
                .any(|p| p.email.eq_ignore_ascii_case(email))
    }

    fn matches(&self, needle: &str) -> bool {
        self.message.to_lowercase().contains(needle)
            || self.sha.starts_with(needle)
            || self
                .labels
                .iter()
                .any(|l| l.name.to_lowercase().contains(needle))
    }
}

fn person(s: &str) -> Option<Person> {
    let (name, rest) = s.trim().rsplit_once('<')?;
    Some(Person {
        name: name.trim().to_string(),
        email: rest.trim_end_matches('>').to_string(),
    })
}

/// Parses one `%x1e`-separated record of [`read_log`], including the `--numstat -z` line that
/// follows it in a file's history.
fn parse_record(rec: &str) -> Option<Version> {
    let (head, stat) = rec.split_once('\0').unwrap_or((rec, ""));
    let f: Vec<&str> = head.trim_end_matches('\n').split('\x1f').collect();
    let [sha, parents, author, email, time, message, co] = f[..] else {
        return None;
    };
    let mut v = Version {
        sha: sha.to_string(),
        author: author.to_string(),
        email: email.to_string(),
        time: time.parse().unwrap_or(0),
        message: message.to_string(),
        co_authors: co.split('\x1d').filter_map(person).collect(),
        merge: parents.contains(' '),
        files: 0,
        added: 0,
        removed: 0,
        path: None,
        labels: Vec::new(),
    };
    let stat = stat.trim_start_matches(['\0', '\n']);
    let mut p = stat.splitn(3, '\t');
    if let (Some(a), Some(d), Some(rest)) = (p.next(), p.next(), p.next()) {
        v.files = 1;
        v.added = a.parse().unwrap_or(0);
        v.removed = d.parse().unwrap_or(0);
        // keep: with -z a rename is `<a>\t<d>\t\0<old>\0<new>\0`, anything else `<a>\t<d>\t<path>\0`.
        let mut names = rest.split('\0');
        let path = match names.next() {
            Some("") => names.nth(1),
            other => other,
        };
        v.path = path.map(String::from);
    }
    Some(v)
}

/// All versions reachable from `from`, newest first; with `path`, those that changed that file,
/// followed across renames.
async fn read_log(
    dir: &FsPath,
    from: &str,
    path: Option<&str>,
    max: usize,
) -> AppResult<Vec<Version>> {
    let n = format!("-n{max}");
    let format = "--format=%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%(trailers:key=Co-authored-by,valueonly,separator=%x1d)";
    let mut args = vec!["log", &n, "-z", format];
    if path.is_some() {
        args.extend(["--follow", "-M", "--numstat"]);
    }
    args.push(from);
    args.push("--");
    args.extend(path);
    let out = run(dir, &args, None, 32 << 20).await?;
    Ok(out.text().split('\x1e').filter_map(parse_record).collect())
}

/// Commits after `base` up to `HEAD`.
pub async fn since(dir: &FsPath, base: &str) -> AppResult<Vec<Version>> {
    read_log(dir, &format!("{base}..HEAD"), None, 1000).await
}

/// Fills in the change counts of a page of versions (merges against their first parent).
async fn add_stats(dir: &FsPath, page: &mut [Version]) -> AppResult<()> {
    if page.is_empty() {
        return Ok(());
    }
    let shas: Vec<&str> = page.iter().map(|v| v.sha.as_str()).collect();
    let input = format!("{}\n", shas.join("\n"));
    let out = run(
        dir,
        &[
            "log",
            "--no-walk=unsorted",
            "--shortstat",
            "--diff-merges=first-parent",
            "--format=%x1e%H",
            "--stdin",
        ],
        Some(input.into_bytes()),
        4 << 20,
    )
    .await?
    .text();
    let stats: HashMap<&str, [u32; 3]> = out
        .split('\x1e')
        .filter_map(|r| {
            let (sha, stat) = r.split_once('\n')?;
            Some((sha, parse_shortstat(stat)))
        })
        .collect();
    let stats: HashMap<String, [u32; 3]> =
        stats.into_iter().map(|(k, v)| (k.to_string(), v)).collect();
    for v in page {
        if let Some([f, a, d]) = stats.get(&v.sha) {
            (v.files, v.added, v.removed) = (*f, *a, *d);
        }
    }
    Ok(())
}

/// ` 2 files changed, 10 insertions(+), 3 deletions(-)` → `[2, 10, 3]`.
fn parse_shortstat(s: &str) -> [u32; 3] {
    let mut out = [0; 3];
    for part in s.trim().split(", ") {
        let n = part
            .split(' ')
            .next()
            .and_then(|n| n.parse().ok())
            .unwrap_or(0);
        let slot = if part.contains("file") {
            0
        } else if part.contains("insertion") {
            1
        } else {
            2
        };
        out[slot] = n;
    }
    out
}

async fn labels(state: &SharedState, id: &str) -> AppResult<HashMap<String, Vec<Label>>> {
    let pid = id.to_string();
    let rows: Vec<(String, Label)> = state
        .db(move |c| {
            c.prepare_cached(
                "SELECT l.sha, l.id, l.name, u.name, l.created_at FROM version_labels l
                 LEFT JOIN users u ON u.id = l.user_id WHERE l.project_id = ?1 ORDER BY l.id",
            )?
            .query_map([pid], |r| {
                Ok((
                    r.get(0)?,
                    Label {
                        id: r.get(1)?,
                        name: r.get(2)?,
                        by: r.get(3)?,
                        time: r.get(4)?,
                    },
                ))
            })?
            .collect()
        })
        .await?;
    let mut map: HashMap<String, Vec<Label>> = HashMap::new();
    for (sha, l) in rows {
        map.entry(sha).or_default().push(l);
    }
    Ok(map)
}

#[derive(Deserialize)]
pub struct ListQuery {
    /// The newest commit of the first page: later pages pass it back, so new versions do not
    /// shift them.
    head: Option<String>,
    #[serde(default)]
    skip: usize,
    limit: Option<usize>,
    author: Option<String>,
    path: Option<String>,
    #[serde(default)]
    labelled: bool,
    q: Option<String>,
}

pub async fn list(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Query(q): Query<ListQuery>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Viewer).await?;
    let dir = state.cfg.project_dir(&id);
    let first = q.head.is_none();
    let from = match &q.head {
        Some(h) => resolve(&state, &id, h)
            .await?
            .sha
            .ok_or_else(version_missing)?,
        None => match head(&dir).await {
            Some(h) => h,
            None => {
                return Ok(Json(json!({
                    "versions": [], "total": 0, "cut": false, "authors": [],
                    "head": super::EMPTY_TREE, "pending": true,
                })));
            }
        },
    };
    let path = q.path.as_deref().filter(|p| !p.is_empty());
    let path = path.map(clean_rel_path).transpose()?;
    let mut all = read_log(&dir, &from, path.as_deref(), MAX_COMMITS).await?;
    let cut = all.len() >= MAX_COMMITS;
    let mut authors: Vec<(Person, usize)> = Vec::new();
    if first {
        let mut seen: HashMap<String, usize> = HashMap::new();
        for v in &all {
            let main = Person {
                name: v.author.clone(),
                email: v.email.clone(),
            };
            for p in std::iter::once(&main).chain(&v.co_authors) {
                let i = *seen.entry(p.email.to_lowercase()).or_insert_with(|| {
                    authors.push((p.clone(), 0));
                    authors.len() - 1
                });
                authors[i].1 += 1;
            }
        }
        authors.sort_by_key(|a| std::cmp::Reverse(a.1));
        authors.truncate(200);
    }
    let mut labels = labels(&state, &id).await?;
    for v in &mut all {
        if let Some(l) = labels.remove(&v.sha) {
            v.labels = l;
        }
    }
    let author = q.author.filter(|a| !a.is_empty());
    let needle =
        q.q.map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty());
    all.retain(|v| {
        author.as_deref().is_none_or(|a| v.by(a))
            && (!q.labelled || !v.labels.is_empty())
            && needle.as_deref().is_none_or(|n| v.matches(n))
    });
    let total = all.len();
    let limit = q.limit.unwrap_or(PAGE).clamp(1, 200);
    let mut page: Vec<Version> = all.into_iter().skip(q.skip).take(limit).collect();
    if path.is_none() {
        add_stats(&dir, &mut page).await?;
    }
    let pending = if first {
        let now = snapshot(&state, &id).await?;
        Some(now.tree != resolve(&state, &id, &from).await?.tree)
    } else {
        None
    };
    Ok(Json(json!({
        "versions": page,
        "total": total,
        "cut": cut,
        "head": from,
        "authors": authors.iter().map(|(p, n)| json!({ "name": p.name, "email": p.email, "count": n })).collect::<Vec<_>>(),
        "pending": pending,
    })))
}

#[derive(Deserialize)]
pub struct LabelReq {
    /// A commit, or `current` to save the live state as a new version first.
    rev: String,
    name: String,
}

fn clean_label(name: &str) -> AppResult<String> {
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() || name.chars().count() > 120 {
        return Err(AppError::bad("a label needs 1 to 120 characters"));
    }
    Ok(name)
}

pub async fn add_label(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Json(req): Json<LabelReq>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Editor).await?;
    let name = clean_label(&req.name)?;
    let dir = state.cfg.project_dir(&id);
    let mut created = false;
    let sha = if req.rev == "current" {
        let lock = state.project_lock(&id);
        let _g = lock.lock().await;
        created = crate::git::commit_pending(&state, &id, &name, Some(&user)).await?;
        head(&dir).await
    } else {
        let rev: Rev = resolve(&state, &id, &req.rev).await?;
        rev.sha
    }
    .ok_or_else(version_missing)?;
    let (pid, s, uid) = (id.clone(), sha.clone(), user.id);
    state
        .db(move |c| {
            c.execute(
                "INSERT OR IGNORE INTO version_labels (project_id, sha, name, user_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![pid, s, name, uid, crate::util::now()],
            )
        })
        .await?;
    Ok(Json(json!({ "sha": sha, "created": created })))
}

pub async fn remove_label(
    State(state): State<SharedState>,
    user: User,
    Path((id, label)): Path<(String, i64)>,
) -> AppResult<Json<Value>> {
    state.require(&id, user.id, Role::Editor).await?;
    let n = state
        .db(move |c| {
            c.execute(
                "DELETE FROM version_labels WHERE id = ?1 AND project_id = ?2",
                params![label, id],
            )
        })
        .await?;
    if n == 0 {
        return Err(AppError::not_found());
    }
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::super::testing::Repo;
    use super::*;

    #[test]
    fn shortstat() {
        assert_eq!(
            parse_shortstat(" 2 files changed, 10 insertions(+), 3 deletions(-)\n"),
            [2, 10, 3]
        );
        assert_eq!(parse_shortstat(" 1 file changed, 1 deletion(-)"), [1, 0, 1]);
        assert_eq!(parse_shortstat(""), [0, 0, 0]);
    }

    #[test]
    fn labels_are_cleaned() {
        assert_eq!(clean_label("  a \n b ").unwrap(), "a b");
        assert!(clean_label(" ").is_err());
        assert!(clean_label(&"x".repeat(121)).is_err());
    }

    #[tokio::test]
    async fn follows_a_file_across_renames() {
        let r = Repo::new().await;
        let body: String = (0..30).map(|i| format!("line {i}\n")).collect();
        r.write("old name.tex", &body);
        r.write("other.tex", "x\n");
        let first = r.commit("first").await;
        std::fs::rename(r.0.join("old name.tex"), r.0.join("new.tex")).unwrap();
        r.commit("rename\n\nCo-authored-by: Bob B <bob@x.test>\nCo-authored-by: Cy <cy@x.test>")
            .await;
        r.write("other.tex", "y\n");
        let third = r.commit("other").await;
        let mut all = read_log(&r.0, &third, None, 100).await.unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(all[1].co_authors.len(), 2);
        assert!(all[1].by("CY@x.test") && !all[0].by("cy@x.test"));
        add_stats(&r.0, &mut all).await.unwrap();
        assert_eq!((all[2].files, all[2].added), (2, 31));
        let hist = read_log(&r.0, &third, Some("new.tex"), 100).await.unwrap();
        let paths: Vec<_> = hist.iter().map(|v| v.path.as_deref().unwrap()).collect();
        assert_eq!(paths, ["new.tex", "old name.tex"]);
        assert_eq!(since(&r.0, &first).await.unwrap().len(), 2);
    }
}
