import { useEffect, useRef, useState } from 'preact/hooks';
import { timeAgo } from '../api';
import { markRead, Notification, useNotifications } from './state';
import './notifications.css';

const WHAT = {
  mention: 'mentioned you in',
  reply: 'replied to a comment thread in',
  added: 'added you to',
} as const;

const target = (n: Notification) => `#/project/${n.projectId}${n.threadId ? `?thread=${n.threadId}` : ''}`;

/** Bell with the number of unread notifications; opens the list. */
export function NotificationBell() {
  const { unread, items } = useNotifications();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => !root.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('pointerdown', away);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('pointerdown', away);
      window.removeEventListener('keydown', esc);
    };
  }, [open]);
  const label = unread ? `Notifications (${unread} unread)` : 'Notifications';
  return (
    <div class="notif" ref={root}>
      <button class="tb-btn notif-bell" title={label} aria-label={label} aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg class="icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 7 2.5 7h-17S6 15 6 9M10 20a2.2 2.2 0 0 0 4 0" />
        </svg>
        {unread > 0 && <span class="notif-count">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open && (
        <div class="notif-menu" role="dialog" aria-label="Notifications">
          <div class="notif-head">
            <strong>Notifications</strong>
            <button class="btn small" disabled={!unread} onClick={() => markRead({})}>Mark all as read</button>
          </div>
          {items.length === 0 && <div class="notif-empty">Mentions, replies to your comments and invitations to projects show up here.</div>}
          <ul>
            {items.map((n) => (
              <li key={n.id}>
                <a
                  class={n.read ? '' : 'unread'}
                  href={target(n)}
                  onClick={() => {
                    if (!n.read) markRead({ id: n.id });
                    setOpen(false);
                  }}
                >
                  <span><b>{n.actor ?? 'Someone'}</b> {WHAT[n.kind]} <b>{n.projectName}</b></span>
                  {n.snippet && <span class="notif-snippet">{n.snippet}</span>}
                  <span class="notif-meta">{timeAgo(n.createdAt)}{n.path ? ` · ${n.path}` : ''}</span>
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
