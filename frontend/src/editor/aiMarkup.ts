// Finds review markup (AI edits, comments: the macros come from markupRules.ts) in LaTeX source
// and computes what accepting or rejecting it does.
// Markdown files use the same macros; there `%` does not start a comment.
// Pure functions (no CodeMirror) so they can be tested in isolation.

import { DEFAULT_RULES, MarkAction, MarkRule } from './markupRules';

export type AIKind = MarkAction;

export interface AIMark {
  kind: AIKind;
  /** The rule that matched. */
  rule: MarkRule;
  /** Whole macro, from the backslash to the closing brace of the last argument. */
  from: number;
  to: number;
  tag: string;
  /** Text kept on accept (add) or on reject (del, delmoved). */
  body: { from: number; to: number };
  /** \AIdelmoved destination. */
  where?: string;
}

/** Lookup table and pattern for a rule list, cached per list (lists are replaced, never mutated). */
const compiled = new WeakMap<MarkRule[], { byName: Map<string, MarkRule>; re: RegExp }>();

function matcher(rules: MarkRule[]) {
  let c = compiled.get(rules);
  if (!c) {
    const byName = new Map(rules.map((r) => [r.macro, r]));
    // Longest first, so \AIdelmoved is not read as \AIdel; names are validated as [A-Za-z@]+.
    const names = [...byName.keys()].sort((a, b) => b.length - a.length);
    const re = names.length ? new RegExp(`\\\\(${names.join('|')})(?![A-Za-z@])`, 'g') : /(?!)/g;
    c = { byName, re };
    compiled.set(rules, c);
  }
  return c;
}

/** Index of the matching close bracket for the open bracket at `i`, or -1. Skips \-escapes and (in LaTeX) % comments. */
function matchClose(text: string, i: number, open: string, close: string, latex: boolean): number {
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (c === '\\') j++;
    else if (c === '%' && latex) {
      const nl = text.indexOf('\n', j);
      if (nl < 0) return -1;
      j = nl;
    } else if (c === open) depth++;
    else if (c === close && --depth === 0) return j;
  }
  return -1;
}

function skipSpace(text: string, i: number): number {
  while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n')) i++;
  return i;
}

/** All complete AI marks, outermost only (marks nested inside another mark are left to a later pass). */
export function findAIMarks(text: string, latex = true, rules: MarkRule[] = DEFAULT_RULES): AIMark[] {
  const marks: AIMark[] = [];
  const { byName, re: pattern } = matcher(rules);
  const re = new RegExp(pattern.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const from = m.index;
    if (isEscapedOrCommented(text, from, latex)) continue;
    const rule = byName.get(m[1])!;
    const spec = { kind: rule.action, args: rule.action === 'delmoved' ? 2 : 1 };
    let i = skipSpace(text, re.lastIndex);
    let tag = '';
    if (text[i] === '[') {
      const end = matchClose(text, i, '[', ']', latex);
      if (end < 0) continue;
      tag = text.slice(i + 1, end).trim();
      i = skipSpace(text, end + 1);
    }
    const args: { from: number; to: number }[] = [];
    for (let a = 0; a < spec.args; a++) {
      if (text[i] !== '{') break;
      const end = matchClose(text, i, '{', '}', latex);
      if (end < 0) break;
      args.push({ from: i + 1, to: end });
      i = a + 1 < spec.args ? skipSpace(text, end + 1) : end + 1;
    }
    if (args.length < spec.args) continue;
    const body = args[args.length - 1];
    marks.push({
      kind: spec.kind,
      rule,
      from,
      to: i,
      tag,
      body,
      where: spec.kind === 'delmoved' ? text.slice(args[0].from, args[0].to) : undefined,
    });
    re.lastIndex = i;
  }
  return marks;
}

/** The backslash at `pos` is itself escaped (\\AIadd) or sits in a % comment on its line (LaTeX only). */
function isEscapedOrCommented(text: string, pos: number, latex: boolean): boolean {
  let bs = 0;
  for (let j = pos - 1; j >= 0 && text[j] === '\\'; j--) bs++;
  if (bs % 2 === 1) return true;
  if (!latex) return false;
  const lineStart = text.lastIndexOf('\n', pos - 1) + 1;
  for (let j = lineStart; j < pos; j++) {
    if (text[j] === '\\') j++;
    else if (text[j] === '%') return true;
  }
  return false;
}

export interface Change {
  from: number;
  to: number;
  insert: string;
}

/** The edit that accepts (`true`) or rejects (`false`) a mark. Notes and comments are removed either way. */
export function resolveMark(text: string, mark: AIMark, accept: boolean): Change {
  const keep = mark.kind === 'add' ? accept : mark.kind === 'note' || mark.kind === 'comment' ? false : !accept;
  if (keep) return { from: mark.from, to: mark.to, insert: text.slice(mark.body.from, mark.body.to) };
  // Removing the whole macro: also drop one adjacent space so "a \AIdel{b} c" becomes "a c", not "a  c",
  // and "a \AInote{b}." becomes "a.".
  let { from, to } = mark;
  const before = text[from - 1];
  const after = text[to];
  if (before === ' ' && (after === undefined || /[\s.,;:!?)\]]/.test(after))) from--;
  else if ((before === undefined || before === '\n') && after === ' ') to++;
  return { from, to, insert: '' };
}

/** Changes that resolve every mark, in document order and non-overlapping. Nested marks need another pass. */
export function resolveAll(text: string, accept: boolean, latex = true, rules: MarkRule[] = DEFAULT_RULES): Change[] {
  const out: Change[] = [];
  let last = -1;
  for (const mark of findAIMarks(text, latex, rules)) {
    const c = resolveMark(text, mark, accept);
    if (c.from < last) c.from = last; // two removals may both claim the space between them
    out.push(c);
    last = c.to;
  }
  return out;
}

/** Apply non-overlapping changes in document order (for tests and previews). */
export function applyChanges(text: string, changes: Change[]): string {
  let out = '';
  let pos = 0;
  for (const c of changes) {
    out += text.slice(pos, c.from) + c.insert;
    pos = c.to;
  }
  return out + text.slice(pos);
}
