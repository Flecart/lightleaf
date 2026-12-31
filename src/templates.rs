//! Starting points for new projects.
//!
//! * Built-in templates are the folders in `src/templates/`, embedded into the binary. They were
//!   written for Lightleaf and use only packages of a standard TeX Live. `_previews/<id>.webp` is
//!   the first page of the compiled document.
//! * Users can save a project as a template: a copy of its files, without git history, under
//!   `$LIGHTLEAF_DATA/templates/<id>`. It is private unless its owner shares it with everybody who
//!   has an account on the server.

use crate::{
    auth::User,
    collab::flush_project,
    error::{AppError, AppResult},
    state::{Role, SharedState},
    util::now,
};
use axum::{
    Json,
    extract::{Path, State},
    http::header,
    response::{IntoResponse, Response},
};
use rusqlite::{OptionalExtension, params};
use rust_embed::RustEmbed;
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::{Path as FsPath, PathBuf};

#[derive(RustEmbed)]
#[folder = "src/templates/"]
struct Files;

const MAX_PER_USER: i64 = 50;
/// The template of a project created without naming one.
const DEFAULT: &str = "latex";

struct Builtin {
    id: &'static str,
    name: &'static str,
    category: &'static str,
    /// `latex` (whichever LaTeX compiler is installed), `typst` or `markdown`.
    kind: &'static str,
    main: &'static str,
    description: &'static str,
}

const fn latex(
    id: &'static str,
    name: &'static str,
    category: &'static str,
    description: &'static str,
) -> Builtin {
    Builtin {
        id,
        name,
        category,
        kind: "latex",
        main: "main.tex",
        description,
    }
}

const BUILTIN: [Builtin; 15] = [
    latex(
        "latex",
        "Example LaTeX project",
        "Basics",
        "A short article with a title, an abstract and an equation.",
    ),
    latex(
        "blank",
        "Blank LaTeX project",
        "Basics",
        "An empty document.",
    ),
    Builtin {
        id: "typst",
        name: "Typst project",
        category: "Basics",
        kind: "typst",
        main: "main.typ",
        description: "A short Typst document with a title and an equation.",
    },
    Builtin {
        id: "markdown",
        name: "Markdown project",
        category: "Basics",
        kind: "markdown",
        main: "index.md",
        description: "Two linked pages, previewed as HTML. For notes.",
    },
    latex(
        "article",
        "Research article",
        "Papers",
        "Single column, with theorems, a figure, a table and a bibliography.",
    ),
    latex(
        "two-column",
        "Two-column paper",
        "Papers",
        "A compact conference layout with an abstract across both columns.",
    ),
    Builtin {
        id: "typst-paper",
        name: "Typst paper",
        category: "Papers",
        kind: "typst",
        main: "main.typ",
        description: "A two-column paper with its layout in a separate file, and a bibliography.",
    },
    latex(
        "thesis",
        "Thesis",
        "Papers",
        "Title page, contents, one file per chapter, an appendix and a bibliography.",
    ),
    latex(
        "beamer",
        "Slides",
        "Presentations",
        "A plain 16:9 Beamer talk with columns, a diagram, a table and section slides.",
    ),
    latex(
        "poster",
        "Conference poster",
        "Presentations",
        "Portrait, two columns of boxes. Prints at A3 up to A0.",
    ),
    latex(
        "homework",
        "Problem set",
        "Teaching",
        "Numbered problems with points, solutions and code listings.",
    ),
    latex(
        "lab-report",
        "Lab report",
        "Teaching",
        "Objective to conclusion, with a data table and a plot with a fitted line.",
    ),
    latex(
        "cv",
        "CV",
        "Personal",
        "A one-page CV with an accent colour.",
    ),
    latex(
        "letter",
        "Letter",
        "Personal",
        "A letter with a letterhead, a subject line and enclosures.",
    ),
    Builtin {
        id: "blog",
        name: "Markdown blog",
        category: "Personal",
        kind: "markdown",
        main: "index.md",
        description: "A front page, an about page and two posts linked with wiki links.",
    },
];

/// Project-relative paths and contents of a built-in template's files.
fn builtin_files(id: &str) -> impl Iterator<Item = (String, Vec<u8>)> {
    let prefix = format!("{id}/");
    Files::iter().filter_map(move |p| {
        let rel = p.strip_prefix(&prefix)?.to_string();
        Some((rel, Files::get(&p)?.data.into_owned()))
    })
}

