/** Vim and Emacs key bindings, each in its own chunk that is only fetched when it is chosen. */
import { Extension, Prec } from '@codemirror/state';
import { EditorView, keymap, ViewPlugin } from '@codemirror/view';
import { breakUndo, redo, undo, writingHost } from './host';
import type { KeymapName } from './prefs';

const loaded = new Map<KeymapName, Promise<Extension>>();

export function loadKeymap(name: KeymapName): Promise<Extension> {
  let ext = loaded.get(name);
  if (!ext) {
    ext = name === 'vim' ? loadVim() : name === 'emacs' ? loadEmacs() : Promise.resolve([]);
    ext.catch(() => loaded.delete(name));
    loaded.set(name, ext);
  }
  return ext;
}

const save = (view: EditorView) => view.state.facet(writingHost)?.compile();

async function loadVim(): Promise<Extension> {
  const { CodeMirror, getCM, Vim, vim } = await import('@replit/codemirror-vim');
  type VimEditor = InstanceType<typeof CodeMirror>;

  /** The cursor goes to the start of the change, as in Vim; the package's own version needs CodeMirror's history. */
  const history = (command: typeof undo) => (cm: VimEditor) => {
    const op = cm.curOp as { $changeStart?: number } | null | undefined;
    if (op) op.$changeStart = undefined;
    command(cm.cm6);
    const at = op?.$changeStart;
    if (at !== undefined) cm.cm6.dispatch({ selection: { anchor: Math.min(at, cm.cm6.state.doc.length) } });
  };
  const commands = CodeMirror.commands as Record<string, unknown>;
  commands.undo = history(undo);
  commands.redo = history(redo);
  commands.save = (cm: VimEditor) => save(cm.cm6);
  const ex = (name: string, short: string, run: (cm: VimEditor) => void) => Vim.defineEx(name, short, (cm: unknown) => run(cm as VimEditor));
  ex('undo', 'u', history(undo));
  ex('redo', 'red', history(redo));
  ex('wq', 'wq', (cm) => save(cm.cm6));
  ex('xit', 'x', (cm) => save(cm.cm6));

  /** One undo step per normal mode command, and one for everything typed in insert mode. */
  const undoSteps = ViewPlugin.define((view) => {
    const um = view.state.facet(writingHost)?.undo;
    const cm = getCM(view);
    if (!um || !cm) return {};
    const timeout = um.captureTimeout;
    um.captureTimeout = 1e9;
    const step = () => {
      if (!cm.state.vim?.insertMode) um.stopCapturing();
    };
    cm.on('vim-command-done', step);
    cm.on('vim-mode-change', step);
    return {
      destroy() {
        cm.off('vim-command-done', step);
        cm.off('vim-mode-change', step);
        um.captureTimeout = timeout;
      },
    };
  });

  /**
   * Keys Vim leaves alone outside insert mode would reach snippets, tabout and indentation, and change the
   * text in normal mode.
   */
  const swallow = (view: EditorView) => {
    const state = getCM(view)?.state.vim;
    return !!state && !state.insertMode;
  };
  const guard = keymap.of(['Tab', 'Shift-Tab', 'Enter', 'Shift-Enter', 'Backspace', 'Delete'].map((key) => ({ key, run: swallow })));
  return [Prec.highest([vim({ status: true }), guard]), undoSteps];
}

async function loadEmacs(): Promise<Extension> {
  const { emacs, EmacsHandler } = await import('@replit/codemirror-emacs');
  type Handler = { view: EditorView; $data: { lastCommand: string | null } };
  type Command = { exec(handler: Handler, args: unknown): unknown };
  const commands = (EmacsHandler as unknown as { commands: Record<string, Command> }).commands;
  EmacsHandler.bindKey('C-/|C-x u|S-C--|C-z', undo as never);
  EmacsHandler.bindKey('S-C-/|S-C-x u|C--|S-C-z', redo as never);
  EmacsHandler.bindKey('C-x C-s', save as never);
  const { yank, yankRotate } = commands as { yank: Command; yankRotate: Command };
  EmacsHandler.addCommands({
    yank: {
      ...yank,
      exec(handler: Handler, args: unknown) {
        breakUndo(handler.view);
        return yank.exec(handler, args);
      },
    },
    yankRotate: {
      ...yankRotate,
      /** The package takes back the last yank through CodeMirror's history, which does nothing here. */
      exec(handler: Handler, args: unknown) {
        if (handler.$data.lastCommand === 'yank') {
          undo(handler.view);
          breakUndo(handler.view);
        }
        return yankRotate.exec(handler, args);
      },
    },
  } as never);
  return Prec.highest(emacs());
}
