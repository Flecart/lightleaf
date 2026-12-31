use rusqlite::Connection;
use std::path::Path;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name          TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    is_admin      INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen  INTEGER NOT NULL,
    ip         TEXT NOT NULL,
    user_agent TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    compiler   TEXT NOT NULL DEFAULT 'pdflatex',
    main_file  TEXT NOT NULL DEFAULT 'main.tex',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role       TEXT NOT NULL,
    PRIMARY KEY (project_id, user_id)
);
CREATE TABLE IF NOT EXISTS tokens (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used  INTEGER,
    -- Set for short-lived tokens issued to integrations (e.g. the reviewer): the token only
    -- works for this project and stops working at expires_at.
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    expires_at INTEGER
);
CREATE TABLE IF NOT EXISTS chat (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body       TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
-- Credentials for a project's external git remote. The token is sealed with the server key
-- (secrets.rs, context = project id); it never goes into the project's .git/config.
CREATE TABLE IF NOT EXISTS remote_credentials (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    host       TEXT NOT NULL,
    username   TEXT NOT NULL,
    secret     BLOB NOT NULL,
    set_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    updated_at INTEGER NOT NULL
);
-- Per-user preferences (prefs.rs), one opaque JSON object per key.
CREATE TABLE IF NOT EXISTS user_prefs (
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key        TEXT NOT NULL,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, key)
);
-- Word goals (wordcount.rs), one per project.
CREATE TABLE IF NOT EXISTS word_goals (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    words      INTEGER NOT NULL,
    kind       TEXT NOT NULL,
    scope      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
-- Comment threads on file ranges (comments.rs). The columns from `start` on are the anchor, see
-- comment_anchors.rs; `original` is the text that was selected when the comment was made.
CREATE TABLE IF NOT EXISTS comment_threads (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    path        TEXT NOT NULL,
    created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at  INTEGER NOT NULL,
    resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    resolved_at INTEGER,
    original    TEXT NOT NULL,
    detached    INTEGER NOT NULL DEFAULT 0,
    start       INTEGER NOT NULL,
    line        INTEGER NOT NULL,
    quote       TEXT NOT NULL,
    prefix      TEXT NOT NULL,
    suffix      TEXT NOT NULL,
    rival       INTEGER,
    doc_hash    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS comment_messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id  INTEGER NOT NULL REFERENCES comment_threads(id) ON DELETE CASCADE,
    user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    body       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    edited_at  INTEGER
);
-- In-app notifications (notifications.rs): `kind` is mention, reply or added.
CREATE TABLE IF NOT EXISTS notifications (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    actor_id   INTEGER REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,
    thread_id  INTEGER REFERENCES comment_threads(id) ON DELETE CASCADE,
    message_id INTEGER REFERENCES comment_messages(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    read_at    INTEGER
);
CREATE INDEX IF NOT EXISTS comment_threads_project ON comment_threads(project_id, path);
CREATE INDEX IF NOT EXISTS comment_messages_thread ON comment_messages(thread_id, id);
CREATE INDEX IF NOT EXISTS notifications_user ON notifications(user_id, id);
CREATE INDEX IF NOT EXISTS notifications_message ON notifications(message_id);
-- Labels on versions (history/log.rs). Before they existed a "label" was only the message of the
-- commit made by Save, so labels can now also be given to past versions and removed.
CREATE TABLE IF NOT EXISTS version_labels (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    sha        TEXT NOT NULL,
    name       TEXT NOT NULL,
    user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (project_id, sha, name)
);
-- The state of a project each user saw last (history/seen.rs): a git tree and the newest commit.
CREATE TABLE IF NOT EXISTS history_seen (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    tree       TEXT NOT NULL,
    head       TEXT,
    seen_at    INTEGER NOT NULL,
    PRIMARY KEY (project_id, user_id)
);
-- One user's private organisation of the project list (organize.rs).
CREATE TABLE IF NOT EXISTS project_flags (
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    pinned     INTEGER NOT NULL DEFAULT 0,
    archived   INTEGER NOT NULL DEFAULT 0,
    trashed_at INTEGER,
    PRIMARY KEY (user_id, project_id)
);
CREATE TABLE IF NOT EXISTS tags (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name    TEXT NOT NULL COLLATE NOCASE,
    color   TEXT NOT NULL,
    UNIQUE (user_id, name)
);
CREATE TABLE IF NOT EXISTS project_tags (
    tag_id     INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    PRIMARY KEY (tag_id, project_id)
);
-- Share links (share.rs): looked up by hash, shown to the owner from the sealed copy.
CREATE TABLE IF NOT EXISTS share_links (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    role       TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    sealed     BLOB NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, role)
);
-- Projects saved as templates (templates.rs); `files` is a JSON list of paths for the gallery.
CREATE TABLE IF NOT EXISTS templates (
    id          TEXT PRIMARY KEY,
    owner_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    description TEXT NOT NULL,
    compiler    TEXT NOT NULL,
    main_file   TEXT NOT NULL,
    files       TEXT NOT NULL,
    shared      INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS project_flags_project ON project_flags(project_id);
CREATE INDEX IF NOT EXISTS project_tags_project ON project_tags(project_id);
CREATE INDEX IF NOT EXISTS templates_owner ON templates(owner_id);
CREATE INDEX IF NOT EXISTS chat_project ON chat(project_id, id);
CREATE INDEX IF NOT EXISTS members_user ON members(user_id);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
"#;

pub fn open(path: &Path) -> anyhow::Result<Connection> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let conn = Connection::open(path)?;
    conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA temp_store=MEMORY; PRAGMA mmap_size=268435456;",
    )?;
    conn.execute_batch(SCHEMA)?;
    Ok(conn)
}
