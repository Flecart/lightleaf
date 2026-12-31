//! Stopping compiles, compile options, and what may be deleted from a build directory.
//!
//! Every compile request registers a [`Ticket`] for as long as it runs or waits. Pressing Stop
//! withdraws the caller's own requests: a waiting one returns at once, a running one has its
//! process group killed, which frees the build lock and the compile slot. Requests answered by
//! that same run (coalescing) get the same "stopped" result, naming who stopped it. A compile
//! somebody else started keeps running, because they are waiting for it; editors can stop those
//! too, but only by asking for it explicitly (`all`).

use crate::{
    auth::User,
    error::AppResult,
    files::walk,
    state::{Role, SharedState},
};
use axum::{
    Json,
    extract::{Path, State},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::HashMap,
    path::Path as FsPath,
    sync::{Arc, Mutex},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

struct Entry {
    id: u64,
    user_id: i64,
    cancel: CancellationToken,
    stopped_by: Arc<Mutex<Option<String>>>,
}

#[derive(Default)]
struct Inner {
    next: u64,
    projects: HashMap<String, Vec<Entry>>,
}

/// Compile requests that are running or waiting, per project.
#[derive(Default)]
pub struct Registry(Mutex<Inner>);

impl Registry {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Registers a request; it is forgotten when the ticket drops.
    pub fn register(&self, project: &str, user_id: i64) -> Ticket<'_> {
        let mut inner = self.lock();
        inner.next += 1;
        let id = inner.next;
        let cancel = CancellationToken::new();
        let stopped_by = Arc::default();
        inner
            .projects
            .entry(project.to_string())
            .or_default()
            .push(Entry {
                id,
                user_id,
                cancel: cancel.clone(),
                stopped_by: Arc::clone(&stopped_by),
            });
        Ticket {
            registry: self,
            project: project.to_string(),
            id,
            cancel,
            stopped_by,
        }
    }

    /// Cancels the user's requests in `project`, or everybody's with `all`. Returns how many
    /// were cancelled and how many are left.
    fn stop(&self, project: &str, user_id: i64, by: &str, all: bool) -> (usize, usize) {
        let inner = self.lock();
        let entries = inner.projects.get(project).map_or(&[][..], Vec::as_slice);
        let mut stopped = 0;
        for e in entries.iter().filter(|e| all || e.user_id == user_id) {
            if !e.cancel.is_cancelled() {
                *e.stopped_by.lock().unwrap_or_else(|p| p.into_inner()) = Some(by.to_string());
                e.cancel.cancel();
                stopped += 1;
            }
        }
        let left = entries.iter().filter(|e| !e.cancel.is_cancelled()).count();
        (stopped, left)
    }
}

pub struct Ticket<'a> {
    registry: &'a Registry,
    project: String,
    id: u64,
    pub cancel: CancellationToken,
    stopped_by: Arc<Mutex<Option<String>>>,
}

impl Ticket<'_> {
    pub fn budget(&self, deadline: Instant) -> Budget {
        Budget {
            deadline,
            cancel: self.cancel.clone(),
        }
    }

    /// The compile result sent to everyone whose request this ticket's run would have answered.
    pub fn stopped_result(&self, main: &str) -> serde_json::Value {
        let by = self
            .stopped_by
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
            .unwrap_or_default();
        json!({
            "status": "stopped",
            "stoppedBy": by,
            "durationMs": 0,
            "pdf": null,
            "issues": [],
            "log": format!("[Lightleaf] Compilation stopped by {by}.\n"),
            "synctex": false,
            "mainFile": main,
        })
    }
}

impl Drop for Ticket<'_> {
    fn drop(&mut self) {
        let mut inner = self.registry.lock();
        if let Some(v) = inner.projects.get_mut(&self.project) {
            v.retain(|e| e.id != self.id);
            if v.is_empty() {
                inner.projects.remove(&self.project);
            }
        }
    }
}

/// How long a compiler process may still run: until the deadline, or until somebody presses Stop.
#[derive(Clone)]
pub struct Budget {
    pub deadline: Instant,
    pub cancel: CancellationToken,
}

