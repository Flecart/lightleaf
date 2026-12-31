// The command registry behind the command palette, the global shortcuts and the shortcuts help.
//
// Any feature can add its actions with `registerCommand({ id, title, run })` and gets a palette
// entry, "recently used" ordering, an optional shortcut that works inside and outside the editor,
// and a line in the help dialog.
import { matchesChord } from './keys';

export interface Command {
  /** Unique, e.g. `view.split`. Registering an id again replaces the command. */
  id: string;
  title: string;
  /** Shortcuts in CodeMirror notation, e.g. `Mod-Shift-f`. */
  keys?: string | string[];
  /** Offered (and reachable by its shortcut) only while this returns true. */
  when?: () => boolean;
  run: () => unknown;
  /** Heading in the palette and the help dialog. */
  group?: string;
  /** Icon name from `ui.tsx`. */
  icon?: string;
  /** Extra words the palette finds the command by. */
  keywords?: string;
  /** The shortcut is handled elsewhere (an editor keymap): only show it here. */
  bound?: boolean;
}

const commands = new Map<string, Command>();

/** Adds a command; the returned function removes it again. */
export function registerCommand(command: Command): () => void {
  commands.set(command.id, command);
  return () => {
    if (commands.get(command.id) === command) commands.delete(command.id);
  };
}

export function registerCommands(list: Command[]): () => void {
  const off = list.map(registerCommand);
  return () => off.forEach((f) => f());
}

export const keysOf = (c: Command): string[] => (c.keys === undefined ? [] : Array.isArray(c.keys) ? c.keys : [c.keys]);
const enabled = (c: Command) => !c.when || c.when();

/** Every command that can run now. */
export function availableCommands(): Command[] {
  return [...commands.values()].filter(enabled);
}

export function allCommands(): Command[] {
  return [...commands.values()];
}

const RECENT_KEY = 'll-recent-commands';
const RECENT_MAX = 30;

/** Ids of the commands picked in the palette, the latest first. */
export function recentCommands(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function rememberCommand(id: string) {
  localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...recentCommands().filter((x) => x !== id)].slice(0, RECENT_MAX)));
}

/** Runs a command by id; false when it is unknown or not available now. */
export function runCommand(id: string): boolean {
  const c = commands.get(id);
  if (!c || !enabled(c)) return false;
  c.run();
  return true;
}

/** Runs the command whose shortcut was pressed, if any, before the editor or browser sees the key. */
function onKey(e: KeyboardEvent) {
  if (e.isComposing || e.defaultPrevented || e.getModifierState('AltGraph')) return;
  for (const c of commands.values()) {
    if (c.bound || !keysOf(c).some((k) => matchesChord(e, k)) || !enabled(c)) continue;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) c.run();
    return;
  }
}

/** Starts handling shortcuts for the whole page; returns the way to stop. */
export function installShortcuts(): () => void {
  window.addEventListener('keydown', onKey, true);
  return () => window.removeEventListener('keydown', onKey, true);
}
