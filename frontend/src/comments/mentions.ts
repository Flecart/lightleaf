// @mentions in comment text. The server decides who is notified (src/notifications.rs,
// `mentioned`); this mirrors its rule for highlighting and offers names while typing.

export interface Person {
  id: number;
  name: string;
  email: string;
}

const WORD = /[\p{L}\p{N}]/u;

/** Length of the longest name or email of `people` at the start of `rest` (0: none). */
function nameLength(rest: string, people: Person[]): number {
  const low = rest.toLowerCase();
  let best = 0;
  for (const p of people) {
    for (const n of [p.name.trim(), p.email]) {
      if (n.length > best && low.startsWith(n.toLowerCase()) && !WORD.test(rest[n.length] ?? '')) best = n.length;
    }
  }
  return best;
}

/** Splits text into plain parts and mentions. */
export function splitMentions(body: string, people: Person[]): { text: string; mention: boolean }[] {
  const out: { text: string; mention: boolean }[] = [];
  let from = 0;
  for (let at = body.indexOf('@'); at >= 0; at = body.indexOf('@', at + 1)) {
    if (at > 0 && WORD.test(body[at - 1]!)) continue;
    const len = nameLength(body.slice(at + 1), people);
    if (!len) continue;
    if (at > from) out.push({ text: body.slice(from, at), mention: false });
    out.push({ text: body.slice(at, at + 1 + len), mention: true });
    from = at + 1 + len;
    at = from - 1;
  }
  if (from < body.length) out.push({ text: body.slice(from), mention: false });
  return out;
}

/** The people to offer for the unfinished mention before the cursor, if there is one. */
export function suggest(text: string, cursor: number, people: Person[]): { from: number; people: Person[] } | null {
  const m = /(^|[^\p{L}\p{N}])@([^@\n]{0,40})$/u.exec(text.slice(0, cursor));
  if (!m) return null;
  const query = m[2]!.toLowerCase();
  const starts = (s: string) => s.toLowerCase().startsWith(query);
  const found = people.filter((p) => starts(p.name) || starts(p.email) || p.name.split(/\s+/).some(starts));
  return found.length ? { from: cursor - m[2]!.length, people: found.slice(0, 6) } : null;
}

/** What to insert for a person: the name, or the email when several people share the name. */
export function mentionText(p: Person, people: Person[]): string {
  const same = people.filter((o) => o.name.trim().toLowerCase() === p.name.trim().toLowerCase());
  return same.length > 1 ? p.email : p.name.trim();
}
