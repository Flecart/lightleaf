import { useEffect, useMemo, useState } from 'preact/hooks';
import { del, get, patch, post } from '../../api';
import { Icon, Modal, toast } from '../../ui';
import { kindOf } from './model';

/** One entry of GET /api/templates (src/templates.rs). */
interface Template {
  id: string;
  name: string;
  description: string;
  category: string;
  kind: 'latex' | 'typst' | 'markdown';
  files: string[];
  builtin: boolean;
  preview: boolean;
  shared?: boolean;
  mine?: boolean;
  canDelete?: boolean;
  owner?: string;
}

/** The first page for built-in templates, a sketch of a page for the others. */
function Thumb({ t }: { t: Template }) {
  if (t.preview) return <img class="tpl-page" src={`/api/templates/${t.id}/preview`} alt="" loading="lazy" />;
  const [badge, label] = kindOf(t.kind);
  return (
    <span class={`tpl-page tpl-sketch ${t.id === 'blank' ? 'blank' : ''}`}>
      {t.id !== 'blank' && <><b /><i /><i /><i /><i class="short" /><i /><i class="short" /></>}
      <span class={`badge ${badge}`}>{label}</span>
    </span>
  );
}

/** Name, description and visibility of a user's template. */
function TemplateFields(props: { name: string; description: string; shared: boolean; onChange: (v: { name?: string; description?: string; shared?: boolean }) => void }) {
  return (
    <>
      <label class="field">Name
        <input autoFocus required maxLength={150} value={props.name} onInput={(e) => props.onChange({ name: e.currentTarget.value })} />
      </label>
      <label class="field">Description
        <textarea rows={2} maxLength={300} placeholder="What is it for? (optional)" value={props.description} onInput={(e) => props.onChange({ description: e.currentTarget.value })} />
      </label>
      <label class="check">
        <input type="checkbox" checked={props.shared} onChange={(e) => props.onChange({ shared: e.currentTarget.checked })} />
        Share with everybody who has an account on this server
      </label>
    </>
  );
}

export function SaveTemplateModal(props: { projectId: string; projectName: string; onClose: () => void }) {
  const [v, setV] = useState({ name: props.projectName, description: '', shared: false });
  const [busy, setBusy] = useState(false);
  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    try {
      await post('/api/templates', { projectId: props.projectId, ...v });
      toast('Template saved. Find it under New Project.', 'success');
      props.onClose();
    } catch (err: any) {
      toast(err.message, 'error');
      setBusy(false);
    }
  };
  return (
    <Modal title="Save as template" onClose={props.onClose}>
      <form class="stack" onSubmit={submit}>
        <p class="muted small">Copies the files as they are now. History, chat and members are not included, and later changes to the project do not affect the template.</p>
        <TemplateFields {...v} onChange={(c) => setV({ ...v, ...c })} />
        {v.shared && <div class="alert">Everybody on this server will be able to read all files of this project through the template.</div>}
        <div class="row end">
          <button type="button" class="btn" onClick={props.onClose}>Cancel</button>
          <button class="btn primary" disabled={busy}>Save template</button>
        </div>
      </form>
    </Modal>
  );
}

