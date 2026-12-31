import { expect, Page, test } from '@playwright/test';
import { focusEditor, login, openNewProject, setEditorText } from './helpers';

test.beforeEach(async ({ page }) => {
  await login(page);
});

/** Empties the open file and leaves the cursor in it. */
async function clearEditor(page: Page) {
  await focusEditor(page);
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

test('Latex Suite snippets work in Markdown math only', async ({ page }) => {
  await openNewProject(page, 'markdown');
  await clearEditor(page);
  await page.keyboard.type('Area @a mk');
  await page.keyboard.type('@a');
  await expect(activeLine(page)).toHaveText('Area @a $\\alpha$');
  await page.keyboard.press('End');
  await page.keyboard.type(' 100% `mk` x');
  await expect(activeLine(page)).toHaveText('Area @a $\\alpha$ 100% `mk` x');
});

for (const template of ['latex', 'markdown']) {
  test(`closes math delimiters in ${template}`, async ({ page }) => {
    await openNewProject(page, template);
    const cases: [string, string][] = [
      ['a $x', 'a $x$'],
      ['$x$ y', '$x$ y'],
      ['$$', '$$$$'],
      ['\\(x', '\\(x\\)'],
      ['\\[x', '\\[x\\]'],
      ['$\\{x', '$\\{x\\}$'],
      ['$\\left(x', '$\\left( x \\right)$'],
      ['\\\\(x', '\\\\(x)'],
    ];
    for (const [typed, expected] of cases) {
      await clearEditor(page);
      await page.keyboard.type(typed);
      await expect(activeLine(page)).toHaveText(expected);
    }
    await clearEditor(page);
    await page.keyboard.type('\\(');
    await page.keyboard.press('Backspace');
    await expect(activeLine(page)).toHaveText('');
  });
}

test('lines that are only a comment get their own style', async ({ page }) => {
  await openNewProject(page, 'latex');
  await clearEditor(page);
  await page.keyboard.insertText('% a comment\ntext % trailing\n  % indented\n50\\% off\n');
  await expect(page.locator('.cm-comment-line')).toHaveText(['% a comment', '  % indented']);

  await openNewProject(page, 'markdown');
  await clearEditor(page);
  await page.keyboard.insertText('<!-- one line -->\ntext <!-- inline -->\n<!--\nspans lines\n-->\nafter\n');
  await expect(page.locator('.cm-comment-line')).toHaveText(['<!-- one line -->', '<!--', 'spans lines', '-->']);
});

test('a heading section folds, copies and cuts as a whole', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await openNewProject(page, 'markdown');
  await clearEditor(page);
  await page.keyboard.insertText('# Top\n\n## Alpha\nalpha body\n```\n# not a heading\n```\n\n## Beta\nbeta body\n');
  const content = page.locator('.cm-content');
  const alpha = page.locator('.cm-line', { hasText: '## Alpha' });

  await alpha.hover();
  await alpha.locator('.cm-section-fold').click();
  await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(1);
  await expect(content).not.toContainText('alpha body');
  await expect(content).toContainText('beta body');
  await alpha.locator('.cm-section-fold').click();
  await expect(content).toContainText('alpha body');

  await alpha.locator('.cm-section-copy').click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(
    '## Alpha\nalpha body\n```\n# not a heading\n```\n\n',
  );
  await expect(content).toContainText('alpha body');

  await page.evaluate(() => navigator.clipboard.writeText(''));
  await alpha.locator('.cm-section-cut').click();
  await expect(content).not.toContainText('alpha body');
  await expect(content).toContainText('beta body');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('## Alpha\nalpha body');

  await page.locator('.cm-line', { hasText: '# Top' }).locator('.cm-section-fold').click();
  await expect(content).not.toContainText('beta body');

  await openNewProject(page, 'latex');
  await clearEditor(page);
  await page.keyboard.insertText('\\section{One}\none\n% \\section{commented}\n\\subsection*{Inner}\ninner\n\\section{Two}\ntwo\n\\end{document}\n');
  await expect(page.locator('.cm-section-tools')).toHaveCount(3);
  await page.locator('.cm-line', { hasText: '\\section{One}' }).locator('.cm-section-fold').click();
  await expect(content).not.toContainText('inner');
  await expect(content).toContainText('two');
});

test('copying a section over plain HTTP leaves the keyboard in the editor', async ({ page }) => {
  // keep: browsers offer the clipboard API only on HTTPS and localhost.
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  await openNewProject(page, 'latex');
  await setEditorText(page, '\\section{Alpha}\nalpha body\n');
  await page.locator('.cm-section-copy').first().click();
  await page.keyboard.type('typed after copying');
  await expect(page.locator('.cm-content')).toContainText('typed after copying');
});
