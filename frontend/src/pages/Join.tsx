import { useEffect, useState } from 'preact/hooks';
import { post } from '../api';
import { Icon, TopBar } from '../ui';
import './dashboard/dashboard.css';

const PENDING = 'll-pending-join';

/** Remembers a share link opened while logged out, for `afterLogin`. It lives until the tab closes. */
export function rememberJoin(hash: string) {
  sessionStorage.setItem(PENDING, `#${hash}`);
}

/** Where to go after logging in: back to the share link, or to the dashboard. */
export function afterLogin(): string {
  return sessionStorage.getItem(PENDING) ?? '#/';
}

interface Invite {
  name: string;
  owner: string;
  role: 'viewer' | 'editor';
  currentRole: 'viewer' | 'editor' | 'owner' | null;
  id: string | null;
}

/** Shows what a share link leads to and joins only when the visitor confirms. */
export function JoinPage({ token }: { token: string }) {
  const [invite, setInvite] = useState<Invite | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    sessionStorage.removeItem(PENDING);
    post<Invite>('/api/join/preview', { token })
      .then((i) => {
        // Members whose role the link cannot improve have nothing to confirm.
        if (i.id && (i.currentRole !== 'viewer' || i.role === 'viewer')) location.replace(`#/project/${i.id}`);
        else setInvite(i);
      })
      .catch((e) => setError(e.message));
  }, [token]);

  const join = async () => {
    setBusy(true);
    try {
      const r = await post<{ id: string }>('/api/join', { token });
      location.replace(`#/project/${r.id}`);
    } catch (e: any) {
      setError(e.message);
      setBusy(false);
    }
  };

  return (
    <div class="page">
      <TopBar />
      <main class="join-page">
        {error ? (
          <div class="card join-card">
            <Icon name="alert" size={28} />
            <h1>Cannot open this link</h1>
            <p class="muted">{error}</p>
            <a class="btn" href="#/">Go to your projects</a>
          </div>
        ) : invite ? (
          <div class="card join-card">
            <Icon name="users" size={28} />
            <h1>{invite.currentRole ? 'Edit' : 'Join'} “{invite.name}”</h1>
            <p>
              <strong>{invite.owner}</strong> shares this project.{' '}
              {invite.currentRole ? 'You can view it now; this link lets you edit it too.' : `You will be able to ${invite.role === 'editor' ? 'view and edit' : 'view'} it.`}
            </p>
            <p class="muted small">The members of the project will see your name and email address.</p>
            <div class="row">
              <a class="btn" href="#/">Not now</a>
              <button class="btn primary" disabled={busy} onClick={join}>{invite.currentRole ? 'Get edit access' : 'Join project'}</button>
            </div>
          </div>
        ) : (
          <span class="spinner" />
        )}
      </main>
    </div>
  );
}
