import { expect, test } from '@playwright/test';
import { ALICE, login } from './helpers';

test('logs in through the form and rejects a wrong password', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Email').fill(ALICE.email);
  await page.getByLabel('Password').fill('wrong-password');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.locator('.alert.error')).toBeVisible();

  await page.getByLabel('Password').fill(ALICE.password);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('button', { name: 'New Project' })).toBeVisible();
});

test('shows the running version in the user menu', async ({ page }) => {
  await login(page);
  const config = await (await page.request.get('/api/config')).json();
  await page.goto('/#/');
  await page.locator('.user-btn').click();
  const label = page.locator('.menu .menu-label', { hasText: `Version ${config.version}` });
  await expect(label).toBeVisible();
  const commit = label.getByRole('link');
  await expect(commit).toHaveCount(config.revision ? 1 : 0);
  if (config.revision) {
    await expect(commit).toHaveText(config.revision.slice(0, 7));
    await expect(commit).toHaveAttribute('href', `${config.sourceUrl}/compare/${config.revision}...main`);
  }
});

for (const [template, compiler] of [
  ['latex', null],
  ['typst', 'typst'],
] as const) {
  test(`compiles a ${template} project to a PDF`, async ({ page }) => {
    await login(page);
    const config = await (await page.request.get('/api/config')).json();
    const installed: string[] = config.compilers ?? [];
    const needed = compiler ?? (installed.includes('folio') ? 'folio' : 'pdflatex');
    test.skip(!installed.includes(needed), `${needed} is not installed on this machine`);

    const created = await page.request.post('/api/projects', { data: { name: `${template} ${Date.now()}`, template } });
    const { id } = await created.json();
    // keep: opening a project compiles it; wait for that compile rather than starting another.
    const compiled = page.waitForResponse((r) => r.url().endsWith('/compile') && r.request().method() === 'POST');
    await page.goto(`/#/project/${id}`);
    const r = await (await compiled).json();
    expect(r.status).not.toBe('failure');
    expect(r.markdown).toBeUndefined();
    await expect(page.locator('.pdf-page canvas').first()).toBeVisible();
    await expect(page.locator('.md-preview')).toHaveCount(0);
  });
}
