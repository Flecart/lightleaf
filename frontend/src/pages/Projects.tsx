import { useEffect, useMemo, useState } from 'preact/hooks';
import { api, del, get, patch, post, PublicConfig, User } from '../api';
import { Icon, Modal, toast, TopBar } from '../ui';
import { ImportGitModal, UploadModal } from './dashboard/Import';
import { DashProject, kindOf, loadSort, organize, OrganizeChange, plural, saveSort, Sort, Tag, TAG_COLORS, View, visible } from './dashboard/model';
import { ProjectTable, RowActions } from './dashboard/ProjectTable';
import { Sidebar, viewTitle } from './dashboard/Sidebar';
import { TagAssign, TagEditor } from './dashboard/Tags';
import { SaveTemplateModal, TemplateGallery } from './dashboard/Templates';
import { UserMenu } from './UserMenu';
import './dashboard/dashboard.css';

interface ImportResult {
  id: string;
  mainFile: string;
  compiler: string;
  reason: string;
  note: string | null;
  files: number;
  skipped: number;
}

type Dialog =
  | { kind: 'gallery' | 'upload' | 'git' }
  | { kind: 'quick'; template: string }
  | { kind: 'tag'; tag: Tag | null }
  | { kind: 'assign'; ids: string[] }
  | { kind: 'rename' | 'template'; project: DashProject }
  | { kind: 'destroy'; projects: DashProject[] };

const EMPTY: Partial<Record<View & string, string>> = {
  shared: 'Nobody has shared a project with you yet.',
  archived: 'Nothing is archived. Archive projects you are done with to keep the list short.',
  trash: 'The trash is empty.',
};

