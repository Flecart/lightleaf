import { expect, Page, test } from '@playwright/test';
import { ADMIN, ALICE, cursorLine, login } from './helpers';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC', 'base64');

const MAIN = String.raw`\documentclass{article}
\usepackage{amsmath,graphicx}
\newcommand{\vect}[1]{\mathbf{#1}}
\begin{document}
\section{Introduction}\label{sec:intro}
\input{chapters/method}
As shown in~\cite{knuth84}.
See Section~\ref{sec:method} and \eqref{eq:energy}.
Inline $\vect{x}^2$ here.
\end{document}
`;
const METHOD = String.raw`\section{Method}\label{sec:method}
\begin{equation}\label{eq:energy}
  E = \vect{p} \cdot c
\end{equation}
\begin{figure}
  \includegraphics{plot}
  \caption{A small plot}\label{fig:plot}
\end{figure}
Again \ref{sec:method}.
`;
const BIB = `@article{knuth84,
  author = {Knuth, Donald E.},
  title = {Literate Programming},
  journal = {The Computer Journal},
  year = {1984}
}
@book{lamport94,
  author = {Leslie Lamport},
  title = {{LaTeX}: A Document Preparation System},
  year = 1994
}
`;

type Files = Record<string, string | Buffer>;

/** Imports a project made of `files` by uploading them into a blank project. */
async function makeProject(page: Page, files: Files, open = 'main.tex') {
  const r = await page.request.post('/api/projects', { data: { name: `intel ${Date.now()}`, template: 'blank' } });
  const { id } = (await r.json()) as { id: string };
  for (const [path, body] of Object.entries(files)) {
    const i = path.lastIndexOf('/');
    const up = await page.request.post(`/api/projects/${id}/upload`, {
      multipart: { folder: i < 0 ? '' : path.slice(0, i), file: { name: path.slice(i + 1), mimeType: 'application/octet-stream', buffer: Buffer.from(body) } },
    });
    expect(up.ok()).toBeTruthy();
  }
  await page.addInitScript(([key, value]) => localStorage.getItem(key!) ?? localStorage.setItem(key!, value!), [`ll-open-${id}`, open]);
  await page.goto(`/#/project/${id}`);
  await expect(page.locator('.cm-content')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Bibliography' })).toBeVisible();
  return id;
}

const paper = (extra: Files = {}): Files => ({ 'main.tex': MAIN, 'chapters/method.tex': METHOD, 'refs.bib': BIB, 'plot.png': PNG, ...extra });
const read = async (page: Page, id: string, path: string) => (await page.request.get(`/api/projects/${id}/file?path=${encodeURIComponent(path)}`)).text();
const line = (page: Page, text: string) => page.locator('.cm-line', { hasText: text }).first();

/** Puts the cursor just after `text` (its first occurrence in the visible editor). */
async function cursorAfter(page: Page, text: string) {
  await page.locator('.cm-content').focus();
  await page.evaluate((needle) => {
    const walker = document.createTreeWalker(document.querySelector('.cm-content')!, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) nodes.push(walker.currentNode as Text);
    const all = nodes.map((n) => n.data).join('');
    let at = all.indexOf(needle) + needle.length;
    if (at < needle.length) throw new Error(`not in the editor: ${needle}`);
    for (const n of nodes) {
      if (at <= n.length) return getSelection()!.collapse(n, at);
      at -= n.length;
    }
  }, text);
  await page.waitForTimeout(60);
}

/** Accepts the selected completion. CodeMirror ignores Enter for a moment after the list opens. */
async function accept(page: Page) {
  await page.waitForTimeout(150);
  await page.keyboard.press('Enter');
}

/** Middle of `text` on the screen. */
async function pointAt(page: Page, text: string) {
  return page.evaluate((needle) => {
    const walker = document.createTreeWalker(document.querySelector('.cm-content')!, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const n = walker.currentNode as Text;
      const at = n.data.indexOf(needle);
      if (at < 0) continue;
      const r = document.createRange();
      r.setStart(n, at);
      r.setEnd(n, at + needle.length);
      const b = r.getBoundingClientRect();
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    }
    throw new Error(`not in the editor: ${needle}`);
  }, text);
}

async function hover(page: Page, text: string) {
  const p = await pointAt(page, text);
  await page.mouse.move(p.x, p.y + 60);
  await page.mouse.move(p.x, p.y, { steps: 3 });
}

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('completes labels and citations from other files', async ({ page }) => {
  await makeProject(page, paper());
  await cursorAfter(page, 'Inline');
  await page.keyboard.type(' \\ref{');
  const list = page.locator('.cm-tooltip-autocomplete');
  await expect(list).toContainText('eq:energy');
  await expect(list).toContainText('A small plot');
  await page.keyboard.type('small');
  await expect(list.locator('li')).toHaveCount(1);
  await accept(page);
  await expect(line(page, 'Inline')).toContainText('Inline \\ref{fig:plot} $');

  await cursorAfter(page, 'Inline');
  await page.keyboard.type(' \\cite{literate 1984');
  await expect(list.locator('li')).toHaveCount(1);
  await expect(list).toContainText('Knuth · 1984');
  await accept(page);
  await page.keyboard.type(', lamp');
  await expect(list.locator('li')).toHaveCount(1);
  await accept(page);
  await expect(line(page, 'Inline')).toContainText('\\cite{knuth84, lamport94}');
});

test('completes own commands, package commands, environments and paths with tabstops', async ({ page }) => {
  await makeProject(page, paper());
  const list = page.locator('.cm-tooltip-autocomplete');
  await cursorAfter(page, 'here.');
  await page.keyboard.press('Enter');
  await page.keyboard.type('\\vec');
  await expect(list).toContainText('\\vect');
  await expect(list).toContainText('main.tex');
  await page.keyboard.press('Escape');
  for (let i = 0; i < 4; i++) await page.keyboard.press('Backspace');

  await page.keyboard.type('\\dfra');
  await expect(list).toContainText('\\dfrac');
  await accept(page);
  await page.keyboard.type('a');
  await page.keyboard.press('Tab');
  await page.keyboard.type('b');
  await page.keyboard.press('Tab');
  await page.keyboard.type('!');
  await expect(page.locator('.cm-activeLine')).toHaveText('\\dfrac{a}{b}!');

  await page.keyboard.press('Enter');
  await page.keyboard.type('\\includegraphics{pl');
  await expect(list).toContainText('plot.png');
  await accept(page);
  await expect(page.locator('.cm-activeLine')).toHaveText('\\includegraphics{plot.png}');

  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('\\begin{enumer');
  await expect(list).toContainText('enumerate');
  await accept(page);
  await page.keyboard.type('one');
  await expect(page.locator('.cm-activeLine')).toHaveText(/\\item one$/);
  await expect(page.locator('.cm-content')).toContainText('\\end{enumerate}');
});

test('jumps to definitions and back, and lists references', async ({ page }) => {
  await makeProject(page, paper());
  const crumb = page.locator('.editor-pane .crumb');
  await cursorAfter(page, 'ref{sec:me');
  await page.keyboard.press('F12');
  await expect(crumb).toHaveText('chapters/method.tex');
  await expect(line(page, 'Method')).toBeVisible();
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(crumb).toHaveText('main.tex');
  await expect.poll(() => cursorLine(page)).toBe(8);

  const p = await pointAt(page, 'knuth84');
  await page.keyboard.down('Control');
  await page.mouse.click(p.x, p.y);
  await page.keyboard.up('Control');
  await expect(crumb).toHaveText('refs.bib');
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(crumb).toHaveText('main.tex');

  await expect(line(page, 'See Section')).toBeVisible();
  // keep: going back places the cursor after the file is shown, over a position set too early.
  await expect.poll(() => cursorLine(page)).toBe(7);
  await cursorAfter(page, 'ref{sec:me');
  await page.keyboard.press('Shift+F12');
  const dock = page.locator('.intel-dock');
  await expect(dock).toContainText('2 uses in 2 files');
  await dock.locator('.intel-row', { hasText: 'Again' }).click();
  await expect(crumb).toHaveText('chapters/method.tex');
  await expect.poll(() => cursorLine(page)).toBe(9);
});

test('renames a label in every file while somebody else has one open', async ({ page, browser }) => {
  const id = await makeProject(page, paper());
  await page.request.post(`/api/projects/${id}/members`, { data: { email: ADMIN.email, role: 'editor' } });
  const other = await (await browser.newContext()).newPage();
  await login(other, ADMIN);
  await other.addInitScript((key) => localStorage.setItem(key, 'chapters/method.tex'), `ll-open-${id}`);
  await other.goto(`/#/project/${id}`);
  await expect(line(other, 'Again')).toBeVisible();
  await cursorAfter(other, 'Again');
  await other.keyboard.type(' unsaved words');

  await cursorAfter(page, 'ref{sec:me');
  await page.keyboard.press('F2');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('New name').fill('sec:intro');
  await expect(dialog).toContainText('already exists');
  await dialog.getByLabel('New name').fill('sec:approach');
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(line(page, 'See Section')).toContainText('\\ref{sec:approach}');
  await expect(line(other, 'Again')).toHaveText('Again unsaved words \\ref{sec:approach}.');
  await other.keyboard.type(' more');
  await expect(line(other, 'Again')).toHaveText('Again unsaved words more \\ref{sec:approach}.');
  await expect.poll(() => read(page, id, 'chapters/method.tex')).toContain('Again unsaved words more \\ref{sec:approach}.');
  expect(await read(page, id, 'chapters/method.tex')).toContain('\\label{sec:approach}');
  await other.close();
});

test('hover shows equations, citations and figures', async ({ page }) => {
  await makeProject(page, paper());
  const card = page.locator('.intel-hover');
  await hover(page, 'eq:energy');
  await expect(card.locator('.katex')).toBeVisible();
  await expect(card).toContainText('chapters/method.tex:2');
  // The project's \vect macro is applied: no red (unknown command) in the output.
  await expect(card.locator('.katex .mathbf')).toHaveText('p');

  await page.mouse.move(5, 500);
  await hover(page, 'knuth84');
  await expect(card).toContainText('Literate Programming');
  await expect(card).toContainText('The Computer Journal, 1984');

  await page.locator('.file-tree, .ed-side').getByText('chapters').first().click();
  await page.locator('.ed-side').getByText('method.tex').first().click();
  await expect(line(page, 'includegraphics')).toBeVisible();
  await hover(page, 'plot}');
  await expect(card.locator('img')).toBeVisible();
  expect(await card.locator('img').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(10);
});

test('previews the equation at the cursor without covering clicks', async ({ page }) => {
  await makeProject(page, paper());
  await cursorAfter(page, 'vect{x');
  const preview = page.locator('.intel-cursor-math');
  await expect(preview.locator('.katex')).toBeVisible();
  await page.keyboard.type('y');
  await expect(preview.locator('.mathbf')).toHaveText('xy');
  await cursorAfter(page, 'Inline');
  await expect(preview).toHaveCount(0);
});

test('hostile math neither runs nor hangs', async ({ page }) => {
  let dialogs = 0;
  page.on('dialog', (d) => { dialogs++; void d.dismiss(); });
  const bomb = ['a', 'b', 'c', 'd', 'e', 'f'].map((c, i, all) => `\\newcommand{\\z${c}}{${all[i + 1] ? `\\z${all[i + 1]}`.repeat(20) : 'x'}}`).join('\n');
  const requests: string[] = [];
  page.on('request', (r) => requests.push(r.url()));
  await makeProject(page, { 'main.tex': `\\documentclass{article}\n${bomb}\n\\begin{document}\nOne $\\href{javascript:alert(1)}{link}\\includegraphics{http://evil.example/x.png}$ two.\nThree $\\za$ four.\n\\end{document}\n` });
  const preview = page.locator('.intel-cursor-math');
  await cursorAfter(page, '{link');
  await expect(preview).toBeVisible();
  await expect(preview.locator('a, img')).toHaveCount(0);
  await cursorAfter(page, '$\\z');
  await expect(preview).toContainText('\\za');
  expect(dialogs).toBe(0);
  expect(requests.filter((u) => u.includes('evil'))).toEqual([]);
});

test('problems: listed, marked, fixed and switched off', async ({ page }) => {
  await makeProject(page, paper({
    'main.tex': MAIN.replace('Inline', 'Bad \\ref{nowhere} and "quoted" and wait... now and more... then').replace('sec:intro', 'sec:method').replace('\\end{document}', '\\bibliography{refs}\n\\end{document}'),
  }));
  const button = page.getByRole('button', { name: /Problems/ });
  await expect(button).toContainText('2');
  await button.click();
  const dock = page.locator('.intel-dock');
  await expect(dock).toContainText('No label “nowhere” in this document');
  await expect(dock).toContainText('The label “sec:method” is already defined in main.tex, line 5');
  await expect(page.locator('.cm-intel-warning')).toHaveText('nowhere');
  await dock.locator('.intel-row', { hasText: 'nowhere' }).click();
  await expect.poll(() => cursorLine(page)).toBe(9);

  await hover(page, 'nowhere');
  await expect(page.locator('.intel-hover')).toContainText('No label “nowhere”');
  await page.mouse.move(5, 700);

  await dock.locator('summary', { hasText: 'Three periods' }).getByRole('button', { name: 'Fix all' }).click();
  await expect(line(page, 'Bad')).toContainText('wait\\dots{} now and more\\dots{} then');
  await dock.locator('summary', { hasText: 'Straight quotes' }).click();
  await dock.locator('.intel-row', { hasText: 'Straight quotes' }).getByRole('button', { name: 'Fix' }).click();
  await expect(line(page, 'Bad')).toContainText("``quoted''");

  await dock.getByRole('button', { name: 'Options' }).click();
  await dock.getByLabel('Check the sources while editing').uncheck();
  await expect(page.locator('.cm-intel')).toHaveCount(0);
  await expect(dock).toContainText('Checks are off');
});

test('bibliography: search, cite, edit, paste and merge', async ({ page }) => {
  const id = await makeProject(page, paper());
  await page.getByRole('button', { name: 'Bibliography' }).click();
  const dock = page.locator('.intel-dock');
  await expect(dock.locator('.intel-entry')).toHaveCount(2);
  await expect(dock.locator('.intel-entry', { hasText: 'Lamport' })).toContainText('no publisher');
  await dock.getByLabel('Search the bibliography').fill('lamport 1994');
  await expect(dock.locator('.intel-entry')).toHaveCount(1);
  await cursorAfter(page, 'here');
  await dock.getByRole('button', { name: 'Cite lamport94' }).click();
  await expect(line(page, 'Inline')).toContainText('here~\\cite{lamport94}.');

  await dock.getByRole('button', { name: 'Edit lamport94' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'publisher' }).fill('Addison-Wesley');
  await dialog.getByLabel('Key').fill('lamport');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(line(page, 'Inline')).toContainText('here~\\cite{lamport}.');
  await expect.poll(() => read(page, id, 'refs.bib')).toContain('publisher = {Addison-Wesley}');
  await dock.getByLabel('Search the bibliography').fill('');

  await dock.getByRole('button', { name: 'Paste BibTeX' }).click();
  await dialog.getByLabel('BibTeX', { exact: true }).fill('@article{lit, title={Literate programming}, author={Donald Knuth}}\n@misc{knuth84, title={Something Else Entirely}}');
  await expect(dialog).toContainText('already there as knuth84');
  await expect(dialog).toContainText('knuth84a');
  await dialog.locator('li', { hasText: 'already there' }).getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Add 2 entries' }).click();
  await expect(dock.locator('.intel-entry')).toHaveCount(4);

  await dock.getByLabel('Show', { exact: true }).selectOption('duplicates');
  await expect(dock.locator('.intel-entry')).toHaveCount(2);
  page.once('dialog', (d) => d.accept());
  await dock.locator('.intel-entry').first().getByRole('button', { name: 'Keep this' }).click();
  await expect(dock).toContainText('No duplicates');

  await dock.getByRole('button', { name: 'Add entry' }).click();
  await dialog.getByRole('textbox', { name: 'title' }).fill('A New {Result');
  await dialog.getByRole('textbox', { name: 'author' }).fill('Doe, Jane');
  await dialog.getByRole('textbox', { name: 'year' }).fill('2025');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('braces');
  await dialog.getByRole('textbox', { name: 'title' }).fill('A New {Result}');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect.poll(() => read(page, id, 'refs.bib')).toContain('@article{doe2025new,');
});

test('creates a bibliography when the project has none', async ({ page }) => {
  const id = await makeProject(page, { 'main.tex': MAIN });
  await page.getByRole('button', { name: 'Bibliography' }).click();
  await page.getByRole('button', { name: 'Paste BibTeX' }).click();
  await page.getByRole('dialog').getByLabel('BibTeX', { exact: true }).fill('@misc{one, title={One}}');
  await page.getByRole('dialog').getByRole('button', { name: 'Add entry' }).click();
  await expect(page.locator('.intel-entry')).toHaveCount(1);
  expect(await read(page, id, 'references.bib')).toBe('@misc{one,\n  title = {One},\n}\n');
});

test('outline spans included files', async ({ page }) => {
  await makeProject(page, paper());
  const outline = page.locator('.outline');
  await expect(outline.locator('li')).toHaveText(['main.tex', 'Introduction', 'chapters/method.tex', 'Method']);
  await outline.getByText('Method', { exact: true }).click();
  await expect(page.locator('.editor-pane .crumb')).toHaveText('chapters/method.tex');
  await outline.getByRole('button', { name: 'File', exact: true }).click();
  await expect(outline.locator('li')).toHaveText(['Method']);
});

test('viewers look but cannot change', async ({ page, browser }) => {
  const id = await makeProject(page, paper({ 'main.tex': MAIN.replace('Inline', 'Wait... and "this" is') }));
  await page.request.post(`/api/projects/${id}/members`, { data: { email: ADMIN.email, role: 'viewer' } });
  const viewer = await (await browser.newContext()).newPage();
  await login(viewer, ADMIN);
  await viewer.goto(`/#/project/${id}`);
  await expect(line(viewer, 'See Section')).toBeVisible();
  await viewer.getByRole('button', { name: 'Bibliography' }).click();
  await expect(viewer.locator('.intel-entry')).toHaveCount(2);
  await expect(viewer.getByRole('button', { name: 'Add entry' })).toHaveCount(0);
  await expect(viewer.getByRole('button', { name: /^(Edit|Cite) / })).toHaveCount(0);
  await viewer.getByRole('tab', { name: 'Problems' }).click();
  await viewer.locator('summary').first().click();
  await expect(viewer.locator('.intel-row').first()).toBeVisible();
  await expect(viewer.getByRole('button', { name: /Fix/ })).toHaveCount(0);
  await cursorAfter(viewer, 'ref{sec:me');
  await viewer.keyboard.press('F2');
  await expect(viewer.getByRole('dialog')).toHaveCount(0);
  const edit = await viewer.request.post(`/api/projects/${id}/edits`, { data: { files: [{ path: 'main.tex', edits: [{ from: 0, to: 0, old: '', insert: 'x' }] }] } });
  expect(edit.status()).toBe(403);
  await viewer.close();
  await login(page, ALICE);
});
