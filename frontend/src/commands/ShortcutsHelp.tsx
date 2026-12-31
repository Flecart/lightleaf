// The keyboard shortcuts dialog, generated from the command registry and the active editor keymaps.
import { useMemo, useState } from 'preact/hooks';
import type { EditorView } from '@codemirror/view';
import { Modal } from '../ui';
import { editorShortcuts } from './editorKeys';
import { formatKeys } from './keys';
import { allCommands, keysOf } from './registry';

export function ShortcutsHelp(props: { view: EditorView | null; onClose: () => void }) {
  const [filter, setFilter] = useState('');
  const groups = useMemo(() => {
    const out = new Map<string, { title: string; keys: string[] }[]>();
    const add = (group: string, title: string, keys: string[]) => out.set(group, [...(out.get(group) ?? []), { title, keys: keys.map((k) => formatKeys(k)) }]);
    const taken = new Set<string>();
    for (const c of allCommands()) {
      if (!keysOf(c).length) continue;
      add(c.group ?? 'Other', c.title, keysOf(c));
      keysOf(c).forEach((k) => taken.add(formatKeys(k)));
    }
    for (const s of editorShortcuts(props.view)) {
      const free = s.keys.filter((k) => !taken.has(formatKeys(k)));
      if (free.length) add('Text editor', s.title, free);
    }
    return [...out];
  }, []);
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = groups
    .map(([name, rows]) => [name, rows.filter((r) => words.every((w) => `${name} ${r.title} ${r.keys.join(' ')}`.toLowerCase().includes(w)))] as const)
    .filter(([, rows]) => rows.length);
  return (
    <Modal title="Keyboard shortcuts" wide onClose={props.onClose}>
      <input class="shortcut-filter" autoFocus placeholder="Filter by action or key" aria-label="Filter shortcuts" value={filter} onInput={(e) => setFilter(e.currentTarget.value)} />
      <div class="shortcut-groups">
        {shown.map(([name, rows]) => (
          <section>
            <h3>{name}</h3>
            <dl>
              {rows.map((r) => (
                <div>
                  <dt>{r.title}</dt>
                  <dd>{r.keys.map((k) => <kbd>{k}</kbd>)}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
      {!shown.length && <p class="muted">No shortcut matches.</p>}
    </Modal>
  );
}
