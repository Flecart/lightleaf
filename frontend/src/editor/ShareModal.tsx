import { useEffect, useState } from 'preact/hooks';
import { del, get, patch, post, Project, timeAgo, User } from '../api';
import { Avatar, Icon, Modal, toast } from '../ui';
import './ShareModal.css';

type LinkRole = 'viewer' | 'editor';
interface ShareLink {
  /** Null when the server cannot decrypt its copy; the link works but must be reset to be shown. */
  token: string | null;
  createdAt: number;
}
type Links = Record<LinkRole, ShareLink | null>;
type Member = NonNullable<Project['members']>[number];

const CAN: Record<string, string> = { viewer: 'Can view', editor: 'Can edit', owner: 'Owner' };

/** The token sits in the fragment, which browsers never send to a server or in a Referer. */
const linkUrl = (token: string) => `${location.origin}${location.pathname}#/join/${token}`;

function LinkRow(props: { projectId: string; role: LinkRole; link: ShareLink | null; onChange: () => Promise<unknown> }) {
  const { role, link } = props;
  const [busy, setBusy] = useState(false);
  const run = async (f: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await f();
      await props.onChange();
      if (done) toast(done, 'success');
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const create = () => post(`/api/projects/${props.projectId}/share`, { role });
  const copy = async (input: HTMLInputElement) => {
    input.select();
    try {
      await navigator.clipboard.writeText(input.value);
      toast('Link copied', 'success');
    } catch {
      // Without HTTPS browsers offer no clipboard API; the link is selected, ready for Ctrl+C.
      toast('Press Ctrl+C to copy the link');
    }
  };
  const verb = role === 'editor' ? 'edit' : 'view';
  return (
    <div class="share-link">
      <label class="check">
        <input
          type="checkbox"
          role="switch"
          disabled={busy}
          checked={!!link}
          onChange={(e) => {
            e.currentTarget.checked = !!link;
            run(() => (link ? del(`/api/projects/${props.projectId}/share/${role}`) : create()));
          }}
        />
        <span class="grow">Anyone with this link <strong>can {verb}</strong></span>
        {link && <span class="muted small">on since {timeAgo(link.createdAt)}</span>}
      </label>
      {link && (
        <div class="row">
          {link.token ? (
            <>
              <input class="grow" readOnly aria-label={`Link that lets people ${verb}`} value={linkUrl(link.token)} onFocus={(e) => e.currentTarget.select()} />
              <button class="btn small" onClick={(e) => copy(e.currentTarget.parentElement!.querySelector('input')!)}><Icon name="copy" size={14} /> Copy</button>
            </>
          ) : (
            <span class="grow muted small">This link is on, but the server's key was changed, so it cannot be shown. Reset it to get a new one.</span>
          )}
          <button class="btn small" disabled={busy} title="Create a new link; the current one stops working" onClick={() => confirm('Replace this link? The current one stops working. People who already joined keep their access.') && run(create, 'The old link no longer works')}>
            <Icon name="refresh" size={14} /> Reset
          </button>
        </div>
      )}
    </div>
  );
}

function TransferForm(props: { project: Project; to: Member; onCancel: () => void; onDone: () => void }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    try {
      await post(`/api/projects/${props.project.id}/transfer`, { userId: props.to.id });
      toast(`${props.to.name} now owns this project`, 'success');
      props.onDone();
    } catch (err: any) {
      toast(err.message, 'error');
      setBusy(false);
    }
  };
  return (
    <form class="stack transfer" onSubmit={submit}>
      <strong>Make {props.to.name} the owner?</strong>
      <ul>
        <li>{props.to.name} ({props.to.email}) will control sharing and can delete the project.</li>
        <li>You stay as an editor. Only the new owner can give ownership back.</li>
        <li>Share links are turned off, and your access token for the external git remote is deleted. The new owner has to enter their own.</li>
      </ul>
      <label class="field">Type the project name to confirm: <em>{props.project.name}</em>
        <input autoFocus aria-label="Project name" value={typed} onInput={(e) => setTyped(e.currentTarget.value)} />
      </label>
      <div class="row end">
        <button type="button" class="btn" onClick={props.onCancel}>Cancel</button>
        <button class="btn danger solid" disabled={busy || typed.trim() !== props.project.name.trim()}>Transfer ownership</button>
      </div>
    </form>
  );
}

