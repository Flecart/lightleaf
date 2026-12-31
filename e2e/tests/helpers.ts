import { expect, Page } from '@playwright/test';

export const ADMIN = { email: 'admin@e2e.test', password: 'adminpass123' };
export const ALICE = { email: 'alice@e2e.test', password: 'alicepass123' };

/** Logs in through the API; the page shares the cookie. */
export async function login(page: Page, who = ALICE) {
  const r = await page.request.post('/api/auth/login', { data: who });
  expect(r.ok()).toBeTruthy();
}

/** Creates a project from a template through the API and opens it in the editor. */
export async function openNewProject(page: Page, template: string, name = `${template} ${Date.now()}`) {
  const r = await page.request.post('/api/projects', { data: { name, template } });
  expect(r.ok()).toBeTruthy();
  const { id } = (await r.json()) as { id: string };
  await page.goto(`/#/project/${id}`);
  await expect(page.locator('.cm-content')).toBeVisible();
  return id;
}

/** Clicks into the first line. The middle of the editor may hold a heading, whose Copy button would take the click. */
export async function focusEditor(page: Page) {
  await page.locator('.cm-content').click({ position: { x: 20, y: 12 } });
}

/** Replaces the open file's text (as a paste would, so no auto-closing brackets interfere). */
export async function setEditorText(page: Page, text: string) {
  const content = page.locator('.cm-content');
  await focusEditor(page);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
  await page.keyboard.insertText(text);
  // keep: the editor only renders lines in view (the cursor ends on the last one), and widgets
  // such as the AI markup buttons add text, so match the start of the last line up to any macro.
  const last = text.split('\n').filter((l) => l.trim()).pop() ?? '';
  await expect(content).toContainText(last.split('\\')[0]!.slice(0, 12));
}

/** Puts the cursor at the start of a 1-based line. */
export async function gotoLine(page: Page, line: number) {
  await focusEditor(page);
  await page.keyboard.press('ControlOrMeta+Home');
  for (let i = 1; i < line; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Home');
}

/** The editor's cursor line (from the active line gutter). */
export async function cursorLine(page: Page) {
  return Number(await page.locator('.cm-activeLineGutter').first().innerText());
}

/** Recompiles with Ctrl+S and waits for the compile request to finish. */
export async function recompile(page: Page) {
  const done = page.waitForResponse((r) => r.url().endsWith('/compile') && r.request().method() === 'POST');
  await page.locator('.cm-content').press('ControlOrMeta+s');
  return (await done).json();
}
