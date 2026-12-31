import { useEffect, useRef } from 'preact/hooks';
import type { FindState } from './useFind';
import { PdfIcon } from './icons';

export function FindBar({ find, onClose, nonce }: { find: FindState; onClose: () => void; nonce: number }) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [nonce]);
  const { opts, setOpts } = find;
  const status = !find.query.trim()
    ? ''
    : find.count
      ? `${find.position || 1} of ${find.count}${find.capped ? '+' : ''}${find.busy ? '…' : ''}`
      : find.busy
        ? 'Searching…'
        : 'No results';
  return (
    <div class="pdf-find" role="search">
      <PdfIcon name="search" size={14} />
      <input
        ref={input}
        type="text"
        placeholder="Find in PDF"
        aria-label="Find in PDF"
        value={find.query}
        onInput={(e) => find.setQuery(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            find.step(e.shiftKey ? -1 : 1);
          }
        }}
      />
      <span class={`pdf-find-count small ${status === 'No results' ? 'none' : 'muted'}`} role="status">{status}</span>
      <button class="icon-btn" title="Previous match (Shift+Enter)" aria-label="Previous match" onClick={() => find.step(-1)}><PdfIcon name="up" /></button>
      <button class="icon-btn" title="Next match (Enter)" aria-label="Next match" onClick={() => find.step(1)}><PdfIcon name="down" /></button>
      <button class={`icon-btn text ${opts.matchCase ? 'active' : ''}`} aria-pressed={opts.matchCase} aria-label="Match case" title="Match case" onClick={() => setOpts({ ...opts, matchCase: !opts.matchCase })}>Aa</button>
      <button class={`icon-btn text ${opts.wholeWord ? 'active' : ''}`} aria-pressed={opts.wholeWord} aria-label="Whole words" title="Whole words" onClick={() => setOpts({ ...opts, wholeWord: !opts.wholeWord })}><u>ab</u></button>
      <button class="icon-btn" title="Close (Esc)" aria-label="Close find" onClick={onClose}><PdfIcon name="x" /></button>
    </div>
  );
}
