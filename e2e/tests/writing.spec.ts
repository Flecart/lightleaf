import { expect, Page, test } from '@playwright/test';
import { ADMIN, ALICE, focusEditor, gotoLine, login, openNewProject, setEditorText } from './helpers';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

// keep: editor settings belong to the account, so every test starts from the defaults.
test.beforeEach(async ({ page }) => {
  await login(page);
  await page.request.put('/api/me/editor', { data: { settings: null } });
  // keep: without the preview next to it, the toolbar has room for all of its buttons.
  await page.addInitScript(() => localStorage.setItem('ll-layout', '"editor"'));
});
test.afterEach(async ({ page }) => {
  await page.request.put('/api/me/editor', { data: { settings: null } });
});

const content = (page: Page) => page.locator('.cm-content');
const activeLine = (page: Page) => page.locator('.cm-activeLine');
const tool = (page: Page, name: string) => page.getByRole('toolbar', { name: 'Formatting' }).getByRole('button', { name, exact: true });

async function clearEditor(page: Page) {
  await focusEditor(page);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
}

/** The open file as the server has it once the edits have been saved. */
async function saved(page: Page, id: string, path = 'main.tex') {
  return (await page.request.get(`/api/projects/${id}/file?path=${encodeURIComponent(path)}`)).text();
}

async function saveSettings(page: Page, settings: Record<string, unknown>) {
  await page.request.put('/api/me/editor', { data: { settings } });
}

