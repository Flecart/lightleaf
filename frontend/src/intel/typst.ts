/** Reads one Typst file into a `FileScan`: labels, references, headings, `#let` names and includes. */
import { emptyScan, FileScan, IncludeKind } from './types';

const LABEL_NAME = "[\\p{L}_][\\p{L}\\p{N}_:.-]*";

/** Blanks comments and raw blocks, keeping offsets. */
function maskTypst(s: string): string {
  return s.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|\/\*[\s\S]*?\*\/|(^|[^:])\/\/[^\n]*/g, (m, lead?: string) =>
    lead !== undefined ? lead + m.slice(lead.length).replace(/[^\n]/g, ' ') : m.replace(/[^\n]/g, ' '),
  );
}

export function scanTypst(path: string, text: string): FileScan {
  const scan = emptyScan(path, 'typst', text);
  const s = (scan.masked = maskTypst(text));

  for (const m of s.matchAll(/^[ \t]*(={1,6})[ \t]+(.+)$/gm)) {
    const title = m[2]!.replace(new RegExp(`\\s*<${LABEL_NAME}>\\s*$`, 'u'), '').trim();
    scan.headings.push({ level: m[1]!.length, title, from: m.index, to: m.index + m[0].length });
  }
  const headingBefore = (pos: number) => {
    let h = null;
    for (const x of scan.headings) if (x.from <= pos) h = x;
    return h;
  };

  for (const m of s.matchAll(new RegExp(`<(${LABEL_NAME})>`, 'gu'))) {
    const from = m.index + 1;
    const to = from + m[1]!.length;
    // keep: `ref(<x>)`, `cite(<x>)`, `form: …, <x>` use a label; anywhere else `<x>` attaches one.
    if (/[(,:]\s*$/.test(s.slice(Math.max(0, m.index - 20), m.index))) {
      scan.refs.push({ name: m[1]!, from, to, cmd: 'ref' });
      continue;
    }
    const lineFrom = s.lastIndexOf('\n', m.index) + 1;
    const line = s.slice(lineFrom, m.index).trim();
    const heading = headingBefore(m.index);
    const before = s.slice(Math.max(0, m.index - 1500), m.index).trimEnd();
    const label = { name: m[1]!, from, to, conditional: false };
    if (/^=+\s/.test(line)) scan.labels.push({ ...label, kind: 'section', context: heading?.title ?? '' });
    else if (before.endsWith('$')) {
      const open = before.lastIndexOf('$', before.length - 2);
      scan.labels.push({ ...label, kind: 'equation', context: before.slice(open + 1, -1).replace(/\s+/g, ' ').trim().slice(0, 160) });
    } else if (before.endsWith(')')) {
      const fig = before.lastIndexOf('#figure(');
      const body = fig < 0 ? '' : before.slice(fig);
      const caption = /caption:\s*\[((?:[^[\]]|\[[^\]]*\])*)\]/.exec(body)?.[1] ?? '';
      scan.labels.push({ ...label, kind: /\btable\(/.test(body) ? 'table' : 'figure', context: caption.replace(/\s+/g, ' ').trim() });
    } else scan.labels.push({ ...label, kind: 'text', context: heading?.title ?? '' });
  }

  for (const m of s.matchAll(new RegExp(`(?<![\\p{L}\\p{N}._%+-])@(${LABEL_NAME})`, 'gu'))) {
    const name = m[1]!.replace(/[.:]+$/, '');
    scan.refs.push({ name, from: m.index + 1, to: m.index + 1 + name.length, cmd: '@' });
  }

  for (const m of s.matchAll(/#?\blet\s+([\p{L}_][\p{L}\p{N}_-]*)(\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\))?\s*=/gu)) {
    const from = m.index + m[0].indexOf(m[1]!, m[0].indexOf('let') + 3);
    const args = m[2] ? m[3]!.split(',').filter((a) => a.trim() && !a.includes(':')).length : 0;
    scan.commands.push({
      name: m[1]!, from, to: from + m[1]!.length, args: Array.from({ length: args }, () => 'm'), body: null, math: false,
      def: { from: m.index, to: m.index + m[0].length },
    });
  }

  const include = (kind: IncludeKind, cmd: string, target: string, at: number, whole: string) => {
    if (/^@|^https?:/.test(target)) return;
    const from = at + whole.lastIndexOf(target);
    scan.includes.push({ kind, cmd, target, from, to: from + target.length, dynamic: false, conditional: false });
  };
  for (const m of s.matchAll(/\b(include|import)\s+"([^"\n]+)"/g)) include('tex', m[1]!, m[2]!, m.index, m[0]);
  for (const m of s.matchAll(/\b(image|read|csv|json|yaml|toml|xml)\(\s*"([^"\n]+)"/g)) include(m[1] === 'image' ? 'graphics' : 'asset', m[1]!, m[2]!, m.index, m[0]);
  for (const m of s.matchAll(/\bbibliography\(\s*(\(?[^)]*)/g)) {
    for (const f of m[1]!.matchAll(/"([^"\n]+\.(?:bib|ya?ml))"/g)) include('bib', 'bibliography', f[1]!, m.index + m[0].length - m[1]!.length + f.index, f[0]);
  }
  return scan;
}