export function ProjectsPage(props: { user: User; config: PublicConfig; onLogout: () => void }) {
  const [projects, setProjects] = useState<DashProject[] | null>(null);
  const [tags, setTags] = useState<Tag[]>([]);
  const [view, setView] = useState<View>('all');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<Sort>(loadSort);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [newOpen, setNewOpen] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [importing, setImporting] = useState(false);
  const [dragging, setDragging] = useState(false);

  const load = () =>
    Promise.all([get<DashProject[]>('/api/projects'), get<Tag[]>('/api/tags')])
      .then(([p, t]) => {
        setProjects(p);
        setTags(t);
      })
      .catch((e) => toast(e.message, 'error'));
  useEffect(() => {
    load();
  }, []);

  const tagMap = useMemo(() => new Map(tags.map((t) => [t.id, t])), [tags]);
  const shown = useMemo(() => visible(projects ?? [], view, query, sort, tagMap), [projects, view, query, sort, tagMap]);
  // Only rows on screen count as selected, so a bulk action never touches something hidden by a filter.
  const chosen = shown.filter((p) => selected.has(p.id));

  const show = (v: View) => {
    setView(v);
    setSelected(new Set());
  };

  const change = async (ps: DashProject[], c: OrganizeChange, done?: string) => {
    try {
      await organize(ps.map((p) => p.id), c);
      if (done) toast(done, 'success');
      setSelected(new Set());
    } catch (e: any) {
      toast(e.message, 'error');
    }
    await load();
  };
  const what = (ps: DashProject[]) => (ps.length === 1 ? `“${ps[0]!.name}”` : plural(ps.length, 'project'));

  const actions: RowActions = {
    copy: async (p) => {
      try {
        await post(`/api/projects/${p.id}/copy`, {});
        toast('Project copied', 'success');
      } catch (e: any) {
        toast(e.message, 'error');
      }
      load();
    },
    pin: (p) => change([p], { pinned: !p.pinned }),
    archive: (ps, on) => change(ps, { archived: on }, on ? `Archived ${what(ps)}` : `Moved ${what(ps)} out of the archive`),
    trash: (ps, on) => change(ps, { trashed: on }, on ? `Moved ${what(ps)} to the trash` : `Restored ${what(ps)}`),
    destroy: (ps) => setDialog({ kind: 'destroy', projects: ps }),
    tag: (ps) => setDialog({ kind: 'assign', ids: ps.map((p) => p.id) }),
    rename: (p) => setDialog({ kind: 'rename', project: p }),
    template: (p) => setDialog({ kind: 'template', project: p }),
  };

  const importZip = async (f: File) => {
    if (!/\.zip$/i.test(f.name)) {
      toast('Please choose a .zip file', 'error');
      return;
    }
    setImporting(true);
    try {
      const fd = new FormData();
      // Overleaf names its exports `Project_Name.zip`.
      fd.append('name', f.name.replace(/\.zip$/i, '').replace(/_/g, ' '));
      fd.append('file', f);
      const r = await api<ImportResult>('POST', '/api/projects/import', fd);
      toast(
        `Imported ${r.files} files · main document ${r.mainFile} · ${r.compiler}` + (r.note ? ` (${r.note})` : ''),
        'success',
      );
      location.hash = `#/project/${r.id}`;
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setImporting(false);
      setDialog(null);
    }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const f = e.dataTransfer?.files[0];
    if (f) importZip(f);
  };

  const close = () => setDialog(null);
  const open = (d: Dialog) => {
    setDialog(d);
    setNewOpen(false);
  };
  const nextColor = TAG_COLORS.find((c) => !tags.some((t) => t.color === c)) ?? TAG_COLORS[tags.length % TAG_COLORS.length]!;
  const inTrash = view === 'trash';

  return (
    <div
      class="page"
      onDragOver={(e) => {
        if (e.dataTransfer?.types.includes('Files')) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => e.relatedTarget === null && setDragging(false)}
      onDrop={onDrop}
    >
      <TopBar>
        <UserMenu user={props.user} sourceUrl={props.config.sourceUrl} onLogout={props.onLogout} />
      </TopBar>
      <div class="dashboard">
        <aside class="dash-side">
          <div class="dropdown">
            <button class="btn primary block" onClick={() => setNewOpen(!newOpen)}>
              New Project <Icon name="chevron-down" size={14} />
            </button>
            {newOpen && (
              <div class="menu" onMouseLeave={() => setNewOpen(false)}>
                <button onClick={() => open({ kind: 'gallery' })}><Icon name="layout" /> New from template</button>
                <hr />
                <button onClick={() => open({ kind: 'quick', template: 'blank' })}><Icon name="file-plus" /> Blank LaTeX project</button>
                <button onClick={() => open({ kind: 'quick', template: 'typst' })}><Icon name="file-plus" /> Typst project</button>
                <button onClick={() => open({ kind: 'quick', template: 'markdown' })}><Icon name="file-plus" /> Markdown project</button>
                <hr />
                <button onClick={() => open({ kind: 'upload' })}><Icon name="upload" /> Upload project (.zip)</button>
                <button onClick={() => open({ kind: 'git' })}><Icon name="git" /> Import from Overleaf / git</button>
              </div>
            )}
          </div>
          <Sidebar
            projects={projects ?? []}
            tags={tags}
            view={view}
            onView={show}
            onNewTag={() => open({ kind: 'tag', tag: null })}
            onEditTag={(tag) => open({ kind: 'tag', tag })}
          />
          <div class="dash-foot muted">
            Self-hosted · open source
          </div>
        </aside>
        <main class="dash-main">
          <div class="dash-head">
            <h1>{viewTitle(view, tagMap)}</h1>
            <div class="search">
              <Icon name="search" />
              <input placeholder="Search by title, owner or tag…" aria-label="Search projects" value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
            </div>
          </div>
          {importing && <div class="alert">Importing archive…</div>}
          {inTrash && shown.length > 0 && (
            <p class="muted small">Only you see these projects in the trash, and they stay here until you restore or delete them.</p>
          )}
          {chosen.length > 0 && (
            <div class="bulk-bar" role="toolbar" aria-label="Selected projects">
              <strong>{chosen.length} selected</strong>
              {inTrash ? (
                <>
                  <button class="btn small" onClick={() => actions.trash(chosen, false)}><Icon name="restore" size={14} /> Restore</button>
                  <button class="btn small danger" onClick={() => actions.destroy(chosen)}><Icon name="trash" size={14} /> Delete forever</button>
                </>
              ) : (
                <>
                  <button class="btn small" onClick={() => actions.tag(chosen)}><Icon name="tag" size={14} /> Tags</button>
                  <a class="btn small" href={`/api/projects/download?ids=${chosen.map((p) => p.id).join(',')}`}><Icon name="download" size={14} /> Download</a>
                  {chosen.every((p) => p.archived) ? (
                    <button class="btn small" onClick={() => actions.archive(chosen, false)}><Icon name="restore" size={14} /> Unarchive</button>
                  ) : (
                    <button class="btn small" onClick={() => actions.archive(chosen, true)}><Icon name="box-archive" size={14} /> Archive</button>
                  )}
                  <button class="btn small danger" onClick={() => actions.trash(chosen, true)}><Icon name="trash" size={14} /> Trash</button>
                </>
              )}
              <span class="spacer" />
              <button class="link" onClick={() => setSelected(new Set())}>Clear</button>
            </div>
          )}
          {projects === null ? (
            <div class="center pad"><span class="spinner" /></div>
          ) : shown.length === 0 ? (
            <div class="empty">
              {projects.length === 0 ? (
                <>
                  <p>You have no projects yet.</p>
                  <button class="btn primary" onClick={() => open({ kind: 'gallery' })}>Create your first project</button>
                </>
              ) : (
                <p>{(!query && typeof view === 'string' && EMPTY[view]) || 'No projects match.'}</p>
              )}
            </div>
          ) : (
            <ProjectTable
              projects={shown}
              view={view}
              tags={tagMap}
              sort={sort}
              onSort={(s) => { setSort(s); saveSort(s); }}
              selected={selected}
              onSelect={setSelected}
              onTag={(id) => show({ tag: id })}
              actions={actions}
            />
          )}
        </main>
      </div>
      {dragging && <div class="drop-overlay">Drop a .zip to import it as a new project</div>}
      {dialog?.kind === 'gallery' && <TemplateGallery onClose={close} />}
      {dialog?.kind === 'quick' && <QuickProjectModal template={dialog.template} onClose={close} />}
      {dialog?.kind === 'upload' && <UploadModal busy={importing} onFile={importZip} onClose={close} />}
      {dialog?.kind === 'git' && <ImportGitModal onClose={close} />}
      {dialog?.kind === 'tag' && (
        <TagEditor
          tag={dialog.tag}
          suggested={nextColor}
          onClose={close}
          onSaved={(id) => {
            if (id === null) show('all');
            load();
          }}
        />
      )}
      {dialog?.kind === 'assign' && (
        <TagAssign projects={(projects ?? []).filter((p) => dialog.ids.includes(p.id))} tags={tags} nextColor={nextColor} onClose={close} onChanged={load} />
      )}
      {dialog?.kind === 'template' && <SaveTemplateModal projectId={dialog.project.id} projectName={dialog.project.name} onClose={close} />}
      {dialog?.kind === 'rename' && <RenameModal project={dialog.project} onClose={close} onDone={load} />}
      {dialog?.kind === 'destroy' && <DestroyModal projects={dialog.projects} userId={props.user.id} onClose={close} onDone={() => { setSelected(new Set()); load(); }} />}
    </div>
  );
}

/** Asks only for a name, for the starting points listed in the menu itself. */
function QuickProjectModal(props: { template: string; onClose: () => void }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await post<{ id: string }>('/api/projects', { name: name.trim() || 'Untitled', template: props.template });
      location.hash = `#/project/${r.id}`;
    } catch (err: any) {
      toast(err.message, 'error');
      setBusy(false);
    }
  };
  return (
    <Modal title={`New ${kindOf(props.template)[1]} project`} onClose={props.onClose}>
      <form onSubmit={submit} class="stack">
        <input autoFocus maxLength={150} placeholder="Project name" value={name} onInput={(e) => setName(e.currentTarget.value)} />
        <div class="row end">
          <button type="button" class="btn" onClick={props.onClose}>Cancel</button>
          <button class="btn primary" disabled={busy}>Create</button>
        </div>
      </form>
    </Modal>
  );
}

