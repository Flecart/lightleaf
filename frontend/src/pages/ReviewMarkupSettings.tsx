import { useEffect, useMemo, useState } from 'preact/hooks';
import { Icon, toast } from '../ui';
import { compileRules, DEFAULT_RULES, fetchMarkupRules, rulesText, saveMarkupRules } from '../editor/markupRules';

const DEFAULT_TEXT = rulesText(DEFAULT_RULES);

/** The rules text parsed for preview and saving; a JSON syntax error becomes a warning. */
function parse(text: string): { value: { rules: unknown } | null; rules: number; warnings: string[] } {
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch (e: any) {
    return { value: null, rules: 0, warnings: [`Not valid JSON: ${e.message}`] };
  }
  if (!Array.isArray(list)) return { value: null, rules: 0, warnings: ['Expected a JSON list of rules: [ {…}, {…} ]'] };
  const compiled = compileRules({ rules: list });
  return { value: { rules: list }, rules: compiled.rules.length, warnings: compiled.warnings };
}

/** Settings card for the review markup macros the editor highlights (stored per account). */
export function ReviewMarkupCard() {
  const [saved, setSaved] = useState<string | null>(null);
  const [draft, setDraft] = useState(DEFAULT_TEXT);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetchMarkupRules()
      .then((s) => {
        const text = s && Array.isArray(s.rules) ? JSON.stringify(s.rules, null, 2) : DEFAULT_TEXT;
        setSaved(text);
        setDraft(text);
      })
      .catch((e) => toast(`Could not load review markup settings: ${e.message}`, 'error'));
  }, []);

  const parsed = useMemo(() => parse(draft), [draft]);
  const dirty = saved !== null && saved !== draft;

  const save = async (text: string | null) => {
    setBusy(true);
    try {
      await saveMarkupRules(text === null ? null : parse(text).value);
      const next = text ?? DEFAULT_TEXT;
      setSaved(next);
      setDraft(next);
      toast('Review markup saved; reopen a project to use it', 'success');
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  if (saved === null) return null;
  const invalidJson = parsed.value === null;

  return (
    <section class="card review-markup">
      <h2><Icon name="edit" /> Review markup</h2>
      <p class="muted">
        Macros the editor highlights with accept/reject buttons, in <code>.tex</code> and Markdown files. Each rule has a{' '}
        <code>macro</code> name (without the backslash), an <code>action</code>, a <code>label</code> and hex colours for the light
        and dark themes (<code>color</code>, <code>darkColor</code>). Actions: <code>add</code> (accept keeps the text),{' '}
        <code>del</code> (accept removes it), <code>delmoved</code> (two arguments, <code>{'{where}{text}'}</code>), <code>note</code>{' '}
        and <code>comment</code> (removed when resolved; comments are counted separately). An optional <code>[tag]</code> before
        the text is shown in the label.
      </p>
      <label class="ls-label" for="rm-rules">Rules</label>
      <textarea
        id="rm-rules"
        class="ls-source"
        rows={10}
        spellcheck={false}
        value={draft}
        onInput={(e) => setDraft(e.currentTarget.value)}
      />
      <div class={`alert ${parsed.warnings.length ? 'error' : ''}`}>
        {parsed.rules} rules loaded
        {parsed.warnings.length > 0 && (
          <ul class="ls-warnings">
            {parsed.warnings.map((w) => (
              <li>{w}</li>
            ))}
          </ul>
        )}
      </div>
      <div class="row wrap">
        <button class="btn primary" disabled={!dirty || busy || invalidJson} onClick={() => save(draft)}>Save</button>
        <button class="btn" disabled={!dirty || busy} onClick={() => setDraft(saved)}>Discard changes</button>
        <button
          class="btn danger"
          disabled={busy}
          onClick={() => confirm('Replace your review markup rules with the defaults?') && save(null)}
        >
          Reset to defaults
        </button>
      </div>
    </section>
  );
}
