// Shortcut strings in CodeMirror's notation (`Mod-Shift-f`), so one spelling serves the command
// registry, the editor keymaps and the help dialog. `Mod` is ⌘ on Apple devices, Ctrl elsewhere.

const platform = typeof navigator === 'undefined' ? '' : navigator.platform;
export const isMac = /Mac|iPhone|iPad/.test(platform);

export interface Chord {
  key: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
}

export function parseChord(text: string, mac = isMac): Chord {
  const parts = text.split(/-(?!$)/);
  const c: Chord = { key: parts.pop()!, ctrl: false, alt: false, shift: false, meta: false };
  for (const p of parts) {
    if (/^(cmd|meta|m)$/i.test(p)) c.meta = true;
    else if (/^a(lt)?$/i.test(p)) c.alt = true;
    else if (/^(c|ctrl|control)$/i.test(p)) c.ctrl = true;
    else if (/^s(hift)?$/i.test(p)) c.shift = true;
    else if (/^mod$/i.test(p)) mac ? (c.meta = true) : (c.ctrl = true);
  }
  if (c.key === 'Space') c.key = ' ';
  return c;
}

type KeyLike = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>;

/** Whether a key press is the given shortcut. */
export function matchesChord(e: KeyLike, text: string, mac = isMac): boolean {
  const c = parseChord(text, mac);
  if (e.ctrlKey !== c.ctrl || e.altKey !== c.alt || e.shiftKey !== c.shift || e.metaKey !== c.meta) return false;
  const want = c.key.toLowerCase();
  if (e.key.toLowerCase() === want) return true;
  // Shift, Option and non-Latin layouts change the character: fall back to the key's position,
  // but not when a Latin layout such as Dvorak puts another letter there.
  if (/^[a-z]$/i.test(e.key)) return false;
  return (/^[a-z]$/.test(want) && e.code === `Key${want.toUpperCase()}`) || (/^\d$/.test(want) && e.code === `Digit${want}`);
}

const MAC_KEYS: Record<string, string> = {
  Enter: '↩', Backspace: '⌫', Delete: '⌦', Escape: '⎋', Tab: '⇥', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', ' ': 'Space',
};
const PC_KEYS: Record<string, string> = { Escape: 'Esc', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Delete: 'Del', ' ': 'Space' };

/** How a shortcut is written for the user: `⇧⌘F` or `Ctrl+Shift+F`. */
export function formatKeys(text: string, mac = isMac): string {
  return text
    .split(/ (?=.)/)
    .map((chord) => {
      const c = parseChord(chord, mac);
      const key = (mac ? MAC_KEYS : PC_KEYS)[c.key] ?? (c.key.length === 1 ? c.key.toUpperCase() : c.key);
      if (mac) return `${c.ctrl ? '⌃' : ''}${c.alt ? '⌥' : ''}${c.shift ? '⇧' : ''}${c.meta ? '⌘' : ''}${key}`;
      return [c.ctrl && 'Ctrl', c.meta && 'Meta', c.alt && 'Alt', c.shift && 'Shift', key].filter(Boolean).join('+');
    })
    .join(' ');
}
