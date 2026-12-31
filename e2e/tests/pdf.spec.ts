import { expect, Page, test } from '@playwright/test';
import { crc32, deflateSync } from 'node:zlib';
import { ADMIN, cursorLine, login, recompile } from './helpers';

/** Two sections far apart, references, links of all kinds, a hyphenated word and a ligature. */
const PAPER = String.raw`\documentclass{article}
\usepackage{hyperref}
\begin{document}
\tableofcontents
\section{Alpha}
\label{sec:alpha}
An efficient method, see Equation~\ref{eq:energy} and \cite{knuth}.
\href{https://example.org/paper}{external} and \href{javascript:alert(1)}{evil}.

\noindent\parbox{3cm}{The opti\-mi\-zation of hyper\-para\-meters is hard work.}

Needle one.
\newpage
Page two. Needle two.
\newpage
Page three. needle three.
\newpage
\section{Omega}
\begin{equation}\label{eq:energy} E = mc^2 \end{equation}
Unique omega sentence.
\newpage
\begin{thebibliography}{9}
\bibitem{knuth} Donald Knuth. The TeXbook.
\end{thebibliography}
\end{document}
`;

const BEAMER = String.raw`\documentclass{beamer}
\begin{document}
\begin{frame}{First} Hello \end{frame}
\begin{frame}{Second} one \pause two \pause three \end{frame}
\begin{frame}{Third} The end \end{frame}
\end{document}
`;

/** Opens a project with these files; waits for the PDF of its first compile. */
async function openPaper(page: Page, files: Record<string, string | Buffer>) {
  await login(page);
  const config = await (await page.request.get('/api/config')).json();
  test.skip(!config.compilers.includes('pdflatex'), 'pdflatex is not installed on this machine');
  const { id } = await (await page.request.post('/api/projects', { data: { name: `pdf ${Date.now()}`, template: 'latex' } })).json();
  await page.request.patch(`/api/projects/${id}`, { data: { compiler: 'pdflatex' } });
  for (const [name, content] of Object.entries(files)) {
    const file = { name, mimeType: 'application/octet-stream', buffer: Buffer.from(content) };
    expect((await page.request.post(`/api/projects/${id}/upload`, { multipart: { folder: '', file } })).ok()).toBeTruthy();
  }
  const compiled = page.waitForResponse((r) => r.url().endsWith('/compile') && r.request().method() === 'POST');
  await page.goto(`/#/project/${id}`);
  const result = await (await compiled).json();
  expect(result.pdf, result.log).toBeTruthy();
  await expect(page.locator('.pdf-page canvas').first()).toBeVisible();
  await expect(page.locator('.textLayer span').first()).toBeAttached();
  return id as string;
}

const scroller = (page: Page) => page.locator('.pdf-scroll');
const pageInput = (page: Page) => page.getByRole('textbox', { name: 'Page', exact: true });
const scrollTop = (page: Page) => scroller(page).evaluate((e) => e.scrollTop);
const menuItem = async (page: Page, name: string) => {
  await page.getByRole('button', { name: 'More PDF options' }).click();
  await page.locator('.pdf-menu button', { hasText: name }).click();
};

/** Replaces a line of the open file with the editor's own keys. */
async function editLine(page: Page, old: string, text: string) {
  await page.locator('.cm-line', { hasText: old }).click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+End');
  await page.keyboard.insertText(text);
}

test('text can be selected, and a double-click still goes to the source', async ({ page }) => {
  await openPaper(page, { 'main.tex': PAPER });
  await pageInput(page).fill('4');
  await pageInput(page).press('Enter');
  const line = page.locator('.textLayer span', { hasText: 'Unique omega sentence' });
  const at = (await line.boundingBox())!;
  await page.mouse.move(at.x + 1, at.y + at.height / 2);
  await page.mouse.down();
  await page.mouse.move(at.x + at.width - 1, at.y + at.height / 2, { steps: 5 });
  await page.mouse.up();
  expect(await page.evaluate(() => getSelection()!.toString())).toContain('Unique omega sentence');

  await line.dblclick();
  const source = PAPER.split('\n').findIndex((l) => l.startsWith('Unique omega')) + 1;
  const toast = page.locator('.toast');
  await expect.poll(async () => (await toast.count()) > 0 || Math.abs((await cursorLine(page)) - source) <= 1).toBe(true);
  test.skip((await toast.count()) > 0 && /synctex/i.test(await toast.first().innerText()), 'synctex is not installed on this machine');
  expect(Math.abs((await cursorLine(page)) - source)).toBeLessThanOrEqual(1);
});

