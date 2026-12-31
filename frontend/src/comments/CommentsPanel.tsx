import { useEffect, useRef, useState } from 'preact/hooks';
import { Project, timeAgo, User } from '../api';
import { Avatar, Icon, toast } from '../ui';
import { mentionText, Person, splitMentions, suggest } from './mentions';
import { CommentStore, Filter, Message, Thread, useStore } from './store';
import './comments.css';

const MAX_CHARS = 5000;
const COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#46a0a0', '#f032e6', '#808000', '#9a6324', '#000075'];

/** Toolbar button with the number of open threads. */
export function CommentsButton(props: { store: CommentStore; onOpen: () => void }) {
  const { store } = props;
  useStore(store);
  const n = store.openCount;
  const toggle = () => {
    if (!store.panelOpen) props.onOpen();
    store.set({ panelOpen: !store.panelOpen });
  };
  // Commenting from the editor opens the panel too, and it shares its place with the chat.
  useEffect(() => {
    if (store.panelOpen) props.onOpen();
  }, [store.panelOpen, store.draft]);
  return (
    <button class={`tb-btn ${store.panelOpen ? 'active' : ''}`} onClick={toggle} title={`Comments${n ? ` (${n} open)` : ''}`}>
      <svg class="icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M4 4h16v12h-9l-5 4v-4H4zM8 8.5h8M8 12h5" />
      </svg>{' '}
      <span class="hide-sm">Comments</span>
      {n > 0 && <span class="comments-count">{n}</span>}
    </button>
  );
}

