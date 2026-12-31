/** Editor colour themes: a palette each, turned into a CodeMirror theme and highlight style. */
import { defaultHighlightStyle, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import { EditorView } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

interface Palette {
  bg: string;
  fg: string;
  muted: string;
  line: string;
  selection: string;
  cursor: string;
  comment: string;
  /** Commands and keywords. */
  keyword: string;
  /** Math and other atoms. */
  atom: string;
  string: string;
  number: string;
  heading: string;
  link: string;
  bracket: string;
}

export interface EditorTheme {
  id: string;
  label: string;
  dark: boolean;
  /** Null: built in (the app's own colours, One Dark). */
  palette: Palette | null;
}

const LIGHTLEAF = EditorView.theme({
  '&': { backgroundColor: 'var(--editor-bg)', color: 'var(--text)' },
  '.cm-gutters': { backgroundColor: 'var(--gutter-bg)', color: 'var(--muted)', border: 'none' },
  '.cm-activeLine': { backgroundColor: 'var(--active-line)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--active-line)' },
});

export const THEMES: EditorTheme[] = [
  { id: 'lightleaf', label: 'Lightleaf', dark: false, palette: null },
  {
    id: 'github', label: 'GitHub Light', dark: false,
    palette: {
      bg: '#ffffff', fg: '#1f2328', muted: '#6e7781', line: '#f6f8fa', selection: '#b6d7ff', cursor: '#0969da', comment: '#59636e', keyword: '#cf222e',
      atom: '#0550ae', string: '#0a3069', number: '#0550ae', heading: '#0550ae', link: '#0969da', bracket: '#57606a',
    },
  },
  {
    id: 'solarized-light', label: 'Solarized Light', dark: false,
    palette: {
      bg: '#fdf6e3', fg: '#52676f', muted: '#7b8a8b', line: '#eee8d5', selection: '#d9d2bb', cursor: '#586e75', comment: '#7b8a8b', keyword: '#657b00',
      atom: '#1a75b5', string: '#1f8078', number: '#c02a72', heading: '#b04312', link: '#1a75b5', bracket: '#657b83',
    },
  },
  {
    id: 'paper', label: 'Paper', dark: false,
    palette: {
      bg: '#f7f1e5', fg: '#3b3228', muted: '#84765f', line: '#efe6d4', selection: '#dccfb2', cursor: '#7a4a1e', comment: '#84765f', keyword: '#7c3f12',
      atom: '#2d5f73', string: '#4d6426', number: '#8a3b52', heading: '#5a2d0c', link: '#2d5f73', bracket: '#74644c',
    },
  },
  { id: 'one-dark', label: 'One Dark', dark: true, palette: null },
  {
    id: 'dracula', label: 'Dracula', dark: true,
    palette: {
      bg: '#282a36', fg: '#f8f8f2', muted: '#8a91b4', line: '#313442', selection: '#4d5170', cursor: '#f8f8f2', comment: '#8a9bd0', keyword: '#ff79c6',
      atom: '#bd93f9', string: '#f1fa8c', number: '#bd93f9', heading: '#8be9fd', link: '#50fa7b', bracket: '#f8f8f2',
    },
  },
  {
    id: 'nord', label: 'Nord', dark: true,
    palette: {
      bg: '#2e3440', fg: '#d8dee9', muted: '#8794ab', line: '#373e4c', selection: '#4c5a73', cursor: '#d8dee9', comment: '#8f9bb3', keyword: '#81a1c1',
      atom: '#8fbcbb', string: '#a3be8c', number: '#c39abb', heading: '#88c0d0', link: '#88c0d0', bracket: '#b8c2d3',
    },
  },
  {
    id: 'solarized-dark', label: 'Solarized Dark', dark: true,
    palette: {
      bg: '#002b36', fg: '#a3b1b1', muted: '#6f888f', line: '#073642', selection: '#1c4f5c', cursor: '#eee8d5', comment: '#7a9096', keyword: '#9db010',
      atom: '#46a3df', string: '#35b0a6', number: '#e36fa5', heading: '#e8713f', link: '#46a3df', bracket: '#93a1a1',
    },
  },
  {
    id: 'black', label: 'High contrast black', dark: true,
    palette: {
      bg: '#000000', fg: '#f2f2f2', muted: '#a0a0a0', line: '#161616', selection: '#3a4a6b', cursor: '#ffffff', comment: '#a8a8a8', keyword: '#ffb454',
      atom: '#7fd3ff', string: '#b5e67a', number: '#ff9ec7', heading: '#ffe26a', link: '#7fd3ff', bracket: '#d0d0d0',
    },
  },
];

function build(p: Palette, dark: boolean): Extension {
  const theme = EditorView.theme(
    {
      '&': { backgroundColor: p.bg, color: p.fg },
      '.cm-content': { caretColor: p.cursor },
      '.cm-cursor, .cm-dropCursor': { borderLeftColor: p.cursor },
      '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
        backgroundColor: p.selection,
      },
      '.cm-gutters': { backgroundColor: p.bg, color: p.muted, border: 'none' },
      '.cm-activeLine': { backgroundColor: `${p.line}b0` },
      '.cm-activeLineGutter': { backgroundColor: p.line, color: p.fg },
      '.cm-selectionMatch': { backgroundColor: `${p.selection}90` },
      '&.cm-focused .cm-matchingBracket': { backgroundColor: p.selection, outline: `1px solid ${p.muted}` },
      '.cm-panels': { backgroundColor: p.line, color: p.fg },
      '.cm-foldPlaceholder': { backgroundColor: 'transparent', border: 'none', color: p.muted },
    },
    { dark },
  );
  const style = HighlightStyle.define([
    { tag: [t.keyword, t.tagName, t.standard(t.variableName), t.function(t.variableName), t.special(t.variableName)], color: p.keyword },
    { tag: [t.atom, t.bool, t.escape, t.special(t.string), t.labelName, t.className], color: p.atom },
    { tag: [t.string, t.monospace, t.attributeValue], color: p.string },
    { tag: t.number, color: p.number },
    { tag: [t.comment, t.meta, t.quote], color: p.comment },
    { tag: t.comment, fontStyle: 'italic' },
    { tag: t.heading, color: p.heading, fontWeight: 'bold' },
    { tag: t.strong, fontWeight: 'bold' },
    { tag: t.emphasis, fontStyle: 'italic' },
    { tag: t.strikethrough, textDecoration: 'line-through' },
    { tag: [t.link, t.url], color: p.link },
    { tag: [t.list, t.contentSeparator, t.operator], color: p.number },
    { tag: [t.bracket, t.punctuation], color: p.bracket },
    { tag: t.invalid, color: p.keyword, textDecoration: 'underline' },
  ]);
  return [theme, syntaxHighlighting(style)];
}

const built = new Map<string, Extension>();

/** The theme with this id if it suits the mode, else the mode's default. */
export function themeExtension(id: string, dark: boolean): Extension {
  const theme = THEMES.find((x) => x.id === id && x.dark === dark);
  if (!theme?.palette) return dark ? oneDark : [LIGHTLEAF, syntaxHighlighting(defaultHighlightStyle, { fallback: true })];
  let ext = built.get(theme.id);
  if (!ext) built.set(theme.id, (ext = build(theme.palette, dark)));
  return ext;
}
