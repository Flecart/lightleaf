/**
 * Review markup rules: which macros the editor highlights and offers to accept or reject.
 *
 * Stored per account as `{ "rules": [...] }` (see `/api/me/review-markup`); `null` means the
 * defaults below, which are the AI edit macros and `\ANG` comments. Each rule names a macro and one
 * of five behaviours:
 *   add       \X[tag]{text}           accept -> text,    reject -> nothing
 *   del       \X[tag]{text}           accept -> nothing, reject -> text
 *   delmoved  \X[tag]{where}{block}   accept -> nothing, reject -> block
 *   note      \X[tag]{text}           resolve -> nothing (counted with the edits)
 *   comment   \X[tag]{text}           resolve -> nothing (counted as a comment)
 * Validation is a pure function, so it can be tested in isolation.
 */
import { get, put } from '../api';

export type MarkAction = 'add' | 'del' | 'delmoved' | 'note' | 'comment';

export interface MarkRule {
  /** Macro name without the backslash, e.g. `AIadd`. */
  macro: string;
  action: MarkAction;
  /** Shown in front of each mark. */
  label: string;
  /** Text colour in the light theme (hex); the background is a faint tint of it. */
  color: string;
  /** Text colour in the dark theme (hex). */
  darkColor: string;
}

export const ACTIONS: MarkAction[] = ['add', 'del', 'delmoved', 'note', 'comment'];

/** Upper bound on rules, to keep the per-keystroke scan cheap. */
const MAX_RULES = 50;

export const DEFAULT_RULES: MarkRule[] = [
  { macro: 'AIadd', action: 'add', label: 'AI add', color: '#2F6F8F', darkColor: '#8FC0D8' },
  { macro: 'AIdel', action: 'del', label: 'AI delete', color: '#A8574F', darkColor: '#E0A097' },
  { macro: 'AIdelmoved', action: 'delmoved', label: 'AI moved', color: '#A8574F', darkColor: '#E0A097' },
  { macro: 'AInote', action: 'note', label: 'AI note', color: '#7B6C96', darkColor: '#BBAED6' },
  { macro: 'ANG', action: 'comment', label: 'Comment', color: '#8A6A1F', darkColor: '#D8BE7A' },
];

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export interface CompiledRules {
  rules: MarkRule[];
  /** Problems with the stored rules; rules with problems are left out. */
  warnings: string[];
}

/** Validate stored rules. Never throws: anything unusable is dropped with a warning. */
export function compileRules(stored: unknown): CompiledRules {
  if (stored === null || stored === undefined) return { rules: DEFAULT_RULES, warnings: [] };
  const list = (stored as { rules?: unknown }).rules;
  if (!Array.isArray(list)) return { rules: DEFAULT_RULES, warnings: ['Expected an object with a "rules" list; using the defaults'] };
  const rules: MarkRule[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  list.forEach((r: any, i) => {
    const where = `Rule ${i + 1}`;
    if (!r || typeof r !== 'object') return warnings.push(`${where}: not an object`);
    const macro = typeof r.macro === 'string' ? r.macro.replace(/^\\/, '') : '';
    if (!/^[A-Za-z@]+$/.test(macro)) return warnings.push(`${where}: "macro" must be letters only, like "AIadd"`);
    if (seen.has(macro)) return warnings.push(`${where}: \\${macro} is defined twice`);
    if (!ACTIONS.includes(r.action)) return warnings.push(`${where}: "action" must be one of ${ACTIONS.join(', ')}`);
    const color = r.color ?? '#7B6C96';
    const darkColor = r.darkColor ?? color;
    if (!HEX.test(color) || !HEX.test(darkColor)) return warnings.push(`${where}: colours must be hex, like "#2F6F8F"`);
    if (rules.length >= MAX_RULES) return warnings.push(`${where}: at most ${MAX_RULES} rules`);
    seen.add(macro);
    const label = typeof r.label === 'string' && r.label.trim() ? r.label.trim().slice(0, 40) : macro;
    rules.push({ macro, action: r.action, label, color, darkColor });
  });
  return { rules, warnings };
}

/** The rules as editable JSON text (what the settings card shows). */
export function rulesText(rules: MarkRule[]): string {
  return '[\n' + rules.map((r) => '  ' + JSON.stringify(r)).join(',\n') + '\n]';
}

/** The user's stored rules object, or null for the defaults. */
export async function fetchMarkupRules(): Promise<{ rules: unknown } | null> {
  const r = await get<{ settings: { rules: unknown } | null }>('/api/me/review-markup');
  return r.settings;
}

export function saveMarkupRules(settings: { rules: unknown } | null): Promise<unknown> {
  return put('/api/me/review-markup', { settings });
}

/** The rules for the editor; the defaults if the stored ones cannot be loaded. */
export async function loadMarkupRules(): Promise<MarkRule[]> {
  try {
    return compileRules(await fetchMarkupRules()).rules;
  } catch {
    return DEFAULT_RULES;
  }
}
