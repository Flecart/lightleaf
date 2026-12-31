import { expect, Page, test } from '@playwright/test';
import { fuzzyFilter, fuzzyMatch } from '../../frontend/src/commands/fuzzy';
import { formatKeys, matchesChord } from '../../frontend/src/commands/keys';
import { ADMIN, ALICE, cursorLine, login, openNewProject, setEditorText } from './helpers';

const MOD = 'ControlOrMeta';

/** Adds files to a project through the API. */
async function addFiles(page: Page, id: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    const r = await page.request.post(`/api/projects/${id}/files`, { data: { path, kind: 'file', content } });
    expect(r.ok()).toBeTruthy();
  }
}

async function readFile(page: Page, id: string, path: string) {
  return (await page.request.get(`/api/projects/${id}/file?path=${encodeURIComponent(path)}`)).text();
}

const selection = (page: Page) => page.evaluate(() => getSelection()?.toString());
const panel = (page: Page) => page.locator('.search-side');
const summary = (page: Page) => page.locator('.search-summary');
const palette = (page: Page) => page.locator('.palette');
const active = (page: Page) => page.locator('.palette-item.active');

/** A LaTeX project with known text in three files. */
async function project(page: Page) {
  const id = await openNewProject(page, 'latex');
  await addFiles(page, id, {
    'chapters/intro.tex': '\\section{Introduction}\nOur network is a Network.\nnetworks differ.\n\\subsection{Motivation}\nend\n',
    'chapters/method.tex': '\\section{Method}\nThe network again.\n',
    'notes.md': '# Todo\ncheck the network\n',
  });
  await expect(page.locator('.tree-name', { hasText: 'notes.md' })).toBeVisible();
  return id;
}

test('fuzzy matching prefers word starts and runs', () => {
  expect(fuzzyMatch('xyz', 'main.tex')).toBeNull();
  expect(fuzzyMatch('mt', 'chapters/method.tex')!.positions).toEqual([9, 16]);
  const best = (q: string, items: string[]) => fuzzyFilter(q, items, (x) => x)[0]!.item;
  expect(best('main', ['appendix/domain.tex', 'main.tex'])).toBe('main.tex');
  expect(best('nf', ['Info file', 'New file'])).toBe('New file');
  expect(best('chin', ['chapters/intro.tex', 'machine.tex'])).toBe('chapters/intro.tex');
});

test('shortcuts follow the platform and the keyboard layout', () => {
  const press = (key: string, code: string, mods: Partial<Record<'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey', boolean>>) => ({
    key, code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods,
  });
  expect(formatKeys('Mod-Shift-f', true)).toBe('⇧⌘F');
  expect(formatKeys('Mod-Shift-f', false)).toBe('Ctrl+Shift+F');
  expect(formatKeys('Mod--', false)).toBe('Ctrl+-');
  expect(matchesChord(press('F', 'KeyF', { ctrlKey: true, shiftKey: true }), 'Mod-Shift-f', false)).toBe(true);
  expect(matchesChord(press('F', 'KeyF', { ctrlKey: true, shiftKey: true }), 'Mod-Shift-f', true)).toBe(false);
  expect(matchesChord(press('f', 'KeyF', { metaKey: true, shiftKey: true }), 'Mod-Shift-f', true)).toBe(true);
  expect(matchesChord(press('p', 'KeyP', { ctrlKey: true, shiftKey: true }), 'Mod-p', false)).toBe(false);
  // Cyrillic layout: the key in the place of P. Dvorak: the key labelled L is in that place.
  expect(matchesChord(press('з', 'KeyP', { ctrlKey: true }), 'Mod-p', false)).toBe(true);
  expect(matchesChord(press('l', 'KeyP', { ctrlKey: true }), 'Mod-p', false)).toBe(false);
});

