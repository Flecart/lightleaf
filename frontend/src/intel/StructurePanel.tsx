import { useEffect, useRef, useState } from 'preact/hooks';
import type { OutlineItem } from '../editor/lang';
import { Icon } from '../ui';
import type { OutlineNode } from './project';
import { Intel, useIntel } from './store';

const SCOPE_KEY = 'll-outline-scope';

/** The outline under the file tree: headings of the open file, or of the whole document across its includes. */
export function StructurePanel(props: {
  intel: Intel;
  path: string | null;
  items: OutlineItem[];
  cursorLine: number;
  open: boolean;
  onToggle: () => void;
  onLine: (line: number) => void;
}) {
  const { intel, path } = props;
  useIntel(intel);
  const [whole, setWhole] = useState(() => localStorage.getItem(SCOPE_KEY) !== 'file');
  const activeRow = useRef<HTMLLIElement>(null);

  const doc = path ? intel.index.docOf(path) : null;
  const spread = !!doc && doc.files.filter((f) => /\.(tex|ltx|typ)$/i.test(f)).length > 1;
  const project = spread && whole;
  const items: OutlineNode[] = project
    ? intel.index.outline(doc!.root)
    : props.items.map((o) => ({ ...o, path: path ?? '', from: 0 }));

  const own = items.filter((o) => o.path === path);
  const active = own.filter((o) => o.line <= props.cursorLine).pop();
  useEffect(() => activeRow.current?.scrollIntoView({ block: 'nearest' }), [active?.path, active?.line, project]);

  if (items.length === 0 && !spread) return null;
  const base = Math.min(...items.map((o) => o.level));
  const pick = (value: boolean) => {
    setWhole(value);
    localStorage.setItem(SCOPE_KEY, value ? 'project' : 'file');
  };
  return (
    <div class={`outline ${props.open ? 'open' : ''}`}>
      <div class="intel-outline-head">
        <button class="outline-head" onClick={props.onToggle}>
          <Icon name={props.open ? 'chevron-down' : 'chevron'} size={12} /> Outline
        </button>
        {spread && props.open && (
          <div class="intel-scope" role="group" aria-label="Outline of">
            <button class={project ? '' : 'active'} aria-pressed={!project} title="Headings of the open file" onClick={() => pick(false)}>File</button>
            <button class={project ? 'active' : ''} aria-pressed={project} title={`Headings of ${doc!.root} and the files it includes`} onClick={() => pick(true)}>All</button>
          </div>
        )}
      </div>
      {props.open && (
        <ul>
          {items.map((o, i) => (
            <>
              {project && o.path !== items[i - 1]?.path && <li key={`f${i}`} class="intel-outline-file" title={o.path} onClick={() => intel.goto({ path: o.path, from: 0, to: 0 })}>{o.path}</li>}
              <li
                key={i}
                ref={o === active ? activeRow : undefined}
                class={o === active ? 'active' : ''}
                title={o.title}
                style={{ paddingLeft: `${10 + (project ? o.level - base : o.level) * 10}px` }}
                onClick={() => (o.path === path ? props.onLine(o.line) : intel.host.jump(o.path, o.line))}
              >
                {o.title}
              </li>
            </>
          ))}
          {items.length === 0 && <li class="muted">No headings</li>}
        </ul>
      )}
    </div>
  );
}