fn saved_dir(state: &SharedState, id: &str) -> PathBuf {
    state.cfg.data_dir.join("templates").join(id)
}

fn kind_of(compiler: &str) -> &str {
    match compiler {
        "typst" | "markdown" => compiler,
        _ => "latex",
    }
}

enum Source {
    Builtin(&'static Builtin),
    Saved(PathBuf),
}

/// A template the user may use, ready to be copied into a new project.
pub struct Template {
    pub compiler: String,
    pub main: String,
    source: Source,
}

/// Looks a template up by id. Someone else's private template looks like a missing one.
pub async fn resolve(state: &SharedState, user: &User, id: Option<&str>) -> AppResult<Template> {
    let id = id.unwrap_or(DEFAULT);
    if let Some(b) = BUILTIN.iter().find(|b| b.id == id) {
        return Ok(Template {
            compiler: match b.kind {
                "latex" => crate::compile::default_latex_compiler(),
                k => k,
            }
            .to_string(),
            main: b.main.to_string(),
            source: Source::Builtin(b),
        });
    }
    let (tid, uid) = (id.to_string(), user.id);
    let row: Option<(String, String)> = state
        .db(move |c| {
            c.query_row(
                "SELECT compiler, main_file FROM templates WHERE id = ?1 AND (owner_id = ?2 OR shared)",
                params![tid, uid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
        })
        .await?;
    let (compiler, main) = row.ok_or_else(|| AppError::bad("unknown template"))?;
    Ok(Template {
        compiler: crate::overleaf::choose_compiler(
            &compiler,
            &crate::compile::available_compilers(),
        ),
        main,
        source: Source::Saved(saved_dir(state, id)),
    })
}

/// Copies regular files (no symlinks, no `.git`) from one directory into another.
fn copy_tree(src: &FsPath, dst: &FsPath) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for (rel, full, meta) in crate::files::walk(src) {
        let to = dst.join(&rel);
        if meta.is_dir() {
            std::fs::create_dir_all(&to)?;
        } else {
            std::fs::copy(&full, &to)?;
        }
    }
    Ok(())
}

impl Template {
    /// Writes the template's files into the new project's directory.
    pub async fn write_to(&self, dir: &FsPath) -> AppResult<()> {
        match &self.source {
            Source::Builtin(b) => {
                for (rel, data) in builtin_files(b.id) {
                    let full = dir.join(&rel);
                    if let Some(parent) = full.parent() {
                        tokio::fs::create_dir_all(parent).await?;
                    }
                    tokio::fs::write(full, data).await?;
                }
                if b.kind == "latex" {
                    tokio::fs::write(dir.join(".gitignore"), crate::projects::GITIGNORE).await?;
                }
            }
            Source::Saved(src) => {
                if !tokio::fs::try_exists(src).await? {
                    return Err(AppError::conflict("this template was just deleted"));
                }
                let (src, dst) = (src.clone(), dir.to_path_buf());
                tokio::task::spawn_blocking(move || copy_tree(&src, &dst))
                    .await
                    .map_err(anyhow::Error::from)??;
            }
        }
        Ok(())
    }
}

/// Built-in templates, then the user's own, then those shared by others.
pub async fn list(State(state): State<SharedState>, user: User) -> AppResult<Json<Value>> {
    let mut out: Vec<Value> = BUILTIN
        .iter()
        .map(|b| {
            let mut files: Vec<String> = builtin_files(b.id).map(|f| f.0).collect();
            files.sort();
            json!({
                "id": b.id, "name": b.name, "description": b.description, "category": b.category,
                "kind": b.kind, "files": files, "builtin": true,
                "preview": Files::get(&format!("_previews/{}.webp", b.id)).is_some(),
            })
        })
        .collect();
    let admin = user.is_admin;
    let rows = state
        .db(move |c| {
            c.prepare_cached(
                "SELECT t.id, t.name, t.description, t.compiler, t.files, t.shared, t.owner_id = ?1, u.name, t.created_at
                 FROM templates t JOIN users u ON u.id = t.owner_id
                 WHERE t.owner_id = ?1 OR t.shared ORDER BY t.owner_id <> ?1, t.name COLLATE NOCASE",
            )?
            .query_map([user.id], |r| {
                let mine: bool = r.get(6)?;
                let files: String = r.get(4)?;
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "description": r.get::<_, String>(2)?,
                    "category": if mine { "Your templates" } else { "Shared on this server" },
                    "kind": kind_of(&r.get::<_, String>(3)?),
                    "files": serde_json::from_str::<Value>(&files).unwrap_or_default(),
                    "builtin": false,
                    "preview": false,
                    "shared": r.get::<_, bool>(5)?,
                    "mine": mine,
                    "canDelete": mine || admin,
                    "owner": r.get::<_, String>(7)?,
                    "createdAt": r.get::<_, i64>(8)?,
                }))
            })?
            .collect::<Result<Vec<_>, _>>()
        })
        .await?;
    out.extend(rows);
    Ok(Json(json!(out)))
}

