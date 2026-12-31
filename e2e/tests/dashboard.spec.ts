import { APIRequestContext, Browser, expect, Page, test } from '@playwright/test';
import { ADMIN, ALICE, login } from './helpers';

let counter = 0;
/** Names are unique per run and never contain one another, so tests can share the server. */
const unique = (what: string) => `${what} ${Date.now().toString(36)}${counter++}x`;

async function create(request: APIRequestContext, name: string, template = 'blank') {
  const r = await request.post('/api/projects', { data: { name, template } });
  expect(r.ok()).toBeTruthy();
  return ((await r.json()) as { id: string }).id;
}

async function member(request: APIRequestContext, id: string, email: string, role: string) {
  expect((await request.post(`/api/projects/${id}/members`, { data: { email, role } })).ok()).toBeTruthy();
}

/** A second logged-in browser session. */
async function session(browser: Browser, who: typeof ALICE): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await login(page, who);
  return page;
}

const row = (page: Page, name: string) => page.locator('.project-table tbody tr', { hasText: name });
const filter = (page: Page, name: string) => page.locator('.dash-side').getByRole('button', { name, exact: true });
const modal = (page: Page) => page.getByRole('dialog');

async function openDashboard(page: Page, search?: string) {
  await page.goto('/#/');
  if (search) await page.getByLabel('Search projects').fill(search);
}

