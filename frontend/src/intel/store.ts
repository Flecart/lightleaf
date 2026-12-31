/** One project's index together with the state its panels and the editor share. */
import { useEffect, useState } from 'preact/hooks';
import type { EditorView } from '@codemirror/view';
import { ApiError, Entry, post } from '../api';
import { checkProject, Problem, TextEdit } from './lint';
import { Location, Target } from './nav';
import { ProjectIndex } from './project';

export type DockTab = 'problems' | 'references' | 'bibliography';

export interface Prefs {
  /** Static checks in the editor and the Problems panel. */
  checks: boolean;
  /** Typographic remarks. */
  style: boolean;
  /** Labels and entries nobody refers to. */
  unused: boolean;
  /** Rendered equation above the one being edited. */
  preview: boolean;
}

const PREFS_KEY = 'll-intel';
const DEFAULTS: Prefs = { checks: true, style: true, unused: true, preview: true };

export interface IntelHost {
  canWrite: boolean;
  /** Others are in the project, so files change without a tree event. */
  shared: boolean;
  jump(path: string, line: number): void;
  view(): EditorView | null;
}

export interface FileChange {
  path: string;
  edits: TextEdit[];
}

function loadPrefs(): Prefs {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') };
  } catch {
    return DEFAULTS;
  }
}

/** Pause in typing before the open file is scanned again, and before problems are looked for. */
const SCAN_DELAY = 300;
const CHECK_DELAY = 400;
const POLL_INTERVAL = 20_000;

export class Intel {
  readonly index = new ProjectIndex();
  prefs = loadPrefs();
  dock: DockTab | null = null;
  results: { target: Target; locations: Location[] } | null = null;
  renaming: Target | null = null;
  problems: Problem[] = [];
  /** The first answer of the server is in. */
  ready = false;
  host: IntelHost = { canWrite: false, shared: false, jump: () => {}, view: () => null };

  private listeners = new Set<() => void>();
  private tags = new Map<string, string>();
  private live: { path: string; read: () => string; dirty: boolean } | null = null;
  private scanTimer: number | undefined;
  private checkTimer: number | undefined;
  private refreshing: Promise<void> | null = null;
  private again = false;
  private back: { path: string; line: number }[] = [];
  private poll: number;

  constructor(readonly projectId: string) {
    this.poll = window.setInterval(() => this.host.shared && !document.hidden && this.refresh(), POLL_INTERVAL);
    window.addEventListener('focus', this.onFocus);
  }

  private onFocus = () => void this.refresh();

  destroy() {
    clearInterval(this.poll);
    clearTimeout(this.scanTimer);
    clearTimeout(this.checkTimer);
    window.removeEventListener('focus', this.onFocus);
    this.listeners.clear();
  }