test('double-click finds the source on a rotated page too', async ({ page }) => {
  await openPaper(page, { 'main.tex': PAPER });
  await pageInput(page).fill('4');
  await pageInput(page).press('Enter');
  await menuItem(page, 'Rotate');
  const synctex = page.waitForRequest((r) => r.url().includes('/synctex/pdf'));
  await page.locator('.textLayer span', { hasText: 'Unique omega sentence' }).dblclick();
  const q = new URL((await synctex).url()).searchParams;
  expect(q.get('page')).toBe('4');
  // Upright, the sentence starts near the left margin, in the upper half of the page.
  expect(Number(q.get('h'))).toBeLessThan(306);
  expect(Number(q.get('v'))).toBeLessThan(396);
});

test('finds text in the PDF', async ({ page }) => {
  await openPaper(page, { 'main.tex': PAPER });
  await scroller(page).click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('ControlOrMeta+f');
  const input = page.getByRole('textbox', { name: 'Find in PDF' });
  await expect(input).toBeFocused();
  const status = page.locator('.pdf-find-count');

  await input.fill('needle');
  await expect(status).toHaveText('1 of 3');
  await expect(page.locator('.pdf-mark.current')).toHaveCount(1);
  await input.press('Enter');
  await expect(status).toHaveText('2 of 3');
  await expect(pageInput(page)).toHaveValue('2');
  await input.press('Shift+Enter');
  await input.press('Shift+Enter');
  await expect(status).toHaveText('3 of 3');
  await expect(pageInput(page)).toHaveValue('3');

  await page.getByRole('button', { name: 'Match case' }).click();
  await expect(status).toHaveText(/of 1$/);
  await input.fill('nothing like this');
  await expect(status).toHaveText('No results');
  await page.getByRole('button', { name: 'Match case' }).click();

  // Broken over lines in a narrow box, and written with an "ffi" ligature.
  await input.fill('hyperparameters is hard');
  await expect(status).toHaveText('1 of 1');
  expect(await page.locator('.pdf-mark.current').count()).toBeGreaterThan(1);
  await input.fill('efficient method');
  await expect(status).toHaveText('1 of 1');

  await input.press('Escape');
  await expect(input).toHaveCount(0);
  await expect(page.locator('.pdf-mark')).toHaveCount(0);
});

test('follows links with a way back, previews targets, and keeps unsafe links out', async ({ page }) => {
  await openPaper(page, { 'main.tex': PAPER });
  // The first compile has no contents yet; the second one does.
  await recompile(page);
  const external = page.locator('.pdf-link[href]');
  await expect(external).toHaveCount(1);
  await expect(external).toHaveAttribute('href', 'https://example.org/paper');
  await expect(external).toHaveAttribute('rel', /noopener/);
  await expect(external).toHaveAttribute('target', '_blank');

  const first = page.locator('.pdf-page[data-idx="0"]');
  await expect(first.locator('.pdf-link.internal')).toHaveCount(4);
  const cite = first.locator('.pdf-link.internal').last();
  await cite.hover();
  await expect(page.locator('.pdf-peek canvas')).toBeVisible();
  await expect(page.locator('.pdf-peek-foot')).toHaveText('Page 5');

  await cite.click();
  await expect(page.locator('.pdf-peek')).toHaveCount(0);
  await expect(pageInput(page)).toHaveValue('5');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(pageInput(page)).toHaveValue('1');
  await scroller(page).focus();
  await page.keyboard.press('Alt+ArrowRight');
  await expect(pageInput(page)).toHaveValue('5');
});

