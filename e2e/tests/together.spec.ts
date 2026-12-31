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
  for (const [path, content] of [['private/.gitignore', 'notes.txt\n'], ['private/notes.txt', 'needle\n'], ['kept.txt', 'needle\n']])
    expect((await page.request.post(`/api/projects/${id}/files`, { data: { path, kind: 'file', content } })).ok()).toBe(true);
  const opts = { query: 'needle', replacement: 'thread' };
  const found = await (await page.request.post(`/api/projects/${id}/search`, { data: opts })).json();
  const targets = found.files.flatMap((f: any) => f.matches.map((m: any) => ({ path: f.path, line: m.line, col: m.col, anchor: m.anchor })));
  expect(targets).toHaveLength(2);
  const r = await (await page.request.post(`/api/projects/${id}/replace`, { data: { ...opts, targets } })).json();
  expect(r.replaced).toBe(1);
  expect(r.skipped).toMatchObject([{ path: 'private/notes.txt' }]);
  expect(await (await page.request.get(`/api/projects/${id}/file?path=private/notes.txt`)).text()).toBe('needle\n');
});

test('comments follow their text through a rename in a file nobody has open', async ({ page }) => {
  await login(page);
  const id = await openNewProject(page, 'latex');
  await setEditorText(page, '\\label{sec:a}\nSee \\ref{sec:a} for the brown fox.\nLast.\n');
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  for (let i = 0; i < 9; i++) await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.press('ControlOrMeta+Alt+m');
  await page.getByLabel('Write a comment…').fill('Which fox?');
  await page.getByLabel('Write a comment…').press('Enter');
  await expect(page.locator('.cmt-body')).toHaveText('Which fox?');
  await page.goto('/#/settings');
  await expect(page.locator('.cm-content')).toHaveCount(0);

  const text = await (await page.request.get(`/api/projects/${id}/file?path=main.tex`)).text();
  const edits = [text.indexOf('sec:a'), text.lastIndexOf('sec:a')].map((from) => ({ from, to: from + 5, old: 'sec:a', insert: 'sec:considerably-longer' }));
  const send = () => page.request.post(`/api/projects/${id}/edits`, { data: { files: [{ path: 'main.tex', edits }] } });
  expect((await send()).ok()).toBe(true);
  expect((await send()).status()).toBe(409);

  await page.goto(`/#/project/${id}`);
  await expect(page.locator('.cm-comment')).toHaveText('brown fox');
});

test('the toolbar refers to labels and entries of other files', async ({ page }) => {
  await login(page);
  const id = await openNewProject(page, 'latex');
  for (const [path, content] of [['chapter.tex', '\\section{A far away place}\\label{sec:far}\n'], ['refs.bib', '@book{k84, author={Knuth, Donald}, title={Literate Programming}, year=1984}\n']])
    await page.request.post(`/api/projects/${id}/files`, { data: { path, kind: 'file', content } });
  await page.reload();
  await setEditorText(page, '\\documentclass{article}\n\\begin{document}\n\\input{chapter}\nSee');
  const open = () => page.getByRole('button', { name: 'Citation or reference' }).click();
  await open();
  await page.getByRole('button', { name: 'Labels' }).click();
  await page.getByLabel('Search references').fill('far away');
  await expect(page.locator('.wt-refs li')).toHaveText([/^sec:far.*A far away place$/]);
  await page.keyboard.press('Enter');
  await expect(page.locator('.cm-activeLine')).toHaveText('See~\\ref{sec:far}');
  await open();
  await page.getByRole('button', { name: 'Citations' }).click();
  await page.getByLabel('Search references').fill('knuth literate');
  await page.keyboard.press('Enter');
  await expect(page.locator('.cm-activeLine')).toContainText('\\cite{k84}');
});

test('the command palette reaches the features of every part of the editor', async ({ page }) => {
  await login(page);
  await openNewProject(page, 'latex');
  await page.locator('.cm-content').click();
  const command = async (query: string) => {
    await page.keyboard.press('F1');
    await page.locator('.palette input').pressSequentially(query);
    await page.keyboard.press('Enter');
    await expect(page.locator('.palette')).toHaveCount(0);
  };
  await command('toggle bibliography');
  await expect(page.locator('.intel-dock')).toBeVisible();
  await command('problems found without');
  await expect(page.getByRole('tab', { name: 'Problems' })).toHaveAttribute('aria-selected', 'true');
  await command('toggle problems found');
  await expect(page.locator('.intel-dock')).toHaveCount(0);
  await command('symbol palette');
  await expect(page.locator('.wt-symbols')).toBeVisible();
  await command('word count and goals');
  await expect(page.locator('.modal')).toContainText(/word/i);
});
