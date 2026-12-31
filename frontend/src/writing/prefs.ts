/** Editor preferences that follow the account: what they are, their defaults, and how stored values are checked. */
export type KeymapName = 'default' | 'vim' | 'emacs';

export interface EditorPrefs {
  keymap: KeymapName;
  lightTheme: string;
  darkTheme: string;
  fontSize: number;
  /** One of `FONTS`, or the name of any font installed on the computer. */
  fontFamily: string;
  lineHeight: number;
  wrap: boolean;
  relativeNumbers: boolean;
  scrollPastEnd: boolean;
  stickyHeader: boolean;
  spellcheck: boolean;
  /** BCP 47 tag, or empty for the browser's own choice. */
  spellLang: string;
  toolbar: boolean;
  smartPaste: boolean;
  focusTypewriter: boolean;
  focusDim: boolean;
  focusFullscreen: boolean;
  /** Width of the focus mode column, in characters. */
  focusWidth: number;
}

export const DEFAULT_PREFS: EditorPrefs = {
  keymap: 'default',
  lightTheme: 'lightleaf',
  darkTheme: 'one-dark',
  fontSize: 14,
  fontFamily: '',
  lineHeight: 1.55,
  wrap: true,
  relativeNumbers: false,
  scrollPastEnd: true,
  stickyHeader: true,
  spellcheck: true,
  spellLang: '',
  toolbar: true,
  smartPaste: true,
  focusTypewriter: true,
  focusDim: true,
  focusFullscreen: false,
  focusWidth: 80,
};

export const FONT_SIZES = [11, 12, 13, 14, 15, 16, 18, 20, 24];
export const LINE_HEIGHTS: [number, string][] = [[1.3, 'Compact'], [1.55, 'Normal'], [1.8, 'Relaxed'], [2.1, 'Loose']];

export const FONTS: { name: string; stack: string }[] = [
  { name: '', stack: '' },
  { name: 'System monospace', stack: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
  { name: 'JetBrains Mono', stack: '"JetBrains Mono", monospace' },
  { name: 'Fira Code', stack: '"Fira Code", "Fira Mono", monospace' },
  { name: 'Source Code Pro', stack: '"Source Code Pro", monospace' },
  { name: 'IBM Plex Mono', stack: '"IBM Plex Mono", monospace' },
  { name: 'Cascadia Code', stack: '"Cascadia Code", "Cascadia Mono", monospace' },
  { name: 'Sans-serif', stack: 'Inter, system-ui, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif' },
  { name: 'Serif', stack: 'Charter, "Bitstream Charter", "Source Serif 4", Cambria, Georgia, serif' },
];

export const SPELL_LANGS: [string, string][] = [
  ['', 'Browser default'], ['en-US', 'English (US)'], ['en-GB', 'English (UK)'], ['de', 'German'], ['fr', 'French'], ['es', 'Spanish'],
  ['it', 'Italian'], ['pt-PT', 'Portuguese'], ['pt-BR', 'Portuguese (Brazil)'], ['nl', 'Dutch'], ['sv', 'Swedish'], ['da', 'Danish'], ['pl', 'Polish'],
  ['cs', 'Czech'], ['ru', 'Russian'], ['uk', 'Ukrainian'], ['tr', 'Turkish'], ['el', 'Greek'],
];

/** The CSS font stack of a font preference; empty for the app's default. */
export function fontStack(family: string): string {
  const known = FONTS.find((f) => f.name === family);
  return known ? known.stack : `"${family}", ui-monospace, monospace`;
}

const RANGES: Partial<Record<keyof EditorPrefs, [number, number]>> = { fontSize: [8, 40], lineHeight: [1, 3], focusWidth: [40, 160] };

/** A stored value with unknown keys dropped and invalid ones replaced by the defaults. */
export function readPrefs(stored: unknown, base: EditorPrefs = DEFAULT_PREFS): EditorPrefs {
  const out: Record<string, unknown> = { ...base };
  if (!stored || typeof stored !== 'object') return { ...base };
  for (const [k, v] of Object.entries(stored)) {
    const key = k as keyof EditorPrefs;
    if (!Object.hasOwn(DEFAULT_PREFS, k) || typeof v !== typeof DEFAULT_PREFS[key]) continue;
    const range = RANGES[key];
    if (range && !((v as number) >= range[0] && (v as number) <= range[1])) continue;
    if (key === 'keymap' && !['default', 'vim', 'emacs'].includes(v as string)) continue;
    // keep: names end up in a style sheet, so nothing that could close the string or the rule.
    if (typeof v === 'string' && !/^[\p{L}\p{N} _.-]{0,60}$/u.test(v)) continue;
    out[k] = v;
  }
  return out as unknown as EditorPrefs;
}

/** What differs from the defaults: only that is stored, so untouched settings follow future defaults. */
export function changedPrefs(p: EditorPrefs): Partial<EditorPrefs> | null {
  const out = Object.fromEntries(Object.entries(p).filter(([k, v]) => DEFAULT_PREFS[k as keyof EditorPrefs] !== v));
  return Object.keys(out).length > 0 ? out : null;
}
