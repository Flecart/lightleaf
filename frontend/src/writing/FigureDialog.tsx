import { useMemo, useState, useEffect } from 'preact/hooks';
import type { EditorView } from '@codemirror/view';
import { type FigureHost, figurePath, LATEX_FIGURE, MARKDOWN_FIGURE, TYPST_FIGURE } from '../editor/dropFigures';
import { Icon, Modal, toast } from '../ui';
import { insertBlock } from './commands';
import type { Dialect } from './dialect';
import { type FigureItem, figurePackages, figureSource, labelFor } from './figures';
import { cellProblem } from './tables';
import { track } from './tracked';

interface Props {
  dialect: Dialect;
  view: EditorView;
  path: string;
  projectId: string;
  figures: FigureHost;
  needPackage: (pkg: string, what: string) => void;
  onClose: () => void;
}

const PLACEMENTS: Record<Dialect, [string, string][]> = {
  latex: [['htbp', 'Where it fits'], ['t', 'Top of page'], ['b', 'Bottom of page'], ['h', 'Here if possible'], ['H', 'Exactly here'], ['p', 'Page of floats']],
  typst: [['', 'Here'], ['auto', 'Top or bottom'], ['top', 'Top of page'], ['bottom', 'Bottom of page']],
  markdown: [],
};

const accepts: Record<Dialect, RegExp> = { latex: LATEX_FIGURE, typst: TYPST_FIGURE, markdown: MARKDOWN_FIGURE };