impl Budget {
    /// For runs that are not project compiles and have no Stop button, such as marked-up PDFs.
    pub fn until(deadline: Instant) -> Self {
        Budget {
            deadline,
            cancel: CancellationToken::new(),
        }
    }
}

/// Kills a compiler's whole process group unless disarmed. Dropping it covers a request that
/// disappears mid-compile (the browser tab was closed): `kill_on_drop` only reaches the direct
/// child, not the TeX engine that latexmk or folio started.
pub struct GroupKill(Option<u32>);

impl GroupKill {
    pub fn new(pid: Option<u32>) -> Self {
        GroupKill(pid)
    }

    pub fn disarm(&mut self) {
        self.0 = None;
    }

    pub fn kill(&mut self) {
        if let Some(pid) = self.0.take() {
            // keep: The shell's own `kill`: slim images (ours included) have no kill binary.
            let _ = std::process::Command::new("sh")
                .args(["-c", "kill -9 \"-$1\"", "sh", &pid.to_string()])
                .stderr(std::process::Stdio::null())
                .status();
        }
    }
}

impl Drop for GroupKill {
    fn drop(&mut self) {
        self.kill();
    }
}

/// Per-compile options, sent with each request and never stored in the project.
#[derive(Deserialize, Serialize, Clone, Copy, Default, Debug, PartialEq, Eq)]
#[serde(default)]
pub struct Options {
    /// Frames instead of images.
    pub draft: bool,
    /// Give up at the first error instead of producing a PDF that skips over it.
    pub halt: bool,
    /// Empty the build directory first.
    pub clean: bool,
}

impl Options {
    /// Drops the options `compiler` cannot honour. Only pdflatex has a draft mode and an error
    /// switch: folio has neither, Typst always stops at errors, and Markdown is rendered in
    /// process without a build directory worth cleaning.
    pub fn supported(self, compiler: &str) -> Self {
        let tex = compiler == "pdflatex";
        Options {
            draft: self.draft && tex,
            halt: self.halt && tex,
            clean: self.clean && compiler != "markdown",
        }
    }

    /// The part of the coalescing key that keeps differently built results apart.
    pub fn key(self) -> String {
        format!(
            "{}{}{}",
            if self.draft { "d" } else { "" },
            if self.halt { "h" } else { "" },
            if self.clean { "c" } else { "" }
        )
    }
}

/// Files of the last successful build, kept while a fresh one runs so the preview stays up, and
/// the token that keeps embedded pages reachable.
const KEEP: [&str; 5] = [
    ".output.pdf",
    ".output.main",
    ".output.log",
    ".embed-token",
    ".arxiv.zip",
];

/// Empties a build directory (the caller holds the build lock). Symlinks are unlinked, never
/// followed.
pub fn clean_build(build: &FsPath) -> std::io::Result<()> {
    let entries = match std::fs::read_dir(build) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        r => r?,
    };
    for e in entries {
        let e = e?;
        if KEEP.iter().any(|k| e.file_name() == *k) {
            continue;
        }
        if e.file_type()?.is_dir() {
            std::fs::remove_dir_all(e.path())?;
        } else {
            std::fs::remove_file(e.path())?;
        }
    }
    Ok(())
}

/// Extensions of files TeX reads back on the next run.
const AUX: [&str; 13] = [
    "aux",
    "toc",
    "lof",
    "lot",
    "out",
    "bcf",
    "bbl",
    "idx",
    "ind",
    "nav",
    "snm",
    "fls",
    "fdb_latexmk",
];

/// After a killed run, removes auxiliary files it may have left half-written: a truncated
/// `.aux` makes the next compile fail with an error that has nothing to do with the sources.
/// `sources` are the project's own files, which stay.
pub fn drop_partial_aux(build: &FsPath, sources: &std::collections::HashSet<String>) {
    for (rel, full, meta) in walk(build) {
        let ext = rel.rsplit('.').next().unwrap_or("");
        if meta.is_file() && AUX.contains(&ext) && !sources.contains(&rel) {
            let _ = std::fs::remove_file(full);
        }
    }
}