  subscribe(f: () => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  private emit() {
    for (const f of [...this.listeners]) f();
  }

  set(change: Partial<Pick<Intel, 'dock' | 'results' | 'renaming'>>) {
    Object.assign(this, change);
    this.emit();
  }

  setPrefs(change: Partial<Prefs>) {
    this.prefs = { ...this.prefs, ...change };
    localStorage.setItem(PREFS_KEY, JSON.stringify(this.prefs));
    this.check();
  }

  // ---- texts ----------------------------------------------------------------------------------

  setTree(entries: Entry[], main: string) {
    this.index.setEntries(entries, main);
    void this.refresh();
  }

  /** Fetches the files that changed on the server. Calls during a fetch share one more after it. */
  refresh(): Promise<void> {
    if (this.refreshing) {
      this.again = true;
      return this.refreshing;
    }
    const run = async () => {
      do {
        this.again = false;
        await this.fetchOnce();
      } while (this.again);
    };
    this.refreshing = run()
      .catch(() => {})
      .finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  private async fetchOnce() {
    const r = await post<{ files: { path: string; tag: string; text?: string }[]; skipped: string[] }>(
      `/api/projects/${this.projectId}/sources`,
      { have: Object.fromEntries(this.tags) },
    );
    const before = this.index.version;
    const present = new Set(r.files.map((f) => f.path));
    this.index.skipped = r.skipped;
    for (const f of r.files) {
      if (f.text === undefined || f.path === this.live?.path) continue;
      this.tags.set(f.path, f.tag);
      this.index.setText(f.path, f.text);
    }
    for (const p of this.index.paths()) {
      if (present.has(p) || p === this.live?.path) continue;
      this.index.remove(p);
      this.tags.delete(p);
    }
    if (!this.ready || this.index.version !== before) {
      this.ready = true;
      this.check();
    }
  }

  /** The open editor supplies the text of its file from now on. */
  attach(path: string, read: () => string) {
    this.live = { path, read, dirty: true };
    this.tags.delete(path);
    this.schedule();
  }

  detach(path: string) {
    if (this.live?.path !== path) return;
    this.sync();
    this.live = null;
  }

  touch() {
    if (!this.live) return;
    this.live.dirty = true;
    this.schedule();
  }

  private schedule() {
    clearTimeout(this.scanTimer);
    this.scanTimer = window.setTimeout(() => this.sync(), SCAN_DELAY);
  }

  /** Brings the index up to date with the open editor. */
  sync() {
    clearTimeout(this.scanTimer);
    if (!this.live?.dirty) return;
    this.live.dirty = false;
    if (!/\.(tex|ltx|sty|cls|bib|bbl|typ|tikz|pgf)$/i.test(this.live.path)) return;
    const before = this.index.version;
    this.index.setText(this.live.path, this.live.read());
    if (this.index.version !== before) {
      clearTimeout(this.checkTimer);
      this.checkTimer = window.setTimeout(() => this.check(), CHECK_DELAY);
    }
  }

  private check() {
    clearTimeout(this.checkTimer);
    this.problems = this.prefs.checks && this.ready ? checkProject(this.index, this.prefs) : [];
    this.emit();
  }

  /** The open editor has edits the problem list does not know yet. */
  get stale(): boolean {
    return !!this.live?.dirty;
  }

  // ---- moving around ----------------------------------------------------------------------------

  goto(l: { path: string; from: number; to: number }) {
    const view = this.host.view();
    const scan = this.index.get(l.path);
    if (view && this.live) {
      const line = view.state.doc.lineAt(view.state.selection.main.head).number;
      this.back.push({ path: this.live.path, line });
      if (this.back.length > 50) this.back.shift();
    }
    if (view && this.live?.path === l.path) {
      const to = Math.min(l.to, view.state.doc.length);
      view.dispatch({ selection: { anchor: Math.min(l.from, to), head: to }, scrollIntoView: true });
      view.focus();
      return;
    }
    const line = scan ? (scan.text.slice(0, l.from).match(/\n/g)?.length ?? 0) + 1 : 1;
    this.host.jump(l.path, line);
  }

  goBack(): boolean {
    const last = this.back.pop();
    if (!last) return false;
    this.host.jump(last.path, last.line);
    return true;
  }

  // ---- edits ------------------------------------------------------------------------------------

  /**
   * Applies changes to any files of the project, all or none. `plan` is asked again when somebody
   * edited one of the files in between, so the offsets always belong to the current text.
   */
  async apply(plan: () => FileChange[]): Promise<number> {
    for (let attempt = 0; ; attempt++) {
      this.sync();
      const files = plan()
        .filter((f) => f.edits.length > 0)
        .map((f) => {
          const text = this.index.get(f.path)?.text ?? '';
          return { path: f.path, edits: f.edits.map((e) => ({ ...e, old: text.slice(e.from, e.to) })) };
        });
      if (files.length === 0) return 0;
      try {
        await post(`/api/projects/${this.projectId}/edits`, { files });
        await this.refresh();
        return files.length;
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 409 || attempt >= 3) throw e;
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        await this.refresh();
      }
    }
  }

  /** Changes one file: through the open editor when it shows the file, so undo works there. */
  async change(path: string, plan: () => TextEdit[]): Promise<void> {
    const view = this.host.view();
    if (view && this.live?.path === path && !view.state.readOnly) {
      this.sync();
      view.dispatch({ changes: plan(), userEvent: 'input.complete' });
      this.sync();
      return;
    }
    await this.apply(() => [{ path, edits: plan() }]);
  }
}

/** Re-renders the component whenever the index, the problems or the panels change. */
export function useIntel(intel: Intel) {
  const [, set] = useState(0);
  useEffect(() => intel.subscribe(() => set((n) => n + 1)), [intel]);
}
