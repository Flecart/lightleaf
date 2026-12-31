import { expect, test } from '@playwright/test';
import { login, openNewProject, setEditorText } from './helpers';

/** Features that meet each other: each has its own spec, these tests cover the seams. */

const TEXT = '\\section{Intro}\nOld words come first here.\nThe brown fox jumps over old fences.\nLast line here.\n';

test('comments follow their text through a project-wide replace of a file nobody has open', async ({ page }) => {
  await login(page);
  const id = await openNewProject(page, 'latex');
  await setEditorText(page, TEXT);
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight');
  for (let i = 0; i < 9; i++) await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('ControlOrMeta+Alt+m');
  await page.getByLabel('Write a comment…').fill('Which fox?');
  await page.getByLabel('Write a comment…').press('Enter');
  await expect(page.locator('.cmt-body')).toHaveText('Which fox?');
  await page.goto('/#/settings');
  await expect(page.locator('.cm-content')).toHaveCount(0);

  const opts = { query: 'old', replacement: 'considerably older' };
  const found = await (await page.request.post(`/api/projects/${id}/search`, { data: opts })).json();
  const targets = found.files.flatMap((f: any) => f.matches.map((m: any) => ({ path: f.path, line: m.line, col: m.col, anchor: m.anchor })));
  const r = await (await page.request.post(`/api/projects/${id}/replace`, { data: { ...opts, targets } })).json();
  expect(r).toMatchObject({ replaced: 2, stale: [], skipped: [] });

  await page.goto(`/#/project/${id}`);
  await expect(page.locator('.cm-comment')).toHaveText('brown fox');
  await page.locator('.cm-content').press('ControlOrMeta+End');
  const { threads } = await (await page.request.get(`/api/projects/${id}/comments`)).json();
  expect(threads).toHaveLength(1);
});

test('project-wide replace leaves files alone that git ignores', async ({ page }) => {
  await login(page);
  const id = await openNewProject(page, 'latex');
  for (const [path, content] of [['.gitignore', 'notes.txt\n'], ['notes.txt', 'needle\n'], ['kept.txt', 'needle\n']])
    await page.request.post(`/api/projects/${id}/files`, { data: { path, kind: 'file', content } });
  const opts = { query: 'needle', replacement: 'thread' };
  const found = await (await page.request.post(`/api/projects/${id}/search`, { data: opts })).json();
  const targets = found.files.flatMap((f: any) => f.matches.map((m: any) => ({ path: f.path, line: m.line, col: m.col, anchor: m.anchor })));
  expect(targets).toHaveLength(2);
  const r = await (await page.request.post(`/api/projects/${id}/replace`, { data: { ...opts, targets } })).json();
  expect(r.replaced).toBe(1);
  expect(r.skipped).toMatchObject([{ path: 'notes.txt' }]);
  expect(await (await page.request.get(`/api/projects/${id}/file?path=notes.txt`)).text()).toBe('needle\n');
});
