import { useEffect, useRef, useState } from 'preact/hooks';
import { del, get, post, Project, timeAgo, User } from '../api';
import { Avatar, Icon, Modal, Spinner, toast } from '../ui';
import { ChatMessage, ProjectSocket } from './socket';

// ---------------------------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------------------------
interface RemoteInfo {
  url: string | null;
  branch: string | null;
  token: { username: string; updatedAt: number; setBy: string | null } | null;
}

export function GitModal(props: { project: Project; onClose: () => void }) {
  const url = `${location.origin}/git/${props.project.id}`;
  const api = `/api/projects/${props.project.id}/remote`;
  const [remote, setRemote] = useState<RemoteInfo | null>(null);
  const [newUrl, setNewUrl] = useState('');
  const [branch, setBranch] = useState('');
  const [username, setUsername] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState('');

  const load = () =>
    get(api).then((r: RemoteInfo) => {
      setRemote(r);
      setNewUrl(r.url ?? '');
      setBranch(r.branch ?? '');
      setUsername(r.token?.username ?? '');
      setToken('');
    });
  useEffect(() => {
    load();
  }, []);

  const run = async (what: 'pull' | 'push' | 'sync') => {
    setBusy(what);
    try {
      const r = await post(`${api}/${what}`);
      const done = { pull: 'Pulled changes from', push: 'Pushed to', sync: 'Synced with' }[what];
      toast(`${done} the remote (${r.branch})`, 'success');
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy('');
    }
  };

  const save = async (body: object, message: string) => {
    try {
      await post(api, body);
      await load();
      toast(message, 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };
  const submit = (e: Event) => {
    e.preventDefault();
    save({ url: newUrl, branch, username, token }, 'Remote saved');
  };
  const overleaf = remote?.url?.includes('git.overleaf.com') || newUrl.includes('git.overleaf.com');
  const isOwner = props.project.role === 'owner';

  return (
    <Modal title="Git" onClose={props.onClose} wide>
      <h3>Clone with git</h3>
      <p class="muted">
        Every project is a git repository. Clone it, work locally, and push — collaborators see your changes instantly. Use a{' '}
        <a href="#/settings">git token</a> as the password.
      </p>
      <div class="row">
        <pre class="code grow">git clone {url} "{props.project.name}"</pre>
        <button class="btn small" onClick={() => navigator.clipboard.writeText(`git clone ${url}`)}>Copy</button>
      </div>
      <p class="muted small">Web edits are committed automatically when you pull. The default branch is <code>main</code>.</p>

      <h3>Sync with Overleaf, GitHub, GitLab or Gitea</h3>
      {remote?.url ? (
        <>
          <div class="row wrap">
            <code class="grow" style={{ wordBreak: 'break-all', minWidth: 0 }}>{remote.url}</code>
            <span class="muted">branch <code>{remote.branch ?? 'default'}</code></span>
            <button class="btn small" disabled={!!busy} onClick={() => run('pull')}>{busy === 'pull' ? <Spinner /> : 'Pull'}</button>
            <button class="btn small" disabled={!!busy} onClick={() => run('push')}>{busy === 'push' ? <Spinner /> : 'Push'}</button>
            <button class="btn small primary" disabled={!!busy} title="Pull the remote's changes, then push yours" onClick={() => run('sync')}>
              {busy === 'sync' ? <Spinner /> : 'Sync'}
            </button>
          </div>
          <p class="muted small">
            {remote.token
              ? `Token for user “${remote.token.username}” stored encrypted${remote.token.setBy ? ` (set by ${remote.token.setBy})` : ''}. It is never shown again or written into the project.`
              : 'No token stored: only public remotes will work.'}
            {!isOwner && remote.token && ' Pull, push and sync use the owner’s token.'}
          </p>
        </>
      ) : (
        <p class="muted">No remote configured.</p>
      )}
      {isOwner && (
        <form class="stack" onSubmit={submit} autocomplete="off">
          <div class="row">
            <input class="grow" placeholder="https://git.overleaf.com/<project id>" value={newUrl} onInput={(e) => setNewUrl(e.currentTarget.value)} />
            <input style={{ width: '110px' }} placeholder="branch (auto)" value={branch} onInput={(e) => setBranch(e.currentTarget.value)} />
          </div>
          <div class="row">
            <input style={{ width: '140px' }} placeholder={overleaf ? 'git' : 'username (git)'} autocomplete="off" value={username} onInput={(e) => setUsername(e.currentTarget.value)} />
            <input
              class="grow"
              type="password"
              autocomplete="new-password"
              placeholder={remote?.token ? 'Token stored; type a new one to replace it' : 'Access token (Overleaf: Account settings → Git integration)'}
              value={token}
              onInput={(e) => setToken(e.currentTarget.value)}
            />
            <button class="btn">{remote?.url ? 'Save' : 'Set remote'}</button>
          </div>
          <div class="row">
            <p class="muted small grow">
              Overleaf: copy the URL from the project's Menu → Git; the username is <code>git</code>. Tokens are only sent over https to the remote's
              host, and are dropped if you change the host.
            </p>
            {remote?.token && (
              <button type="button" class="btn small" onClick={() => save({ url: remote.url, branch, clear_token: true }, 'Token removed')}>
                Remove token
              </button>
            )}
            {remote?.url && (
              <button type="button" class="btn small" onClick={() => confirm('Remove the remote and its token?') && save({ url: '' }, 'Remote removed')}>
                Remove remote
              </button>
            )}
          </div>
        </form>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------
// Share
// ---------------------------------------------------------------------------------------------
export function ShareModal(props: { project: Project; onClose: () => void; onChange: () => void }) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('editor');
  const isOwner = props.project.role === 'owner';
  const add = async (e: Event) => {
    e.preventDefault();
    try {
      await post(`/api/projects/${props.project.id}/members`, { email, role });
      setEmail('');
      props.onChange();
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };
  return (
    <Modal title="Share project" onClose={props.onClose}>
      {isOwner && (
        <form class="row" onSubmit={add}>
          <input class="grow" type="email" required placeholder="Collaborator's email" value={email} onInput={(e) => setEmail(e.currentTarget.value)} />
          <select value={role} onChange={(e) => setRole(e.currentTarget.value)}>
            <option value="editor">Can edit</option>
            <option value="viewer">Can view</option>
          </select>
          <button class="btn primary">Share</button>
        </form>
      )}
      <ul class="members">
        <li>
          <Avatar name={props.project.owner.name} />
          <div class="grow">
            <div>{props.project.owner.name}</div>
            <div class="muted small">{props.project.owner.email}</div>
          </div>
          <span class="muted">Owner</span>
        </li>
        {(props.project.members ?? []).map((m) => (
          <li key={m.id}>
            <Avatar name={m.name} />
            <div class="grow">
              <div>{m.name}</div>
              <div class="muted small">{m.email}</div>
            </div>
            {isOwner ? (
              <>
                <select value={m.role} onChange={async (e) => {
                  await post(`/api/projects/${props.project.id}/members`, { email: m.email, role: e.currentTarget.value });
                  props.onChange();
                }}>
                  <option value="editor">Can edit</option>
                  <option value="viewer">Can view</option>
                </select>
                <button class="icon-btn danger" title="Remove" onClick={async () => {
                  await del(`/api/projects/${props.project.id}/members/${m.id}`);
                  props.onChange();
                }}><Icon name="x" /></button>
              </>
            ) : (
              <span class="muted">{m.role === 'editor' ? 'Can edit' : 'Can view'}</span>
            )}
          </li>
        ))}
      </ul>
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------------------------
export function ChatPanel(props: { projectId: string; socket: ProjectSocket; user: User; onClose: () => void; onUnread?: () => void }) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [text, setText] = useState('');
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    get<ChatMessage[]>(`/api/projects/${props.projectId}/chat`).then(setMessages);
    return props.socket.on((m) => {
      if (m.type === 'chat') setMessages((old) => [...old, m.message]);
    });
  }, []);
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [messages]);
  const send = (e: Event) => {
    e.preventDefault();
    if (!text.trim()) return;
    props.socket.sendJson({ type: 'chat', body: text });
    setText('');
  };
  return (
    <div class="chat">
      <div class="chat-head">
        <strong>Chat</strong>
        <button class="icon-btn" onClick={props.onClose}><Icon name="x" /></button>
      </div>
      <div class="chat-list" ref={list}>
        {messages.length === 0 && <div class="muted pad center">No messages yet. Say hi 👋</div>}
        {messages.map((m) => (
          <div key={m.id} class={`chat-msg ${m.userId === props.user.id ? 'mine' : ''}`}>
            <div class="chat-meta">{m.userId === props.user.id ? 'You' : m.name} · {timeAgo(m.createdAt)}</div>
            <div class="chat-body">{m.body}</div>
          </div>
        ))}
      </div>
      <form class="chat-input" onSubmit={send}>
        <input placeholder="Send a message…" value={text} onInput={(e) => setText(e.currentTarget.value)} />
      </form>
    </div>
  );
}
