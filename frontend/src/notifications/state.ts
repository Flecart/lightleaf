// The user's notifications, shared by every bell on the page. Editor tabs refresh them when the
// server says so over the WebSocket (see CommentStore); other pages poll while they are visible.
import { useEffect, useState } from 'preact/hooks';
import { get, post } from '../api';

export interface Notification {
  id: number;
  kind: 'mention' | 'reply' | 'added';
  projectId: string;
  projectName: string;
  actor: string | null;
  threadId: number | null;
  path: string | null;
  snippet: string | null;
  createdAt: number;
  read: boolean;
}

interface List {
  unread: number;
  items: Notification[];
}

const POLL_MS = 60_000;
let list: List = { unread: 0, items: [] };
const listeners = new Set<(l: List) => void>();

/** The comment thread on screen: what arrives about it counts as read. */
let viewing: number | null = null;

function readViewed() {
  if (viewing !== null && document.visibilityState === 'visible' && list.items.some((n) => !n.read && n.threadId === viewing)) {
    markRead({ thread: viewing });
  }
}

function publish(l: List) {
  list = l;
  listeners.forEach((f) => f(l));
  readViewed();
}

export function refreshNotifications() {
  if (listeners.size) get<List>('/api/me/notifications').then(publish, () => {});
}

/** Marks one notification, those of one comment thread, or all of them as read. */
export function markRead(what: { id?: number; thread?: number }) {
  return post<List>('/api/me/notifications/read', what).then(publish, () => {});
}

/** Tells which comment thread the user is looking at, if any. */
export function viewThread(thread: number | null) {
  if (viewing === thread) return;
  viewing = thread;
  readViewed();
}

export function useNotifications(): List {
  const [l, setL] = useState(list);
  useEffect(() => {
    listeners.add(setL);
    refreshNotifications();
    const visible = () => document.visibilityState === 'visible' && refreshNotifications();
    const timer = window.setInterval(visible, POLL_MS);
    document.addEventListener('visibilitychange', visible);
    return () => {
      listeners.delete(setL);
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, []);
  return l;
}
