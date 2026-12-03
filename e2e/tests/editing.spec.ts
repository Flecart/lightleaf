import { expect, Page, test } from '@playwright/test';
import { login, openNewProject } from './helpers';

test.beforeEach(async ({ page }) => {
  await login(page);
});

/** Empties the open file and leaves the cursor in it. */
async function clearEditor(page: Page) {
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
}

const activeLine = (page: Page) => page.locator('.cm-activeLine');

test('Ctrl+I inside \\textit steps out instead of nesting', async ({ page }) => {
  await openNewProject(page, 'latex');
  await clearEditor(page);
  await page.keyboard.press('ControlOrMeta+i');
  await page.keyboard.type('word');
  await page.keyboard.press('ControlOrMeta+i');
  await page.keyboard.type(' next');
  await expect(activeLine(page)).toHaveText('\\textit{word} next');
});

test('Ctrl+I inside Markdown emphasis steps out', async ({ page }) => {
  await openNewProject(page, 'markdown');
  await clearEditor(page);
  await page.keyboard.press('ControlOrMeta+i');
  await page.keyboard.type('word');
  await page.keyboard.press('ControlOrMeta+i');
  await page.keyboard.type(' next');
  await expect(activeLine(page)).toHaveText('_word_ next');
});