test('zooms, turns pages and remembers the view of a project', async ({ page }) => {
  const id = await openPaper(page, { 'main.tex': PAPER });
  const width = () => page.locator('.pdf-page').first().evaluate((e) => e.clientWidth);
  const fit = await width();

  const box = (await scroller(page).boundingBox())!;
  const word = page.locator('.textLayer span', { hasText: 'Needle one' });
  const before = (await word.boundingBox())!;
  await page.mouse.move(before.x + 5, before.y + 5);
  await page.keyboard.down('Control');
  for (let i = 0; i < 4; i++) await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await expect.poll(width).toBeGreaterThan(fit * 1.5);
  // The spot under the pointer stays under the pointer.
  const after = (await word.boundingBox())!;
  expect(Math.abs(after.x - before.x)).toBeLessThan(12);
  expect(Math.abs(after.y - before.y)).toBeLessThan(12);

  const zoom = page.getByRole('combobox', { name: 'Zoom' });
  await zoom.selectOption('page');
  await expect.poll(async () => (await page.locator('.pdf-page').first().boundingBox())!.height).toBeLessThan(box.height);
  await zoom.selectOption('0.75');
  await expect.poll(width).toBe(459);
  await scroller(page).focus();
  // Both presses arrive before the viewer draws again: neither may be lost.
  await page.evaluate(() => {
    for (let i = 0; i < 2; i++) document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  });
  await expect(pageInput(page)).toHaveValue('3');
  await page.waitForTimeout(400);

  await page.reload();
  await expect(pageInput(page)).toHaveValue('3');
  expect(await width()).toBe(459);
  expect(await page.evaluate((k) => localStorage.getItem(k), `ll-pdf-view-${id}`)).toContain('"page":2');

  await zoom.selectOption('fit');
  await page.getByRole('button', { name: 'More PDF options' }).click();
  await page.getByRole('button', { name: 'Two pages' }).click();
  await page.locator('.pdf-menu-back').click();
  await expect
    .poll(async () => {
      const [a, b] = [await page.locator('.pdf-page[data-idx="2"]').boundingBox(), await page.locator('.pdf-page[data-idx="3"]').boundingBox()];
      return !!a && !!b && a.y === b.y && b.x > a.x;
    })
    .toBe(true);
});

test('a recompile neither moves the PDF nor blanks it', async ({ page }) => {
  await openPaper(page, { 'main.tex': PAPER });
  await pageInput(page).fill('3');
  await pageInput(page).press('Enter');
  await expect(page.locator('.pdf-page[data-idx="2"] canvas')).toBeVisible();
  const top = await scrollTop(page);
  await page.evaluate(() => {
    const w = window as any;
    w.blank = 0;
    w.moved = 0;
    const el = document.querySelector('.pdf-scroll')!;
    const top = el.scrollTop;
    const check = () => {
      if (!document.querySelector('.pdf-page[data-idx="2"] canvas')) w.blank++;
      if (Math.abs(el.scrollTop - top) > 1) w.moved++;
      requestAnimationFrame(check);
    };
    check();
  });
  await editLine(page, 'Page three. needle three.', 'Page three has other words now.');
  await recompile(page);
  await expect(page.locator('.textLayer', { hasText: 'Page three has other words now' })).toBeAttached();
  await page.waitForTimeout(300);
  expect(await scrollTop(page)).toBe(top);
  expect(await page.evaluate(() => [(window as any).blank, (window as any).moved])).toEqual([0, 0]);
  await expect.poll(() => page.evaluate(() => (window as any).__pdfDocuments())).toBe(1);

  // Closing the pane and opening it again shows the same place at once.
  await page.getByTitle('Editor only').click();
  await page.getByTitle('Editor & PDF').click();
  await expect(pageInput(page)).toHaveValue('3');
});

test('compares with the previous compile', async ({ page }) => {
  await openPaper(page, { 'main.tex': PAPER });
  await editLine(page, 'Page three. needle three.', 'Page three has other words now.');
  await recompile(page);
  // Nothing changes in this one, so the comparison looks one compile further back.
  await recompile(page);
  await expect
    .poll(async () => {
      await page.getByRole('button', { name: 'More PDF options' }).click();
      const on = await page.locator('.pdf-menu button', { hasText: 'Compare' }).isEnabled();
      if (!on) await page.locator('.pdf-menu-back').click();
      return on;
    })
    .toBe(true);
  await page.locator('.pdf-menu button', { hasText: 'Compare' }).click();
  const view = page.getByRole('dialog', { name: /Compare/ });
  await expect(view.locator('.pdf-compare-list button.changed', { hasText: 'Page 3' })).toBeVisible();
  await view.locator('.pdf-compare-list button', { hasText: 'Page 3' }).click();
  await expect(view.locator('.pdf-compare-page canvas')).toHaveCount(2);
  expect(await view.locator('.pdf-change.new').count()).toBeGreaterThan(0);
  await view.getByRole('button', { name: 'Overlay' }).click();
  await expect(view.locator('.pdf-compare-page canvas')).toHaveCount(1);
  await view.getByRole('button', { name: 'Show in the PDF' }).click();
  await expect(view).toHaveCount(0);
  await expect(pageInput(page)).toHaveValue('3');
});