export default function FigureDialog(props: Props) {
  const { dialect, view, figures } = props;
  const at = useMemo(() => track(view, view.state.selection.main.head), []);
  useEffect(() => () => at.stop(), []);
  const [added, setAdded] = useState<string[]>([]);
  const [items, setItems] = useState<FigureItem[]>([]);
  const [query, setQuery] = useState('');
  const [width, setWidth] = useState(80);
  const [caption, setCaption] = useState('');
  const [label, setLabel] = useState<string | null>(null);
  const [placement, setPlacement] = useState(PLACEMENTS[dialect][0]?.[0] ?? '');
  const [wide, setWide] = useState(false);
  const [sideBySide, setSideBySide] = useState(true);
  const [perRow, setPerRow] = useState(2);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);

  const images = [...new Set([...added, ...figures.entries().filter((e) => e.kind === 'file').map((e) => e.path)])].filter((p) => accepts[dialect].test(p));
  const shown = images.filter((p) => p.toLowerCase().includes(query.trim().toLowerCase()));
  const src = (p: string) => `/api/projects/${props.projectId}/file?path=${encodeURIComponent(p)}`;
  const toggle = (path: string) => setItems((xs) => (xs.some((x) => x.path === path) ? xs.filter((x) => x.path !== path) : [...xs, { path, caption: '' }]));

  const upload = async (files: File[]) => {
    const ok = files.filter((f) => accepts[dialect].test(f.name));
    if (ok.length < files.length) toast('Some files are not images this document can include', 'error');
    if (ok.length === 0) return;
    const entries = figures.entries();
    const taken = new Set([...entries.map((e) => e.path), ...added]);
    const jobs = ok.map((file) => {
      const path = figurePath(props.path, file.name, entries, taken);
      taken.add(path);
      return { file, path };
    });
    setBusy(true);
    const saved = await figures.upload(jobs);
    setBusy(false);
    if (!saved) return;
    setAdded((a) => [...saved, ...a]);
    setItems((xs) => [...xs, ...saved.map((path) => ({ path, caption: '' }))]);
  };

  const several = items.length > 1;
  const effective = (label ?? (items[0] ? labelFor(items[0].path) : '')).trim().replace(/[^\p{L}\p{N}:_.-]+/gu, '-');
  const spec = { items, width, caption, label: effective, placement, wide, sideBySide, perRow };
  const problem = [caption, ...items.map((i) => i.caption)].map((c) => cellProblem(dialect, c)).find(Boolean);
  const source = items.length > 0 ? figureSource(dialect, props.path, figures.mainFile(), spec) : '';

  const insert = () => {
    const pos = at.get();
    if (!pos || view.state.readOnly) {
      toast('The document was reloaded meanwhile; copy the source below and try again', 'error');
      return;
    }
    insertBlock(view, source, pos.to);
    for (const p of figurePackages(dialect, spec)) props.needPackage(p, 'This figure');
    props.onClose();
    view.focus();
  };

  return (
    <Modal
      title="Insert figure" wide onClose={props.onClose}
      footer={
        <div class="row">
          {problem && <span class="wt-problem">A caption {problem}</span>}
          <div class="spacer" />
          <button class="btn" onClick={props.onClose}>Cancel</button>
          <button class="btn primary" disabled={items.length === 0 || !!problem} onClick={insert}>{several && !sideBySide ? 'Insert figures' : 'Insert figure'}</button>
        </div>
      }
    >
      <div
        class={`wt-figure ${over ? 'over' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); upload(Array.from(e.dataTransfer?.files ?? [])); }}
      >
        <div class="row">
          <input class="grow" type="search" placeholder="Search images in this project" aria-label="Search images" value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
          <label class={`btn ${busy ? 'busy' : ''}`}>
            <Icon name="upload" /> {busy ? 'Uploading…' : 'Upload'}
            <input
              type="file" multiple hidden disabled={busy} accept={dialect === 'latex' ? '.png,.jpg,.jpeg,.pdf,.eps' : '.png,.jpg,.jpeg,.gif,.svg,.webp'}
              onChange={(e) => {
                const files = Array.from(e.currentTarget.files ?? []);
                e.currentTarget.value = '';
                upload(files);
              }}
            />
          </label>
        </div>
        <div class="wt-images">
          {shown.map((p) => {
            const n = items.findIndex((i) => i.path === p);
            return (
              <button class={n >= 0 ? 'active' : ''} aria-pressed={n >= 0} title={p} onClick={() => toggle(p)}>
                {/\.(pdf|eps)$/i.test(p) ? <span class="wt-thumb"><Icon name="file" size={30} />{p.split('.').pop()!.toUpperCase()}</span> : <img src={src(p)} alt="" loading="lazy" />}
                <span class="wt-name">{p.split('/').pop()}</span>
                {n >= 0 && <span class="wt-order">{n + 1}</span>}
              </button>
            );
          })}
          {shown.length === 0 && <p class="muted">{images.length > 0 ? 'No image matches.' : 'No images yet: upload one or drop it here.'}</p>}
        </div>
        {items.length > 0 && (
          <div class="stack">
            {several && (
              <div class="row wrap">
                <div class="segmented">
                  <button class={sideBySide ? 'active' : ''} onClick={() => setSideBySide(true)}>Side by side</button>
                  <button class={sideBySide ? '' : 'active'} onClick={() => setSideBySide(false)}>Separate figures</button>
                </div>
                {sideBySide && dialect !== 'markdown' && (
                  <label class="check">
                    Per row
                    <select value={perRow} onChange={(e) => setPerRow(Number(e.currentTarget.value))}>
                      {[1, 2, 3, 4].map((n) => <option value={n}>{n}</option>)}
                    </select>
                  </label>
                )}
              </div>
            )}
            <div class="ed-settings-grid">
              {several && items.map((it, i) => (
                <>
                  <label for={`wt-sub-${i}`} title={it.path}>{it.path.split('/').pop()}</label>
                  <input
                    id={`wt-sub-${i}`} value={it.caption} placeholder={sideBySide ? 'Caption of this part' : 'Caption'}
                    onInput={(e) => { const c = e.currentTarget.value; setItems((xs) => xs.map((x, j) => (j === i ? { ...x, caption: c } : x))); }}
                  />
                </>
              ))}
              {(!several || sideBySide) && (
                <>
                  <label for="wt-fig-caption">{dialect === 'markdown' && !several ? 'Description' : 'Caption'}</label>
                  <input id="wt-fig-caption" value={caption} onInput={(e) => setCaption(e.currentTarget.value)} />
                </>
              )}
              {dialect !== 'markdown' && (
                <>
                  <label for="wt-fig-label">Label</label>
                  <input id="wt-fig-label" value={label ?? effective} spellcheck={false} onInput={(e) => setLabel(e.currentTarget.value)} />
                  <label for="wt-fig-width">Width</label>
                  <div class="row">
                    <input id="wt-fig-width" class="grow" type="range" min={10} max={100} step={5} value={width} onInput={(e) => setWidth(Number(e.currentTarget.value))} />
                    <span class="wt-percent">{width}%</span>
                  </div>
                  <label for="wt-fig-placement">Placement</label>
                  <select id="wt-fig-placement" value={placement} onChange={(e) => setPlacement(e.currentTarget.value)}>
                    {PLACEMENTS[dialect].map(([v, l]) => <option value={v}>{l}</option>)}
                  </select>
                </>
              )}
            </div>
            {dialect === 'latex' && <label class="check"><input type="checkbox" checked={wide} onChange={(e) => setWide(e.currentTarget.checked)} /> Span both columns (two-column papers)</label>}
            <details class="wt-source">
              <summary>Source</summary>
              <pre class="code">{source}</pre>
            </details>
          </div>
        )}
      </div>
    </Modal>
  );
}
