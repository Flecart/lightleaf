// Comment threads of the open project: what the server sent, what the panel shows and which
// thread is active. The editor extension and the panel both talk to this object only.
import { useEffect, useState } from 'preact/hooks';
import { del, get, patch, post, put } from '../api';
import type { ProjectSocket } from '../editor/socket';
import { refreshNotifications, viewThread } from '../notifications/state';
import { toast } from '../ui';

export interface Message {
  id: number;
  userId: number | null;
  name: string;
  body: string;
  createdAt: number;
  editedAt: number | null;
}

export interface Thread {
  id: number;
  path: string;
  createdBy: number | null;
  createdAt: number;
  resolvedAt: number | null;
  resolvedBy: string | null;
  /** The commented text cannot be found any more. */
  detached: boolean;
  /** The file does not exist any more. */
  missing: boolean;
  start: number;
  line: number;
  quote: string;
  messages: Message[];
}

/** A thread's ends as Yjs relative positions (base64). */
export interface WireAnchor {
  id: number;
  start?: string;
  end?: string;
  detached?: boolean;
}

/** A selection as the server wants it (see `Place` in src/comments.rs). */
export interface Place {
  path: string;
  quote: string;
  start: number;
  relStart: string;
  relEnd: string;
}

export interface Location {
  from: number;
  line: number;
}

/** What the store needs from the editor showing `path`. */
export interface EditorLink {
  path: string;
  /** Scrolls to a thread's text; false when it has none (yet). */
  reveal(id: number): boolean;
  /** The current place of the text being commented on. */
  draftPlace(): Place | null;
  clearDraft(): void;
  /** The current selection, for moving a thread there. */
  selectionPlace(): Place | null;
}

export type Filter = 'open' | 'resolved' | 'all';
export type Scope = 'file' | 'project';

export class CommentStore {
  threads = new Map<number, Thread>();
  anchors = new Map<string, WireAnchor[]>();
  /** Where the threads of the open file are right now (null: not known yet). */
  locations: Map<number, Location> | null = null;
  loaded = false;
  active: number | null = null;
  panelOpen = false;
  scope: Scope = 'file';
  filter: Filter = 'open';
  /** The quoted text while a new comment is being written; its text is kept in `draftBody`. */
  draft: string | null = null;
  draftBody = '';
  editor: EditorLink | null = null;
  /** Opens a file in the editor (set by the page). */
  openFile: (path: string) => void = () => {};
  /** Thread to scroll to once its file is open and its position known. */
  private pendingReveal: number | null = null;
  private started = false;
  private listeners = new Set<() => void>();
  private off: () => void;

  constructor(readonly projectId: string, private sock: ProjectSocket) {
    this.off = sock.on((m) => this.onMessage(m));
    window.addEventListener('hashchange', this.followLink);
  }

  destroy() {
    this.off();
    viewThread(null);
    window.removeEventListener('hashchange', this.followLink);
  }

  subscribe(f: () => void) {
    this.listeners.add(f);
    return () => {
      this.listeners.delete(f);
    };
  }

  private changed() {
    viewThread(this.panelOpen ? this.active : null);
    this.listeners.forEach((f) => f());
  }

  /** Applies a change to the view state and redraws. */
  set(change: Partial<Pick<CommentStore, 'panelOpen' | 'scope' | 'filter' | 'draftBody'>>) {
    Object.assign(this, change);
    this.changed();
  }

  private get url() {
    return `/api/projects/${this.projectId}/comments`;
  }

  private async load() {
    try {
      const r = await get<{ threads: Thread[] }>(this.url);
      this.threads = new Map(r.threads.map((t) => [t.id, t]));
      this.loaded = true;
      this.changed();
      this.followLink();
    } catch {
      // The next reconnect loads them again.
    }
  }

  private onMessage(m: any) {
    switch (m.type) {
      case 'connection':
        // Comments may have changed while we were offline.
        if (m.connected) {
          this.load();
          refreshNotifications();
        }
        break;
      case 'comment':
        this.put(m.thread);
        break;
      case 'comment-deleted':
        this.forget(m.id);
        break;
      case 'comment-anchors':
        this.anchors.set(m.path, m.anchors);
        for (const a of m.anchors as WireAnchor[]) {
          const t = this.threads.get(a.id);
          if (t) this.threads.set(a.id, { ...t, detached: !!a.detached });
        }
        this.changed();
        break;
      case 'renamed':
      case 'tree':
        // Files moved, appeared or vanished: paths and "file deleted" marks may be outdated.
        if (this.threads.size) this.load();
        break;
      case 'notification':
        refreshNotifications();
        break;
    }
  }

  private put(t: Thread) {
    this.threads.set(t.id, t);
    if (this.active === t.id && t.resolvedAt && !this.matches(t)) this.active = null;
    this.changed();
  }

  private forget(id: number) {
    this.threads.delete(id);
    if (this.active === id) this.active = null;
    this.changed();
  }

  /** The page has opened its first file: links to a thread can be followed now. */
  start() {
    this.started = true;
    this.followLink();
  }

