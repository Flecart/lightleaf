import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { changedPrefs, EditorPrefs, FONT_SIZES, FONTS, KeymapName, LINE_HEIGHTS, SPELL_LANGS, DEFAULT_PREFS } from './prefs';
import { setPrefs, useEditorPrefs } from './store';
import { THEMES } from './themes';

/** The font menu's entry for a font name of one's own. */
const OTHER = '?other';

type Toggle = { [K in keyof EditorPrefs]: EditorPrefs[K] extends boolean ? K : never }[keyof EditorPrefs];

const TOGGLES: [Toggle, string, string?][] = [
  ['toolbar', 'Formatting toolbar'],
  ['wrap', 'Wrap long lines'],
  ['relativeNumbers', 'Relative line numbers'],
  ['stickyHeader', 'Keep the section heading in view'],
  ['scrollPastEnd', 'Scroll past the end'],
  ['smartPaste', 'Convert formatted text when pasting', 'Ctrl+Shift+V always pastes plain text'],
];

function Select<T extends string | number>(props: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void; hint?: string }) {
  const id = `ed-${props.label.replace(/\W+/g, '-').toLowerCase()}`;
  return (
    <>
      <label for={id} title={props.hint}>{props.label}</label>
      <select id={id} value={props.value} onChange={(e) => props.onChange((typeof props.value === 'number' ? Number(e.currentTarget.value) : e.currentTarget.value) as T)}>
        {props.options.map(([v, l]) => <option value={v}>{l}</option>)}
      </select>
    </>
  );
}

/**
 * All editor settings; changes apply at once and follow the account. In the editor (`compact`), one theme menu
 * also switches between the light and the dark editor; on the settings page each mode has its own.
 */
export function EditorSettingsForm(props: { dark?: boolean; onDark?: (dark: boolean) => void; compact?: boolean }) {
  const p = useEditorPrefs();
  const known = FONTS.some((f) => f.name === p.fontFamily);
  const [custom, setCustom] = useState(!known);
  const themes = (dark: boolean): [string, string][] => THEMES.filter((t) => t.dark === dark).map((t) => [t.id, t.label]);
  const check = (key: Toggle, label: string, hint?: string): ComponentChildren => (
    <label class="check" title={hint}>
      <input type="checkbox" checked={p[key]} onChange={(e) => setPrefs({ [key]: e.currentTarget.checked })} /> {label}
    </label>
  );
  return (
    <div class={`ed-settings ${props.compact ? 'compact' : ''}`}>
      <div class="ed-settings-grid">
        {props.onDark ? (
          <>
            <label for="ed-theme">Theme</label>
            <select
              id="ed-theme" value={props.dark ? p.darkTheme : p.lightTheme}
              onChange={(e) => {
                const t = THEMES.find((x) => x.id === e.currentTarget.value)!;
                setPrefs(t.dark ? { darkTheme: t.id } : { lightTheme: t.id });
                props.onDark!(t.dark);
              }}
            >
              <optgroup label="Light">{themes(false).map(([v, l]) => <option value={v}>{l}</option>)}</optgroup>
              <optgroup label="Dark">{themes(true).map(([v, l]) => <option value={v}>{l}</option>)}</optgroup>
            </select>
          </>
        ) : (
          <>
            <Select label="Light theme" value={p.lightTheme} options={themes(false)} onChange={(lightTheme) => setPrefs({ lightTheme })} />
            <Select label="Dark theme" value={p.darkTheme} options={themes(true)} onChange={(darkTheme) => setPrefs({ darkTheme })} />
          </>
        )}
        <Select
          label="Font" value={custom ? OTHER : p.fontFamily} options={[...FONTS.map((f): [string, string] => [f.name, f.name || 'Default']), [OTHER, 'Other…']]}
          onChange={(v) => {
            setCustom(v === OTHER);
            if (v !== OTHER) setPrefs({ fontFamily: v });
          }}
        />
        {custom && (
          <>
            <label for="ed-font-name">Font name</label>
            <input
              id="ed-font-name" value={known ? '' : p.fontFamily} placeholder="Any font on this computer" pattern="[\w .\-]*"
              onChange={(e) => e.currentTarget.validity.valid && setPrefs({ fontFamily: e.currentTarget.value.trim() })}
            />
          </>
        )}
        <Select label="Font size" value={p.fontSize} options={[...new Set([...FONT_SIZES, p.fontSize])].sort((a, b) => a - b).map((s): [number, string] => [s, `${s}px`])} onChange={(fontSize) => setPrefs({ fontSize })} />
        <Select
          label="Line height" value={p.lineHeight} options={LINE_HEIGHTS.some(([v]) => v === p.lineHeight) ? LINE_HEIGHTS : [...LINE_HEIGHTS, [p.lineHeight, String(p.lineHeight)]]}
          onChange={(lineHeight) => setPrefs({ lineHeight })}
        />
        <Select<KeymapName>
          label="Key bindings" value={p.keymap} options={[['default', 'Default'], ['vim', 'Vim'], ['emacs', 'Emacs']]} onChange={(keymap) => setPrefs({ keymap })}
          hint="Vim: :w compiles. Emacs: C-x C-s compiles."
        />
        <Select
          label="Spell check" value={p.spellcheck ? p.spellLang || 'on' : 'off'}
          options={[['off', 'Off'], ...SPELL_LANGS.map(([v, l]): [string, string] => [v || 'on', l])]}
          onChange={(v) => setPrefs(v === 'off' ? { spellcheck: false } : { spellcheck: true, spellLang: v === 'on' ? '' : v })}
          hint="Uses the dictionaries installed in the browser. Chrome checks its own list of languages and ignores this choice."
        />
      </div>
      <div class="ed-settings-toggles">{TOGGLES.map(([k, l, h]) => check(k, l, h))}</div>
      {!props.compact && (
        <>
          <h3>Focus mode</h3>
          <FocusOptions />
        </>
      )}
      {changedPrefs(p) && !props.compact && (
        <div><button class="btn" onClick={() => { setPrefs(DEFAULT_PREFS); setCustom(false); }}>Reset to defaults</button></div>
      )}
      {props.compact && <p class="muted small">Saved to your account. More under <a href="#/settings">Account settings</a>.</p>}
    </div>
  );
}

export function FocusOptions() {
  const p = useEditorPrefs();
  const check = (key: Toggle, label: string) => (
    <label class="check"><input type="checkbox" checked={p[key]} onChange={(e) => setPrefs({ [key]: e.currentTarget.checked })} /> {label}</label>
  );
  return (
    <div class="ed-settings-toggles">
      {check('focusTypewriter', 'Typewriter scrolling')}
      {check('focusDim', 'Dim other paragraphs')}
      {check('focusFullscreen', 'Use the full screen')}
      <label class="check">
        Column width
        <input type="range" min={50} max={140} step={5} value={p.focusWidth} aria-label="Column width" onInput={(e) => setPrefs({ focusWidth: Number(e.currentTarget.value) })} />
        <span class="muted small">{p.focusWidth}</span>
      </label>
    </div>
  );
}
