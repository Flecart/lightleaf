/**
 * The live editor preferences and focus mode state. Preferences are applied at once, kept in `localStorage` so the
 * editor starts with them, and saved to the account a moment later; the account's copy wins when a page loads.
 */
import { useEffect, useState } from 'preact/hooks';
import { get, put } from '../api';
import { changedPrefs, DEFAULT_PREFS, EditorPrefs, readPrefs } from './prefs';

const LOCAL = 'll-editor-prefs';
/** Set while the browser has changes the server has not confirmed. */
const PENDING = 'll-editor-prefs-pending';
/** Where the font size was kept before it became an account setting. */
const OLD_FONT = 'll-font';

export class Store<T> {
  private listeners = new Set<() => void>();
  constructor(private value: T) {}
  get = () => this.value;
  set(value: T) {
    if (value === this.value) return;
    this.value = value;
    for (const l of [...this.listeners]) l();
  }
  subscribe(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
}

export function useStore<T>(store: Store<T>): T {
  const [, tick] = useState(0);
  useEffect(() => store.subscribe(() => tick((n) => n + 1)), [store]);
  return store.get();
}

function defaults(): EditorPrefs {
  const font = Number(localStorage.getItem(OLD_FONT));
  return font ? readPrefs({ fontSize: font }) : DEFAULT_PREFS;
}

function local(): EditorPrefs {
  try {
    return readPrefs(JSON.parse(localStorage.getItem(LOCAL) ?? 'null'), defaults());
  } catch {
    return DEFAULT_PREFS;
  }
}

export const prefsStore = new Store<EditorPrefs>(local());
export const focusStore = new Store(false);

let timer: number | undefined;
let fetchedAt = 0;

async function save() {
  try {
    await put('/api/me/editor', { settings: changedPrefs(prefsStore.get()) });
    localStorage.removeItem(PENDING);
  } catch {
    localStorage.setItem(PENDING, '1');
  }
}

export function setPrefs(patch: Partial<EditorPrefs>) {
  const next = { ...prefsStore.get(), ...patch };
  localStorage.setItem(LOCAL, JSON.stringify(next));
  localStorage.setItem(PENDING, '1');
  localStorage.removeItem(OLD_FONT);
  prefsStore.set(next);
  clearTimeout(timer);
  timer = window.setTimeout(save, 400);
}

/** Fetches the account's preferences; local changes that never reached the server are sent instead. */
export async function refreshPrefs() {
  // keep: every component that reads the preferences asks for them when it appears; one request answers them all.
  if (Date.now() - fetchedAt < 2000) return;
  fetchedAt = Date.now();
  if (localStorage.getItem(PENDING)) return save();
  try {
    const { settings } = await get<{ settings: unknown }>('/api/me/editor');
    if (localStorage.getItem(PENDING)) return;
    const next = readPrefs(settings, settings === null ? defaults() : DEFAULT_PREFS);
    localStorage.setItem(LOCAL, JSON.stringify(next));
    if (JSON.stringify(next) !== JSON.stringify(prefsStore.get())) prefsStore.set(next);
  } catch {
    // keep: offline or signed out; the local copy stays in use.
  }
}

export function useEditorPrefs(): EditorPrefs {
  useEffect(() => void refreshPrefs(), []);
  return useStore(prefsStore);
}

/** Drop-in replacement for the editor page's old browser-only font size setting. */
export function useFontSize(): [number, (n: number) => void] {
  return [useEditorPrefs().fontSize, (fontSize) => setPrefs({ fontSize })];
}
