import { useEffect, useRef, useState } from 'preact/hooks';
import { CompileResult } from '../api';
import { Icon, Spinner } from '../ui';
import { useDismiss } from './OutputFiles';
import './compile.css';

export interface CompileOptions {
  draft: boolean;
  halt: boolean;
}

/** Why a compiler cannot honour an option (absent: it can). Mirrors `Options::supported`. */
const UNSUPPORTED: Record<string, { draft?: string; halt?: string; clean?: string }> = {
  folio: {
    draft: 'Only pdflatex has this. folio always includes images.',
    halt: 'Only pdflatex has this. folio always reports every error it finds.',
  },
  typst: {
    draft: 'Only pdflatex has this. Typst always includes images.',
    halt: 'Not needed: Typst never makes a PDF when there are errors.',
  },
  markdown: {
    draft: 'Only pdflatex has this.',
    halt: 'Only pdflatex has this. Markdown pages always render.',
    clean: 'Not needed: Markdown pages are rendered afresh every time.',
  },
};

interface Props {
  compiling: boolean;
  compiler: string;
  options: CompileOptions;
  onOptions: (o: CompileOptions) => void;
  auto: boolean;
  onAuto: (on: boolean) => void;
  canWrite: boolean;
  onCompile: () => void;
  onClean: () => void;
  onStop: (all: boolean) => void;
}

/** Recompile, its menu of options, and Stop while a compile runs. */
export function CompileControls(props: Props) {
  const { compiling, options } = props;
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useDismiss(root, open, () => setOpen(false));
  const no = UNSUPPORTED[props.compiler] ?? {};
  const active = [options.draft && !no.draft && 'draft', options.halt && !no.halt && 'stops at errors'].filter(Boolean);
  const run = (f: () => void) => () => {
    setOpen(false);
    f();
  };

  const option = (label: string, hint: string, on: boolean, set: (on: boolean) => void, why?: string) => (
    <label class={`compile-option ${why ? 'off' : ''}`}>
      <input type="checkbox" checked={on && !why} disabled={!!why} onChange={(e) => set(e.currentTarget.checked)} />
      <span>{label}<small>{why ?? hint}</small></span>
    </label>
  );

  return (
    <div class="compile-controls" ref={root}>
      <div class="recompile">
        <button
          class={`btn recompile-btn ${compiling ? 'busy' : ''}`}
          onClick={() => props.onCompile()}
          disabled={compiling}
          title={`Recompile (Ctrl+S)${active.length ? `, ${active.join(', ')}` : ''}`}
        >
          {compiling ? <Spinner /> : <Icon name="refresh" />} {compiling ? 'Compiling…' : 'Recompile'}
          {active.length > 0 && <i class="option-dot" />}
        </button>
        <button class="recompile-more" aria-label="Compile options" aria-expanded={open} title="Compile options" onClick={() => setOpen(!open)}>
          <Icon name="chevron-down" size={13} />
        </button>
        <label class="auto-toggle" title="Recompile automatically after edits">
          <input type="checkbox" checked={props.auto} onChange={(e) => props.onAuto(e.currentTarget.checked)} /> Auto
        </label>
      </div>
      {compiling && <StopButton onStop={() => props.onStop(false)} />}
      {open && (
        <div class="menu compile-menu">
          {option('Auto compile', 'Compile shortly after each edit', props.auto, props.onAuto)}
          {option('Draft mode', 'Frames instead of images, so it is faster', options.draft, (draft) => props.onOptions({ ...options, draft }), no.draft)}
          {option('Stop on first error', 'No PDF until every error is fixed', options.halt, (halt) => props.onOptions({ ...options, halt }), no.halt)}
          <hr />
          <button disabled={compiling || !!no.clean} onClick={run(props.onClean)}>
            <Icon name="trash" />
            <span>Recompile from scratch<small>{no.clean ?? 'Deletes auxiliary files first. Helps when errors do not go away.'}</small></span>
          </button>
          {props.canWrite && (
            <button onClick={run(() => props.onStop(true))}>
              <Icon name="x" />
              <span>Stop everyone’s compiles<small>Also those started by collaborators on this project</small></span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Appears after a moment, so quick compiles do not make the toolbar jump. */
function StopButton({ onStop }: { onStop: () => void }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setShown(true), 700);
    return () => clearTimeout(t);
  }, []);
  if (!shown) return null;
  return (
    <button class="btn small stop-btn" onClick={onStop} title="Stop the compile you are waiting for">
      <i /> Stop
    </button>
  );
}

export interface CompileRun {
  at: number;
  ms: number;
  status: CompileResult['status'];
  file: string;
  note: string;
}

export const compileRun = (r: CompileResult): CompileRun => ({
  at: Date.now(),
  ms: r.durationMs,
  status: r.status,
  file: r.mainFile,
  note: [r.options?.clean && 'from scratch', r.options?.draft && 'draft'].filter(Boolean).join(', '),
});

const STATUS: Record<CompileRun['status'], string> = {
  success: 'ok',
  errors: 'with errors',
  failure: 'failed',
  timeout: 'timed out',
  stopped: 'stopped',
};

/** How long the last compile took; hovering or focusing it shows this session's earlier ones. */
export function CompileTime({ runs }: { runs: CompileRun[] }) {
  const last = runs.at(-1);
  if (!last) return null;
  const recent = runs.slice(-10).reverse();
  const max = Math.max(...recent.map((r) => r.ms), 1);
  const secs = (ms: number) => `${(ms / 1000).toFixed(ms < 995 ? 2 : 1)}s`;
  return (
    <div class="compile-time" tabIndex={0} aria-label={`Last compile took ${secs(last.ms)}`}>
      <span class="muted small">{(last.ms / 1000).toFixed(1)}s</span>
      <div class="menu" role="tooltip">
        <div class="menu-label">Compile times in this session</div>
        <table>
          {recent.map((r) => (
            <tr key={r.at}>
              <td class="muted">{new Date(r.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</td>
              <td class="bar"><i class={r.status === 'success' ? '' : 'bad'} style={{ width: `${Math.max(3, (r.ms / max) * 100)}%` }} /></td>
              <td class="right">{secs(r.ms)}</td>
              <td class="muted">{[STATUS[r.status], r.note].filter(Boolean).join(', ')}</td>
            </tr>
          ))}
        </table>
      </div>
    </div>
  );
}