export function ShareModal(props: { project: Project; user: User; onClose: () => void; onChange: () => void }) {
  const { project } = props;
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('editor');
  const [links, setLinks] = useState<Links | null>(null);
  const [transferTo, setTransferTo] = useState<Member | null>(null);
  /** Someone who lost access or was made a viewer while links are on: they may know one. */
  const [lowered, setLowered] = useState<string | null>(null);
  const isOwner = project.role === 'owner';

  const loadLinks = () => get<Links>(`/api/projects/${project.id}/share`).then(setLinks);
  useEffect(() => {
    if (isOwner) loadLinks().catch((e) => toast(e.message, 'error'));
    else setLinks(null);
  }, [isOwner]);

  const run = async (f: () => Promise<unknown>) => {
    try {
      await f();
      props.onChange();
      return true;
    } catch (err: any) {
      toast(err.message, 'error');
      return false;
    }
  };
  const add = async (e: Event) => {
    e.preventDefault();
    if (await run(() => post(`/api/projects/${project.id}/members`, { email, role }))) setEmail('');
  };
  const changeRole = async (m: Member, select: HTMLSelectElement) => {
    const to = select.value;
    select.value = m.role;
    if (to === 'owner') return setTransferTo(m);
    const ok = await run(() => patch(`/api/projects/${project.id}/members/${m.id}`, { role: to }));
    if (ok && to === 'viewer' && links?.editor) setLowered(m.name);
  };
  const remove = async (m: Member) => {
    if (!confirm(`Remove ${m.name} from this project?`)) return;
    const ok = await run(() => del(`/api/projects/${project.id}/members/${m.id}`));
    if (ok && (links?.editor || links?.viewer)) setLowered(m.name);
  };
  const resetLinks = async () => {
    const on = (['viewer', 'editor'] as LinkRole[]).filter((r) => links?.[r]);
    await run(async () => {
      for (const r of on) await post(`/api/projects/${project.id}/share`, { role: r });
      await loadLinks();
      setLowered(null);
    });
  };
  const leave = async () => {
    if (!confirm(`Leave “${project.name}”? You will lose access to it.`)) return;
    try {
      await del(`/api/projects/${project.id}/members/${props.user.id}`);
      location.hash = '#/';
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  if (transferTo) {
    return (
      <Modal title="Transfer ownership" onClose={props.onClose}>
        <TransferForm project={project} to={transferTo} onCancel={() => setTransferTo(null)} onDone={() => { setTransferTo(null); props.onChange(); }} />
      </Modal>
    );
  }
  return (
    <Modal title="Share project" onClose={props.onClose}>
      {isOwner && (
        <form class="row" onSubmit={add}>
          <input class="grow" type="email" required placeholder="Collaborator's email" value={email} onInput={(e) => setEmail(e.currentTarget.value)} />
          <select aria-label="Role" value={role} onChange={(e) => setRole(e.currentTarget.value)}>
            <option value="editor">Can edit</option>
            <option value="viewer">Can view</option>
          </select>
          <button class="btn primary">Share</button>
        </form>
      )}
      {lowered && (
        <div class="alert row">
          <span class="grow">{lowered} may still know a share link and could use it to come back.</span>
          <button class="btn small" onClick={resetLinks}>Reset links</button>
        </div>
      )}
      <ul class="members">
        <li>
          <Avatar name={project.owner.name} />
          <div class="grow">
            <div>{project.owner.name}{isOwner && <span class="muted"> (you)</span>}</div>
            <div class="muted small">{project.owner.email}</div>
          </div>
          <span class="muted">Owner</span>
        </li>
        {(project.members ?? []).map((m) => (
          <li key={m.id}>
            <Avatar name={m.name} />
            <div class="grow">
              <div>{m.name}{m.id === props.user.id && <span class="muted"> (you)</span>}</div>
              <div class="muted small">{m.email}</div>
            </div>
            {isOwner ? (
              <>
                <select aria-label={`Role of ${m.name}`} value={m.role} onChange={(e) => changeRole(m, e.currentTarget)}>
                  <option value="editor">Can edit</option>
                  <option value="viewer">Can view</option>
                  <option value="owner">Make owner…</option>
                </select>
                <button class="icon-btn danger" title="Remove" aria-label={`Remove ${m.name}`} onClick={() => remove(m)}><Icon name="x" /></button>
              </>
            ) : (
              <span class="muted">{CAN[m.role]}</span>
            )}
          </li>
        ))}
      </ul>
      {isOwner && links && (
        <section class="share-links">
          <h3>Share links</h3>
          <LinkRow projectId={project.id} role="viewer" link={links.viewer} onChange={loadLinks} />
          <LinkRow projectId={project.id} role="editor" link={links.editor} onChange={loadLinks} />
          <p class="muted small">People need an account on this server. Whoever opens a link logs in, confirms, and is then listed above as a member.</p>
        </section>
      )}
      {!isOwner && (
        <div class="row">
          <span class="grow muted small">Only the owner can change who has access.</span>
          <button class="btn small danger" onClick={leave}><Icon name="logout" size={14} /> Leave project</button>
        </div>
      )}
    </Modal>
  );
}