test.describe('in a project', () => {
  test.beforeEach(async ({ page }) => {
    await login(page);
  });

  test('searches every file with options, filters and context', async ({ page }) => {
    const id = await project(page);
    await setEditorText(page, 'first line\nunsaved zebra here\n');
    await page.keyboard.press(`${MOD}+Shift+f`);
    const box = page.getByLabel('Search in all files');
    await expect(box).toBeFocused();
    await expect(page.locator('.ed-side')).toBeHidden();
    await box.fill('zebra');
    await expect(summary(page)).toHaveText('1 result in 1 file');

    await box.fill('network');
    await expect(summary(page)).toHaveText('5 results in 3 files');
    await expect(page.locator('.sr-text mark').first()).toHaveText('network');
    await page.getByRole('button', { name: 'Match case' }).click();
    await expect(summary(page)).toHaveText('4 results in 3 files');
    await page.getByRole('button', { name: 'Whole words' }).click();
    await expect(summary(page)).toHaveText('3 results in 3 files');

    await page.getByRole('complementary', { name: 'Search in project' }).getByRole('button', { name: 'Files', exact: true }).click();
    await page.getByLabel('Files to include').fill('*.tex');
    await expect(summary(page)).toHaveText('2 results in 2 files');
    await page.getByLabel('Files to exclude').fill('method.*');
    await expect(summary(page)).toHaveText('1 result in 1 file');
    await page.getByLabel('Context lines').selectOption('1');
    await expect(page.locator('.sr-context')).toHaveCount(2);
    await expect(page.locator('.sr-context').first()).toContainText('\\section{Introduction}');

    await page.getByRole('button', { name: 'Regular expression' }).click();
    await box.fill('(net');
    await expect(summary(page)).toHaveText('invalid regular expression: unclosed group');
    await box.fill('is a \\w+');
    await expect(summary(page)).toHaveText('1 result in 1 file');

    await box.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(page.locator('.crumb')).toHaveText('chapters/intro.tex');
    await expect.poll(() => cursorLine(page)).toBe(2);
    await expect.poll(() => selection(page)).toBe('is a Network');

    // The selection becomes the next search, from inside the editor too.
    await page.keyboard.press(`${MOD}+Shift+f`);
    await expect(box).toHaveValue('is a Network');
    await box.press('Escape');
    await expect(panel(page)).toBeHidden();
    await expect(page.locator('.cm-content')).toBeFocused();
    expect(id).toBeTruthy();
  });

  test('replaces the chosen matches, keeps a collaborator’s edits and can be undone', async ({ page, browser }) => {
    const id = await project(page);
    await page.request.post(`/api/projects/${id}/members`, { data: { email: ADMIN.email, role: 'editor' } });
    const other = await (await browser.newContext()).newPage();
    await login(other, ADMIN);
    await other.goto(`/#/project/${id}`);
    await other.locator('.tree-name', { hasText: 'intro.tex' }).click();
    await expect(other.locator('.cm-content')).toContainText('Our network');

    await page.locator('.tree-name', { hasText: 'method.tex' }).click();
    await page.keyboard.press(`${MOD}+Shift+h`);
    await page.getByLabel('Search in all files').fill('network');
    await page.getByLabel('Replace with').fill('model');
    await page.getByRole('button', { name: 'Keep the capitals of each match' }).click();
    await expect(page.locator('.sr-text ins').nth(1)).toHaveText('Model');
    await page.getByLabel('Replace in notes.md').uncheck();
    await page.getByLabel('Replace the match on line 3').uncheck();

    // The collaborator types on another line, right before the replacement.
    await other.locator('.cm-line', { hasText: 'end' }).click();
    await other.keyboard.press('End');
    await other.keyboard.type(' typed concurrently');
    await page.getByRole('button', { name: 'Replace 3 matches in 2 files…' }).click();
    await page.locator('.modal').getByRole('button', { name: 'Replace', exact: true }).click();
    await other.keyboard.type(' and after');
    await expect(page.locator('.search-note')).toContainText('Replaced 3 matches in 2 files.');

    await expect(other.locator('.cm-content')).toContainText('Our model is a Model.');
    await expect(other.locator('.cm-content')).toContainText('networks differ.');
    await expect(other.locator('.cm-content')).toContainText('end typed concurrently and after');
    await expect.poll(() => readFile(page, id, 'chapters/intro.tex')).toBe(
      '\\section{Introduction}\nOur model is a Model.\nnetworks differ.\n\\subsection{Motivation}\nend typed concurrently and after\n',
    );
    expect(await readFile(page, id, 'chapters/method.tex')).toContain('The model again.');
    expect(await readFile(page, id, 'notes.md')).toContain('check the network');

    await page.getByRole('button', { name: 'Undo from History' }).click();
    await expect(page.getByRole('button', { name: /^Replace “network” → “model”/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Before replace “network”/ })).toBeVisible();
    const { commits } = await (await page.request.get(`/api/projects/${id}/history`)).json();
    const before = commits.find((c: { message: string }) => c.message.startsWith('Before replace'));
    await page.request.post(`/api/projects/${id}/history/${before.sha}/restore`, { data: { path: 'chapters/method.tex' } });
    expect(await readFile(page, id, 'chapters/method.tex')).toContain('The network again.');
    await other.context().close();
  });

  test('the API refuses stale matches, viewers and hostile patterns', async ({ page, playwright, baseURL }) => {
    const id = await project(page);
    const opts = { query: 'network', replacement: 'x' };
    const found = await (await page.request.post(`/api/projects/${id}/search`, { data: opts })).json();
    const targets = found.files.flatMap((f: any) => f.matches.map((m: any) => ({ path: f.path, line: m.line, col: m.col, anchor: m.anchor })));
    expect(targets).toHaveLength(5);
    const method = targets.filter((t: any) => t.path === 'chapters/method.tex');

    const admin = await playwright.request.newContext({ baseURL });
    await admin.post('/api/auth/login', { data: ADMIN });
    expect((await admin.post(`/api/projects/${id}/search`, { data: opts })).status()).toBe(404);
    await page.request.post(`/api/projects/${id}/members`, { data: { email: ADMIN.email, role: 'viewer' } });
    expect((await admin.post(`/api/projects/${id}/search`, { data: opts })).status()).toBe(200);
    expect((await admin.post(`/api/projects/${id}/replace`, { data: { ...opts, targets } })).status()).toBe(403);
    await admin.dispose();

    const replace = async (t: unknown[]) => (await page.request.post(`/api/projects/${id}/replace`, { data: { ...opts, targets: t } })).json();
    expect((await replace(method)).replaced).toBe(1);
    const again = await replace([...method, { path: '../../lightleaf.db', line: 1, col: 0, anchor: 'x' }]);
    expect(again.replaced).toBe(0);
    expect(again.stale).toHaveLength(2);

    await addFiles(page, id, { 'long.txt': `${'a'.repeat(30000)}\n`.repeat(100) });
    const started = Date.now();
    const r = await page.request.post(`/api/projects/${id}/search`, { data: { query: '(a+)+$|(a|aa)+b|[^z]{50}z', regex: true } });
    expect(r.ok()).toBeTruthy();
    expect(Date.now() - started).toBeLessThan(15000);
  });

  test('quick open finds files, headings and lines', async ({ page }) => {
    await project(page);
    await page.locator('.cm-content').click();
    await page.keyboard.press(`${MOD}+p`);
    await page.keyboard.type('chmeth');
    await expect(active(page)).toContainText('method.tex');
    await page.keyboard.press('Enter');
    await expect(palette(page)).toHaveCount(0);
    await expect(page.locator('.crumb')).toHaveText('chapters/method.tex');
    await expect(page.locator('.cm-content')).toBeFocused();

    await page.keyboard.press(`${MOD}+p`);
    await expect(page.locator('.palette-section').first()).toHaveText('Recently opened');
    await page.keyboard.type('#motiv');
    await expect(active(page)).toContainText('Motivation');
    await page.keyboard.press('Enter');
    await expect(page.locator('.crumb')).toHaveText('chapters/intro.tex');
    await expect.poll(() => cursorLine(page)).toBe(4);

    await page.keyboard.press(`${MOD}+p`);
    await page.keyboard.type(':2:5');
    await expect(active(page)).toContainText('Go to line 2, column 5');
    await page.keyboard.press('Enter');
    await expect.poll(() => cursorLine(page)).toBe(2);
    await page.keyboard.type('X');
    await expect(page.locator('.cm-activeLine')).toHaveText('Our Xnetwork is a Network.');

    await page.keyboard.press(`${MOD}+p`);
    await page.keyboard.type('notes:2');
    await page.keyboard.press('Enter');
    await expect(page.locator('.crumb')).toHaveText('notes.md');
    await expect.poll(() => cursorLine(page)).toBe(2);
  });

  test('the command palette runs commands and puts recent ones first', async ({ page }) => {
    await project(page);
    await page.locator('.crumb').click();
    await page.keyboard.press('F1');
    await expect(palette(page)).toBeVisible();
    await page.keyboard.type('layout only');
    await expect(active(page)).toContainText('Layout: editor only');
    await page.keyboard.press('Enter');
    await expect(page.locator('.pdf-pane')).toHaveCount(0);

    await page.locator('.cm-content').click();
    await page.keyboard.press(`${MOD}+Shift+p`);
    await expect(page.locator('.palette-section').first()).toHaveText('Recently used');
    await expect(active(page)).toContainText('Layout: editor only');
    await page.keyboard.type('new file');
    await page.keyboard.press('Enter');
    await expect(page.locator('.modal h2')).toHaveText('New file');
    await page.keyboard.press('Escape');

    await page.keyboard.press('F1');
    await page.keyboard.type('nonsense qqq');
    await expect(page.locator('.palette-empty')).toHaveText('No command matches.');
    await page.keyboard.press('Escape');
    await expect(palette(page)).toHaveCount(0);

    await setEditorText(page, 'some words');
    await page.keyboard.press('F1');
    await page.keyboard.type('toggle comment');
    await page.keyboard.press('Enter');
    await expect(page.locator('.cm-activeLine')).toHaveText('% some words');
  });

  test('the shortcuts help lists commands and editor keys', async ({ page }) => {
    await project(page);
    await page.locator('.cm-content').click();
    await page.keyboard.press('Shift+F1');
    const row = (name: string) => page.locator('.shortcut-groups dl > div').filter({ has: page.locator('dt', { hasText: new RegExp(`^${name}$`) }) });
    await expect(row('Search in project').locator('kbd')).toHaveText(/^(Ctrl\+Shift\+F|⇧⌘F)$/);
    await expect(row('Recompile').locator('kbd')).toHaveCount(2);
    await expect(row('Bold')).toHaveCount(1);
    await expect(row('Toggle comment')).toHaveCount(1);
    await page.getByLabel('Filter shortcuts').fill('undo');
    await expect(row('Undo')).toHaveCount(1);
    await expect(row('Bold')).toHaveCount(0);
  });

  test('a viewer can search but not replace', async ({ page }) => {
    await login(page, ADMIN);
    const id = await project(page);
    await page.request.post(`/api/projects/${id}/members`, { data: { email: ALICE.email, role: 'viewer' } });
    await login(page, ALICE);
    await page.reload();
    await expect(page.locator('.badge', { hasText: 'read only' })).toBeVisible();
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await page.getByLabel('Search in all files').fill('network');
    await expect(summary(page)).toHaveText('5 results in 3 files');
    await expect(page.getByRole('button', { name: 'Show replace' })).toHaveCount(0);
    await page.keyboard.press(`${MOD}+Shift+h`);
    await expect(page.getByLabel('Replace with')).toHaveCount(0);
    await page.keyboard.press('F1');
    await page.keyboard.type('new file');
    await expect(page.locator('.palette-title', { hasText: 'New file' })).toHaveCount(0);
  });
});
