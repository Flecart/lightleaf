import { expect, Page, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { countWords } from '../../frontend/src/editor/wordCount';
import { groupIssues, hintFor, packageInsertion } from '../../frontend/src/editor/logHints';
import { ADMIN, ALICE, gotoLine, login, openNewProject, recompile, setEditorText } from './helpers';

let compilers: string[] = [];
test.beforeEach(async ({ page }) => {
  await login(page);
  compilers = (await (await page.request.get('/api/config')).json()).compilers;
});

const paper = (body: string, preamble = '') => `\\documentclass{article}\n${preamble}\\begin{document}\n${body}\n\\end{document}\n`;

/** A pdflatex project whose main.tex holds `text`, open in the editor and compiled once. */
async function openPaper(page: Page, text: string, files: Record<string, string> = {}, compiler = 'pdflatex') {
  test.skip(!compilers.includes(compiler), `${compiler} is not installed`);
  const r = await page.request.post('/api/projects', { data: { name: `Paper ${Date.now()}`, template: 'latex' } });
  const { id } = await r.json();
  await page.request.patch(`/api/projects/${id}`, { data: { compiler } });
  await page.request.delete(`/api/projects/${id}/file?path=main.tex`);
  for (const [path, content] of Object.entries({ 'main.tex': text, ...files })) {
    expect((await page.request.post(`/api/projects/${id}/files`, { data: { path, content } })).ok()).toBeTruthy();
  }
  const first = page.waitForResponse((x) => x.url().endsWith('/compile'), { timeout: 40_000 });
  await page.goto(`/#/project/${id}`);
  return { id: id as string, first };
}

const ENDLESS = paper('\\def\\x{\\x}\\x');
const running = async (page: Page) => Number((await (await page.request.get('/metrics')).text()).match(/^lightleaf_compiles_running (\d+)/m)![1]);

/** Entries of a zip as text, read from its central directory. */
function unzip(b: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let at = b.readUInt32LE(b.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1')) + 16);
  while (b.readUInt32LE(at) === 0x02014b50) {
    const [size, name, extra, comment] = [b.readUInt32LE(at + 20), b.readUInt16LE(at + 28), b.readUInt16LE(at + 30), b.readUInt16LE(at + 32)];
    const local = b.readUInt32LE(at + 42);
    const data = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const raw = b.subarray(data, data + size);
    out[b.toString('utf8', at + 46, at + 46 + name)] = (b.readUInt16LE(at + 10) ? inflateRawSync(raw) : raw).toString('utf8');
    at += 46 + name + extra + comment;
  }
  return out;
}

test('word counter agrees with the server on the shared cases', () => {
  const cases = JSON.parse(readFileSync(new URL('../fixtures/wordcount.json', import.meta.url), 'utf8'));
  for (const c of cases) {
    const t = countWords(c.src, c.format);
    expect([t.text, t.headers, t.captions, t.notes, t.inlineMath, t.displayMath], c.name).toEqual(c.expect);
  }
});

test('log messages get explanations, fixes and grouping', () => {
  const issue = (message: string, context = '', level: any = 'error') => ({ level, file: 'main.tex', line: 3, message, context });
  const ids: [string, string][] = [
    ['Missing $ inserted.', 'missing-dollar'],
    ['subscript `_` outside math', 'missing-dollar'],
    ["LaTeX Error: File `foo.sty' not found.", 'missing-package'],
    ["LaTeX Error: File `fig.png' not found.", 'missing-image'],
    ["LaTeX Error: File `chapter' not found.", 'missing-file'],
    ['LaTeX Error: \\begin{itemize} on input line 6 ended by \\end{enumerate}.', 'env-mismatch'],
    ["LaTeX Warning: Citation `a' on page 1 undefined on input line 4.", 'undefined-citation'],
    ["LaTeX Warning: Reference `b' on page 1 undefined on input line 4.", 'undefined-reference'],
    ['reference `b` is undefined', 'undefined-reference'],
    ["LaTeX Font Warning: Font shape `T1/x/b/sc' undefined", 'font-shape'],
    ['Extra alignment tab has been changed to \\cr.', 'alignment-tab'],
    ['Double superscript.', 'double-script'],
    ['LaTeX Error: Missing \\begin{document}.', 'missing-begin-document'],
    ['Overfull \\hbox (12.0pt too wide) in paragraph at lines 3--4', 'overfull-hbox'],
    ['Paragraph ended before \\textbf  was complete.', 'runaway'],
  ];
  for (const [m, id] of ids) expect(hintFor(issue(m))?.id, m).toBe(id);
  expect(hintFor(issue('Undefined control sequence.', '\\x ->\\toprule \n   '))?.pkg).toBe('booktabs');
  expect(hintFor(issue('unknown command `\\cref`'))?.pkg).toBe('cleveref');
  expect(hintFor(issue('LaTeX Error: Environment align* undefined.'))?.pkg).toBe('amsmath');
  expect(hintFor(issue('Undefined control sequence.', 'l.3 \\typo'))?.pkg).toBeUndefined();
  expect(hintFor(issue('something new'))).toBeNull();

  const groups = groupIssues([
    issue('Overfull \\hbox (1.0pt too wide) in paragraph at lines 3--4', '', 'typesetting'),
    issue('Overfull \\hbox (9.5pt too wide) detected at line 9', '', 'typesetting'),
    issue('Undefined control sequence.', 'l.3 \\foo'),
    issue('Undefined control sequence.', 'l.4 \\bar'),
    issue('Undefined control sequence.', 'l.5 \\foo'),
  ]);
  expect(groups.map((g) => [g.issue.level, g.all.length])).toEqual([['error', 2], ['error', 1], ['typesetting', 2]]);
});

test('finds the place for a new package', () => {
  const apply = (t: string, p: string) => {
    const at = packageInsertion(t, p);
    return at && t.slice(0, at.pos) + at.insert + t.slice(at.pos);
  };
  expect(apply('\\documentclass[a]{b}\n\\begin{document}', 'x')).toBe('\\documentclass[a]{b}\n\\usepackage{x}\n\\begin{document}');
  expect(apply('\\documentclass{b}\n% \\usepackage{x}\n\\usepackage[o]{y, z} % c\n\\title{T}\n', 'x')).toBe(
    '\\documentclass{b}\n% \\usepackage{x}\n\\usepackage[o]{y, z} % c\n\\usepackage{x}\n\\title{T}\n',
  );
  expect(apply('\\documentclass{b}\n\\usepackage{a}\n\\usepackage{hyperref}\n', 'x')).toBe('\\documentclass{b}\n\\usepackage{a}\n\\usepackage{x}\n\\usepackage{hyperref}\n');
  expect(apply('\\documentclass{b}\n\\usepackage{a, x}\n', 'x')).toBeNull();
  expect(apply('just text', 'x')).toBeNull();
});

test('Stop ends a runaway compile and frees the project', async ({ page }) => {
  const { id, first } = await openPaper(page, ENDLESS);
  const stop = page.getByRole('button', { name: 'Stop', exact: true });
  await expect.poll(() => running(page)).toBe(1);
  await stop.click();
  const r = await (await first).json();
  expect(r).toMatchObject({ status: 'stopped', stoppedBy: 'Alice', pdf: null });
  await expect(page.locator('.toast')).toContainText('Compile stopped');
  await expect(stop).toHaveCount(0);
  expect(await running(page)).toBe(0);

  await setEditorText(page, paper('Fine now.'));
  const ok = await recompile(page);
  expect(ok.status).toBe('success');
  await page.locator('.compile-time').hover();
  await expect(page.locator('.compile-time')).toContainText('stopped');
  expect((await page.request.post(`/api/projects/${id}/compile/stop`, { data: {} })).ok()).toBeTruthy();
});

test('stopping reaches shared compiles, not those of others', async ({ page, playwright, baseURL }) => {
  // keep: a compile the page queued itself would start once the first one stops, and be counted too.
  await page.addInitScript(() => localStorage.setItem('ll-autocompile', 'false'));
  const { id, first } = await openPaper(page, ENDLESS);
  await expect.poll(() => running(page)).toBe(1);
  await page.request.post(`/api/projects/${id}/members`, { data: { email: ADMIN.email, role: 'viewer' } });
  const other = await playwright.request.newContext({ baseURL });
  await other.post('/api/auth/login', { data: ADMIN });
  const outsider = await playwright.request.newContext({ baseURL });

  expect((await outsider.post(`/api/projects/${id}/compile/stop`, { data: {} })).status()).toBe(401);
  expect(await (await other.post(`/api/projects/${id}/compile/stop`, { data: {} })).json()).toEqual({ stopped: 0, running: 1 });
  expect((await other.post(`/api/projects/${id}/compile/stop`, { data: { all: true } })).status()).toBe(403);

  // keep: two requests that wait for Alice's compile share the next one; stopping it answers both.
  const alice = page.request.post(`/api/projects/${id}/compile`, { data: {} });
  const viewer = other.post(`/api/projects/${id}/compile`, { data: {} });
  await page.waitForTimeout(500);
  expect(await running(page)).toBe(1);
  expect((await page.request.post(`/api/projects/${id}/compile/stop`, { data: {} })).ok()).toBeTruthy();
  expect((await (await first).json()).status).toBe('stopped');
  expect((await (await alice).json()).status).toBe('stopped');
  // keep: the viewer's request was not Alice's to withdraw, so it runs on its own.
  await expect.poll(() => running(page)).toBe(1);
  expect(await (await page.request.post(`/api/projects/${id}/compile/stop`, { data: { all: true } })).json()).toEqual({ stopped: 1, running: 0 });
  expect(await (await viewer).json()).toMatchObject({ status: 'stopped', stoppedBy: 'Alice' });
  await expect.poll(() => running(page)).toBe(0);
  await other.dispose();
  await outsider.dispose();
});

test('draft mode, stop on first error and recompile from scratch', async ({ page }) => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const text = paper('Hi \\includegraphics[width=2cm]{dot.png} \\oops{} and \\oopsagain{}', '\\usepackage{graphicx}\n');
  const { id, first } = await openPaper(page, text);
  await page.request.post(`/api/projects/${id}/upload`, { multipart: { file: { name: 'dot.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') } } });
  expect((await (await first).json()).mainFile).toBe('main.tex');
  const source = async () => (await page.request.get(`/api/projects/${id}/file?path=main.tex`)).text();

  const menu = page.getByRole('button', { name: 'Compile options' });
  await menu.click();
  await page.getByLabel('Draft mode').check();
  await page.keyboard.press('Escape');
  await expect(page.locator('.compile-menu')).toHaveCount(0);
  let r = await recompile(page);
  expect(r).toMatchObject({ status: 'errors', options: { draft: true, halt: false } });
  expect(r.log).not.toContain('<./dot.png');
  expect(await source()).toBe(text);

  await menu.click();
  await page.getByLabel('Draft mode').uncheck();
  await page.getByLabel('Stop on first error').check();
  await page.keyboard.press('Escape');
  r = await recompile(page);
  expect(r).toMatchObject({ status: 'failure', pdf: null, options: { draft: false, halt: true } });
  expect(r.log.match(/Undefined control sequence/g)).toHaveLength(1);
  await expect(page.locator('.issue.error')).not.toHaveCount(0);

  await menu.click();
  await page.getByLabel('Stop on first error').uncheck();
  // keep: an automatic compile may still be running; the clean one then follows it.
  const done = page.waitForResponse((x) => x.url().endsWith('/compile') && x.request().postDataJSON().clean);
  await page.getByRole('button', { name: /Recompile from scratch/ }).click();
  r = await (await done).json();
  expect(r).toMatchObject({ status: 'errors', options: { clean: true } });
  expect(r.log).toContain('dot.png');
  r = await recompile(page);
  expect(r.options.clean).toBe(false);
});