#[derive(Deserialize, Default)]
pub struct StopReq {
    /// Also stop compiles other people started (editors only).
    #[serde(default)]
    all: bool,
}

pub async fn stop(
    State(state): State<SharedState>,
    user: User,
    Path(id): Path<String>,
    body: Option<Json<StopReq>>,
) -> AppResult<Json<serde_json::Value>> {
    let all = body.is_some_and(|b| b.all);
    let min = if all { Role::Editor } else { Role::Viewer };
    state.require(&id, user.id, min).await?;
    let (stopped, left) = state.compiles.stop(&id, user.id, &user.name, all);
    Ok(Json(json!({ "stopped": stopped, "running": left })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_withdraws_own_requests_only_unless_all() {
        let r = Registry::default();
        let (a, a2, b) = (r.register("p", 1), r.register("p", 1), r.register("p", 2));
        let other = r.register("q", 1);
        assert_eq!(r.stop("p", 1, "Ann", false), (2, 1));
        assert!(a.cancel.is_cancelled() && a2.cancel.is_cancelled());
        assert!(!b.cancel.is_cancelled() && !other.cancel.is_cancelled());
        assert_eq!(a.stopped_result("m.tex")["stoppedBy"], "Ann");
        assert_eq!(r.stop("p", 1, "Ann", false), (0, 1));
        assert_eq!(r.stop("p", 1, "Ann", true), (1, 0));
        assert!(b.cancel.is_cancelled());
        drop((a, a2, b));
        assert_eq!(r.stop("p", 2, "Bob", true), (0, 0));
        assert_eq!(r.lock().projects.len(), 1);
    }

    /// The grandchild (TeX below latexmk or folio) has to die too.
    #[cfg(unix)]
    #[test]
    fn kills_the_whole_group() {
        use std::os::unix::process::CommandExt;
        let mut child = std::process::Command::new("sh")
            .args(["-c", "sleep 60 & echo $!; wait"])
            .process_group(0)
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        let mut out = std::io::BufReader::new(child.stdout.take().unwrap());
        std::io::BufRead::read_line(&mut out, &mut line).unwrap();
        assert!(line.trim().parse::<u32>().is_ok());
        let started = Instant::now();
        drop(GroupKill::new(Some(child.id())));
        child.wait().unwrap();
        // keep: The pipe reaches its end only once the grandchild holding it is gone.
        std::io::Read::read_to_string(&mut out, &mut line).unwrap();
        assert!(started.elapsed().as_secs() < 30);
    }

    #[test]
    fn options_depend_on_the_compiler() {
        let all = Options {
            draft: true,
            halt: true,
            clean: true,
        };
        assert_eq!(all.supported("pdflatex"), all);
        for c in ["folio", "typst"] {
            let o = all.supported(c);
            assert_eq!((o.draft, o.halt, o.clean), (false, false, true));
        }
        assert_eq!(all.supported("markdown"), Options::default());
        assert_ne!(all.key(), Options::default().key());
    }

    #[test]
    fn cleaning_keeps_the_last_result() {
        let d = std::env::temp_dir().join(format!("ll-clean-{}", std::process::id()));
        std::fs::create_dir_all(d.join("ch")).unwrap();
        for f in [
            ".output.pdf",
            ".embed-token",
            ".lightleaf-sources",
            "main.aux",
            "main.tex",
            "ch/one.aux",
            "ch/kept.bbl",
        ] {
            std::fs::write(d.join(f), "x").unwrap();
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink("/etc", d.join("link")).unwrap();
        drop_partial_aux(&d, &["ch/kept.bbl".to_string()].into());
        assert!(!d.join("main.aux").exists() && !d.join("ch/one.aux").exists());
        assert!(d.join("ch/kept.bbl").exists() && d.join("main.tex").exists());
        clean_build(&d).unwrap();
        let mut left: Vec<_> = std::fs::read_dir(&d)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        assert_eq!(left, [".embed-token", ".output.pdf"]);
        assert!(FsPath::new("/etc/passwd").exists());
        clean_build(&d.join("missing")).unwrap();
        std::fs::remove_dir_all(&d).unwrap();
    }
}