function RenameModal(props: { project: DashProject; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(props.project.name);
  const submit = async (e: Event) => {
    e.preventDefault();
    try {
      await patch(`/api/projects/${props.project.id}`, { name });
      props.onDone();
      props.onClose();
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };
  return (
    <Modal title="Rename project" onClose={props.onClose}>
      <form class="stack" onSubmit={submit}>
        <input autoFocus required maxLength={150} aria-label="Project name" value={name} onInput={(e) => setName(e.currentTarget.value)} />
        <div class="row end">
          <button type="button" class="btn" onClick={props.onClose}>Cancel</button>
          <button class="btn primary">Rename</button>
        </div>
      </form>
    </Modal>
  );
}

/** The confirmation for everything that cannot be undone: deleting owned projects and leaving shared ones. */
function DestroyModal(props: { projects: DashProject[]; userId: number; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const owned = props.projects.filter((p) => p.role === 'owner');
  const others = props.projects.filter((p) => p.role !== 'owner');
  const names = (ps: DashProject[]) => (
    <ul class="destroy-list">
      {ps.map((p) => <li key={p.id}><strong>{p.name}</strong>{p.role === 'owner' && p.collaborators > 0 && <span class="muted"> · also used by {p.collaborators} other{p.collaborators === 1 ? '' : 's'}</span>}</li>)}
    </ul>
  );
  const run = async () => {
    setBusy(true);
    let failed = '';
    for (const p of props.projects) {
      try {
        // Leaving goes through the member list, so it can never delete a project whose ownership just changed.
        if (p.role === 'owner') await del(`/api/projects/${p.id}`);
        else await del(`/api/projects/${p.id}/members/${props.userId}`);
      } catch (e: any) {
        failed = `${p.name}: ${e.message}`;
      }
    }
    if (failed) toast(failed, 'error');
    props.onDone();
    props.onClose();
  };
  return (
    <Modal title={owned.length ? 'Delete forever?' : 'Leave project?'} onClose={props.onClose}>
      <div class="stack">
        {owned.length > 0 && (
          <div>
            Deletes the files, the history and the chat <strong>for everyone</strong>. This cannot be undone.
            {names(owned)}
          </div>
        )}
        {others.length > 0 && (
          <div>
            You will lose access to {others.length === 1 ? 'this project' : 'these projects'}; the owner and other members keep it.
            {names(others)}
          </div>
        )}
        <div class="row end">
          <button class="btn" onClick={props.onClose}>Cancel</button>
          <button class="btn danger solid" disabled={busy} onClick={run}>{owned.length ? 'Delete forever' : 'Leave'}</button>
        </div>
      </div>
    </Modal>
  );
}