test('archives, trashes, restores and deletes projects', async ({ page }) => {
  await login(page);
  const name = unique('Lifecycle');
  const id = await create(page.request, name);
  await openDashboard(page, name);

  await row(page, name).getByLabel(`More actions for ${name}`).click();
  await page.getByRole('menuitem', { name: 'Archive' }).click();
  await expect(row(page, name)).toHaveCount(0);
  await filter(page, 'Archived').click();
  await expect(row(page, name)).toBeVisible();

  await row(page, name).getByTitle('Move to trash').click();
  await expect(row(page, name)).toHaveCount(0);
  await filter(page, 'Trash').click();
  await row(page, name).getByRole('button', { name: 'Restore' }).click();
  await filter(page, 'All projects').click();
  await row(page, name).getByTitle('Move to trash').click();
  await filter(page, 'Trash').click();

  // keep: cancelling must leave the project alone; only the confirmed action deletes.
  await row(page, name).getByRole('button', { name: 'Delete forever' }).click();
  await modal(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(row(page, name)).toBeVisible();
  await row(page, name).getByRole('button', { name: 'Delete forever' }).click();
  await modal(page).getByRole('button', { name: 'Delete forever' }).click();
  await expect(row(page, name)).toHaveCount(0);
  expect((await page.request.get(`/api/projects/${id}`)).status()).toBe(404);
});

test('trash and tags are private, and a member leaves instead of deleting', async ({ page, browser }) => {
  await login(page);
  const name = unique('Joint');
  const id = await create(page.request, name);
  await member(page.request, id, ADMIN.email, 'editor');
  const other = await session(browser, ADMIN);
  await openDashboard(other, name);
  await row(other, name).getByTitle('Move to trash').click();
  await expect(row(other, name)).toHaveCount(0);

  await openDashboard(page, name);
  await expect(row(page, name)).toBeVisible();
  await expect(row(page, name).locator('.people')).toHaveText('2');

  await filter(other, 'Trash').click();
  await row(other, name).getByRole('button', { name: 'Leave' }).click();
  await modal(other).getByRole('button', { name: 'Leave' }).click();
  await expect(row(other, name)).toHaveCount(0);
  expect((await other.request.get(`/api/projects/${id}`)).status()).toBe(404);
  expect((await page.request.get(`/api/projects/${id}`)).ok()).toBeTruthy();
  await other.context().close();
});

test('tags, bulk actions, pinning, sorting and search', async ({ page }) => {
  await login(page);
  const base = unique('Set');
  const names = ['a', 'b', 'c'].map((s) => `${base} ${s}`);
  const ids: string[] = [];
  for (const n of names) ids.push(await create(page.request, n));
  await openDashboard(page, base);
  await expect(row(page, base)).toHaveCount(3);

  await page.getByRole('button', { name: 'Title' }).click();
  await expect(page.locator('.project-link')).toHaveText(names);
  await page.getByRole('button', { name: 'Title' }).click();
  await expect(page.locator('.project-link')).toHaveText([...names].reverse());
  await page.getByLabel(`Pin ${names[1]}`).click();
  await expect(page.locator('.project-link').first()).toHaveText(names[1]!);

  await page.getByLabel(`Select ${names[1]}`).click();
  await page.getByLabel(`Select ${names[0]}`).click({ modifiers: ['Shift'] });
  await expect(page.locator('.bulk-bar')).toContainText('3 selected');
  await page.getByLabel(`Select ${names[2]}`).click();
  await expect(page.locator('.bulk-bar')).toContainText('2 selected');

  const download = page.waitForEvent('download');
  await page.locator('.bulk-bar').getByRole('link', { name: 'Download' }).click();
  expect((await download).suggestedFilename()).toBe('projects.zip');
  const zip = await page.request.get(`/api/projects/download?ids=${ids[0]},${ids[1]}`);
  const text = (await zip.body()).toString('latin1');
  expect(text).toContain(`${names[0]}/main.tex`);
  expect(text).toContain(`${names[1]}/main.tex`);
  expect(text).not.toContain('.gitignore');

  const tag = unique('tag');
  await page.locator('.bulk-bar').getByRole('button', { name: 'Tags' }).click();
  await modal(page).getByLabel('New tag').fill(tag);
  await modal(page).getByRole('button', { name: 'Create and add' }).click();
  await expect(modal(page).getByRole('checkbox', { name: tag })).toBeChecked();
  await modal(page).getByRole('button', { name: 'Done' }).click();
  await filter(page, tag).click();
  await expect(row(page, base)).toHaveCount(2);
  await filter(page, 'All projects').click();
  await page.getByLabel('Search projects').fill(`${base.split(' ')[1]} ${tag}`);
  await expect(row(page, base)).toHaveCount(2);

  await filter(page, tag).hover();
  await page.getByLabel(`Edit tag ${tag}`).click();
  await modal(page).getByLabel('Tag name').fill(`${tag} renamed`);
  await modal(page).getByRole('button', { name: 'Save' }).click();
  await expect(row(page, base).first().locator('.tag-chip')).toHaveText(`${tag} renamed`);
  page.once('dialog', (d) => d.accept());
  await page.getByLabel(`Edit tag ${tag} renamed`).click();
  await modal(page).getByRole('button', { name: 'Delete' }).click();
  await expect(page.locator('.dash-side')).not.toContainText(tag);
});

test('creates a project from the template gallery', async ({ page }) => {
  await login(page);
  await openDashboard(page);
  await page.getByRole('button', { name: 'New Project' }).click();
  await page.getByRole('button', { name: 'New from template' }).click();
  await modal(page).getByLabel('Search templates').fill('thesis');
  await expect(modal(page).locator('.tpl-card')).toHaveCount(1);
  await expect(modal(page).locator('.tpl-detail strong')).toHaveText('Thesis');
  await expect.poll(() => modal(page).locator('.tpl-card img').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  await modal(page).getByLabel('Project name').fill(unique('Dissertation'));
  await modal(page).getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.locator('.file-tree')).toContainText('chapters');
  await expect(page.locator('.cm-content')).toContainText('documentclass');
});

test('every built-in template creates a project with its main file', async ({ page }) => {
  await login(page);
  const list = (await (await page.request.get('/api/templates')).json()) as { id: string; builtin: boolean }[];
  const builtin = list.filter((t) => t.builtin);
  expect(builtin.length).toBeGreaterThanOrEqual(12);
  for (const t of builtin) {
    const id = await create(page.request, unique(t.id), t.id);
    const p = await (await page.request.get(`/api/projects/${id}`)).json();
    const file = await page.request.get(`/api/projects/${id}/file?path=${p.mainFile}`);
    expect(file.ok(), t.id).toBeTruthy();
  }
  const bad = await page.request.post('/api/projects', { data: { name: 'x', template: 'nope' } });
  expect(bad.status()).toBe(400);
});

test('saves a project as a template, private until shared', async ({ page, browser }) => {
  await login(page);
  const name = unique('Lab style');
  const id = await create(page.request, name);
  await page.request.post(`/api/projects/${id}/files`, { data: { path: 'style.sty', kind: 'file' } });
  await page.goto(`/#/project/${id}`);
  await page.getByTitle('Menu').click();
  await page.getByRole('button', { name: 'Save as template' }).click();
  await modal(page).getByLabel('Description').fill('House style');
  await modal(page).getByRole('button', { name: 'Save template' }).click();
  await expect(page.locator('.toast.success')).toBeVisible();

  const other = await session(browser, ADMIN);
  const find = async (p: Page) =>
    ((await (await p.request.get('/api/templates')).json()) as { id: string; name: string; files: string[] }[]).find((t) => t.name === name);
  const mine = (await find(page))!;
  expect(mine.files).toContain('style.sty');
  expect(await find(other)).toBeUndefined();
  const stolen = await other.request.post('/api/projects', { data: { name, template: mine.id } });
  expect(stolen.status()).toBe(400);

  await openDashboard(page);
  await page.getByRole('button', { name: 'New Project' }).click();
  await page.getByRole('button', { name: 'New from template' }).click();
  await modal(page).getByRole('button', { name }).click();
  await modal(page).getByRole('button', { name: 'Edit' }).click();
  await modal(page).getByRole('checkbox').check();
  await modal(page).getByRole('button', { name: 'Save' }).click();
  await expect(modal(page).locator('.tpl-card.active')).toContainText('shared');

  expect((await find(other))?.id).toBe(mine.id);
  expect((await other.request.patch(`/api/templates/${mine.id}`, { data: { name: 'x', shared: false } })).status()).toBe(404);
  const copy = await create(other.request, unique('Copy'), mine.id);
  expect((await other.request.get(`/api/projects/${copy}/file?path=style.sty`)).ok()).toBeTruthy();
  await other.context().close();
});

test('share links: opt-in, survive the login, never downgrade, can be reset', async ({ page, browser }) => {
  await login(page);
  const name = unique('Linked');
  const id = await create(page.request, name);
  await page.goto(`/#/project/${id}`);
  await page.getByRole('button', { name: 'Share' }).click();
  const view = modal(page).getByRole('switch').first();
  const edit = modal(page).getByRole('switch').last();
  await expect(view).not.toBeChecked();
  await expect(edit).not.toBeChecked();
  await view.click();
  const viewLink = await modal(page).getByLabel('Link that lets people view').inputValue();
  await edit.click();
  const editLink = await modal(page).getByLabel('Link that lets people edit').inputValue();
  expect(viewLink).toMatch(/#\/join\/[0-9a-f]{64}$/);

  const guest = await (await browser.newContext()).newPage();
  await guest.goto(viewLink);
  await guest.getByLabel('Email').fill(ADMIN.email);
  await guest.getByLabel('Password').fill(ADMIN.password);
  await guest.getByRole('button', { name: 'Log in' }).click();
  await expect(guest.getByRole('heading', { name: `Join “${name}”` })).toBeVisible();
  expect((await guest.request.get(`/api/projects/${id}`)).status(), 'nothing happens before confirming').toBe(404);
  await guest.getByRole('button', { name: 'Join project' }).click();
  await expect(guest.locator('.pane-head').getByText('read only')).toBeVisible();
  await expect(modal(page).getByLabel('Role of Admin')).toHaveValue('viewer');

  await guest.goto(editLink);
  await guest.getByRole('button', { name: 'Get edit access' }).click();
  await expect(guest.locator('.cm-content')).toBeVisible();
  await expect(guest.getByText('read only')).toHaveCount(0);
  await guest.goto(viewLink);
  await expect(guest).toHaveURL(new RegExp(`project/${id}`));
  expect((await (await guest.request.get(`/api/projects/${id}`)).json()).role).toBe('editor');

  expect((await guest.request.get(`/api/projects/${id}/share`)).status(), 'only the owner sees links').toBe(403);
  page.once('dialog', (d) => d.accept());
  await modal(page).getByRole('button', { name: 'Reset' }).last().click();
  await expect(modal(page).getByLabel('Link that lets people edit')).not.toHaveValue(editLink);
  const old = await guest.request.post('/api/join/preview', { data: { token: editLink.split('/').pop() } });
  const junk = await guest.request.post('/api/join/preview', { data: { token: 'junk' } });
  expect(old.status()).toBe(404);
  expect(await old.text()).toBe(await junk.text());
  await guest.goto(editLink);
  await expect(guest.getByText('Cannot open this link')).toBeVisible();

  await view.click();
  await expect(modal(page).getByLabel('Link that lets people view')).toHaveCount(0);
  expect((await guest.request.post('/api/join', { data: { token: viewLink.split('/').pop() } })).status()).toBe(404);
  await guest.context().close();
});

test('role changes and removal reach an open editor at once', async ({ page, browser }) => {
  await login(page);
  const id = await create(page.request, unique('Roles'), 'latex');
  await member(page.request, id, ADMIN.email, 'editor');
  const guest = await session(browser, ADMIN);
  await guest.goto(`/#/project/${id}`);
  await expect(guest.locator('.cm-content')).toBeVisible();
  await expect(guest.getByText('read only')).toHaveCount(0);

  await page.goto(`/#/project/${id}`);
  await page.getByRole('button', { name: 'Share' }).click();
  await modal(page).getByLabel('Role of Admin').selectOption('viewer');
  await expect(guest.locator('.pane-head').getByText('read only')).toBeVisible();
  await modal(page).getByLabel('Role of Admin').selectOption('editor');
  await expect(guest.getByText('read only')).toHaveCount(0);

  page.once('dialog', (d) => d.accept());
  await modal(page).getByLabel('Remove Admin').click();
  await expect(guest.getByText('You no longer have access')).toBeVisible();
  await expect(guest.locator('.dash-main')).toBeVisible();
  await guest.context().close();
});

test('transfers ownership after typing the project name', async ({ page, browser }) => {
  await login(page);
  const name = unique('Handover');
  const id = await create(page.request, name);
  await member(page.request, id, ADMIN.email, 'viewer');
  await page.request.post(`/api/projects/${id}/share`, { data: { role: 'viewer' } });
  const remote = { url: 'https://git.example.org/a/b.git', username: 'git', token: 'secret-token' };
  expect((await page.request.post(`/api/projects/${id}/remote`, { data: remote })).ok()).toBeTruthy();

  await page.goto(`/#/project/${id}`);
  await page.getByRole('button', { name: 'Share' }).click();
  await modal(page).getByLabel('Role of Admin').selectOption('owner');
  const go = modal(page).getByRole('button', { name: 'Transfer ownership' });
  await expect(go).toBeDisabled();
  await modal(page).getByLabel('Project name').fill(name);
  await go.click();
  await expect(modal(page).getByText('Only the owner can change who has access.')).toBeVisible();

  const guest = await session(browser, ADMIN);
  const p = await (await guest.request.get(`/api/projects/${id}`)).json();
  expect(p.role).toBe('owner');
  expect(p.members.map((m: { email: string; role: string }) => [m.email, m.role])).toEqual([[ALICE.email, 'editor']]);
  const r = await (await guest.request.get(`/api/projects/${id}/remote`)).json();
  expect(r).toMatchObject({ url: remote.url, token: null });
  expect(await (await guest.request.get(`/api/projects/${id}/share`)).json()).toEqual({ viewer: null, editor: null });
  expect((await page.request.post(`/api/projects/${id}/transfer`, { data: { userId: 1 } })).status()).toBe(403);
  await guest.context().close();
});
