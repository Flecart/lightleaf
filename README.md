# 🍃 Lightleaf

[![CI](https://github.com/Flecart/lightleaf/actions/workflows/ci.yml/badge.svg)](https://github.com/Flecart/lightleaf/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)

**A fast, lightweight, self-hosted collaborative LaTeX & Typst editor — with real git integration.**

Lightleaf gives you the Overleaf-style workflow (file tree · editor · live PDF preview · real-time
collaboration · history) in a **single ~10 MB Rust binary** with a SQLite database. Idle projects use no
memory, and a small VPS or a Raspberry Pi is enough to run it.

| | Overleaf CE | Lightleaf |
|---|---|---|
| Services to run | Node services + MongoDB + Redis | **one binary** (+ git + your TeX/Typst) |
| Idle RAM | ~1–2 GB | **~30–50 MB** |
| Git clone / push | Server Pro only | ✅ built in |
| Typst | ❌ | ✅ |
| GitHub/GitLab sync | Server Pro only | ✅ (any https remote) |

## Features

- **Overleaf-like UI** — file tree with drag & drop, CodeMirror 6 editor, PDF preview, resizable panes, editor/PDF/split layouts, light & dark themes.
- **Drop figures into the editor** — drag an image or PDF onto a `.tex`/`.typ` file (or paste a screenshot) and it
  is uploaded to the project's `figures/` folder (or next to the file) and included where you dropped it: a full
  `figure` with caption and label on an empty line, a bare `\includegraphics`/`#image` inside text. Dragging an
  image from the file tree inserts a reference without uploading.
- **Sections** — every heading (`\section{…}` and friends in LaTeX, `#` in Markdown, `=` in Typst) folds from
  the gutter, and hovering it shows **Fold**, **Copy** and **Cut** buttons that act on the whole section, heading
  and subsections included, so a section can be collapsed or moved in one go.
- **Search and replace in the whole project** (`Ctrl+Shift+F` / `Ctrl+Shift+H`) — with match case, whole words, regular
  expressions, include/exclude filters (`*.tex, chapters/`) and context lines. Unsaved edits are searched too, and a
  click jumps to the match. Replace shows a preview, lets you leave out single matches or files, keeps what
  collaborators type meanwhile, skips matches that changed since the preview, and saves versions before and after, so
  it can be undone from **History**. In regular expressions, `$1`, `${name}` and `$&` insert groups; any other `$` is kept.
- **Quick open and command palette** — `Ctrl+P` finds files by a few letters (`#` finds headings across the project,
  `:12` goes to a line, `>` runs a command); `Ctrl+Shift+P` or `F1` lists every action, the recently used first; and
  `Shift+F1` shows all keyboard shortcuts. On a Mac, use `⌘` instead of `Ctrl`.
- **Formatting toolbar** — headings, bold/italic/monospace, math, lists, quotes, links, citations and references,
  figures, tables and commenting out, in the syntax of the open file (LaTeX, Typst or Markdown). It folds into a menu in
  narrow panes, and **Aa** in the pane header hides it.
- **Symbol palette** (Ω, Ctrl+Alt+Y) — about 250 symbols by category or search ("tensor", "\otimes"), with the recently used
  ones first. Outside math a symbol gets its `$…$`. If a symbol, table or figure needs a LaTeX package that the document
  does not load, the editor says so and can add the `\usepackage`.
- **Table editor** — build a table as a grid, or put the cursor in an existing one and edit it: rows, columns,
  alignment, header, booktabs or grid lines, caption, label, and cells pasted from a spreadsheet or CSV. A table with
  parts that a grid cannot hold (`\multicolumn`, `\cline`, comments, …) is refused and left as it is. Saving only replaces
  the tabular, the caption and the label.
- **Figure dialog** — pick project images or upload new ones, set width, caption, label and placement, or arrange several
  side by side as subfigures.
- **Paste from Word, Google Docs and the web** — headings, bold, italics, lists, links, tables and KaTeX/Wikipedia math arrive as
  LaTeX, Typst or Markdown. *Use plain text* in the notice takes the conversion back; Ctrl+Shift+V always pastes plain
  text. A URL pasted over selected text makes it a link.
- **Your editor** — nine colour themes, font, line height, wrapping, relative line numbers, spell check language, a section
  heading that stays in view, and **Vim** (`:w` compiles) or **Emacs** key bindings. Settings are under the toolbar's
  sliders button and in **Account settings**, and follow your account.
- **Focus mode** (Ctrl+Alt+Z) — only the text, in a centered column, with optional typewriter scrolling, dimmed other
  paragraphs and full screen.
- **Real-time collaboration** — conflict-free editing with [Yjs](https://yjs.dev) CRDTs (server side: [`yrs`](https://github.com/y-crdt/y-crdt)), live cursors and selections, presence avatars, project chat.
- **LaTeX** — [folio](https://github.com/flecart/folio), a LaTeX compiler written in Rust and the default for new
  projects. It writes SyncTeX for PDF ↔ source jumps (see SyncTeX below). When folio cannot typeset
  a document, the compile fails and tells you to switch the project to pdflatex; Lightleaf never switches engines by
  itself. (On a server without pdflatex, folio's approximate PDF is shown instead.) `pdflatex` is still
  available (through `latexmk` when installed, otherwise an automatic bibtex/biber/makeindex rerun pipeline), but
  every pdflatex compile carries a warning to switch to folio. XeLaTeX, LuaLaTeX and Tectonic are **not supported**:
  imported projects that ask for them get folio (or pdflatex) and an "incompatible" note, and a project still set to one
  of them is told to switch when it compiles.
- **Typst** — first-class support, with syntax highlighting and an outline.
- **Markdown** — for notes and simple blogs: every `.md` file is a page, previewed as HTML next to the editor (no
  compiler to install). Pages link with `[[wiki links]]` (`[[page]]`, `[[page|label]]`, `[[page#heading]]`,
  `![[image.png]]`, resolved like Obsidian: relative path, project root, then any file of that name) or ordinary
  links such as `[text](posts/other.md#heading)`. Under each page the preview lists the pages it **links to** and the
  pages that **link back** to it; broken links appear as warnings in the log. Source and preview jump both ways like
  SyncTeX (arrows, **Ctrl+Alt+J**, double-click), and the AI edit markup below works in `.md` files too. CommonMark
  plus tables, footnotes, task lists, strikethrough and YAML front matter (`title:` names the page); math is shown as
  TeX source. Distill-style citations (`<d-cite key="a,b"></d-cite>`, as in al-folio blogs) are numbered with the
  entry on hover and listed under **References** at the end of the page. The entries come from the `.bib` file named by
  `bibliography:` in the front matter, looked up from the page's folder upwards and then in `assets/bibliography/`.
  Pandoc `[@key]` and `\cite{…}` are not handled. Unknown keys and a missing bibliography show as warnings. Zips and
  git repositories with Markdown but no LaTeX or Typst sources import as Markdown projects.
- **Error log** — parsed errors, warnings and bad boxes, clickable to jump to the line; inline diagnostics in the editor.
  Nearly 50 common messages come with a plain explanation and a suggested fix, and a command or environment from a
  well-known package that is not loaded gets an **Add \usepackage{…}** button. Repeats are grouped, levels can be
  filtered, and the raw log can be searched and copied.
- **Compile menu** (next to Recompile) — auto compile, **draft mode** (frames instead of images), **stop on first error**
  and **recompile from scratch** (empties the build directory first). Draft mode and stop on first error exist for
  pdflatex only: folio has neither, and Typst never writes a PDF with errors. No option changes your sources. **Stop**
  ends the compile you are waiting for and tells everyone who shared it; editors can also stop compiles that
  collaborators started. Hovering the compile time lists the times of this session.
- **Output files and arXiv export** — download any file a compile wrote (`.log`, `.aux`, `.bbl`, `.synctex.gz`, …).
  **Menu → For arXiv…** makes a zip with the files the paper uses and its `.bbl`, optionally without comments, compiles
  the result on its own with pdflatex and lists what to fix before submitting. It needs pdflatex on the server; without
  it, the zip has neither a `.bbl` nor a check.
- **Word count** — a status bar below the editor shows the cursor position and live word counts of the file and the
  selection. **Menu → Word count** counts the whole document through its included files, by section and by file, with
  text, headings, captions, footnotes and formulas apart (LaTeX, Typst and Markdown; `%TC:ignore` … `%TC:endignore`
  leaves a passage out). A project can have a word goal or limit, shown as progress to all its members.
- **PDF viewer** — selectable text; find (**Ctrl+F** with the PDF focused) that sees through line breaks, hyphenation,
  ligatures and accents; clickable links with back/forward (**Alt+←/→**) and a preview of the citation, figure or
  equation on hover; contents and thumbnails; fit width/page, Ctrl+wheel and pinch zoom, rotation, two-page and book
  spreads. Zoom and position are remembered per project, and a recompile neither moves nor blanks the page. Dark
  (photos keep their colours) and sepia pages, independent of the app theme. Only pages near the view are drawn, so
  long theses stay smooth.
- **Present, detach, compare** — full-screen slides for beamer with overlay steps, laser pointer, timer and black
  screen (**P** with the PDF focused, **?** for the keys); the PDF in a separate window for a second monitor, updated on
  every compile, with double-click back to the source in the editor tab; *Compare with previous compile* shows the
  pages that changed, side by side or overlaid, for the last few compiles of the tab. *Follow the cursor* (⋮ menu)
  scrolls the PDF to the cursor's text after each compile.
- **SyncTeX** — jump between source and PDF both ways: the arrows on the divider between editor and PDF (→ shows the
  cursor's position in the PDF, ← goes to the code for the part of the PDF in view), **Ctrl+Alt+J** (⌘⌥J on macOS)
  from the cursor, or a double-click on the PDF. Typst projects get the same jumps by matching the PDF text against
  the sources (the Typst CLI writes no SyncTeX data).
- **Compile the open file** — if the file you are editing is a document of its own, the preview shows that file instead
  of the main document. For Typst, that means no other `.typ` file imports or includes it; for LaTeX, it means the file
  has a `\documentclass`. Chapters, libraries and other files fall back to the main document.
- **AI edit markup** — `\AIadd[tag]{…}`, `\AIdel[tag]{…}`, `\AIdelmoved[tag]{where}{…}` and `\AInote[tag]{…}` are
  highlighted in the editor with ✓/✗ buttons to accept or reject each one, plus *Accept all* / *Reject all*. In
  Markdown files the same macros work (there `%` is plain text, not a comment), and the preview shows them as
  insertions, deletions and notes. `\ANG[tag]{…}` comments are highlighted too and can be resolved with ✓. Which
  macros are highlighted is configurable per account under **Account settings → Review markup**. Each rule gives a
  macro name, an action (`add`, `del`, `delmoved`, `note` or `comment`), a label and colours, so you can add your
  own comment or edit macros. The defaults are the AI macros and `\ANG`. These settings only affect the editor: the
  Markdown preview renders only the built-in AI macros.
- **LaTeX snippets** — a port of the Obsidian [Latex Suite](https://github.com/artisticat1/obsidian-latex-suite) plugin for `.tex` and Markdown files: auto-expanding snippets (`@a` → `\alpha`, `//` → `\frac{}{}`, `a1` → `a_{1}`, …) with tabstops, autofraction (`x/` → `\frac{x}{}`), Tab to leave brackets and math, `&` / `\\` shortcuts in matrix and `align` environments, and auto-sized brackets. Math is detected from `$…$`, `$$…$$`, `\(…\)`, `\[…\]` and the display environments, so snippets stay out of text, comments, verbatim and `\label{…}`-style arguments. In Markdown only `$…$` and `$$…$$` count as math, and code spans and fenced code blocks are left alone. Math delimiters close themselves as you type: `$…$` (also in Typst), `\(…\)`, `\[…\]`, `\{…\}` and `\left( … \right)`. Snippets are edited in **Account settings** in Latex Suite's own syntax, and an Obsidian `data.json` can be imported or exported as is (function replacements are not supported; conceal is not ported).
- **Project-wide completion** — `\ref` and friends list the labels of every file with their heading, caption or
  equation; `\cite` searches keys, authors, titles and years; your own commands and environments complete with their
  arguments, as do those of the packages the document loads; also packages, classes, `\input`, `\includegraphics` and
  `.bib` paths. Typst gets labels, citations, `#let` names and paths. Tab moves through the arguments like in any snippet.
- **Go to definition, references, rename** — **F12** or **Ctrl+click** (⌘-click) on a reference, citation, command or
  `\input` opens where it is defined, **Alt+←** (Ctrl+- on macOS) goes back, **Shift+F12** lists every use, and **F2**
  renames a label, citation key, command or environment in all files of the document at once, also while others are
  typing in them. Macros of your own that wrap `\ref`, `\cite` or `\label` are understood.
- **Hover cards** — the equation behind a `\ref`, the full reference behind a `\cite`, a thumbnail for a figure, the
  definition of a command. The equation at the cursor is previewed as you type, with your own macros (KaTeX).
- **Checks without compiling** — a Problems panel and dotted marks for undefined and duplicate labels and citations,
  missing files, unbalanced environments, braces and `$`, broken BibTeX, plus typographic remarks (`...`, straight
  quotes, missing `~`) with one-click fixes, and unused labels and entries. Rules stay silent when they cannot be sure.
  Everything can be switched off under **Problems → Options**.
- **Bibliography panel** — search and sort the entries of all `.bib` files, cite at the cursor, add and edit entries in
  a form, paste BibTeX, find duplicates (and merge them, citations included), missing fields and uncited entries, tidy
  the layout. It makes no network requests.
- **Auto-compile**, outline of the file or of the whole document across `\input`, browser spell-check.
- **Git integration**
  - every project *is* a git repository: `git clone http://your-host/git/<project-id>`
  - pushes go live for everyone who has the project open
  - web edits are committed automatically (attributed to whoever made them, with `Co-authored-by` trailers) whenever someone pulls
  - push, pull or one-click **Sync** with an external remote: Overleaf (paste the project's git URL and an Overleaf git
    token), GitHub, GitLab, Gitea, … Tokens are stored encrypted, never in the project
- **Version history** — the **History** panel lists versions by day, with authors, labels and change counts.
  - Compare a version with the one before, any two versions, or a version with the current state (unsaved edits
    included). Changed words are highlighted inline, as a unified diff or side by side; images are shown before and
    after. `n` / `p` jump between changes.
  - Filter by author, label, text or file (**File history** in the file tree's context menu, followed across renames);
    add and remove labels on any version, browse the project's files at a version or download it as a zip.
  - Restore the project, a file, or **revert a single change** while keeping everything edited since.
  - **Marked-up PDF** of the differences for LaTeX projects, made with `latexdiff` when it is installed and with a
    cautious built-in markup otherwise.
  - **Authors** above the editor shows who last changed each line, and a banner tells you what others changed since you
    last looked.
- **Overleaf-compatible zips** — upload a zip from Overleaf's *Download → Source* (or arXiv, or any project folder). The main document is found using Overleaf's rules, and the TeX engine is detected from `% !TEX program`, `latexmkrc` or packages such as `fontspec`. Exports use Overleaf's layout, so they upload straight back to Overleaf.
- **Sharing** — invite collaborators as editors or viewers, or turn on a **share link** (one for viewing, one for
  editing; off by default, resettable at any time). Whoever opens a link logs in, confirms, and becomes a member. The
  owner can change roles, which takes effect in open editors at once, and **transfer ownership** to a member. The
  share links and the stored git remote token do not carry over to the new owner.
- **Organised dashboard** — coloured **tags**, pinned projects, an **archive** and a **trash**, with filters, sorting,
  search and multi-select for bulk tagging, archiving, trashing and downloading (one zip, a folder per project). All of
  this is your private view: other members see no change. Nothing is purged automatically; only **Delete forever** in
  the trash (owner only, after a confirmation) deletes a project, and members who are not the owner **leave** instead.
- **Templates** — **New Project → New from template** offers previews of an article, a two-column paper, a thesis,
  slides, a poster, a problem set, a lab report, a CV, a letter, Typst papers and Markdown sites. Save any project **as a
  template** (project menu or dashboard), for yourself or shared with everybody on the server.
- **Comments** — select text and press **Ctrl+Alt+M** (or the *Comment* button that appears) to start a thread, with
  replies, editing, resolve/reopen and `@name` mentions with completion. Comments live in the database, never in the
  source. The panel lists the open file or all files, by open or resolved, and follows the cursor. A comment stays on
  its text while others edit, across restarts, git pushes, restores and renames. If its text is deleted it is marked
  *Text deleted* rather than moved to a similar passage; it attaches again when the text comes back, or to a new
  selection. **Viewers can comment too**: they reply everywhere, resolve their own threads and delete what only they
  wrote. Resolving or deleting other threads needs edit rights. Copies of a project start without its comments.
- **Notifications** — the bell on the dashboard and in the editor shows mentions, replies in threads you take part in
  and projects you were added to (in the app only, no email). It updates live in open projects.
- Zip import/export (drag a zip onto the dashboard), project copy, image/PDF previews, personal git access tokens, simple admin panel.

## Quick start

### Docker (recommended)

```bash
git clone https://github.com/Flecart/lightleaf && cd lightleaf
docker compose up -d --build      # → http://localhost:8080, data in ./data
```

No configuration is needed to start; to change settings, `cp .env.example .env` and edit it. The container runs as
UID/GID 1000 so it can write the bind-mounted `./data`; if your user has another ID, set `LIGHTLEAF_UID=$(id -u)` and
`LIGHTLEAF_GID=$(id -g)` in `.env`.

Then create your administrator account **on the server** (sign-up is closed by default, and the admin account can never be
claimed over the network):

```bash
docker compose exec lightleaf lightleaf user add --admin you@example.com   # prints a random password
```

Alternatively set `LIGHTLEAF_ADMIN_EMAIL`/`LIGHTLEAF_ADMIN_PASSWORD` in `.env`. See [Accounts and sign-up](#accounts-and-sign-up).

**HTTPS with automatic certificates.** Point DNS at the server and set in `.env`:
`LIGHTLEAF_DOMAIN`, `LIGHTLEAF_SECURE_COOKIES=true`, `LIGHTLEAF_TRUST_PROXY=true` and `LIGHTLEAF_PORT=127.0.0.1:8080`
(so the app is only reachable through the proxy), then run:

```bash
docker compose --profile https up -d --build
```

This starts a bundled Caddy proxy on ports 80/443 that fetches Let's Encrypt certificates and proxies WebSockets.

**What the image contains:** Lightleaf, git, Typst and folio (about 525 MB). Documents that folio cannot compile
need pdflatex, chosen in the project's settings: set `LIGHTLEAF_TEXLIVE=true` in `.env` and run `docker compose up -d --build` to add TeX Live
(recommended + extra + science + recommended fonts + XeLaTeX/LuaLaTeX + biber + latexmk; about 1.5 GB). folio is
published for amd64 only, so arm64 images always contain TeX Live instead. To choose the TeX packages yourself:

```bash
docker build --build-arg TEXLIVE=true --build-arg TEX_PACKAGES="texlive-latex-recommended latexmk" -t lightleaf:slim .
LIGHTLEAF_IMAGE=lightleaf:slim docker compose up -d
```

**Hardening:** the container runs as an unprivileged user with all capabilities dropped, `no-new-privileges`, a pids limit
and a memory limit. `tini` is PID 1, so killed compiler processes are reaped.

**Backups:** everything (SQLite database + one git repository per project) lives in `./data` (or
`LIGHTLEAF_DATA_DIR`). Stop the container or use `sqlite3 data/lightleaf.db .backup` for a consistent copy:

```bash
docker compose stop lightleaf && tar czf lightleaf-backup.tgz -C data . && docker compose start lightleaf
```

**Upgrading:** `git pull && docker compose up -d --build`. Pushing a `v*` tag also publishes a multi-arch
(amd64/arm64) image to GHCR through `.github/workflows/docker.yml`.

**Which version is running?** The user menu (top right) ends with the version and, if the build recorded it, the git
commit. The commit links to GitHub's list of newer commits; an empty list means you are up to date. `lightleaf --version`
prints the same. To record the commit, set `LIGHTLEAF_REVISION=$(git rev-parse HEAD)` in the environment of
`cargo build`, or pass it as a Docker build argument: `docker compose build --build-arg LIGHTLEAF_REVISION=$(git rev-parse HEAD)`.

### Bare metal

Requirements: `git`, and whichever compilers you want (`folio`, `pdflatex`, `latexmk`, `typst`, `synctex`). Lightleaf detects them on start-up
(by name on `PATH`; for folio, symlink or install its `folio` binary there).

```bash
# build
(cd frontend && npm install && npm run build)
cargo build --release
# run
LIGHTLEAF_DATA=/var/lib/lightleaf ./target/release/lightleaf
```

Put it behind a reverse proxy for TLS. The proxy has to forward WebSockets for `/api/projects/*/ws`. With Caddy that is just:

```
latex.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

## Configuration

All configuration is done with environment variables:

| Variable | Default | Description |
|---|---|---|
| `LIGHTLEAF_BIND` | `0.0.0.0:8080` | Listen address |
| `LIGHTLEAF_DATA` | `./data` | Data directory (SQLite DB, project repos, build dirs) |
| `LIGHTLEAF_SIGNUP` | `closed` | `closed` = no self-registration (admins create accounts) · `local` = self-registration only from the server machine itself · `open` = anyone can register |
| `LIGHTLEAF_ADMIN_EMAIL` / `LIGHTLEAF_ADMIN_PASSWORD` | – | Create an admin account on start-up if it doesn't exist |
| `LIGHTLEAF_MAX_COMPILES` | `min(cpus, 4)` | Maximum concurrent compiles (the rest are queued) |
| `LIGHTLEAF_COMPILES_PER_USER` | `2` | Compiles one user may have running or queued at once |
| `LIGHTLEAF_COMPILES_PER_MINUTE` | `30` | Compiles one user may run per minute (requests served from a coalesced compile do not count) |
| `LIGHTLEAF_COMPILE_TIMEOUT` | `90` | Seconds before a compile is killed |
| `LIGHTLEAF_COMPILE_WRAPPER` | – | Command prefix used to sandbox compilers, e.g. `firejail --quiet --net=none` |
| `LIGHTLEAF_MAX_UPLOAD_MB` | `50` | Max upload size |
| `LIGHTLEAF_MAX_PROJECTS` | `0` (unlimited) | Projects one user may own |
| `LIGHTLEAF_MAX_PROJECT_MB` | `0` (unlimited) | Maximum size of a project's files (excluding git history), enforced on uploads and zip imports |
| `LIGHTLEAF_SECURE_COOKIES` | `false` | Set to `true` when served over HTTPS (also enables HSTS) |
| `LIGHTLEAF_TRUST_PROXY` | `false` | Use the client IP from `X-Forwarded-For` (set to `true` **only** behind your own reverse proxy) |
| `LIGHTLEAF_SESSION_DAYS` | `30` | Maximum session lifetime |
| `LIGHTLEAF_SESSION_IDLE_DAYS` | `14` | Sessions unused for this long are logged out |
| `LIGHTLEAF_SOURCE_URL` | repository URL | "Source code" link shown in the UI (AGPL §13 — point it at your fork if you modify Lightleaf) |
| `LIGHTLEAF_SITE_NAME` | `Lightleaf` | Name shown in the UI |
| `LIGHTLEAF_SECRET_KEY` | `$LIGHTLEAF_DATA/secret.key` | 64 hex characters (`openssl rand -hex 32`) used to encrypt stored remote tokens and share links. Without it, a key file is created on first start with mode 0600; setting it here keeps the key out of the data directory and its backups. Changing it makes stored tokens unreadable (owners must enter them again), and share links keep working but must be reset to be shown again |
| `LIGHTLEAF_METRICS_TOKEN` | – | Allows scraping `/metrics` from other machines with `Authorization: Bearer <token>` (it is always reachable from the server itself) |
| `LIGHTLEAF_LOG_FORMAT` | `text` | `json` writes one JSON object per log line |
| `RUST_LOG` | `lightleaf=info` | Log level |

## Accounts and sign-up

Who can create an account is set with `LIGHTLEAF_SIGNUP`:

| Mode | Who can register in the browser |
|---|---|
| `closed` (default) | Nobody. Admins create accounts in **Admin** or with the CLI below. |
| `local` | Only requests made on the server machine itself, e.g. through an SSH tunnel: `ssh -L 8080:localhost:8080 server`, then open `http://localhost:8080`. A request counts as local when it comes from a loopback address, carries no proxy headers (`X-Forwarded-For`, `Forwarded`, …) and is addressed to `localhost`. A reverse proxy on the same machine must therefore add `X-Forwarded-For` (Caddy and Traefik always do; with nginx add `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`). In Docker, requests never look local; use the CLI. |
| `open` | Anyone who can reach the server. |

The **first** account becomes the administrator, so it can only be created from the server (CLI, `LIGHTLEAF_ADMIN_*`
variables, or a local request), never by whoever reaches a fresh install first.

### Command-line account management

Run on the server (in Docker, prefix with `docker compose exec lightleaf`). It reads the same `LIGHTLEAF_DATA` as the
server and is safe to use while the server is running.

```bash
lightleaf user add <email> [--name NAME] [--admin] [--password-stdin]   # create an account
lightleaf user passwd <email> [--password-stdin]                        # reset a password (logs the user out everywhere)
lightleaf user admin <email> on|off                                     # grant/remove admin rights
lightleaf user logout <email>                                           # end all of the user's sessions
lightleaf user list                                                     # list accounts
```

Without `--password-stdin` a random 20-character password is generated and printed. With it, the password is read from
standard input: `echo 'correct horse battery' | lightleaf user add bob@example.com --password-stdin`.

## Using git

1. Create a token in **Account & git tokens**.
2. Open a project → **Git** to copy the clone URL.
3. Clone it, using the token as the password (any username):

```bash
git clone http://localhost:8080/git/9f0c…e1 my-paper
cd my-paper
# edit, commit
git push            # collaborators see the change instantly in their editor
git pull            # includes everything typed in the web editor
```

Tip: `git config credential.helper store` saves the token so you are not asked again.

**External remotes:** in the Git dialog the project owner can set a remote such as
`https://<token>@github.com/you/paper.git` and then push or pull with one click. Merge conflicts are not resolved
automatically — if a pull conflicts it is aborted and nothing changes.

## Architecture

```
┌──────────── browser ─────────────┐        ┌────────────────── lightleaf (Rust) ───────────────────┐
│ Preact UI · CodeMirror 6 · Yjs   │  HTTP  │ axum router ── auth (argon2, sessions) ── SQLite (WAL)│
│ PDF.js viewer                    │◄──────►│   │                                                    │
│                                  │   WS   │   ├─ collab hub: one room per open project,           │
│                                  │◄──────►│   │   one yrs CRDT doc per open file (in-memory only  │
└──────────────────────────────────┘        │   │   while in use; flushed to disk every 2 s)        │
┌──────────── git client ──────────┐  HTTP  │   ├─ git smart-HTTP (git upload-pack/receive-pack)    │
│ git clone / pull / push          │◄──────►│   ├─ compile queue (semaphore) → latexmk / typst …    │
└──────────────────────────────────┘        │   └─ embedded static frontend (rust-embed)            │
                                            └─────────────── data/projects/<id>  (git working trees)┘
```

- **Storage is plain files.** Each project is an ordinary git repository under `data/projects/<id>`, so backups are just `rsync`/`restic` of the data directory.
- **Builds are isolated from sources.** Sources are mirrored incrementally to `data/build/<id>`, so aux files never end up in git and reruns stay fast.
- **The WebSocket protocol is small and binary:** `[type u8][path_len u16][path][payload]`, carrying Yjs sync, update and awareness messages. Each document has an *epoch*, so clients resync safely if the server reloads a document (for example after a `git push`).
- **Concurrency.** A per-project async lock serialises disk-level operations (flush, commit, push, restore, build sync), so a `git push` never races with editor writes.

### Project layout

```
src/
  main.rs       router & startup           collab.rs   real-time CRDT rooms
  reviewer.rs   optional proxy to the AI review service (reviewer/)
  auth.rs       users, sessions, tokens    compile.rs  LaTeX/Typst, log parsing, SyncTeX
  markdown.rs   Markdown pages, wiki links and backlinks, inert HTML
  projects.rs   projects, sharing, chat    git.rs      smart HTTP, commits
  history/      timeline, comparisons, blame, reverts, marked-up PDFs, last-seen versions
  files.rs      file tree, upload, zip     assets.rs   embedded frontend
  overleaf.rs   Overleaf zip import/export, main-file & engine detection
reviewer/       lightleaf-reviewer: separate AI review service (own crate, image and README)
frontend/src/
  pdf/          PDF viewer parts: page layout, search, links, presentation, compare, detached window
  editor/       EditorPage, CodeEditor, PdfViewer, MarkdownPreview, FileTree, Panels, socket (Yjs client), lang
  review/       AI review dialog (lazy-loaded, isolated by an error boundary)
  pages/        dashboard, auth, settings, admin
```

## Development

```bash
cargo run                                  # backend on :8080 (serves the last frontend build)
cd frontend && npm install && npm run dev  # Vite on :5173, proxies /api and /git to :8080
cargo test
```

### Tests and lint

```bash
cargo test --workspace         # unit tests of lightleaf, lightleaf-reviewer and xtask
cargo xtask lint               # clippy tiers + comment rule; exits 1 on a mandatory finding
cargo xtask lint --fix-comments  # delete refused comments (only when the code stays identical)
cargo xtask lint --list-comments # every plain comment with its verdict
```

- **Mandatory** (errors) in the core crates, `lightleaf` and `lightleaf-reviewer`: rustc warnings,
  `clippy::correctness`, `clippy::suspicious`, and the comment rule.
- **Advisory** (warnings, never failing): `clippy::style`, `complexity`, `perf` and `pedantic`
  everywhere, and all findings in other crates (`xtask`).
- **Comment rule:** plain `//` and `/* */` comments are refused. Explanations belong in doc comments
  (`///`, `//!`), which always stay. Also allowed: `// SAFETY:`, `// TODO(name):`, SPDX/license
  headers, `// @generated`, and `// keep:` for a load-bearing comment (a security reason, a
  non-obvious invariant, an attribution, or a constraint from an external system). In a block of
  consecutive `//` lines, the marker on the first line covers the block.

Browser tests (Playwright, headless Chromium) drive the real app against a throwaway server with a fresh data
directory. Build the frontend and the binary first:

```bash
(cd frontend && npm run build) && cargo build
cd e2e && npm install && npx playwright install chromium
npm test                       # LIGHTLEAF_BIN=… to test another binary, E2E_PORT=… to move off :18181
```

Tests that need a compiler skip themselves when it is not installed.

CI runs `cargo fmt --check`, `cargo xtask lint`, `cargo test --workspace` and the browser tests.

## AI review (optional)

A separate service, [`lightleaf-reviewer`](reviewer/README.md), can review your paper with a team of AI reviewers
(abstract, method, results, writing, LaTeX, figures, venue fit, …). It writes their comments **into the LaTeX
source** as `\AI[Results, warning]{…}`, so they show up in the PDF next to the text they're about. There's
no comment database: comments are git history, can be reverted, removed in one click, or hidden with
`\usepackage[hide]{lightleaf-comments}`.

It also has a **reference check** that verifies every cited reference against Semantic Scholar and flags
fabricated, wrong or undefined ones next to the `\cite`. The default review methodology is a port of
[PaperMentor](https://github.com/jiarui-liu/overleaf) with its writing guides. Claude and OpenAI-compatible models
are supported.

It's fully isolated: a separate process and container that touches projects only through git, using a short-lived
token scoped to one project. Leave `LIGHTLEAF_REVIEWER_URL` unset and the feature doesn't exist. If the
reviewer is down, only the Review dialog notices. Enable it with `docker compose --profile review up -d` (see
[reviewer/README.md](reviewer/README.md) for every deployment option and setting).

## Scaling

A single process comfortably serves about 1000 concurrent editors; compiling is the only real CPU cost. See
[docs/SCALING.md](docs/SCALING.md) for the capacity model, deployment designs for a public instance (one machine →
stateless compile workers → sharded monolith), and [tools/loadtest](tools/loadtest/README.md) to measure your own
server.

## Security notes

- TeX runs with restricted shell escape (`shell_escape=p`) and paranoid file access (`openin_any=p`, `openout_any=p`), so pdfLaTeX/XeLaTeX documents cannot read or write files outside the project. **LuaLaTeX is the exception:** its Lua interpreter can read files on its own, so the read restriction does not apply to it. Typst is sandboxed to the project root.
- For untrusted users, also sandbox the compilers with `LIGHTLEAF_COMPILE_WRAPPER` (for example `firejail` or `bwrap` with networking disabled), or run the container with a read-only root filesystem.
- Passwords are hashed with Argon2id (at most 4 hashes run at once, so a login flood cannot exhaust memory). Session and git tokens are stored only as SHA-256 hashes.
- Logins are rate limited: 10 failed attempts per account per 15 minutes, and 30 failed logins or registrations per client IP per 10 minutes. Unknown emails take as long to reject as wrong passwords, so accounts cannot be discovered by timing.
- Sessions expire after `LIGHTLEAF_SESSION_DAYS`, or earlier after `LIGHTLEAF_SESSION_IDLE_DAYS` without use. Users can see and revoke their sessions in **Account settings**. Changing or resetting a password logs out every other session.
- State-changing API requests from other sites are rejected (`Origin` / `Sec-Fetch-Site` checks on top of `SameSite=Lax` cookies). The app is served with a strict Content-Security-Policy, `X-Frame-Options`, `nosniff` and, over HTTPS, HSTS.
- Uploaded files are served sandboxed (`CSP: sandbox`), and HTML/XML/JS uploads are served as plain text, so a collaborator cannot run scripts in your session by uploading a malicious file.
- Files generated by a compile are only served from the listing of the build directory, as attachments with an inert content type. Dot files (such as the embed token) and symlinks are never listed. Everyone with access to a project can download them, as they can the sources.
- The Markdown preview is inserted into the app's page, so the server renders it inert: raw HTML in a page is shown as text (except a few formatting and list tags, rebuilt with only a plain `class`; `<a href>` links, checked like Markdown links; and `<iframe>`s of project files), links are limited to `http(s):`, `mailto:` and project files (others, such as `javascript:`, are removed with a warning), images to project files, `http(s):` and `data:image/`, and every generated id is prefixed with `md-`. Bibliography entries are shown as escaped plain text, with only `http(s)` URLs (or a DOI) linked. The app's CSP is a second line of defence (no inline scripts), and it also keeps external images from loading in the preview.
- An `<iframe>` in a Markdown page is shown as an empty frame with a **▶ Run** button, so figures and animations only start when the viewer asks (a started figure keeps running across recompiles). It shows a project file through `/api/projects/<id>/embed/<token>/<path>`, with its real content type, so HTML figures and their scripts run. The frame is sandboxed without `allow-same-origin` (attribute and `CSP: sandbox allow-scripts`), so its scripts get an opaque origin, no cookies and no access to the app or the API as the viewer, and may load only other project files. Because the frame sends no cookie, the random per-project token in the URL is the credential: anyone who has the URL can read the project's files. The token is kept in the project's build directory; delete `.embed-token` there and recompile to rotate it.
- Project search runs user-supplied regular expressions with a linear-time engine (no backtracking), and limits the compiled size of a pattern, the time (3 s), the bytes read, the length of a line and the number of matches per request, with one search at a time per user and four on the server.
- Snippet and review markup settings are stored per account as opaque JSON (at most 256 KiB each). The browser parses the snippet file as data and never evaluates it, so a snippet file cannot run code, and there is no `unsafe-eval` in the CSP. Review markup rules are validated in the browser (macro names are letters only, colours are hex) before they reach the editor's patterns and styles.
- Comments and notifications are only served to people who can open the project; leaving a project also hides its notifications. Comment text is plain text (at most 5000 characters), always shown escaped. A project holds at most 2000 threads of 500 messages, and each user's newest 200 notifications are kept.
- Share links are off until the owner turns them on. A link carries a 256-bit random token in the URL fragment (`#/join/…`), which browsers never send to a server or in a `Referer`; the app sends it in request bodies, so it stays out of access logs. The database holds its SHA-256 hash and a copy encrypted under `LIGHTLEAF_SECRET_KEY` (or `secret.key`), so that the owner can copy the link again; a leaked database alone reveals no working link. Visitors must be logged in and confirm, become ordinary members with the link's role, and never lose a higher role they already have. Unknown, replaced and disabled links all get the same answer, and an account is blocked for up to 10 minutes after 20 invalid tokens. Resetting or disabling a link does not remove people who joined with it, and a removed member who still knows an active link can use it again, so the Share dialog offers to reset the links after a removal.
- Removing a member or changing their role applies to their open connections immediately. Transferring ownership deletes the stored git remote token (it is the former owner's, and a new owner could point it at other repositories on the same host) and all share links; the former owner stays as an editor.
- A template shared on the server can be read by every account. Sharing one is an explicit choice, and administrators can delete shared templates.
- Repositories check out symlinks as plain files (`core.symlinks=false`), and git hooks are disabled.
- History requests accept only hexadecimal revisions and cleaned project paths, which git gets as literal paths after `--`, so neither can be read as an option or a pattern. Viewers can read the history (including marked-up PDFs) but not restore, revert or label. Marked-up PDFs are built in a scratch copy below the build directory, with the same slots, limits, timeout and `LIGHTLEAF_COMPILE_WRAPPER` as other compiles (`latexdiff` runs in the wrapper too, without `--flatten`, which would follow `\input` outside the project).
- External remotes are limited to `http(s)://`, and a token is only ever sent over `https://`. Remote tokens (e.g. an Overleaf git token) are never written into the project (where a compiled document could read them): they are stored in the database encrypted with ChaCha20-Poly1305 under `LIGHTLEAF_SECRET_KEY` (or `secret.key`), bound to their project, never returned by the API, and dropped when the remote's host changes. Git gets them through an environment-only credential helper that answers only for that host, with the server user's own credential helpers disabled, and git output is redacted before it is shown or logged. Only the owner can set a remote; editors can sync with it, using the owner's token for that one remote. A URL pasted with `user:token@` is split and the token moved to encrypted storage, including remotes saved by older versions.

## Roadmap ideas

Track changes · rich-text mode · OIDC/LDAP login · two-factor authentication · per-project compile images · Typst live preview (incremental).

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

Lightleaf is licensed under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only). You can use, modify
and self-host it freely. If you run a modified version as a network service, you must offer its source code to your
users (set `LIGHTLEAF_SOURCE_URL` to point at it).

The LaTeX snippet engine follows Latex Suite (MIT); see [its notice](frontend/src/editor/latexSuite/NOTICE.md).

For licensing under other terms (for example, to embed Lightleaf in a proprietary product without the AGPL's
obligations), contact the maintainer.