test('outline and thumbnails', async ({ page }) => {
  await openPaper(page, { 'main.tex': PAPER });
  await recompile(page);
  await page.getByRole('button', { name: 'Toggle PDF sidebar' }).click();
  const side = page.locator('.pdf-side');
  await side.getByRole('button', { name: 'Omega' }).click();
  await expect(pageInput(page)).toHaveValue('4');
  await expect(side.locator('.pdf-outline-row.active')).toContainText('Omega');
  await side.getByRole('tab', { name: 'Pages' }).click();
  await expect(side.locator('.pdf-thumb canvas').first()).toBeVisible();
  await side.getByRole('button', { name: 'Go to page 2' }).click();
  await expect(pageInput(page)).toHaveValue('2');
});

/** A PNG photo stand-in: a dark red gradient. */
function photo(n = 64): Buffer {
  const raw = Buffer.alloc(n * (1 + n * 3));
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) raw[y * (1 + n * 3) + 1 + x * 3] = 120 + x;
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(n, 0);
  head.writeUInt32BE(n, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('dark and sepia PDF, with photos left as they are', async ({ page }) => {
  await openPaper(page, {
    'photo.png': photo(),
    'main.tex': '\\documentclass{article}\\usepackage{graphicx}\\begin{document}Text\n\n\\includegraphics[width=5cm]{photo.png}\\end{document}\n',
  });
  await page.getByRole('button', { name: 'More PDF options' }).click();
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await page.locator('.pdf-menu-back').click();
  await expect(page.locator('.pdf-viewer')).toHaveClass(/look-dark/);
  await expect(page.locator('.pdf-canvas > canvas').first()).toHaveCSS('filter', /invert/);
  await expect(page.locator('.pdf-photo')).toHaveCount(1);
  await page.reload();
  await expect(page.locator('.pdf-photo')).toHaveCount(1);
  await page.getByRole('button', { name: 'More PDF options' }).click();
  await page.getByRole('button', { name: 'Sepia' }).click();
  await expect(page.locator('.pdf-photo')).toHaveCount(0);
  await expect(page.locator('.pdf-canvas > canvas').first()).toHaveCSS('mix-blend-mode', 'multiply');
});

test('presents beamer slides', async ({ page }) => {
  await openPaper(page, { 'main.tex': BEAMER });
  await page.getByRole('button', { name: 'Present' }).click();
  const show = page.getByRole('dialog', { name: 'Presentation' });
  const stage = show.locator('.pdf-stage');
  await expect(stage.locator('canvas')).toBeVisible();
  await expect(stage).toHaveAttribute('data-page', '1');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Space');
  await expect(stage).toHaveAttribute('data-page', '3');
  await expect(show.locator('.pdf-show-page')).toHaveText('2 / 3 step 2/3');
  // Down skips the remaining overlays of the frame.
  await page.keyboard.press('ArrowDown');
  await expect(stage).toHaveAttribute('data-page', '5');
  const v = page.viewportSize()!;
  await page.mouse.click(v.width * 0.1, v.height / 2);
  await expect(stage).toHaveAttribute('data-page', '4');
  await page.mouse.click(v.width * 0.7, v.height / 3);
  await expect(stage).toHaveAttribute('data-page', '5');
  await page.keyboard.press('2');
  await page.keyboard.press('Enter');
  await expect(stage).toHaveAttribute('data-page', '2');

  await page.keyboard.press('l');
  await page.mouse.move(300, 300);
  await expect(show.locator('.pdf-dot')).toBeVisible();
  await page.keyboard.press('t');
  await expect(show.locator('.pdf-clock b')).toHaveText(/^00:0\d$/);
  await page.keyboard.press('b');
  await expect(show.locator('.pdf-blank.black')).toBeVisible();
  await show.getByRole('button', { name: 'End presentation' }).click();
  await expect(show).toHaveCount(0);
  await expect(pageInput(page)).toHaveValue('2');
});

test('a separate PDF window follows the editor and jumps back to it', async ({ page, context }) => {
  await openPaper(page, { 'main.tex': PAPER });
  const opened = context.waitForEvent('page');
  await menuItem(page, 'Open in a separate window');
  const win = await opened;
  await expect(win.locator('.pdf-page canvas').first()).toBeVisible();
  await expect(win).toHaveTitle(/\(PDF\)$/);
  // The editor takes the room of its own PDF pane.
  await expect(page.locator('.pdf-viewer')).toHaveCount(0);

  await editLine(page, 'Needle one.', 'Needle uno.');
  await win.bringToFront();
  await win.keyboard.press('ControlOrMeta+s');
  await expect(win.locator('.textLayer', { hasText: 'Needle uno.' })).toBeAttached();

  const jump = page.waitForRequest((r) => r.url().includes('/synctex/pdf'));
  await win.locator('.textLayer span', { hasText: 'Needle uno.' }).dblclick();
  expect(new URL((await jump).url()).searchParams.get('page')).toBe('1');

  // A reloaded editor finds its window again.
  await page.reload();
  await expect(page.locator('.cm-content')).toBeVisible();
  await expect(page.locator('.pdf-viewer')).toHaveCount(0);
  await expect(win.locator('.offline')).toHaveCount(0);

  await win.close();
  await expect(page.locator('.pdf-viewer')).toBeVisible();
});

test('follows the cursor after a compile when switched on', async ({ page }) => {
  await openPaper(page, { 'main.tex': PAPER });
  await menuItem(page, 'Follow the cursor');
  await page.locator('.pdf-menu-back').click();
  await editLine(page, 'Unique omega sentence.', 'Changed omega sentence.');
  const r = await recompile(page);
  test.skip(!r.synctex, 'synctex is not installed on this machine');
  await expect(pageInput(page)).toHaveValue('4');
  await expect(page.locator('.synctex-box')).toHaveCount(0);
});

test('prints the PDF', async ({ page }) => {
  await openPaper(page, { 'main.tex': PAPER });
  await menuItem(page, 'Print');
  await expect(page.locator('.pdf-print-frame')).toHaveAttribute('src', /output\.pdf\?t=/);
});

test('a 300-page thesis stays light', async ({ page }) => {
  test.setTimeout(180_000);
  const chapters = String.raw`\documentclass{report}\usepackage{hyperref}\begin{document}
\newcount\n \loop\ifnum\n<300 \advance\n by 1 \section{Section \the\n}
\newcount\k \k=0 {\loop\ifnum\k<30 \advance\k by 1 Some words of a long thesis with $x_{\the\k}^2$ in it, page marker P\the\n. \repeat}
\newpage \repeat
\end{document}`;
  await openPaper(page, { 'main.tex': chapters });
  await expect(page.locator('.pdf-pages')).toContainText('/ 300');
  const pixels = () => page.locator('canvas').evaluateAll((all) => all.reduce((t, c) => t + (c as HTMLCanvasElement).width * (c as HTMLCanvasElement).height, 0));
  const frames = await scroller(page).evaluate(async (el) => {
    const times: number[] = [];
    let last = performance.now();
    for (let i = 0; i <= 240; i++) {
      el.scrollTop = ((el.scrollHeight - el.clientHeight) * i) / 240;
      await new Promise(requestAnimationFrame);
      const now = performance.now();
      times.push(now - last);
      last = now;
    }
    return times.sort((a, b) => a - b);
  });
  await expect(pageInput(page)).toHaveValue('300');
  await expect(page.locator('.pdf-page[data-idx="299"] canvas')).toBeVisible();
  const mounted = await page.locator('.pdf-page').count();
  expect(mounted).toBeLessThan(12);
  const mb = ((await pixels()) * 4) / 1e6;
  expect(mb).toBeLessThan(150);

  await scroller(page).focus();
  await page.keyboard.press('ControlOrMeta+f');
  const began = Date.now();
  await page.getByRole('textbox', { name: 'Find in PDF' }).fill('marker P123.');
  await expect(page.locator('.pdf-find-count')).toHaveText('1 of 30');
  await expect(pageInput(page)).toHaveValue('123');
  console.log(
    `300 pages: ${mounted} mounted, ${mb.toFixed(0)} MB of canvas, frame median ${frames[120]!.toFixed(1)} ms, p95 ${frames[228]!.toFixed(1)} ms, search ${Date.now() - began} ms`,
  );
  const cdp = await page.context().newCDPSession(page);
  const heap = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    return (await cdp.send('Runtime.getHeapUsage')).usedSize / 1e6;
  };
  const start = await heap();
  for (let i = 0; i < 4; i++) await recompile(page);
  await expect.poll(() => page.evaluate(() => (window as any).__pdfDocuments())).toBe(1);
  await page.waitForTimeout(1500);
  const end = await heap();
  console.log(`script heap: ${start.toFixed(0)} MB, after 4 more compiles ${end.toFixed(0)} MB`);
  expect(end - start).toBeLessThan(40);
});

