import { useEffect, useState } from 'preact/hooks';
import { get, put } from '../api';
import { Icon, Modal, Spinner, toast } from '../ui';
import { allWords, WordCounts } from './wordCount';

interface FullCounts extends WordCounts {
  headingCount: number;
  floatCount: number;
}

export interface WordReport {
  mainFile: string;
  format: 'latex' | 'typst' | 'markdown';
  total: FullCounts;
  sections: { title: string; level: number; file: string; line: number; counts: FullCounts }[];
  files: { path: string; counts: FullCounts }[];
  missing: string[];
  goal: { words: number; kind: 'target' | 'limit'; scope: 'text' | 'all' } | null;
}

const n = (x: number) => x.toLocaleString('en-US');

/** Words of each section with everything nested below it. */
function withSubsections(sections: WordReport['sections']): number[] {
  return sections.map((s, i) => {
    let sum = allWords(s.counts);
    if (!s.title) return sum;
    for (let k = i + 1; k < sections.length && sections[k]!.title && sections[k]!.level > s.level; k++) sum += allWords(sections[k]!.counts);
    return sum;
  });
}

interface Props {
  projectId: string;
  focus: string | null;
  canWrite: boolean;
  onJump: (file: string, line: number) => void;
  onClose: () => void;
  onGoal: () => void;
}

export function WordCountDialog(props: Props) {
  const [report, setReport] = useState<WordReport | null>(null);
  const [error, setError] = useState('');
  const load = () =>
    get<WordReport>(`/api/projects/${props.projectId}/wordcount?focus=${encodeURIComponent(props.focus ?? '')}`).then(setReport, (e) => setError(e.message));
  useEffect(() => {
    load();
  }, []);

  if (!report) {
    return (
      <Modal title="Word count" onClose={props.onClose}>{error ? <p>{error}</p> : <div class="pad center"><Spinner /></div>}</Modal>
    );
  }
  const t = report.total;
  const sums = withSubsections(report.sections);
  const max = Math.max(1, ...sums);
  const top = Math.min(...report.sections.filter((s) => s.title).map((s) => s.level));
  const math = t.inlineMath + t.displayMath;
  return (
    <Modal title="Word count" onClose={props.onClose} wide>
      <p class="muted small count-scope">
        {report.format === 'markdown' ? 'All pages of this project.' : <><code>{report.mainFile}</code> and the files it includes.</>}{' '}
        Tables, code, bibliographies and formulas are not counted as words.
        {report.format === 'latex' && <> Wrap a passage in <code>%TC:ignore</code> … <code>%TC:endignore</code> to leave it out.</>}
      </p>
      <div class="count-tiles">
        <div class="main"><b data-testid="total-words">{n(allWords(t))}</b> words in total</div>
        <div><b>{n(t.text)}</b> text</div>
        <div><b>{n(t.headers)}</b> headings ({n(t.headingCount)})</div>
        <div><b>{n(t.captions)}</b> captions</div>
        <div><b>{n(t.notes)}</b> footnotes</div>
        <div title={`${n(t.inlineMath)} inline, ${n(t.displayMath)} displayed`}><b>{n(math)}</b> formulas</div>
        <div><b>{n(t.floatCount)}</b> figures and tables</div>
      </div>
      {report.missing.length > 0 && <p class="alert">Not counted because the file is missing: {report.missing.join(', ')}</p>}

      <h3>Goal</h3>
      <GoalForm {...props} goal={report.goal} onSaved={() => { load(); props.onGoal(); }} />

      {report.sections.some((s) => s.title) && (
        <>
          <h3>By section</h3>
          <table class="count-table">
            {report.sections.map((s, i) => (
              <tr key={i}>
                <td style={{ paddingLeft: `${s.title ? Math.max(0, s.level - top) * 16 : 0}px` }}>
                  <button class="link" onClick={() => { props.onClose(); props.onJump(s.file, s.line); }}>
                    {s.title || (report.format === 'markdown' ? s.file : 'Before the first section')}
                  </button>
                </td>
                <td class="bar"><i style={{ width: `${(sums[i]! / max) * 100}%` }} /></td>
                <td class="right">{n(sums[i]!)}</td>
              </tr>
            ))}
          </table>
        </>
      )}
      {report.files.length > 1 && (
        <>
          <h3>By file</h3>
          <table class="count-table">
            {report.files.map((f) => (
              <tr key={f.path}>
                <td><button class="link" onClick={() => { props.onClose(); props.onJump(f.path, 1); }}>{f.path}</button></td>
                <td class="right">{n(allWords(f.counts))}</td>
              </tr>
            ))}
          </table>
        </>
      )}
    </Modal>
  );
}

function GoalForm(props: { projectId: string; canWrite: boolean; goal: WordReport['goal']; onSaved: () => void }) {
  const [words, setWords] = useState(props.goal ? String(props.goal.words) : '');
  const [kind, setKind] = useState(props.goal?.kind ?? 'target');
  const [scope, setScope] = useState(props.goal?.scope ?? 'all');
  if (!props.canWrite) {
    if (!props.goal) return <p class="muted small">No goal set.</p>;
    return <p>{kind === 'limit' ? 'At most' : 'At least'} {n(props.goal.words)} words {scope === 'text' ? 'of text' : 'in total'}.</p>;
  }
  const save = async (e: Event | null, value: number) => {
    e?.preventDefault();
    try {
      await put(`/api/projects/${props.projectId}/word-goal`, { words: value, kind, scope });
      if (!value) setWords('');
      toast(value ? 'Goal saved for everyone on this project' : 'Goal removed', 'success');
      props.onSaved();
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };
  return (
    <form class="goal-form" onSubmit={(e) => save(e, Number(words) || 0)}>
      <select aria-label="Kind of goal" value={kind} onChange={(e) => setKind(e.currentTarget.value as 'target' | 'limit')}>
        <option value="target">At least</option>
        <option value="limit">At most</option>
      </select>
      <input type="number" min="1" max="10000000" required placeholder="8000" aria-label="Words" value={words} onInput={(e) => setWords(e.currentTarget.value)} />
      <select aria-label="What counts" value={scope} onChange={(e) => setScope(e.currentTarget.value as 'text' | 'all')}>
        <option value="all">words in total</option>
        <option value="text">words of text only</option>
      </select>
      <button class="btn primary">Save</button>
      {props.goal && <button type="button" class="btn" onClick={() => save(null, 0)}><Icon name="trash" size={14} /> Remove</button>}
    </form>
  );
}