/// The first page of a built-in template.
pub async fn preview(_user: User, Path(id): Path<String>) -> AppResult<Response> {
    let img = BUILTIN
        .iter()
        .find(|b| b.id == id)
        .and_then(|b| Files::get(&format!("_previews/{}.webp", b.id)))
        .ok_or_else(AppError::not_found)?;
    Ok((
        [
            (header::CONTENT_TYPE, "image/webp"),
            (header::CACHE_CONTROL, "private, max-age=86400"),
        ],
        img.data.into_owned(),
    )
        .into_response())
}

fn clean_text(name: &str, description: &str) -> AppResult<(String, String)> {
    let description = description.trim();
    if description.chars().count() > 300 {
        return Err(AppError::bad("descriptions can have up to 300 characters"));
    }
    Ok((crate::projects::clean_name(name)?, description.to_string()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveReq {
    project_id: String,
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    shared: bool,
}

/// Saves the current files of a project as a template. Like copying a project, this needs read
/// access only.
pub async fn save(
    State(state): State<SharedState>,
    user: User,
    Json(req): Json<SaveReq>,
) -> AppResult<Json<Value>> {
    let pid = req.project_id;
    state.require(&pid, user.id, Role::Viewer).await?;
    let (name, description) = clean_text(&req.name, &req.description)?;
    flush_project(&state, &pid).await?;
    let src = state.cfg.project_dir(&pid);
    crate::files::check_project_size(&state, crate::files::project_size(&src).await)?;

    let id = format!("t{}", uuid::Uuid::new_v4().simple());
    let dst = saved_dir(&state, &id);
    let (from, to) = (src, dst.clone());
    let lock = state.project_lock(&pid);
    let guard = lock.lock().await;
    let copied = tokio::task::spawn_blocking(move || -> std::io::Result<Vec<String>> {
        copy_tree(&from, &to)?;
        Ok(crate::files::walk(&to)
            .into_iter()
            .filter(|(rel, _, meta)| meta.is_file() && rel != ".gitignore")
            .map(|(rel, ..)| rel)
            .take(200)
            .collect())
    })
    .await
    .map_err(anyhow::Error::from)?;
    drop(guard);
    let files = match copied {
        Ok(f) => json!(f).to_string(),
        Err(e) => {
            let _ = tokio::fs::remove_dir_all(&dst).await;
            return Err(e.into());
        }
    };
    let (tid, shared) = (id.clone(), req.shared);
    let saved = state
        .db(move |c| {
            c.execute(
                "INSERT INTO templates (id, owner_id, name, description, compiler, main_file, files, shared, created_at)
                 SELECT ?1, ?2, ?3, ?4, p.compiler, p.main_file, ?5, ?6, ?7 FROM projects p
                 WHERE p.id = ?8 AND (SELECT COUNT(*) FROM templates WHERE owner_id = ?2) < ?9",
                params![tid, user.id, name, description, files, shared, now(), pid, MAX_PER_USER],
            )
        })
        .await;
    if !matches!(saved, Ok(1)) {
        let _ = tokio::fs::remove_dir_all(&dst).await;
        saved?;
        return Err(AppError::conflict(format!(
            "you can save up to {MAX_PER_USER} templates; delete one first"
        )));
    }
    Ok(Json(json!({ "id": id })))
}

#[derive(Deserialize)]
pub struct EditReq {
    name: String,
    #[serde(default)]
    description: String,
    shared: bool,
}

pub async fn update(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    Json(req): Json<EditReq>,
) -> AppResult<Json<Value>> {
    let (name, description) = clean_text(&req.name, &req.description)?;
    let n = state
        .db(move |c| {
            c.execute(
                "UPDATE templates SET name = ?3, description = ?4, shared = ?5 WHERE id = ?1 AND owner_id = ?2",
                params![id, user.id, name, description, req.shared],
            )
        })
        .await?;
    if n == 0 {
        return Err(AppError::not_found());
    }
    Ok(Json(json!({ "ok": true })))
}

/// Deletes a template. Administrators can also delete shared ones. Projects created from it stay.
pub async fn remove(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    let tid = id.clone();
    let n = state
        .db(move |c| {
            c.execute(
                "DELETE FROM templates WHERE id = ?1 AND (owner_id = ?2 OR (shared AND ?3))",
                params![tid, user.id, user.is_admin],
            )
        })
        .await?;
    if n == 0 {
        return Err(AppError::not_found());
    }
    let _ = tokio::fs::remove_dir_all(saved_dir(&state, &id)).await;
    Ok(Json(json!({ "ok": true })))
}

/// The directories of a user's templates, to be deleted together with the account (whose rows the
/// database removes by itself).
pub async fn dirs_of(state: &SharedState, user: i64) -> AppResult<Vec<PathBuf>> {
    let ids: Vec<String> = state
        .db(move |c| {
            c.prepare("SELECT id FROM templates WHERE owner_id = ?1")?
                .query_map([user], |r| r.get(0))?
                .collect()
        })
        .await?;
    Ok(ids.iter().map(|id| saved_dir(state, id)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_builtin_has_its_files() {
        for b in &BUILTIN {
            let files: Vec<String> = builtin_files(b.id).map(|f| f.0).collect();
            assert!(files.iter().any(|f| f == b.main), "{}: {files:?}", b.id);
            for f in &files {
                assert_eq!(&crate::util::clean_rel_path(f).unwrap(), f);
            }
            let preview = Files::get(&format!("_previews/{}.webp", b.id)).is_some();
            assert_eq!(
                preview,
                b.kind != "markdown" && b.id != "blank",
                "preview of {}",
                b.id
            );
        }
        let listed: Vec<_> = BUILTIN.iter().map(|b| b.id).collect();
        for f in Files::iter() {
            let dir = f.split('/').next().unwrap();
            assert!(dir == "_previews" || listed.contains(&dir), "{f} is unused");
        }
    }

    /// The ids the API had before the gallery, used by clients and tests.
    #[test]
    fn original_ids_still_exist() {
        for (id, main) in [
            ("latex", "main.tex"),
            ("blank", "main.tex"),
            ("typst", "main.typ"),
            ("markdown", "index.md"),
        ] {
            assert!(BUILTIN.iter().any(|b| b.id == id && b.main == main));
        }
        assert!(BUILTIN.iter().any(|b| b.id == DEFAULT));
    }

    /// Compiles every LaTeX template with pdflatex (skipped when it is not installed).
    #[test]
    fn latex_templates_compile() {
        let pdflatex = |dir: &FsPath, program: &str, args: &[&str]| {
            std::process::Command::new(program)
                .args(args)
                .current_dir(dir)
                .stdin(std::process::Stdio::null())
                .output()
        };
        let root =
            std::env::temp_dir().join(format!("ll-templates-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&root).unwrap();
        if pdflatex(&root, "pdflatex", &["--version"]).is_err() {
            let _ = std::fs::remove_dir_all(&root);
            return;
        }
        std::thread::scope(|s| {
            for b in BUILTIN.iter().filter(|b| b.kind == "latex") {
                let dir = root.join(b.id);
                s.spawn(move || {
                    for (rel, data) in builtin_files(b.id) {
                        let full = dir.join(rel);
                        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
                        std::fs::write(full, data).unwrap();
                    }
                    let args = ["-interaction=nonstopmode", "-halt-on-error", "main.tex"];
                    let out = pdflatex(&dir, "pdflatex", &args).unwrap();
                    assert!(
                        out.status.success(),
                        "{}: {}",
                        b.id,
                        String::from_utf8_lossy(&out.stdout)
                    );
                });
            }
        });
        let _ = std::fs::remove_dir_all(&root);
    }
}