test('a read-only member can use the whole viewer', async ({ page }) => {
  const id = await openPaper(page, { 'main.tex': PAPER });
  const added = await page.request.post(`/api/projects/${id}/members`, { data: { email: ADMIN.email, role: 'viewer' } });
  expect(added.ok()).toBeTruthy();
  await login(page, ADMIN);
  const compiled = page.waitForResponse((r) => r.url().endsWith('/compile'));
  await page.reload();
  await expect(page.locator('.badge', { hasText: 'read only' })).toBeVisible();
  expect((await (await compiled).json()).pdf).toBeTruthy();
  await expect(page.locator('.pdf-page canvas').first()).toBeVisible();
  await page.getByRole('button', { name: 'Find in the PDF' }).click();
  await page.getByRole('textbox', { name: 'Find in PDF' }).fill('omega sentence');
  await expect(page.locator('.pdf-find-count')).toHaveText('1 of 1');
  const jump = page.waitForResponse((r) => r.url().includes('/synctex/pdf'));
  await page.locator('.textLayer span', { hasText: 'Unique omega sentence' }).dblclick();
  expect((await jump).status()).not.toBe(403);
});

test('Typst jumps, which match text, work both ways', async ({ page }) => {
  // The PDF comes from pdflatex, so the matching is tested on machines without Typst too.
  const words = 'Seventeen purple elephants quietly crossed the frozen river.';
  const id = await openPaper(page, { 'main.tex': `\\documentclass{article}\\begin{document}Intro text here.\\newpage ${words}\\end{document}` });
  const pdf = await (await page.request.get(`/api/projects/${id}/output/output.pdf`)).body();
  const made = await page.request.post('/api/projects', { data: { name: 'typst', template: 'typst' } });
  const typst = (await made.json()).id as string;
  const file = { name: 'main.typ', mimeType: 'text/plain', buffer: Buffer.from(`Intro text here.\n#pagebreak()\n\n${words}\n`) };
  await page.request.post(`/api/projects/${typst}/upload`, { multipart: { folder: '', file } });
  await page.route(`**/projects/${typst}/compile`, (r) =>
    r.fulfill({ json: { status: 'success', durationMs: 1, pdf: `/api/projects/${typst}/output/output.pdf?t=1`, issues: [], log: '', synctex: false, mainFile: 'main.typ' } }),
  );
  await page.route(`**/projects/${typst}/output/output.pdf**`, (r) => r.fulfill({ body: pdf, contentType: 'application/pdf' }));
  await page.goto(`/#/project/${typst}`);
  await pageInput(page).fill('2');
  await pageInput(page).press('Enter');
  await page.locator('.textLayer span', { hasText: 'elephants' }).dblclick();
  await expect.poll(() => cursorLine(page)).toBe(4);
  await pageInput(page).fill('1');
  await pageInput(page).press('Enter');
  await page.getByRole('button', { name: "Show the cursor's position in the PDF" }).click();
  await expect(page.locator('.synctex-box')).toBeVisible();
  await expect(pageInput(page)).toHaveValue('2');
});