  /** Shows the thread named in the address (`#/project/<id>?thread=<n>`), e.g. from a notification. */
  private followLink = () => {
    const m = /^#\/project\/([0-9a-f]+)\?thread=(\d+)$/.exec(location.hash);
    if (!m || m[1] !== this.projectId || !this.started || !this.loaded) return;
    history.replaceState(null, '', `#/project/${this.projectId}`);
    const id = Number(m[2]);
    if (this.threads.has(id)) this.focus(id);
    else toast('That comment was deleted', 'info');
  };

  isDetached(t: Thread): boolean {
    if (t.missing) return true;
    return t.path === this.editor?.path && this.locations ? !this.locations.has(t.id) : t.detached;
  }

  lineOf(t: Thread): number {
    return (t.path === this.editor?.path && this.locations?.get(t.id)?.line) || t.line;
  }

  matches(t: Thread): boolean {
    return this.filter === 'all' || (this.filter === 'resolved') === !!t.resolvedAt;
  }

  get openCount(): number {
    let n = 0;
    for (const t of this.threads.values()) if (!t.resolvedAt) n++;
    return n;
  }

  /** Threads the editor highlights: open ones, and a resolved one while it is active. */
  highlighted(id: number): boolean {
    const t = this.threads.get(id);
    return !!t && (!t.resolvedAt || (this.panelOpen && this.active === id && this.matches(t)));
  }

  /** The cursor entered (or left) a thread's text. */
  cursorIn(id: number | null) {
    if (this.active === id) return;
    this.active = id;
    this.changed();
  }

  /** Opens the panel at a thread and shows its text, in whatever file it is. */
  focus(id: number) {
    const t = this.threads.get(id);
    if (!t) return;
    this.panelOpen = true;
    this.active = id;
    if (!this.matches(t)) this.filter = 'all';
    if (t.missing) this.scope = 'project';
    if (t.missing) this.pendingReveal = null;
    else if (this.editor?.path === t.path) {
      this.pendingReveal = this.editor.reveal(id) ? null : id;
    } else {
      this.pendingReveal = id;
      this.openFile(t.path);
    }
    this.changed();
  }

  // ---- editor side ---------------------------------------------------------------------------

  setEditor(link: EditorLink) {
    this.editor = link;
    this.locations = null;
    this.changed();
  }

  clearEditor(link: EditorLink) {
    if (this.editor !== link) return;
    this.editor = null;
    this.locations = null;
    this.draft = null;
    this.changed();
  }

  setLocations(l: Map<number, Location>) {
    const old = this.locations;
    const same = old && old.size === l.size && [...l].every(([id, x]) => old.get(id)?.line === x.line && old.get(id)?.from === x.from);
    this.locations = l;
    if (!same) this.changed();
    const id = this.pendingReveal;
    if (id !== null && l.has(id) && this.editor?.reveal(id)) this.pendingReveal = null;
  }

  startDraft(quote: string) {
    this.draft = quote;
    this.panelOpen = true;
    this.scope = 'file';
    this.active = null;
    this.changed();
  }

  cancelDraft() {
    this.editor?.clearDraft();
    this.draft = null;
    this.draftBody = '';
    this.changed();
  }

  // ---- requests ------------------------------------------------------------------------------

  /** Sends a selection; retried briefly, since our latest keystrokes may still be on their way. */
  private async withPlace(place: () => Place | null, send: (p: Place) => Promise<Thread>): Promise<Thread> {
    if (!this.sock.connected) throw new Error('You are offline. Try again once the project is connected.');
    for (let attempt = 0; ; attempt++) {
      const p = place();
      if (!p) throw new Error('The selected text is gone');
      try {
        return await send(p);
      } catch (e: any) {
        if (e.status !== 409 || attempt === 4) throw e;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }

  async create(body: string) {
    const t = await this.withPlace(() => this.editor?.draftPlace() ?? null, (p) => post<Thread>(this.url, { ...p, body }));
    this.cancelDraft();
    this.active = t.id;
    if (this.filter === 'resolved') this.filter = 'open';
    this.put(t);
  }

  async reattach(id: number) {
    const place = this.editor?.selectionPlace();
    if (!place) throw new Error('Select the text this comment belongs to first');
    this.put(await this.withPlace(() => this.editor?.selectionPlace() ?? null, (p) => put<Thread>(`${this.url}/${id}/anchor`, p)));
  }

  async reply(id: number, body: string) {
    this.put(await post<Thread>(`${this.url}/${id}/messages`, { body }));
  }

  async editMessage(id: number, message: number, body: string) {
    this.put(await patch<Thread>(`${this.url}/${id}/messages/${message}`, { body }));
  }

  async deleteMessage(id: number, message: number) {
    // The remaining thread, or just an acknowledgement when that was its last message.
    const left = await del<Thread | { ok: true }>(`${this.url}/${id}/messages/${message}`);
    if ('id' in left) this.put(left);
    else this.forget(id);
  }

  async resolve(id: number, resolved: boolean) {
    this.put(await patch<Thread>(`${this.url}/${id}`, { resolved }));
  }

  async deleteThread(id: number) {
    await del(`${this.url}/${id}`);
    this.forget(id);
  }
}

/** Redraws the component whenever the store changes. */
export function useStore(store: CommentStore) {
  const [, redraw] = useState(0);
  useEffect(() => store.subscribe(() => redraw((n) => n + 1)), [store]);
}
