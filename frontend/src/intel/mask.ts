/**
 * Blanks everything TeX does not read as code: comments, verbatim text, URLs, `\iffalse` blocks and
 * whatever follows `\end{document}`. The result has the same length and line breaks as the source,
 * so offsets into one are offsets into the other.
 */

const VERBATIM_ENVS = [
  'verbatim', 'verbatim*', 'Verbatim', 'Verbatim*', 'BVerbatim', 'LVerbatim', 'SaveVerbatim', 'lstlisting', 'minted',
  'comment', 'filecontents', 'filecontents*', 'tcblisting', 'pycode', 'luacode', 'luacode*', 'asy', 'dot2tex',
];
/** Commands whose argument is an address: `%`, `#`, `_` and `$` are ordinary characters in there. */
const URL_COMMANDS = new Set(['url', 'path', 'nolinkurl', 'href', 'burl', 'doi', 'urlprefix']);
/** `\if…` commands of LaTeX packages that take arguments and have no `\fi`. */
const NOT_CONDITIONALS = /^if(?:f|thenelse|str(?:equal|empty|eq|eqcase|eqx)|(?:not)?blank|def|undef|bool|toggle|num(?:comp|equal|less|greater|odd)|dim(?:comp|equal|less|greater)|cs(?:def|undef|string|macro|void|empty|equal|strequal)|boolexpr)$/;

export interface EmbeddedFile {
  name: string;
  from: number;
  to: number;
}

export interface Masked {
  text: string;
  /** Files written by `filecontents`. */
  embedded: EmbeddedFile[];
  /** The file changes how TeX reads characters, so brace and `$` counts mean nothing. */
  exotic: boolean;
}

const blank = (s: string) => s.replace(/[^\n]/g, ' ');

export function isConditional(name: string): boolean {
  return name.startsWith('if') && !NOT_CONDITIONALS.test(name);
}

/** End of the balanced group whose `{` is at `i` (just after its `}`), or -1. */
function rawGroupEnd(s: string, i: number, limit = 5000): number {
  let depth = 0;
  const stop = Math.min(s.length, i + limit);
  for (let j = i; j < stop; j++) {
    const c = s[j];
    if (c === '\\') j++;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return j + 1;
  }
  return -1;
}

/** Skips `[…]` groups and spaces from `i`. */
function skipOptions(s: string, i: number): number {
  const re = /[ \t]*\[(?:[^\]{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\]/y;
  for (;;) {
    re.lastIndex = i;
    const m = re.exec(s);
    if (!m) return i;
    i = re.lastIndex;
  }
}

/** Where the text hidden by a false conditional ends: its `\else` or `\fi`. */
function conditionalEnd(s: string, from: number): number {
  const re = /\\(if[a-zA-Z@]*|else|fi)(?![a-zA-Z@])/g;
  re.lastIndex = from;
  let depth = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m[1] === 'fi') {
      if (depth-- === 0) return m.index;
    } else if (m[1] === 'else') {
      if (depth === 0) return m.index;
    } else if (isConditional(m[1]!)) depth++;
  }
  return s.length;
}

export function mask(s: string, extraVerbatim: ReadonlySet<string> = new Set()): Masked {
  const out: string[] = [];
  const embedded: EmbeddedFile[] = [];
  let done = 0;
  const hide = (from: number, to: number) => {
    out.push(s.slice(done, from), blank(s.slice(from, to)));
    done = to;
  };
  const token = /\\(?:([a-zA-Z@]+)|[\s\S])|%/g;
  for (let m = token.exec(s); m; m = token.exec(s)) {
    const at = m.index;
    let next = token.lastIndex;
    if (m[0] === '%') {
      const nl = s.indexOf('\n', at);
      next = nl < 0 ? s.length : nl;
      hide(at, next);
      token.lastIndex = next;
      continue;
    }
    const name = m[1];
    if (!name) continue;
    if (name === 'begin') {
      const arg = /[ \t]*\{([^{}\n]*)\}/y;
      arg.lastIndex = next;
      const a = arg.exec(s);
      if (!a || !(VERBATIM_ENVS.includes(a[1]!) || extraVerbatim.has(a[1]!))) continue;
      const env = a[1]!;
      let from = arg.lastIndex;
      if (env !== 'comment') from = skipOptions(s, from);
      const close = s.indexOf(`\\end{${env}}`, from);
      const to = close < 0 ? s.length : close;
      if (env.startsWith('filecontents')) {
        const end = s[from] === '{' ? rawGroupEnd(s, from, 300) : -1;
        if (end > 0) {
          embedded.push({ name: s.slice(from + 1, end - 1).trim(), from: end, to });
          from = end;
        }
      }
      hide(from, to);
      token.lastIndex = to;
    } else if (name === 'end' && s.startsWith('{document}', next) && !/^\s*\}/.test(s.slice(next + 10, next + 40))) {
      hide(next + '{document}'.length, s.length);
      break;
    } else if (name === 'verb' || name === 'Verb' || name === 'lstinline' || name === 'mintinline') {
      let from = s[next] === '*' ? next + 1 : next;
      if (name !== 'verb') from = skipOptions(s, from);
      if (name === 'mintinline' && s[from] === '{') from = Math.max(from, rawGroupEnd(s, from, 200));
      const open = s[from];
      if (!open || /[a-zA-Z\s*]/.test(open)) continue;
      let to: number;
      if (open === '{' && name !== 'verb') to = rawGroupEnd(s, from);
      else {
        const nl = s.indexOf('\n', from);
        const close = s.indexOf(open, from + 1);
        to = close < 0 || (nl >= 0 && close > nl) ? -1 : close + 1;
      }
      if (to < 0) continue;
      hide(from, to);
      token.lastIndex = to;
    } else if (URL_COMMANDS.has(name)) {
      let from = skipOptions(s, next);
      if (/^\s+\{/.test(s.slice(from, from + 20))) from = s.indexOf('{', from);
      if (s[from] !== '{') continue;
      const to = rawGroupEnd(s, from);
      if (to < 0) continue;
      hide(from + 1, to - 1);
      token.lastIndex = to;
    } else if (name === 'iffalse' && s[next] !== '}') {
      const to = conditionalEnd(s, next);
      hide(at, to);
      token.lastIndex = to;
      if (s.startsWith('\\fi', to) && !/[a-zA-Z@]/.test(s[to + 3] ?? '')) {
        hide(to, to + 3);
        token.lastIndex = to + 3;
      }
    }
  }
  out.push(s.slice(done));
  const text = out.join('');
  return { text, embedded, exotic: /\\(?:catcode|MakeShortVerb|DefineShortVerb|lstMakeShortInline|lccode)(?![a-zA-Z])/.test(text) };
}
