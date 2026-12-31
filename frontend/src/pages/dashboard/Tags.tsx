import { useState } from 'preact/hooks';
import { del, patch, post } from '../../api';
import { Icon, Modal, toast } from '../../ui';
import { DashProject, organize, plural, Tag, TAG_COLORS } from './model';

export function TagChip({ tag, onClick }: { tag: Tag; onClick?: () => void }) {
  return (
    <button type="button" class="tag-chip" style={{ '--tag': tag.color }} title={`Show projects tagged “${tag.name}”`} onClick={onClick}>
      {tag.name}
    </button>
  );
}

function Swatches(props: { value: string; onChange: (c: string) => void }) {
  return (
    <div class="swatches" role="radiogroup" aria-label="Colour">
      {TAG_COLORS.map((c) => (
        <button type="button" role="radio" aria-checked={c === props.value} aria-label={c} class={c === props.value ? 'active' : ''} style={{ background: c }} onClick={() => props.onChange(c)} />
      ))}
      <input type="color" title="Custom colour" aria-label="Custom colour" value={props.value} onInput={(e) => props.onChange(e.currentTarget.value)} />
    </div>
  );
}

/** Creates a tag (`tag` is null), or renames, recolours or deletes one. */
export function TagEditor(props: { tag: Tag | null; suggested: string; onClose: () => void; onSaved: (id: number | null) => void }) {
  const { tag } = props;
  const [name, setName] = useState(tag?.name ?? '');
  const [color, setColor] = useState(tag?.color ?? props.suggested);
  const save = async (e: Event) => {
    e.preventDefault();
    try {
      const id = tag ? tag.id : (await post<{ id: number }>('/api/tags', { name, color })).id;
      if (tag) await patch(`/api/tags/${tag.id}`, { name, color });
      props.onSaved(id);
      props.onClose();
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };
  const remove = async () => {
    if (!tag || !confirm(`Delete the tag “${tag.name}”? The projects stay.`)) return;
    try {
      await del(`/api/tags/${tag.id}`);
      props.onSaved(null);
      props.onClose();
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };
  return (
    <Modal title={tag ? 'Edit tag' : 'New tag'} onClose={props.onClose}>
      <form class="stack" onSubmit={save}>
        <input autoFocus required maxLength={40} placeholder="Tag name" aria-label="Tag name" value={name} onInput={(e) => setName(e.currentTarget.value)} />
        <Swatches value={color} onChange={setColor} />
        <p class="muted small">Tags are private: only you see them.</p>
        <div class="row">
          {tag && <button type="button" class="btn danger" onClick={remove}><Icon name="trash" /> Delete</button>}
          <span class="spacer" />
          <button type="button" class="btn" onClick={props.onClose}>Cancel</button>
          <button class="btn primary">{tag ? 'Save' : 'Create'}</button>
        </div>
      </form>
    </Modal>
  );
}

/** Checkboxes for the tags of one or more projects. */
export function TagAssign(props: { projects: DashProject[]; tags: Tag[]; nextColor: string; onClose: () => void; onChanged: () => Promise<unknown> }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const ids = props.projects.map((p) => p.id);
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await f();
      await props.onChanged();
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const create = (e: Event) => {
    e.preventDefault();
    run(async () => {
      const { id } = await post<{ id: number }>('/api/tags', { name, color: props.nextColor });
      setName('');
      await organize(ids, { addTags: [id] });
    });
  };
  const [first] = props.projects;
  return (
    <Modal title={props.projects.length === 1 ? `Tags of “${first!.name}”` : `Tag ${plural(props.projects.length, 'project')}`} onClose={props.onClose}>
      <div class="stack">
        {props.tags.length === 0 && <p class="muted">You have no tags yet. Create the first one below.</p>}
        {props.tags.map((t) => {
          const n = props.projects.filter((p) => p.tags.includes(t.id)).length;
          const all = n === props.projects.length;
          return (
            <label class="check tag-check" key={t.id}>
              <input
                type="checkbox"
                disabled={busy}
                checked={all}
                ref={(el) => { if (el) el.indeterminate = n > 0 && !all; }}
                onChange={() => run(() => organize(ids, all ? { removeTags: [t.id] } : { addTags: [t.id] }))}
              />
              <i class="tag-dot" style={{ background: t.color }} />
              {t.name}
            </label>
          );
        })}
        <form class="row" onSubmit={create}>
          <input class="grow" required maxLength={40} placeholder="New tag" aria-label="New tag" value={name} onInput={(e) => setName(e.currentTarget.value)} />
          <button class="btn" disabled={busy}>Create and add</button>
        </form>
        <div class="row end"><button class="btn primary" onClick={props.onClose}>Done</button></div>
      </div>
    </Modal>
  );
}
