// Mounts the command features in the editor page: shortcuts, palette, search panel, help.
import { useEffect, useRef, useState } from 'preact/hooks';
import { Icon } from '../ui';
import { EditorContext } from './context';
import { editorCommands } from './editorCommands';
import { formatKeys } from './keys';
import { Palette, rememberFile } from './Palette';
import { installShortcuts, registerCommands, runCommand } from './registry';
import { SearchPanel, SearchRequest } from './SearchPanel';
import { ShortcutsHelp } from './ShortcutsHelp';
import './commands.css';

export function CommandCenter(ctx: EditorContext) {
  const ref = useRef(ctx);
  ref.current = ctx;
  const [palette, setPalette] = useState<string | null>(null);
  const [help, setHelp] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [request, setRequest] = useState<SearchRequest>({});
  const before = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const open = (prefix: string) => () => {
      if (!document.activeElement?.closest('.palette')) before.current = document.activeElement as HTMLElement | null;
      setHelp(false);
      setPalette(prefix);
    };
    const search = (replace?: boolean) => () => {
      const view = ref.current.editor.current?.view;
      const sel = view?.hasFocus ? view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to) : '';
      setPalette(null);
      setHelp(false);
      setSearchOpen(true);
      setRequest({ query: sel.includes('\n') || sel.length > 200 ? undefined : sel, replace });
    };
    const off = [
      installShortcuts(),
      registerCommands([
        { id: 'go.file', title: 'Go to file…', group: 'Go', icon: 'file', keys: 'Mod-p', keywords: 'quick open', run: open('') },
        { id: 'go.heading', title: 'Go to heading in the project…', group: 'Go', icon: 'outline', keys: 'Mod-Shift-o', keywords: 'section outline symbol', run: open('#') },
        { id: 'go.line', title: 'Go to line…', group: 'Go', icon: 'arrow-right', when: () => !!ref.current.editor.current?.view, run: open(':') },
        { id: 'search.project', title: 'Search in project', group: 'Go', icon: 'search', keys: 'Mod-Shift-f', keywords: 'find grep all files', run: search() },
        { id: 'search.replace', title: 'Replace in project', group: 'Go', icon: 'search', keys: 'Mod-Shift-h', keywords: 'find all files', when: () => ref.current.canWrite, run: search(true) },
        { id: 'help.commands', title: 'Command palette', group: 'Help', icon: 'menu', keys: ['Mod-Shift-p', 'F1'], run: open('>') },
        { id: 'help.shortcuts', title: 'Keyboard shortcuts', group: 'Help', icon: 'key', keys: 'Shift-F1', keywords: 'keys hotkeys', run: () => {
          setPalette(null);
          setHelp(true);
        } },
        ...editorCommands(() => ref.current),
      ]),
    ];
    return () => off.forEach((f) => f());
  }, []);

  useEffect(() => {
    if (ctx.openPath) rememberFile(ctx.project.id, ctx.openPath);
  }, [ctx.openPath]);

  const closePalette = (restoreFocus: boolean) => {
    setPalette(null);
    if (restoreFocus && before.current?.isConnected) before.current.focus();
  };

  return (
    <>
      {palette !== null && <Palette key={palette} initial={palette} ctx={ctx} onClose={closePalette} />}
      {help && <ShortcutsHelp view={ctx.editor.current?.view ?? null} onClose={() => setHelp(false)} />}
      <SearchPanel ctx={ctx} open={searchOpen} request={request} onClose={() => setSearchOpen(false)} />
    </>
  );
}

/** The toolbar's search button. */
export function SearchButton() {
  return (
    <button class="tb-btn" title={`Search in project (${formatKeys('Mod-Shift-f')})`} onClick={() => runCommand('search.project')}>
      <Icon name="search" /> <span class="hide-sm">Search</span>
    </button>
  );
}

/** Entries of the project menu that lead to the features above. */
export function CommandMenu(props: { onPick: () => void }) {
  const entry = (id: string, icon: string, label: string, keys: string) => (
    <button class="btn command-entry" onClick={() => {
      props.onPick();
      runCommand(id);
    }}>
      <Icon name={icon} /> {label} <kbd>{formatKeys(keys)}</kbd>
    </button>
  );
  return (
    <>
      <h3>Find</h3>
      <div class="drawer-col">
        {entry('go.file', 'file', 'Go to file', 'Mod-p')}
        {entry('search.project', 'search', 'Search in project', 'Mod-Shift-f')}
        {entry('help.commands', 'menu', 'All commands', 'Mod-Shift-p')}
        {entry('help.shortcuts', 'key', 'Keyboard shortcuts', 'Shift-F1')}
      </div>
    </>
  );
}