/** Text box with @mention completion. Enter sends, Shift+Enter starts a new line. */
function Composer(props: {
  /** Whom to offer after an @ (not oneself). */
  people: Person[];
  value: string;
  placeholder: string;
  action: string;
  autoFocus?: boolean;
  onInput: (v: string) => void;
  onSubmit: () => Promise<void>;
  onCancel?: () => void;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  const [offer, setOffer] = useState<{ from: number; people: Person[] } | null>(null);
  const [pick, setPick] = useState(0);
  const [busy, setBusy] = useState(false);

  const grow = () => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight + 2, 220)}px`;
  };
  useEffect(grow, [props.value]);
  useEffect(() => {
    if (props.autoFocus) box.current?.focus();
  }, []);

  const look = () => {
    const el = box.current!;
    setOffer(el.selectionStart === el.selectionEnd ? suggest(el.value, el.selectionStart, props.people) : null);
    setPick(0);
  };
  const choose = (p: Person) => {
    const el = box.current!;
    const name = `${mentionText(p, props.people)} `;
    const text = el.value.slice(0, offer!.from) + name + el.value.slice(el.selectionStart);
    const cursor = offer!.from + name.length;
    props.onInput(text);
    setOffer(null);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(cursor, cursor);
    });
  };
  const submit = async () => {
    if (busy || !props.value.trim()) return;
    setBusy(true);
    try {
      await props.onSubmit();
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const keys = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (offer) {
      const n = offer.people.length;
      if (e.key === 'ArrowDown') setPick((pick + 1) % n);
      else if (e.key === 'ArrowUp') setPick((pick + n - 1) % n);
      else if (e.key === 'Enter' || e.key === 'Tab') choose(offer.people[pick]!);
      else if (e.key === 'Escape') setOffer(null);
      else return;
      e.preventDefault();
      e.stopPropagation();
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape' && props.onCancel) {
      e.stopPropagation();
      props.onCancel();
    }
  };
  return (
    <div class="cmt-composer" onClick={(e) => e.stopPropagation()}>
      <textarea
        ref={box}
        rows={1}
        maxLength={MAX_CHARS}
        placeholder={props.placeholder}
        aria-label={props.placeholder}
        value={props.value}
        onInput={(e) => {
          props.onInput(e.currentTarget.value);
          look();
        }}
        onClick={look}
        onKeyDown={keys}
        onBlur={() => setOffer(null)}
      />
      {offer && (
        <ul class="cmt-people" role="listbox">
          {offer.people.map((p, i) => (
            <li
              key={p.id}
              role="option"
              aria-selected={i === pick}
              class={i === pick ? 'active' : ''}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(p);
              }}
            >
              <b>{p.name}</b> <span>{p.email}</span>
            </li>
          ))}
        </ul>
      )}
      {(props.value || props.onCancel) && (
        <div class="cmt-composer-row">
          <span class="cmt-hint">@ mentions someone</span>
          {props.onCancel && <button type="button" class="btn small" onClick={props.onCancel}>Cancel</button>}
          <button type="button" class="btn small primary" disabled={busy || !props.value.trim()} onClick={submit}>{props.action}</button>
        </div>
      )}
    </div>
  );
}

function Body(props: { text: string; people: Person[] }) {
  return (
    <div class="cmt-body">
      {splitMentions(props.text, props.people).map((p) => (p.mention ? <span class="cmt-mention">{p.text}</span> : p.text))}
    </div>
  );
}

function MessageView(props: { store: CommentStore; thread: Thread; message: Message; user: User; people: Person[] }) {
  const { store, thread, message: m } = props;
  const [editing, setEditing] = useState<string | null>(null);
  const remove = () => {
    if (confirm(thread.messages.length === 1 ? 'Delete this comment?' : 'Delete this message?')) {
      store.deleteMessage(thread.id, m.id).catch((e) => toast(e.message, 'error'));
    }
  };
  return (
    <div class="cmt-msg">
      <div class="cmt-meta">
        <Avatar name={m.name} color={m.userId === null ? undefined : COLORS[m.userId % COLORS.length]} />
        <b>{m.userId === props.user.id ? 'You' : m.name}</b>
        <span title={new Date(m.createdAt * 1000).toLocaleString()}>{timeAgo(m.createdAt)}{m.editedAt ? ' (edited)' : ''}</span>
        {m.userId === props.user.id && editing === null && (
          <span class="cmt-msg-actions" onClick={(e) => e.stopPropagation()}>
            <button class="icon-btn" title="Edit message" aria-label="Edit message" onClick={() => setEditing(m.body)}><Icon name="edit" size={13} /></button>
            <button class="icon-btn danger" title="Delete message" aria-label="Delete message" onClick={remove}><Icon name="trash" size={13} /></button>
          </span>
        )}
      </div>
      {editing === null ? (
        <Body text={m.body} people={props.people} />
      ) : (
        <Composer
          people={props.people.filter((p) => p.id !== props.user.id)}
          value={editing}
          placeholder="Edit message"
          action="Save"
          autoFocus
          onInput={setEditing}
          onCancel={() => setEditing(null)}
          onSubmit={async () => {
            await store.editMessage(thread.id, m.id, editing);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

function ThreadCard(props: { store: CommentStore; thread: Thread; user: User; people: Person[]; canWrite: boolean }) {
  const { store, thread: t, user } = props;
  const [reply, setReply] = useState('');
  const card = useRef<HTMLDivElement>(null);
  const active = store.active === t.id;
  useEffect(() => {
    if (active) card.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [active]);

  const mine = t.createdBy === user.id;
  const canResolve = props.canWrite || mine;
  const canDelete = props.canWrite || (mine && t.messages.every((m) => m.userId === user.id));
  const detached = store.isDetached(t);
  const run = (p: Promise<void>) => p.catch((e) => toast(e.message, 'error'));
  const remove = () => {
    const n = t.messages.length;
    if (confirm(n > 1 ? `Delete this thread with its ${n} messages?` : 'Delete this comment?')) run(store.deleteThread(t.id));
  };
  return (
    <div
      ref={card}
      class={`cmt-thread ${active ? 'active' : ''} ${t.resolvedAt ? 'resolved' : ''}`}
      data-thread={t.id}
      onClick={() => !active && store.focus(t.id)}
    >
      <div class="cmt-head">
        <button class="cmt-quote" title="Show in the editor" onClick={(e) => { e.stopPropagation(); store.focus(t.id); }}>
          {t.quote}
        </button>
        <span onClick={(e) => e.stopPropagation()} class="cmt-head-actions">
          {canResolve && !t.resolvedAt && (
            <button class="icon-btn" title="Resolve" aria-label="Resolve" onClick={() => run(store.resolve(t.id, true))}><Icon name="check" /></button>
          )}
          {canDelete && (
            <button class="icon-btn danger" title="Delete thread" aria-label="Delete thread" onClick={remove}><Icon name="trash" size={14} /></button>
          )}
        </span>
      </div>
      <div class="cmt-where">
        {!detached && <span>Line {store.lineOf(t)}</span>}
        {t.missing ? (
          <span class="cmt-detached" title="The comment is kept in case the file comes back">File deleted</span>
        ) : detached ? (
          <span class="cmt-detached" title="The commented text was deleted or changed too much. The comment attaches again if the text comes back.">Text deleted</span>
        ) : null}
        {detached && !t.missing && canResolve && store.editor?.path === t.path && (
          <button class="cmt-link" title="Attach this comment to the text selected in the editor" onMouseDown={(e) => e.preventDefault()} onClick={(e) => { e.stopPropagation(); run(store.reattach(t.id)); }}>
            Attach to selection
          </button>
        )}
      </div>
      {t.messages.map((m) => <MessageView key={m.id} store={store} thread={t} message={m} user={user} people={props.people} />)}
      {t.resolvedAt ? (
        <div class="cmt-resolved">
          <Icon name="check" size={13} /> Resolved{t.resolvedBy ? ` by ${t.resolvedBy}` : ''} {timeAgo(t.resolvedAt)}
          {canResolve && <button class="cmt-link" onClick={(e) => { e.stopPropagation(); run(store.resolve(t.id, false)); }}>Reopen</button>}
        </div>
      ) : (
        (active || reply) && (
          <Composer
            people={props.people.filter((p) => p.id !== props.user.id)}
            value={reply}
            placeholder="Reply…"
            action="Reply"
            onInput={setReply}
            onSubmit={async () => {
              await store.reply(t.id, reply);
              setReply('');
            }}
          />
        )
      )}
    </div>
  );
}

export function CommentsPanel(props: { store: CommentStore; project: Project; user: User; openPath: string | null }) {
  const { store, project, user, openPath } = props;
  useStore(store);
  if (!store.panelOpen) return null;

  const people: Person[] = [project.owner, ...(project.members ?? [])];
  const canWrite = project.role !== 'viewer';
  const inScope = [...store.threads.values()].filter((t) => store.scope === 'project' || t.path === openPath);
  const position = (t: Thread) => (t.path === store.editor?.path && store.locations?.get(t.id)?.from) || t.start;
  const threads = inScope
    .filter((t) => store.matches(t))
    .sort((a, b) => (a.path === b.path ? position(a) - position(b) || a.id - b.id : a.path < b.path ? -1 : 1));
  const count = (f: Filter) => inScope.filter((t) => f === 'all' || (f === 'resolved') === !!t.resolvedAt).length;
  const tab = (f: Filter, label: string) => (
    <button class={store.filter === f ? 'active' : ''} aria-pressed={store.filter === f} onClick={() => store.set({ filter: f })}>{label} <span>{count(f)}</span></button>
  );
  return (
    <aside class="cmt-panel" aria-label="Comments">
      <div class="cmt-title">
        <strong>Comments</strong>
        <div class="segmented cmt-scope">
          <button class={store.scope === 'file' ? 'active' : ''} aria-pressed={store.scope === 'file'} onClick={() => store.set({ scope: 'file' })}>This file</button>
          <button class={store.scope === 'project' ? 'active' : ''} aria-pressed={store.scope === 'project'} onClick={() => store.set({ scope: 'project' })}>All files</button>
        </div>
        <button class="icon-btn" title="Close comments" aria-label="Close comments" onClick={() => store.set({ panelOpen: false })}><Icon name="x" /></button>
      </div>
      <div class="cmt-filter">
        {tab('open', 'Open')}
        {tab('resolved', 'Resolved')}
        {tab('all', 'All')}
      </div>
      <div class="cmt-list">
        {store.draft !== null && (
          <div class="cmt-thread active cmt-new">
            <div class="cmt-head"><span class="cmt-quote">{store.draft.slice(0, 300)}</span></div>
            <Composer
              people={people.filter((p) => p.id !== user.id)}
              value={store.draftBody}
              placeholder="Write a comment…"
              action="Comment"
              autoFocus
              onInput={(v) => store.set({ draftBody: v })}
              onCancel={() => store.cancelDraft()}
              onSubmit={() => store.create(store.draftBody)}
            />
          </div>
        )}
        {threads.map((t, i) => (
          <>
            {store.scope === 'project' && threads[i - 1]?.path !== t.path && <div class="cmt-file" key={t.path}><Icon name="file" size={13} /> {t.path}</div>}
            <ThreadCard key={t.id} store={store} thread={t} user={user} people={people} canWrite={canWrite} />
          </>
        ))}
        {threads.length === 0 && store.draft === null && (
          <div class="cmt-empty">
            {store.filter === 'resolved' ? 'No resolved comments.' : (
              <>
                <p>No {store.filter === 'open' ? 'open ' : ''}comments {store.scope === 'file' ? 'in this file' : 'in this project'}.</p>
                <p>Select text in the editor and press <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>M</kbd> or the <b>Comment</b> button. Comments never change the source{canWrite ? '' : ', so you can comment with read-only access'}.</p>
              </>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