test('options a compiler lacks are disabled and explained', async ({ page }) => {
  await openNewProject(page, 'markdown');
  await page.getByRole('button', { name: 'Compile options' }).click();
  await expect(page.getByLabel('Draft mode')).toBeDisabled();
  await expect(page.getByLabel('Stop on first error')).toBeDisabled();
  await expect(page.getByRole('button', { name: /Recompile from scratch/ })).toBeDisabled();
  await expect(page.locator('.compile-menu')).toContainText('Only pdflatex has this');
  await page.getByLabel('Auto compile').uncheck();
  await expect(page.getByLabel('Auto', { exact: true })).not.toBeChecked();
});

test('the log explains errors, filters, searches and adds a missing package', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { id } = await openPaper(
    page,
    paper('\\input{part}\n\\ref{gone}'),
    { 'part.tex': '\\begin{tabular}{l}\\toprule a\\\\ \\bottomrule\\end{tabular}\n\\typoed\n' },
  );
  await page.locator('.tree-row', { hasText: 'part.tex' }).click();
  await expect(page.locator('.crumb')).toHaveText('part.tex');
  await recompile(page);
  await page.locator('.logs-btn').click();
  const issue = page.locator('.issue', { hasText: 'Unknown command \\toprule' });
  await expect(issue).toContainText('comes from the booktabs package');
  await expect(page.locator('.issue', { hasText: 'Unknown command \\typoed' })).toContainText('misspelled');
  await expect(page.locator('.issue', { hasText: 'Reference to a missing label' })).toHaveCount(1);

  await page.getByRole('button', { name: /^Errors/ }).click();
  await expect(issue).toHaveCount(0);
  await expect(page.locator('.issue.warning')).not.toHaveCount(0);
  await page.getByRole('button', { name: /^Errors/ }).click();

  // keep: the main document is not the open one, so this edit goes through the shared document.
  await issue.getByRole('button', { name: /usepackage/ }).click();
  await expect(page.locator('.toast')).toContainText('Added \\usepackage{booktabs} to main.tex, line 2');
  await expect
    .poll(async () => (await page.request.get(`/api/projects/${id}/file?path=main.tex`)).text())
    .toContain('\\documentclass{article}\n\\usepackage{booktabs}\n\\begin{document}');
  await recompile(page);
  await expect(issue).toHaveCount(0);

  await page.getByRole('button', { name: 'Raw log' }).click();
  await page.getByLabel('Search the log').fill('TYPOED');
  await expect(page.locator('.raw-count')).toHaveText(/^1 of \d+$/);
  await expect(page.locator('.raw-log mark.current')).toHaveText('typoed');
  await page.getByRole('button', { name: 'Copy' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('This is pdfTeX');
});

test('output files download as inert attachments', async ({ page }) => {
  const { id, first } = await openPaper(page, paper('Hello.'));
  await first;
  await page.locator('.logs-btn').click();
  await page.getByRole('button', { name: 'Files' }).click();
  await expect(page.locator('.output-files')).toContainText('main.aux');
  await expect(page.locator('.output-files')).not.toContainText('main.tex');
  const download = page.waitForEvent('download');
  await page.locator('.output-files a', { hasText: 'main.log' }).click();
  expect((await download).suggestedFilename()).toBe('main.log');

  const file = (p: string) => page.request.get(`/api/projects/${id}/outputs/file?path=${encodeURIComponent(p)}`);
  const log = await file('main.log');
  expect(log.headers()['content-type']).toBe('text/plain; charset=utf-8');
  expect(log.headers()['content-disposition']).toContain('attachment');
  expect(log.headers()['content-security-policy']).toContain('sandbox');
  expect((await file('main.synctex.gz')).headers()['content-type']).toBe('application/octet-stream');
  for (const bad of ['../lightleaf.db', '.lightleaf-sources', '.embed-token', 'main.tex', '/etc/passwd', 'x/../../../lightleaf.db']) {
    expect((await file(bad)).status(), bad).toBeGreaterThanOrEqual(400);
  }
});

test('the arXiv export compiles on its own', async ({ page }) => {
  const { id, first } = await openPaper(
    page,
    paper('Text \\cite{key} at 100\\%. % SECRET\n\\input{part}\n\\bibliographystyle{plain}\n\\bibliography{refs}'),
    {
      'part.tex': '\\verb|%d| stays.\n% SECRET\n',
      'refs.bib': '@article{key, title={T}, author={A, B}, journal={J}, year={2000}}\n',
      'draft-notes.tex': 'SECRET',
    },
  );
  await first;
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('button', { name: 'For arXiv…' }).click();
  await page.getByRole('button', { name: 'Build archive' }).click();
  await expect(page.locator('.arxiv-check.ok')).toContainText('compiles on its own', { timeout: 40_000 });
  await expect(page.locator('.arxiv-report')).toContainText('2 files left out');
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download zip' }).click();
  const files = unzip(readFileSync((await (await download).path())!));
  expect(Object.keys(files).sort()).toEqual(['main.bbl', 'main.tex', 'part.tex']);
  expect(files['main.bbl']).toContain('\\bibitem{key}');
  expect(files['main.tex']).toContain('at 100\\%. %\n');
  expect(files['part.tex']).toBe('\\verb|%d| stays.\n');
  expect(await (await page.request.get(`/api/projects/${id}/file?path=part.tex`)).text()).toContain('SECRET');
});

test('status bar, word count and a shared word goal', async ({ page, browser, baseURL }) => {
  await openNewProject(page, 'markdown');
  await setEditorText(page, '# Two words\n\nOne two three four.');
  const bar = page.locator('.status-bar');
  await expect(bar.locator('.status-words')).toContainText('6 words');
  await expect(bar.locator('.status-cursor')).toHaveText('Ln 3, Col 20');
  await gotoLine(page, 3);
  await page.keyboard.press('Shift+End');
  await expect(bar.locator('.status-selection')).toHaveText('4 of 6 words selected');
  await recompile(page);

  await bar.locator('.status-words').click();
  const dialog = page.getByRole('dialog');
  const total = Number((await dialog.getByTestId('total-words').innerText()).replace(',', ''));
  expect(total).toBeGreaterThan(5);
  await expect(dialog.locator('.count-table').first()).toContainText('Two words');
  await dialog.getByLabel('Words', { exact: true }).fill(String(total + 1));
  await dialog.getByLabel('Kind of goal').selectOption('limit');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await page.keyboard.press('Escape');
  await expect(bar.locator('.status-goal')).toContainText(`${total} / ${total + 1}`);
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(' five six seven');
  await expect(bar.locator('.status-goal')).toContainText('(2 over)');

  const id = page.url().split('/').pop()!;
  await page.request.post(`/api/projects/${id}/members`, { data: { email: ADMIN.email, role: 'viewer' } });
  const ctx = await browser.newContext({ baseURL });
  const reader = await ctx.newPage();
  await login(reader, ADMIN);
  await reader.goto(`/#/project/${id}`);
  await expect(reader.locator('.status-goal')).toBeVisible();
  await reader.locator('.status-words').click();
  await expect(reader.getByRole('dialog')).toContainText('At most');
  await expect(reader.getByRole('button', { name: 'Save' })).toHaveCount(0);
  expect((await reader.request.put(`/api/projects/${id}/word-goal`, { data: { words: 5, kind: 'target', scope: 'all' } })).status()).toBe(403);
  await ctx.close();
  await login(page, ALICE);
});

test('counts a LaTeX project through its includes', async ({ page }) => {
  const { id } = await openPaper(page, paper('\\section{Intro}\nalpha beta\n\\input{part}', '\\title{A B}\n'), { 'part.tex': '\\subsection{Sub}\none two three' });
  await expect(page.locator('.status-words')).toContainText('5 words');
  const r = await (await page.request.get(`/api/projects/${id}/wordcount`)).json();
  expect(r.total).toMatchObject({ text: 5, headers: 4 });
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('button', { name: 'Word count' }).click();
  await expect(page.locator('.count-table').first().locator('tr', { hasText: 'Intro' })).toContainText('7');
  await page.locator('.count-table .link', { hasText: 'Sub' }).click();
  await expect(page.locator('.crumb')).toHaveText('part.tex');
});
