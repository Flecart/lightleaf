import { Browser, expect, Locator, Page, test } from '@playwright/test';
import { ADMIN, login, openNewProject, setEditorText } from './helpers';

const TEXT = '\\section{Intro}\nThe quick brown fox jumps over the lazy dog.\nThe quick brown cat sleeps all day long.\nLast line here.\n';

const marks = (page: Page) => page.locator('.cm-comment');
const cards = (page: Page) => page.locator('.cmt-thread:not(.cmt-new)');

async function setup(page: Page) {
  await login(page);
  const id = await openNewProject(page, 'latex');
  await setEditorText(page, TEXT);
  return id;
}

/** Selects text in the editor with the keyboard: from the start of its line. */
async function select(page: Page, line: number, from: number, length: number) {
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+Home');
  for (let i = 1; i < line; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Home');
  for (let i = 0; i < from; i++) await page.keyboard.press('ArrowRight');
  for (let i = 0; i < length; i++) await page.keyboard.press('Shift+ArrowRight');
}

async function comment(page: Page, body: string) {
  await page.keyboard.press('ControlOrMeta+Alt+m');
  const box = page.getByLabel('Write a comment…');
  await expect(box).toBeFocused();
  await box.fill(body);
  await box.press('Enter');
  await expect(page.locator('.cmt-new')).toHaveCount(0);
  await expect(page.locator('.cmt-body', { hasText: body })).toBeVisible();
}

async function secondUser(browser: Browser, page: Page, id: string, role: string, url = `/#/project/${id}`) {
  const r = await page.request.post(`/api/projects/${id}/members`, { data: { email: ADMIN.email, role } });
  expect(r.ok()).toBeTruthy();
  const other = await (await browser.newContext()).newPage();
  await login(other, ADMIN);
  await other.goto(url);
  return other;
}

const threadsOf = async (page: Page, id: string) => (await (await page.request.get(`/api/projects/${id}/comments`)).json()).threads;

async function replaceLine(page: Page, line: Locator, text: string) {
  await line.click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+End');
  await page.keyboard.insertText(text);
}

test('comment on a selection, reply, edit, resolve, reopen and delete', async ({ page }) => {
  await setup(page);
  await select(page, 2, 10, 9);
  await page.locator('.cm-comment-add button').click();
  const box = page.getByLabel('Write a comment…');
  await box.fill('Which <b>fox</b>?');
  await page.getByRole('button', { name: 'Comment', exact: true }).last().click();
  // keep: the draft's own mark stays until the server has answered.
  await expect(page.locator('.cm-comment-draft')).toHaveCount(0);
  await expect(marks(page)).toHaveText('brown fox');
  const card = cards(page);
  await expect(card.locator('.cmt-quote')).toHaveText('brown fox');
  await expect(card.locator('.cmt-body')).toHaveText('Which <b>fox</b>?');
  await expect(card).toContainText('Line 2');
  await expect(page.locator('.comments-count')).toHaveText('1');

  await page.getByLabel('Reply…').fill('The first one');
  await page.getByLabel('Reply…').press('Enter');
  await expect(card.locator('.cmt-msg')).toHaveCount(2);
  await card.locator('.cmt-msg').nth(1).hover();
  await card.locator('.cmt-msg').nth(1).getByLabel('Edit message').click();
  await page.getByRole('textbox', { name: 'Edit message' }).fill('The second one');
  await page.getByRole('button', { name: 'Save', exact: true }).last().click();
  await expect(card.locator('.cmt-msg').nth(1)).toContainText('(edited)');
  await expect(card.locator('.cmt-body').nth(1)).toHaveText('The second one');

  await card.getByRole('button', { name: 'Resolve' }).click();
  await expect(card).toHaveCount(0);
  await expect(marks(page)).toHaveCount(0);
  await page.locator('.cmt-filter').getByRole('button', { name: /Resolved/ }).click();
  await expect(card).toContainText('Resolved by Alice');
  await card.getByRole('button', { name: 'Reopen' }).click();
  await page.locator('.cmt-filter').getByRole('button', { name: /^All/ }).click();
  await expect(marks(page)).toHaveText('brown fox');

  page.on('dialog', (d) => d.accept());
  await card.locator('.cmt-msg').nth(1).hover();
  await card.locator('.cmt-msg').nth(1).getByLabel('Delete message').click();
  await expect(card.locator('.cmt-msg')).toHaveCount(1);
  await card.getByLabel('Delete thread').click();
  await expect(card).toHaveCount(0);
  await expect(marks(page)).toHaveCount(0);
});

test('cursor and panel follow each other', async ({ page }) => {
  await setup(page);
  await select(page, 2, 10, 9);
  await comment(page, 'about the fox');
  await select(page, 3, 10, 9);
  await comment(page, 'about the cat');
  await expect(marks(page)).toHaveText(['brown fox', 'brown cat']);
  await marks(page).nth(0).click();
  await expect(page.locator('.cmt-thread.active')).toContainText('about the fox');
  await expect(page.locator('.cm-comment-active')).toHaveText('brown fox');
  await page.locator('.cmt-thread', { hasText: 'about the cat' }).click();
  await expect(page.locator('.cm-comment-active')).toHaveText('brown cat');
  await expect(page.locator('.cm-activeLine')).toContainText('cat');
  await page.locator('.cm-line', { hasText: 'Last line' }).click();
  await expect(page.locator('.cmt-thread.active')).toHaveCount(0);
});

test('comments stay on their text under edits by others and come back after a reload', async ({ page, browser }) => {
  const id = await setup(page);
  const bob = await secondUser(browser, page, id, 'editor');
  await expect(bob.locator('.cm-content')).toContainText('Last line');
  // "The quick brown" is on two lines; the comment belongs to the second one.
  await select(page, 3, 0, 15);
  await comment(page, 'second occurrence');
  await expect(marks(bob)).toHaveText('The quick brown');
  await bob.locator('.cm-content').click();
  await bob.keyboard.press('ControlOrMeta+Home');
  await bob.keyboard.insertText('The quick brown\nThe quick brown\n');
  await expect(cards(page)).toContainText('Line 5');
  await expect(page.locator('.cm-line', { has: page.locator('.cm-comment') })).toContainText('cat sleeps');
  await page.reload();
  await expect(marks(page)).toHaveText('The quick brown');
  await expect(page.locator('.cm-line', { has: page.locator('.cm-comment') })).toContainText('cat sleeps');
  await bob.context().close();
});

test('deleted text detaches the comment; undo and re-attaching bring it back', async ({ page }) => {
  const id = await setup(page);
  await select(page, 2, 10, 9);
  await comment(page, 'keep me');
  // keep: edits less than 500 ms apart are undone together, and the first text was just typed.
  await page.waitForTimeout(600);
  await replaceLine(page, page.locator('.cm-line', { hasText: 'brown fox' }), 'Nothing.');
  await expect(marks(page)).toHaveCount(0);
  await expect(cards(page)).toContainText('Text deleted');
  await expect.poll(async () => (await threadsOf(page, id))[0].detached).toBe(true);
  await page.locator('.cm-content').press('ControlOrMeta+z');
  await expect(page.locator('.cm-content')).toContainText('brown fox');
  await expect(marks(page)).toHaveText('brown fox');
  await expect(cards(page)).toContainText('Line 2');

  await replaceLine(page, page.locator('.cm-line', { hasText: 'brown fox' }), 'Nothing.');
  await expect(cards(page)).toContainText('Text deleted');
  await select(page, 3, 10, 9);
  await page.getByRole('button', { name: 'Attach to selection' }).click();
  await expect(marks(page)).toHaveText('brown cat');
  await expect(cards(page).locator('.cmt-quote')).toHaveText('brown cat');
});

test('restoring an old version and renaming the file keep comments', async ({ page }) => {
  const id = await setup(page);
  await select(page, 2, 10, 9);
  await comment(page, 'survivor');
  const snap = await page.request.post(`/api/projects/${id}/history`, { data: { message: 'v1' } });
  expect(snap.ok()).toBeTruthy();
  const { commits } = await (await page.request.get(`/api/projects/${id}/history`)).json();
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.insertText('% top\n');
  await replaceLine(page, page.locator('.cm-line', { hasText: 'Last line' }), 'Another end.');
  await expect(cards(page)).toContainText('Line 3');
  await page.request.post(`/api/projects/${id}/history/${commits[0].sha}/restore`, { data: {} });
  await expect(page.locator('.cm-content')).toContainText('Last line');
  await expect(cards(page)).toContainText('Line 2');
  await expect(marks(page)).toHaveText('brown fox');

  await page.request.post(`/api/projects/${id}/rename`, { data: { from: 'main.tex', to: 'text/paper.tex' } });
  await expect(page.locator('.crumb')).toHaveText('text/paper.tex');
  await expect(marks(page)).toHaveText('brown fox');
  await page.locator('.cmt-scope').getByText('All files').click();
  await expect(page.locator('.cmt-file')).toHaveText('text/paper.tex');
});

test('all files overview opens the file of a thread', async ({ page }) => {
  const id = await setup(page);
  await page.request.post(`/api/projects/${id}/files`, { data: { path: 'other.tex', content: 'first\nsome other words\n' } });
  const r = await page.request.post(`/api/projects/${id}/comments`, { data: { path: 'other.tex', start: 11, quote: 'other', body: 'elsewhere' } });
  expect(r.ok()).toBeTruthy();
  await page.getByRole('button', { name: 'Comments', exact: false }).first().click();
  await expect(cards(page)).toHaveCount(0);
  await page.locator('.cmt-scope').getByText('All files').click();
  await cards(page).click();
  await expect(page.locator('.crumb')).toHaveText('other.tex');
  await expect(marks(page)).toHaveText('other');
  await expect(page.locator('.cm-activeLine')).toContainText('some other words');
  await page.request.delete(`/api/projects/${id}/file?path=other.tex`);
  await expect(cards(page)).toContainText('File deleted');
});

test('viewers comment without write access; mentions and replies notify', async ({ page, browser }) => {
  const id = await setup(page);
  const viewer = await secondUser(browser, page, id, 'viewer', '/#/');
  const bell = (p: Page) => p.locator('.notif-bell');
  await expect(bell(viewer).locator('.notif-count')).not.toHaveText('');
  await bell(viewer).click();
  const added = viewer.locator('.notif-menu li').first();
  await expect(added).toContainText('Alice added you to');
  await added.click();
  await expect(viewer.locator('.cm-content')).toContainText('Last line');
  await expect(viewer.locator('.pane-head .badge')).toHaveText('read only');

  await select(viewer, 2, 10, 9);
  await viewer.keyboard.press('ControlOrMeta+Alt+m');
  const box = viewer.getByLabel('Write a comment…');
  await box.pressSequentially('Look here @al');
  await expect(viewer.locator('.cmt-people li')).toContainText(['Alice']);
  await box.press('Enter');
  await expect(box).toHaveValue('Look here @Alice ');
  await box.press('Enter');
  await expect(viewer.locator('.cmt-mention')).toHaveText('@Alice');
  await expect(marks(viewer)).toHaveText('brown fox');
  expect(await (await page.request.get(`/api/projects/${id}/file?path=main.tex`)).text()).toBe(TEXT);

  // Alice hears about it in the open project, without a reload.
  await expect(bell(page).locator('.notif-count')).toBeVisible();
  await bell(page).click();
  const item = page.locator('.notif-menu li').first();
  await expect(item).toContainText('Admin mentioned you in');
  await expect(item.locator('a')).toHaveClass(/unread/);
  await item.click();
  await expect(page.locator('.cmt-thread.active')).toContainText('Look here');
  await page.getByLabel('Reply…').fill('Seen');
  await page.getByLabel('Reply…').press('Enter');
  await expect(cards(viewer).locator('.cmt-msg')).toHaveCount(2);
  await bell(viewer).click();
  await expect(viewer.locator('.notif-menu li').first()).toContainText('Alice replied');

  // Others' words are safe from a viewer.
  const [t] = await threadsOf(viewer, id);
  const url = `/api/projects/${id}/comments/${t.id}`;
  expect((await viewer.request.delete(url)).status()).toBe(403);
  expect((await viewer.request.delete(`${url}/messages/${t.messages[1].id}`)).status()).toBe(403);
  await expect(cards(viewer).getByLabel('Resolve')).toBeVisible();
  await expect(cards(viewer).getByLabel('Delete thread')).toHaveCount(0);
  await viewer.context().close();
});

test('comments are private to the project and checked by the server', async ({ page, browser }) => {
  const id = await setup(page);
  await expect.poll(async () => (await (await page.request.get(`/api/projects/${id}/file?path=main.tex`)).text()).length).toBe(TEXT.length);
  const url = `/api/projects/${id}/comments`;
  const at = TEXT.indexOf('brown fox');
  const send = (data: object) => page.request.post(url, { data: { path: 'main.tex', start: at, quote: 'brown fox', body: 'x', ...data } });
  expect((await send({ body: '  ' })).status()).toBe(400);
  expect((await send({ body: 'x'.repeat(5001) })).status()).toBe(400);
  expect((await send({ start: at + 1 })).status()).toBe(409);
  expect((await send({ quote: ' ' })).status()).toBe(400);
  expect((await send({ path: '../x' })).status()).toBe(400);
  expect((await send({ path: 'none.tex' })).status()).toBe(404);
  const ok = await send({});
  expect(ok.ok()).toBeTruthy();
  const { id: tid } = await ok.json();
  const stranger = await (await browser.newContext()).newPage();
  await login(stranger, ADMIN);
  expect((await stranger.request.get(url)).status()).toBe(404);
  expect((await stranger.request.post(`${url}/${tid}/messages`, { data: { body: 'hi' } })).status()).toBe(404);
  const other = await stranger.request.post('/api/projects', { data: { name: 'mine', template: 'blank' } });
  const { id: mine } = await other.json();
  expect((await stranger.request.patch(`/api/projects/${mine}/comments/${tid}`, { data: { resolved: true } })).status()).toBe(404);
  expect((await stranger.request.delete(`/api/projects/${mine}/comments/${tid}`)).status()).toBe(404);
  await stranger.context().close();
});
