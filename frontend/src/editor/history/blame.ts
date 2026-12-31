// Who last changed each line, in a gutter next to the line numbers. Marks move along with edits; new lines have none
// until the next refresh, a few seconds after typing stops.
import { Compartment, Extension, RangeSet, RangeSetBuilder, StateEffect, StateField } from '@codemirror/state';
import { EditorView, gutter, GutterMarker, ViewPlugin, ViewUpdate } from '@codemirror/view';
import { get, initials, timeAgo } from '../../api';
import { toast } from '../../ui';
import { base, personColor, query, when } from './model';

interface Commit {
  author: string;
  email: string;
  time: number;
  message: string;
}

interface Blame {
  segments: { line: number; count: number; sha: string | null }[];
  commits: Record<string, Commit>;
}

const REFRESH = 4000;

/** Whether blame is shown, shared by the toggle and whatever editor is open. */
export class BlameHost {
  private listeners = new Set<() => void>();
  constructor(
    readonly projectId: string,
    /** Opens a version in the history. */
    readonly open: (sha: string, path: string) => void,
    public on = false,
  ) {}
  toggle() {
    this.on = !this.on;
    this.listeners.forEach((f) => f());
  }
  listen(f: () => void) {
    this.listeners.add(f);
    return () => {
      this.listeners.delete(f);
    };
  }
}

class Mark extends GutterMarker {
  constructor(
    readonly sha: string | null,
    readonly commit: Commit | null,
    readonly first: boolean,
  ) {
    super();
  }
  eq(o: Mark) {
    return o.sha === this.sha && o.first === this.first;
  }
  toDOM() {
    const el = document.createElement('div');
    el.className = 'cm-blame-mark';
    const c = this.commit;
    el.style.borderLeftColor = c ? personColor(c.email) : 'var(--warn)';
    el.title = c ? `${c.author}, ${when(c.time)}\n${c.message}\nClick to see this version` : 'Not in a saved version yet';
    if (this.first) el.textContent = c ? `${initials(c.author)} ${timeAgo(c.time)}` : 'unsaved';
    return el;
  }
}

const setMarks = StateEffect.define<RangeSet<Mark>>();
const marks = StateField.define<RangeSet<Mark>>({
  create: () => RangeSet.empty,
  update(set, tr) {
    for (const e of tr.effects) if (e.is(setMarks)) return e.value;
    return tr.docChanged ? set.map(tr.changes) : set;
  },
});

function blameGutter(host: BlameHost, path: string): Extension {
  return [
    marks,
    gutter({
      class: 'cm-blame',
      markers: (v) => v.state.field(marks),
      initialSpacer: () => new Mark(null, null, true),
      domEventHandlers: {
        click(view, line) {
          let sha: string | null = null;
          view.state.field(marks).between(line.from, line.from, (_a, _b, m) => {
            sha = m.sha;
          });
          if (sha) host.open(sha, path);
          return !!sha;
        },
      },
    }),
    ViewPlugin.fromClass(
      class {
        timer = 0;
        gone = false;
        constructor(readonly view: EditorView) {
          this.load();
        }
        update(u: ViewUpdate) {
          if (!u.docChanged) return;
          clearTimeout(this.timer);
          this.timer = window.setTimeout(() => this.load(), REFRESH);
        }
        async load() {
          try {
            const doc = this.view.state.doc;
            const b = await get<Blame>(`${base(host.projectId)}/blame?${query({ path })}`);
            // keep: the answer describes the text at the time of the request; edits since then come with
            // their own refresh.
            if (this.gone || this.view.state.doc !== doc) return;
            const set = new RangeSetBuilder<Mark>();
            for (const s of b.segments)
              for (let i = 0; i < s.count; i++) {
                if (s.line + i > doc.lines) break;
                const from = doc.line(s.line + i).from;
                set.add(from, from, new Mark(s.sha, s.sha ? (b.commits[s.sha] ?? null) : null, i === 0));
              }
            this.view.dispatch({ effects: setMarks.of(set.finish()) });
          } catch (e: any) {
            if (!this.gone) toast(e.message, 'error');
          }
        }
        destroy() {
          this.gone = true;
          clearTimeout(this.timer);
        }
      },
    ),
  ];
}

/** Editor extension: shows the gutter while the host is switched on. */
export function blame(host: BlameHost | undefined, path: string): Extension {
  if (!host) return [];
  const slot = new Compartment();
  const content = () => (host.on ? blameGutter(host, path) : []);
  return [
    slot.of(content()),
    ViewPlugin.define((view) => {
      const off = host.listen(() => view.dispatch({ effects: slot.reconfigure(content()) }));
      return { destroy: off };
    }),
  ];
}