export function TemplateGallery(props: { onClose: () => void }) {
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [picked, setPicked] = useState('latex');
  const [query, setQuery] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ name: string; description: string; shared: boolean } | null>(null);

  const load = () => get<Template[]>('/api/templates').then(setTemplates).catch((e) => toast(e.message, 'error'));
  useEffect(() => { load(); }, []);

  /* Own templates first: people who save templates want them at hand. */
  const groups = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const m = new Map<string, Template[]>();
    const list = templates ?? [];
    for (const t of [...list.filter((x) => !x.builtin), ...list.filter((x) => x.builtin)]) {
      const hay = `${t.name} ${t.description} ${t.category} ${t.kind} ${t.owner ?? ''}`.toLowerCase();
      if (words.every((w) => hay.includes(w))) m.set(t.category, [...(m.get(t.category) ?? []), t]);
    }
    return [...m];
  }, [templates, query]);

  const shown = groups.flatMap(([, ts]) => ts);
  const current = shown.find((t) => t.id === picked) ?? shown[0];

  const create = async (e: Event) => {
    e.preventDefault();
    if (!current) return;
    setBusy(true);
    try {
      const r = await post<{ id: string }>('/api/projects', { name: name.trim() || 'Untitled', template: current.id });
      location.hash = `#/project/${r.id}`;
    } catch (err: any) {
      toast(err.message, 'error');
      setBusy(false);
    }
  };
  const saveEdit = async (e: Event) => {
    e.preventDefault();
    try {
      await patch(`/api/templates/${current!.id}`, editing);
      setEditing(null);
      await load();
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };
  const remove = async () => {
    if (!current || !confirm(`Delete the template “${current.name}”? Projects created from it stay.`)) return;
    try {
      await del(`/api/templates/${current.id}`);
      setEditing(null);
      await load();
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };

  return (
    <div class="tpl-modal">
      <Modal title="New project" onClose={props.onClose}>
        <div class="tpl-layout">
          <div class="tpl-browse">
            <div class="search">
              <Icon name="search" />
              <input placeholder="Search templates…" aria-label="Search templates" value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
            </div>
            <div class="tpl-scroll">
              {templates === null && <div class="center pad"><span class="spinner" /></div>}
              {templates !== null && shown.length === 0 && <p class="muted pad center">No template matches.</p>}
              {groups.map(([category, ts]) => (
                <section key={category}>
                  <h3>{category}</h3>
                  <div class="tpl-grid">
                    {ts.map((t) => (
                      <button type="button" key={t.id} class={`tpl-card ${t === current ? 'active' : ''}`} aria-pressed={t === current} onClick={() => { setPicked(t.id); setEditing(null); }}>
                        <span class="tpl-thumb"><Thumb t={t} /></span>
                        <span class="tpl-name">{t.name}</span>
                        <span class={`tpl-kind muted small`}>{kindOf(t.kind)[1]}{t.owner && !t.mine ? ` · ${t.owner}` : ''}{t.mine && t.shared ? ' · shared' : ''}</span>
                      </button>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          </div>
          {current && (
            <aside class="tpl-detail">
              <div class="tpl-large"><Thumb t={current} /></div>
              {editing ? (
                <form class="stack" onSubmit={saveEdit}>
                  <TemplateFields {...editing} onChange={(c) => setEditing({ ...editing, ...c })} />
                  <div class="row end">
                    <button type="button" class="btn small" onClick={() => setEditing(null)}>Cancel</button>
                    <button class="btn small primary">Save</button>
                  </div>
                </form>
              ) : (
                <>
                  <strong>{current.name}</strong>
                  {current.description && <p class="muted">{current.description}</p>}
                  <details class="small muted">
                    <summary>{current.files.length} file{current.files.length === 1 ? '' : 's'}</summary>
                    <ul>{current.files.map((f) => <li><code>{f}</code></li>)}</ul>
                  </details>
                  {current.canDelete && (
                    <div class="row">
                      {current.mine && <button class="btn small" onClick={() => setEditing({ name: current.name, description: current.description, shared: !!current.shared })}><Icon name="edit" size={14} /> Edit</button>}
                      <button class="btn small danger" onClick={remove}><Icon name="trash" size={14} /> Delete template</button>
                    </div>
                  )}
                  <form class="stack tpl-create" onSubmit={create}>
                    <input autoFocus maxLength={150} placeholder="Project name" aria-label="Project name" value={name} onInput={(e) => setName(e.currentTarget.value)} />
                    <button class="btn primary block" disabled={busy}>{busy ? 'Creating…' : 'Create'}</button>
                  </form>
                </>
              )}
            </aside>
          )}
        </div>
      </Modal>
    </div>
  );
}