/** Pastes through a real paste event with these clipboard contents. */
async function paste(page: Page, data: Record<string, string>) {
  await content(page).evaluate((el, d) => {
    const dt = new DataTransfer();
    for (const [type, value] of Object.entries(d)) dt.setData(type, value);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, data);
}

test('the toolbar formats LaTeX, undoes and redoes', async ({ page }) => {
  await openNewProject(page, 'latex');
  await clearEditor(page);
  await expect(tool(page, 'Undo')).toBeEnabled();
  await page.keyboard.type('Results');
  await tool(page, 'Heading level').click();
  await page.getByRole('button', { name: 'Subsection', exact: true }).click();
  await expect(activeLine(page)).toContainText('\\subsection{Results}');
  await expect(tool(page, 'Heading level')).toContainText('Subsection');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await tool(page, 'Bold').click();
  await page.keyboard.type('fat');
  await expect(activeLine(page)).toHaveText('\\textbf{fat}');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await tool(page, 'Bulleted list').click();
  await page.keyboard.type('first');
  await tool(page, 'Bulleted list').click();
  await page.keyboard.type('second');
  await expect(content(page)).toContainText('\\begin{itemize}');
  await expect(activeLine(page)).toContainText('\\item second');
  await tool(page, 'Comment out').click();
  await expect(activeLine(page)).toHaveText(/^\s*% \\item second/);
  await tool(page, 'Undo').click();
  await expect(activeLine(page)).not.toHaveText(/%/);
  await tool(page, 'Redo').click();
  await expect(activeLine(page)).toHaveText(/%/);
});

test('the toolbar speaks Markdown and Typst', async ({ page }) => {
  await openNewProject(page, 'markdown');
  await clearEditor(page);
  await page.keyboard.type('Title');
  await tool(page, 'Heading level').click();
  await page.getByRole('button', { name: 'Heading 2' }).click();
  await expect(activeLine(page)).toContainText('## Title');
  await page.keyboard.press('Enter');
  await tool(page, 'Numbered list').click();
  await page.keyboard.type('x');
  await expect(activeLine(page)).toHaveText('1. x');

  await openNewProject(page, 'typst');
  await clearEditor(page);
  await tool(page, 'Monospace').click();
  await page.keyboard.type('code');
  await expect(activeLine(page)).toHaveText('`code`');
});

test('the toolbar collapses in a narrow pane and can be hidden', async ({ page }) => {
  await openNewProject(page, 'latex');
  await expect(tool(page, 'Comment out')).toBeVisible();
  await page.setViewportSize({ width: 800, height: 700 });
  await expect(tool(page, 'Comment out')).toHaveCount(0);
  await expect(tool(page, 'Bold')).toBeVisible();
  await clearEditor(page);
  await page.keyboard.type('x');
  await tool(page, 'More tools').click();
  await page.locator('.wt-more').getByRole('button', { name: 'Comment out' }).click();
  await expect(activeLine(page)).toHaveText('% x');
  await page.getByRole('button', { name: 'Hide formatting toolbar' }).click();
  await expect(page.getByRole('toolbar', { name: 'Formatting' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Show formatting toolbar' }).click();
  await expect(tool(page, 'Bold')).toBeVisible();
});

test('viewers get no writing tools, but the editor settings apply', async ({ page, browser }) => {
  const id = await openNewProject(page, 'latex');
  const r = await page.request.post(`/api/projects/${id}/members`, { data: { email: ADMIN.email, role: 'viewer' } });
  expect(r.ok()).toBeTruthy();
  const other = await browser.newContext();
  const viewer = await other.newPage();
  await login(viewer, ADMIN);
  await saveSettings(viewer, { relativeNumbers: true });
  await viewer.goto(`/#/project/${id}`);
  await expect(viewer.locator('.cm-content')).toBeVisible();
  await expect(viewer.getByRole('toolbar', { name: 'Formatting' })).toHaveCount(0);
  await expect(viewer.locator('.wt-toggle')).toHaveCount(0);
  await expect(viewer.locator('.cm-lineNumbers .cm-gutterElement').nth(2)).toHaveText('1');
  const before = await viewer.locator('.cm-content').innerText();
  await paste(viewer, { 'text/plain': 'bold', 'text/html': '<b>bold</b>' });
  await viewer.keyboard.press('ControlOrMeta+Alt+y');
  await expect(viewer.locator('.wt-symbols')).toHaveCount(0);
  expect(await viewer.locator('.cm-content').innerText()).toBe(before);
  await saveSettings(viewer, null as never);
  await other.close();
});

test('links, citations and references', async ({ page }) => {
  const id = await openNewProject(page, 'latex');
  await page.request.post(`/api/projects/${id}/files`, { data: { path: 'extra.bib', kind: 'file', content: '@book{knuth84, title={TeX}}\n@article{lamport94, title={L}}\n' } });
  await page.reload();
  await setEditorText(page, '\\label{sec:one}\nsee ');
  await tool(page, 'Citation or reference').click();
  await page.getByLabel('Select knuth84').check();
  await page.getByLabel('Select lamport94').check();
  await page.getByRole('button', { name: 'Insert 2' }).click();
  await expect(activeLine(page)).toHaveText('see \\cite{knuth84,lamport94}');
  await page.keyboard.type(' in Section');
  await tool(page, 'Citation or reference').click();
  await page.getByRole('button', { name: 'Labels' }).click();
  await page.getByLabel('Search references').fill('one');
  await page.keyboard.press('Enter');
  await expect(activeLine(page)).toHaveText('see \\cite{knuth84,lamport94} in Section~\\ref{sec:one}');
  await page.keyboard.type(' ');
  await tool(page, 'Link').click();
  await page.getByLabel('Address').fill('example.org/a_b');
  await page.getByLabel('Text', { exact: true }).fill('site');
  await page.keyboard.press('Enter');
  await expect(activeLine(page)).toContainText('\\href{https://example.org/a_b}{site}');
});

test('the symbol palette searches, wraps in math, remembers and names packages', async ({ page }) => {
  await openNewProject(page, 'latex');
  await setEditorText(page, '\\documentclass{article}\n\\begin{document}\nlet ');
  await tool(page, 'Symbols').click();
  const palette = page.getByRole('region', { name: 'Symbol palette' });
  await palette.getByLabel('Search symbols').fill('real numbers');
  await palette.getByRole('button', { name: '\\mathbb{R}', exact: true }).click();
  await expect(activeLine(page)).toHaveText('let $\\mathbb{R}$');
  await palette.getByLabel('Search symbols').fill('alpha');
  await page.keyboard.press('Enter');
  await expect(activeLine(page)).toHaveText('let $\\mathbb{R}\\alpha$');
  await expect(page.locator('.wt-notice')).toContainText('amssymb');
  await page.getByRole('button', { name: 'Add \\usepackage' }).click();
  await expect(content(page)).toContainText('\\usepackage{amssymb}');
  await palette.getByRole('tab', { name: 'Recent' }).click();
  await expect(palette.locator('.wt-symbols-grid button')).toHaveCount(2);

  await openNewProject(page, 'typst');
  await clearEditor(page);
  await tool(page, 'Symbols').click();
  await page.getByRole('tab', { name: 'Greek' }).click();
  await page.getByRole('button', { name: 'omega', exact: true }).click();
  await expect(activeLine(page)).toHaveText('$omega$');
});

test('the table editor inserts a table built from spreadsheet cells', async ({ page }) => {
  const id = await openNewProject(page, 'latex');
  await setEditorText(page, '\\documentclass{article}\n\\usepackage{booktabs}\n\\begin{document}\n\n\\end{document}');
  await gotoLine(page, 4);
  await tool(page, 'Table').click();
  const dialog = page.getByRole('dialog');
  const first = dialog.getByLabel('Row 1, column 1', { exact: true });
  await expect(first).toBeFocused();
  await first.evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', 'Name\tShare\tN\nA&B\t50%\t1\nC\t\t2\nD\t7%\t3\n');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect(dialog.getByLabel('Row 4, column 3')).toHaveValue('3');
  await dialog.getByLabel('Row 2, column 3').click();
  await dialog.getByRole('button', { name: 'Align column right' }).click();
  await dialog.getByRole('button', { name: 'Move column left' }).click();
  await dialog.getByLabel('Caption', { exact: true }).fill('Shares');
  await dialog.getByLabel('Label', { exact: true }).fill('tab:shares');
  await dialog.getByLabel('Row 4, column 1').fill('{D');
  await expect(dialog.getByText('has an unmatched {')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Insert table' })).toBeDisabled();
  await dialog.getByLabel('Row 4, column 1').fill('D');
  await dialog.getByRole('button', { name: 'Insert table' }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => saved(page, id)).toContain('\\label{tab:shares}');
  const tex = await saved(page, id);
  expect(tex).toContain('\\begin{tabular}{lrl}\n    \\toprule\n    Name & N & Share \\\\\n    \\midrule\n    A\\&B & 1 & 50\\% \\\\');
  expect(tex).toContain('\\caption{Shares}');
  await expect(page.locator('.wt-notice')).toHaveCount(0);
});

test('the table editor changes the table under the cursor and nothing around it', async ({ page }) => {
  const id = await openNewProject(page, 'latex');
  const before = '\\begin{table}[b]\n  \\small % keep me\n  \\begin{tabular}{l|c}\n    \\hline\n    a & \\textbf{b} \\\\\n    c & d \\\\ \\hline\n  \\end{tabular}\n  \\caption{Old}\n\\end{table}\nend';
  await setEditorText(page, before);
  await gotoLine(page, 5);
  await tool(page, 'Table').click();
  const dialog = page.getByRole('dialog', { name: 'Edit table' }).or(page.getByRole('dialog'));
  await expect(dialog.getByLabel('Row 1, column 2')).toHaveValue('\\textbf{b}');
  await dialog.getByRole('button', { name: 'Save table' }).click();
  await page.waitForTimeout(300);
  await gotoLine(page, 5);
  await tool(page, 'Table').click();
  await dialog.getByLabel('Row 2, column 2').fill('new');
  await dialog.getByLabel('Caption').fill('Newer');
  await dialog.getByLabel('Label', { exact: true }).fill('tab:n');
  await dialog.getByRole('button', { name: 'Save table' }).click();
  await expect.poll(() => saved(page, id)).toContain('\\label{tab:n}');
  expect(await saved(page, id)).toBe(
    '\\begin{table}[b]\n  \\small % keep me\n  \\begin{tabular}{l|c}\n    \\hline\n    a & \\textbf{b} \\\\\n    c & new \\\\\n    \\hline\n  \\end{tabular}\n  \\caption{Newer}\n  \\label{tab:n}\n\\end{table}\nend',
  );
});

test('the table editor refuses what it cannot keep', async ({ page }) => {
  await openNewProject(page, 'latex');
  await setEditorText(page, '\\begin{tabular}{ll}\n  \\multicolumn{2}{c}{x} \\\\\n  a & b\n\\end{tabular}\nend');
  await gotoLine(page, 3);
  await tool(page, 'Table').click();
  await expect(page.getByRole('dialog')).toContainText('it uses \\multicolumn');
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).last().click();
  await expect(content(page)).toContainText('\\multicolumn{2}{c}{x}');
});

test('a collaborator typing above does not move the edited table', async ({ page, browser }) => {
  const id = await openNewProject(page, 'markdown');
  await setEditorText(page, 'top\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nend');
  await gotoLine(page, 5);
  await tool(page, 'Table').click();
  await page.getByLabel('Row 2, column 2').fill('two');
  const path = (await page.locator('.crumb').innerText()).trim();
  const ctx = await browser.newContext();
  const second = await ctx.newPage();
  await login(second, ALICE);
  await second.goto(`/#/project/${id}`);
  await expect(second.locator('.cm-content')).toContainText('top');
  await focusEditor(second);
  await second.keyboard.press('ControlOrMeta+Home');
  await second.keyboard.type('Typed meanwhile, ');
  await expect(content(page)).toContainText('Typed meanwhile, ');
  await page.getByRole('button', { name: 'Save table' }).click();
  await expect.poll(() => saved(page, id, path)).toBe('Typed meanwhile, top\n\n| a   | b   |\n| --- | --- |\n| 1   | two |\n\nend');
  await ctx.close();
});

test('the figure dialog uploads and writes subfigures', async ({ page }) => {
  const id = await openNewProject(page, 'latex');
  await setEditorText(page, '\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n\n\\end{document}');
  await gotoLine(page, 4);
  await tool(page, 'Figure').click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles([
    { name: 'left.png', mimeType: 'image/png', buffer: PNG },
    { name: 'my right.png', mimeType: 'image/png', buffer: PNG },
  ]);
  await dialog.getByLabel('left.png', { exact: true }).fill('Before');
  await dialog.getByLabel('Caption', { exact: true }).fill('Both');
  await dialog.getByLabel('Width').fill('100');
  await dialog.getByRole('button', { name: 'Insert figure' }).click();
  await expect.poll(() => saved(page, id)).toContain('\\label{fig:left}');
  const tex = await saved(page, id);
  expect(tex.match(/\\begin\{subfigure\}\[t\]\{0\.48\\linewidth\}/g)).toHaveLength(2);
  expect(tex).toMatch(/\\includegraphics\[width=\\linewidth\]\{(\w+\/)?my-right\.png\}/);
  await expect(page.locator('.wt-notice')).toContainText('subcaption');
});

test('formatted text pastes as LaTeX, with plain text one click away', async ({ page }) => {
  await openNewProject(page, 'latex');
  await clearEditor(page);
  const html =
    '<meta charset="utf-8"><b style="font-weight:normal" id="docs-internal-guid-1"><h2>Aims &amp; scope</h2><p><span style="font-weight:700">Bold</span> and <i>it</i>, 5% ' +
    '<a href="https://www.google.com/url?q=https://x.org/&amp;sa=D">link</a></p><ul><li><p>one</p></li><ul><li><p>two</p></li></ul></ul>' +
    '<table><tr><th>h</th><th>i</th></tr><tr><td>1</td><td>2</td></tr></table></b>';
  await paste(page, { 'text/plain': 'Aims & scope\nplain', 'text/html': html });
  for (const s of ['\\section{Aims \\& scope}', '\\textbf{Bold} and \\emph{it}, 5\\% \\href{https://x.org/}{link}', '\\begin{itemize}', '\\item two', '\\toprule', 'h & i \\\\']) {
    await expect(content(page)).toContainText(s);
  }
  await page.getByRole('button', { name: 'Use plain text' }).click();
  await expect(content(page)).toHaveText('Aims & scopeplain');
  await expect(page.locator('.cm-paste-notice')).toHaveCount(0);
});

test('Word lists and copied math paste into Markdown', async ({ page }) => {
  await openNewProject(page, 'markdown');
  await clearEditor(page);
  const item = (level: number, mark: string, text: string) =>
    `<p class=MsoListParagraph style='mso-list:l0 level${level} lfo1'><![if !supportLists]><span style='mso-list:Ignore'>${mark}<span>&nbsp;</span></span><![endif]>${text}<o:p></o:p></p>`;
  await paste(page, { 'text/plain': 'x', 'text/html': `<html><head><style>p{}</style></head><body>${item(1, '1.', 'first')}${item(2, '·', 'inner')}${item(1, '2.', 'second')}</body></html>` });
  await expect(page.locator('.cm-line').nth(0)).toHaveText('1. first');
  await expect(page.locator('.cm-line').nth(1)).toHaveText('   - inner');
  await expect(page.locator('.cm-line').nth(2)).toHaveText('2. second');
  await clearEditor(page);
  await paste(page, {
    'text/plain': 'x2',
    'text/html': '<p>so <span class="katex"><span class="katex-mathml"><math><semantics><mi>x</mi><annotation encoding="application/x-tex">x^2</annotation></semantics></math></span><span class="katex-html">x2</span></span></p>',
  });
  await expect(activeLine(page)).toHaveText('so $x^2$');
  await clearEditor(page);
  await paste(page, { 'text/plain': 'just text', 'text/html': '<span style="color:red">just text</span>' });
  await expect(activeLine(page)).toHaveText('just text');
  await expect(page.locator('.cm-paste-notice')).toHaveCount(0);
});

test('a URL pasted over a selection makes a link', async ({ page }) => {
  await openNewProject(page, 'latex');
  await clearEditor(page);
  await page.keyboard.type('here');
  await page.keyboard.press('ControlOrMeta+a');
  await paste(page, { 'text/plain': 'https://x.org/a%20b' });
  await expect(activeLine(page)).toContainText('\\href{https://x.org/a\\%20b}{here}');
});

test('Vim: modes, undo through Yjs, :w, and Tab', async ({ page }) => {
  await saveSettings(page, { keymap: 'vim' });
  await openNewProject(page, 'latex');
  await expect(page.locator('.cm-vim-panel')).toContainText('NORMAL');
  await focusEditor(page);
  await page.keyboard.type('ggdG');
  await expect(content(page)).toHaveText('');
  await page.keyboard.type('ione two');
  await page.keyboard.press('Escape');
  await page.keyboard.type('othree ');
  await page.waitForTimeout(700);
  await page.keyboard.type('mk');
  await expect(activeLine(page)).toHaveText('three $$');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  await expect(activeLine(page)).toHaveText('three $$');
  await page.keyboard.type('dd');
  await expect(content(page)).toHaveText('one two');
  await page.keyboard.type('u');
  await expect(content(page)).toContainText('three');
  await page.keyboard.type('ggdw');
  await expect(activeLine(page)).toHaveText('two');
  await page.keyboard.type('u');
  await expect(activeLine(page)).toHaveText('one two');
  await page.keyboard.press('Control+r');
  await expect(activeLine(page)).toHaveText('two');
  const compiled = page.waitForRequest((r) => r.url().endsWith('/compile') && r.method() === 'POST');
  await page.keyboard.type(':w');
  await page.keyboard.press('Enter');
  await compiled;
});

test('Emacs: kill, yank, undo and save', async ({ page }) => {
  await saveSettings(page, { keymap: 'emacs' });
  await openNewProject(page, 'latex');
  await expect(page.locator('.cm-emacsMode')).toHaveCount(1);
  await focusEditor(page);
  await page.keyboard.press('Control+x');
  await page.keyboard.press('h');
  await page.keyboard.press('Delete');
  await expect(content(page)).toHaveText('');
  await page.keyboard.type('alpha beta');
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Control+k');
  await expect(content(page)).toHaveText('');
  await page.keyboard.press('Control+y');
  await page.keyboard.press('Control+y');
  await expect(content(page)).toHaveText('alpha betaalpha beta');
  await page.keyboard.press('Control+/');
  await expect(content(page)).toHaveText('alpha beta');
  // keep: opening the project compiles it; only a compile after that one counts.
  await page.waitForLoadState('networkidle');
  const compiled = page.waitForRequest((r) => r.url().endsWith('/compile') && r.method() === 'POST');
  await page.keyboard.press('Control+x');
  await page.keyboard.press('Control+s');
  await compiled;
  await expect(page.locator('.cm-search')).toHaveCount(0);
});

test('editor settings apply, follow the account and reset', async ({ page, browser }) => {
  await openNewProject(page, 'latex');
  await page.evaluate(() => localStorage.setItem('ll-editor-dark', 'false'));
  await page.reload();
  await tool(page, 'Editor settings').click();
  const stored = page.waitForResponse((r) => r.url().endsWith('/api/me/editor') && r.request().method() === 'PUT');
  await page.getByLabel('Theme').selectOption('nord');
  await page.getByLabel('Line height').selectOption('Loose');
  await page.getByLabel('Relative line numbers').check();
  await page.getByLabel('Wrap long lines').uncheck();
  await page.getByLabel('Spell check').selectOption('German');
  await stored;
  const editor = page.locator('.cm-editor');
  await expect(editor).toHaveCSS('background-color', 'rgb(46, 52, 64)');
  await expect(content(page)).toHaveAttribute('lang', 'de');
  await expect(content(page)).not.toHaveClass(/cm-lineWrapping/);
  await expect(page.locator('.cm-lineNumbers .cm-gutterElement').nth(2)).toHaveText('1');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);

  const ctx = await browser.newContext();
  const second = await ctx.newPage();
  await login(second);
  await second.goto('/#/settings');
  const card = second.locator('.editor-settings');
  await expect(card.getByLabel('Dark theme')).toHaveValue('nord');
  await expect(card.getByLabel('Relative line numbers')).toBeChecked();
  const reset = second.waitForResponse((r) => r.url().endsWith('/api/me/editor') && r.request().method() === 'PUT');
  await card.getByRole('button', { name: 'Reset to defaults' }).click();
  await expect(card.getByLabel('Dark theme')).toHaveValue('one-dark');
  await reset;
  expect((await (await second.request.get('/api/me/editor')).json()).settings).toBeNull();
  await ctx.close();
});

test('the section heading stays in view while scrolling', async ({ page }) => {
  await openNewProject(page, 'latex');
  const lines = Array.from({ length: 120 }, (_, i) => `line ${i}`).join('\n');
  await setEditorText(page, `\\section{Methods}\n\\subsection{Setup}\n${lines}\nend`);
  const sticky = page.locator('.cm-sticky-section');
  await expect(sticky).toHaveText('MethodsSetup');
  await sticky.getByText('Setup').click();
  await expect(activeLine(page)).toContainText('\\subsection{Setup}');
  await page.keyboard.press('ControlOrMeta+Home');
  await expect(sticky).toBeHidden();
});

test('focus mode hides everything but the text', async ({ page }) => {
  await openNewProject(page, 'markdown');
  await setEditorText(page, 'first paragraph\n\nsecond paragraph\nsame one\n\nlast');
  await gotoLine(page, 3);
  await page.keyboard.press('ControlOrMeta+Alt+z');
  const shell = page.locator('.writing-shell');
  await expect(shell).toHaveClass(/focus/);
  await expect(page.getByRole('toolbar', { name: 'Formatting' })).toHaveCount(0);
  await expect(page.locator('.cm-focus-near')).toHaveText(['second paragraph', 'same one']);
  await expect(page.locator('.cm-line').first()).toHaveCSS('opacity', '0.32');
  const box = (await shell.boundingBox())!;
  expect(box.width).toBe(1440);
  await expect.poll(async () => {
    const line = (await activeLine(page).boundingBox())!;
    return Math.abs(line.y - 450);
  }).toBeLessThan(80);
  await page.keyboard.type('Now ');
  await expect(activeLine(page)).toHaveText('Now second paragraph');
  await page.getByRole('button', { name: 'Options' }).click();
  await page.getByLabel('Dim other paragraphs').uncheck();
  await expect(page.locator('.cm-focus-near')).toHaveCount(0);
  await page.getByRole('button', { name: 'Exit focus mode' }).click();
  await expect(shell).not.toHaveClass(/focus/);
  await expect(tool(page, 'Bold')).toBeVisible();
});
