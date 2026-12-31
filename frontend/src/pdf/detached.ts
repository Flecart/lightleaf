/**
 * The link between the editor tab and PDF windows on other monitors. Both sides are pages of this origin
 * in one browser profile and talk over a BroadcastChannel; the PDF itself is fetched by the window with
 * the user's own session, so a message never carries content and a stranger learns nothing.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { PdfHighlight } from '../editor/PdfViewer';

export interface EditorState {
  t: 'state';
  /** The editor tab this comes from. */
  tab: string;
  url: string | null;
  name: string;
  compiling: boolean;
  highlight: PdfHighlight | null;
}

type ToEditor =
  | { t: 'hello' | 'compile' | 'bye'; win: string; to: string | null }
  | { t: 'sync'; win: string; to: string | null; page: number; x: number; y: number };

export type Message = EditorState | { t: 'gone'; tab: string } | ToEditor;

export const channelFor = (user: number, project: string) => new BroadcastChannel(`ll-pdf-${user}-${project}`);

const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');

/** Survives a reload of the tab, so its PDF window finds it again. */
function tabId() {
  let id = sessionStorage.getItem('ll-tab');
  if (!id) sessionStorage.setItem('ll-tab', (id = randomId()));
  return id;
}

/** Editor side: tells PDF windows what to show, and does what they ask for. */
export function usePdfWindow(o: {
  user: number;
  project: string;
  url: string | null;
  name: string;
  compiling: boolean;
  highlight: PdfHighlight | null;
  onSync: (page: number, x: number, y: number) => void;
  onCompile: () => void;
  onOpen: (open: boolean) => void;
}) {
  const [windows, setWindows] = useState<string[]>([]);
  const channel = useRef<BroadcastChannel | null>(null);
  const latest = useRef(o);
  latest.current = o;
  const tab = tabId();

  const tell = () => {
    const { url, name, compiling, highlight } = latest.current;
    channel.current?.postMessage({ t: 'state', tab, url, name, compiling, highlight } satisfies EditorState);
  };

  useEffect(() => {
    const ch = channelFor(o.user, o.project);
    channel.current = ch;
    ch.onmessage = (e: MessageEvent<Message>) => {
      const m = e.data;
      if (!('win' in m) || (m.to && m.to !== tab)) return;
      if (m.t === 'bye') setWindows((w) => w.filter((x) => x !== m.win));
      else if (m.t === 'hello') {
        setWindows((w) => (w.includes(m.win) ? w : [...w, m.win]));
        tell();
      } else if (m.t === 'compile') latest.current.onCompile();
      else if (m.t === 'sync' && [m.page, m.x, m.y].every(Number.isFinite)) latest.current.onSync(m.page, m.x, m.y);
    };
    const gone = () => ch.postMessage({ t: 'gone', tab } satisfies Message);
    window.addEventListener('pagehide', gone);
    return () => {
      gone();
      window.removeEventListener('pagehide', gone);
      ch.close();
      channel.current = null;
    };
  }, [o.user, o.project]);

  // Also announces a reloaded editor to windows that were waiting for it.
  useEffect(tell, [o.url, o.name, o.compiling, o.highlight]);

  const open = windows.length > 0;
  const was = useRef(false);
  useEffect(() => {
    if (was.current !== open) latest.current.onOpen(open);
    was.current = open;
  }, [open]);

  return {
    open,
    show() {
      const w = window.open(`#/project/${o.project}/pdf/${tab}`, `ll-pdf-${o.project}`, 'popup,width=900,height=1100');
      w?.focus();
      return !!w;
    },
  };
}

/** Window side: follows one editor tab, or any tab of the project once that one is gone. */
export function useEditorTab(user: number, project: string, preferred: string | null) {
  const [state, setState] = useState<EditorState | null>(null);
  const [connected, setConnected] = useState(false);
  const channel = useRef<BroadcastChannel | null>(null);
  const bound = useRef<string | null>(null);
  const win = useRef(randomId()).current;

  const send = (m: { t: 'hello' | 'compile' | 'bye' } | { t: 'sync'; page: number; x: number; y: number }, to = bound.current) =>
    channel.current?.postMessage({ ...m, win, to } as Message);

  useEffect(() => {
    const ch = channelFor(user, project);
    channel.current = ch;
    ch.onmessage = (e: MessageEvent<Message>) => {
      const m = e.data;
      if (m.t === 'gone' && m.tab === bound.current) {
        bound.current = null;
        setConnected(false);
        // A reloaded editor announces itself; another open one answers this.
        send({ t: 'hello' }, null);
      }
      if (m.t !== 'state' || (bound.current && bound.current !== m.tab)) return;
      if (!bound.current) {
        bound.current = m.tab;
        setConnected(true);
        send({ t: 'hello' });
      }
      setState(m);
    };
    send({ t: 'hello' }, preferred);
    const anyone = setTimeout(() => !bound.current && send({ t: 'hello' }, null), 700);
    const bye = () => send({ t: 'bye' }, null);
    window.addEventListener('pagehide', bye);
    return () => {
      bye();
      clearTimeout(anyone);
      window.removeEventListener('pagehide', bye);
      ch.close();
    };
  }, [user, project]);

  return { state, connected, send };
}
