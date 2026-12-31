import { expect, Page, test } from '@playwright/test';
import { editScript, sharedText } from './historyHelpers';
import { alignLines, toBlocks, toLines, wordDiff } from '../../frontend/src/editor/history/wordDiff';
import { ADMIN, ALICE, login, openNewProject, setEditorText } from './helpers';

const PROSE = 'The quick brown fox jumps over the lazy dog, and the dog does not mind it at all.';

/** Creates a project and saves versions of main.tex through the API; returns the commit hashes, oldest first. */
async function projectWith(page: Page, texts: string[], path = 'main.tex') {
  const r = await page.request.post('/api/projects', { data: { name: `history ${Date.now()}`, template: 'latex' } });
  const { id } = (await r.json()) as { id: string };
  const shas: string[] = [];
  for (const [i, text] of texts.entries()) {
    await putFile(page, id, path, text);
    const s = await page.request.post(`/api/projects/${id}/history`, { data: { message: `version ${i + 1}` } });
    expect(s.ok()).toBeTruthy();
    const list = await (await page.request.get(`/api/projects/${id}/versions`)).json();
    shas.push(list.versions[0].sha);
  }
  return { id, shas };
}

async function putFile(page: Page, id: string, path: string, content: string | Buffer) {
  const i = path.lastIndexOf('/');
  const r = await page.request.post(`/api/projects/${id}/upload`, {
    multipart: {
      folder: i < 0 ? '' : path.slice(0, i),
      file: { name: path.slice(i + 1), mimeType: 'application/octet-stream', buffer: Buffer.from(content) },
    },
  });
  expect(r.ok()).toBeTruthy();
}

const readFile = async (page: Page, id: string, path = 'main.tex') =>
  (await page.request.get(`/api/projects/${id}/file?path=${encodeURIComponent(path)}`)).text();

const doc = (body: string) => `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;

async function openHistory(page: Page, id: string) {
  await page.goto(`/#/project/${id}`);
  await expect(page.locator('.cm-content')).toBeVisible();
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.locator('.hp-version').first()).toBeVisible();
}

test.describe('diff logic', () => {
  test('word diff keeps both texts and marks only what changed', () => {
    const cases: [string, string][] = [
      ['', 'new'],
      ['same', 'same'],
      [PROSE, PROSE.replace('brown fox', 'red panda')],
      ['one two\nthree four', 'one\ntwo three five'],
      ['naïve café — “x”', 'naive café – “y”'],
      ['a b c', 'x y z'],
    ];
    for (const [a, b] of cases) {
      const d = wordDiff(a, b);
      expect(sharedText(d, '-')).toBe(a);
      expect(sharedText(d, '+')).toBe(b);
    }
    expect(wordDiff(PROSE, PROSE.replace('brown fox', 'red panda')).filter((s) => s.op !== '=')).toEqual([
      { op: '-', text: 'brown fox' },
      { op: '+', text: 'red panda' },
    ]);
  });

  test('edit scripts are shortest', () => {
    expect(editScript('abcabba', 'cbabac')).toBe(5);
    expect(editScript('', 'abc')).toBe(3);
    expect(editScript('abc', 'abc')).toBe(0);
  });

  test('lines are paired by their words, and unchanged stretches are kept', () => {
    const a = 'first line here\nsecond line stays mostly\n';
    const b = 'inserted\nfirst line there\nsecond line stays totally\n';
    const d = wordDiff(a.trimEnd(), b.trimEnd());
    expect(toLines(d, '+')).toHaveLength(3);
    expect(alignLines(d, 2, 3)).toEqual([[-1, 0], [0, 1], [1, 2]]);
    const blocks = toBlocks('a\nb\nc\nd\n', 'a\nB\nc\nd\n', [{ old: [1, 1], new: [1, 1] }]);
    expect(blocks.map((x) => x.kind)).toEqual(['same', 'change', 'same']);
  });
});

test.describe('history panel', () => {
  test.beforeEach(async ({ page }) => {
    await login(page);
  });

  test('shows word-level changes in every layout and includes unsaved edits', async ({ page }) => {
    const { id } = await projectWith(page, [doc(PROSE), doc(PROSE.replace('brown', 'red'))]);
    await openHistory(page, id);
    await page.locator('.hp-version', { hasText: 'version 2' }).click();
    const file = page.locator('.hd-file[data-file="main.tex"]');
    await expect(file.locator('del')).toHaveText('brown');
    await expect(file.locator('ins')).toHaveText('red');
    await page.getByRole('button', { name: 'Unified' }).click();
    await expect(file.locator('.hd-row.del del')).toHaveText('brown');
    await expect(file.locator('.hd-row.add ins')).toHaveText('red');
    await page.getByRole('button', { name: 'Side by side' }).click();
    await expect(file.locator('.hd-row.split:has(del) ins')).toHaveText('red');
    await page.getByRole('button', { name: 'Inline' }).click();

    await page.getByRole('button', { name: 'Back to editor' }).click();
    await setEditorText(page, doc(PROSE.replace('brown', 'purple')));
    await page.getByRole('button', { name: 'History', exact: true }).click();
    await expect(page.locator('.hp-version').first()).toContainText('Current state');
    await expect(file.locator('ins')).toHaveText('purple');
  });

  test('compares any two versions, folds unchanged text and steps through changes', async ({ page }) => {
    const lines = Array.from({ length: 60 }, (_, i) => `Line number ${i} of the text.`);
    const v2 = lines.map((l, i) => (i === 5 ? 'Line number five of the text.' : l));
    const v3 = v2.map((l, i) => (i === 50 ? 'Line number fifty of the text.' : l));
    const { id } = await projectWith(page, [lines, v2, v3].map((l) => l.join('\n') + '\n'), 'notes.tex');
    await openHistory(page, id);
    await page.locator('.hp-version', { hasText: 'version 3' }).click();
    await expect(page.locator('.hd-change')).toHaveCount(1);
    const first = page.locator('.hp-version', { hasText: 'version 1' });
    await first.hover();
    await first.getByRole('button', { name: 'Compare with the selected version' }).click();
    await expect(page.locator('.hd-change')).toHaveCount(2);
    await expect(page.locator('.hp-version.base')).toContainText('version 1');
    await expect(page.locator('.hd-body')).not.toContainText('Line number 20 of');
    await page.locator('.hd-fold button').nth(1).click();
    await expect(page.locator('.hd-body')).toContainText('Line number 20 of');
    await page.getByRole('button', { name: 'Next change' }).click();
    await expect(page.locator('.hd-current')).toContainText('five');
    await page.keyboard.press('n');
    await expect(page.locator('.hd-current')).toContainText('fifty');
    await page.keyboard.press('p');
    await expect(page.locator('.hd-current')).toContainText('five');
  });

  test('reverts one change, keeps later edits, and says when it no longer applies', async ({ page }) => {
    const body = (a: string, b: string) => doc(`First ${a} paragraph.\n\nMiddle.\n\nLast ${b} paragraph.`);
    const { id, shas } = await projectWith(page, [body('old', 'old'), body('new', 'new')]);
    await page.goto(`/#/project/${id}`);
    await setEditorText(page, body('new', 'new').replace('Middle.', 'Middle, edited live.'));
    await page.getByRole('button', { name: 'History', exact: true }).click();
    await page.locator('.hp-version', { hasText: 'version 2' }).click();
    const change = page.locator('.hd-change', { hasText: 'First' });
    await change.hover();
    await change.getByRole('button', { name: 'Revert this change' }).click();
    await expect(page.locator('.toast', { hasText: 'Change reverted' })).toBeVisible();
    expect(await readFile(page, id)).toBe(body('old', 'new').replace('Middle.', 'Middle, edited live.'));

    await change.hover();
    await change.getByRole('button', { name: 'Revert this change' }).click();
    await expect(page.locator('.toast', { hasText: 'edited since' })).toBeVisible();
    await page.getByRole('button', { name: 'Back to editor' }).click();
    await expect(page.locator('.cm-content')).toContainText('First old paragraph.');
    await expect(page.locator('.cm-content')).toContainText('Middle, edited live.');

    const bad = await page.request.post(`/api/projects/${id}/versions/revert`, {
      data: { from: shas[0], to: shas[1], path: 'main.tex', hunk: { old: [0, 1], new: [0, 1] } },
    });
    expect(bad.status()).toBe(400);
  });

  test('labels past versions, filters the timeline and pages through it', async ({ page }) => {
    const { id } = await projectWith(page, Array.from({ length: 4 }, (_, i) => doc(`text ${i}`)));
    await openHistory(page, id);
    await page.locator('.hp-version', { hasText: 'version 2' }).click();
    page.once('dialog', (d) => d.accept('submitted to  NeurIPS'));
    await page.getByRole('button', { name: 'Add label' }).click();
    await expect(page.locator('.hp-label')).toHaveText(/submitted to NeurIPS/);
    await page.getByRole('button', { name: 'Labels', exact: true }).click();
    await expect(page.locator('.hp-version')).toHaveCount(1);
    page.once('dialog', (d) => d.accept());
    await page.getByRole('button', { name: /^Remove label/ }).click();
    await expect(page.locator('.hp-list')).toContainText('No version matches');
    await page.getByRole('button', { name: 'Labels', exact: true }).click();
    await page.getByLabel('Search versions').fill('version 3');
    await expect(page.locator('.hp-version')).toHaveCount(1);

    // Saving with a label and without changes labels the newest version instead of dropping the label.
    await page.getByLabel('Search versions').fill('');
    await page.getByLabel('Label for the current state').fill('camera ready');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('.hp-version', { hasText: 'camera ready' })).toContainText('version 4');

    const url = `/api/projects/${id}/versions`;
    const p1 = await (await page.request.get(`${url}?limit=2`)).json();
    const p2 = await (await page.request.get(`${url}?limit=2&skip=2&head=${p1.head}`)).json();
    expect(p1.versions.map((v: any) => v.message)).toEqual(['version 4', 'version 3']);
    expect(p2.versions.map((v: any) => v.message)).toEqual(['version 2', 'version 1']);
    const none = await (await page.request.get(`${url}?author=nobody@x.test`)).json();
    expect(none.total).toBe(0);
  });

  test('file history follows a rename, and old files can be viewed and restored', async ({ page }) => {
    const { id } = await projectWith(page, ['one\ntwo\nthree\nfour\n', 'one\ntwo\nthree\nfive\n'], 'old.tex');
    await page.request.post(`/api/projects/${id}/rename`, { data: { from: 'old.tex', to: 'new.tex' } });
    await page.request.post(`/api/projects/${id}/history`, { data: { message: 'renamed' } });
    await page.goto(`/#/project/${id}`);
    await page.locator('.tree-row', { hasText: 'new.tex' }).click({ button: 'right' });
    await page.getByRole('button', { name: 'File history' }).click();
    await expect(page.locator('.hp-chip')).toContainText('new.tex');
    await expect(page.locator('.hp-version')).toHaveCount(3);
    await expect(page.locator('.hd-body, .hd-file')).toContainText(['Renamed without changes.']);
    await page.locator('.hp-version', { hasText: 'version 2' }).click();
    await expect(page.locator('.hd-file')).toHaveCount(1);
    await expect(page.locator('.hd-file ins')).toHaveText('five');

    await page.locator('.hp-version', { hasText: 'version 1' }).click();
    await page.getByRole('button', { name: 'Browse files' }).click();
    await page.locator('.hp-browse-list button', { hasText: 'old.tex' }).click();
    await expect(page.locator('.hp-browse-view pre')).toContainText('four');
    page.once('dialog', (d) => d.accept());
    await page.getByRole('button', { name: 'Restore this file' }).click();
    await expect(page.locator('.toast', { hasText: 'Restored old.tex' })).toBeVisible();
    expect(await readFile(page, id, 'old.tex')).toBe('one\ntwo\nthree\nfour\n');
  });

  test('images are shown before and after; a version downloads as a zip', async ({ page }) => {
    const svg = (c: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="${c}"/></svg>`;
    const { id, shas } = await projectWith(page, [svg('red'), svg('blue')], 'fig.svg');
    await openHistory(page, id);
    await page.locator('.hp-version', { hasText: 'version 2' }).click();
    await expect(page.locator('.hd-visual img')).toHaveCount(2);
    for (const img of await page.locator('.hd-visual img').all())
      await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(40);
    const zip = await page.request.get(`/api/projects/${id}/versions/zip?rev=${shas[0]}`);
    expect(zip.headers()['content-type']).toBe('application/zip');
    expect((await zip.body()).subarray(0, 2).toString()).toBe('PK');
  });

  test('blame shows who wrote each line and opens the version', async ({ page }) => {
    const { id } = await projectWith(page, ['alpha\nbeta\n', 'alpha\nBETA\n']);
    await page.goto(`/#/project/${id}`);
    await expect(page.locator('.cm-content')).toContainText('BETA');
    await page.getByRole('button', { name: 'Authors' }).click();
    const marks = page.locator('.cm-blame .cm-blame-mark:visible');
    await expect(marks.nth(1)).toHaveAttribute('title', /version 2/);
    await expect(marks.first()).toHaveAttribute('title', /Alice.*\n?version 1/s);
    await page.locator('.cm-line').first().click();
    await page.keyboard.press('Home');
    await page.keyboard.type('new line\n');
    await expect(page.locator('.cm-blame-mark:visible', { hasText: 'unsaved' })).toHaveCount(1, { timeout: 20_000 });
    await marks.nth(2).click();
    await expect(page.locator('.hp-chip')).toContainText('main.tex');
    await expect(page.locator('.hp-version.selected')).toContainText('version 2');
  });

  test('a marked-up PDF compiles and leaves the project alone', async ({ page }) => {
    const { id } = await projectWith(page, [doc(PROSE), doc(PROSE.replace('brown', 'red') + '\n\nA new paragraph with $x^2$.')]);
    const config = await (await page.request.get('/api/config')).json();
    test.skip(!config.compilers.includes('pdflatex'), 'pdflatex is not installed');
    const before = await readFile(page, id);
    await openHistory(page, id);
    await page.locator('.hp-version', { hasText: 'version 2' }).click();
    const done = page.waitForResponse((r) => r.url().endsWith('/versions/pdf'));
    await page.getByRole('button', { name: 'Marked-up PDF' }).click();
    const res = await (await done).json();
    expect(res).toMatchObject({ status: 'success', errors: 0, skipped: 0 });
    await expect(page.locator('.hp-pdf canvas').first()).toBeVisible();
    expect(await readFile(page, id)).toBe(before);
    const now = await (await page.request.get(`/api/projects/${id}/versions`)).json();
    expect(now.pending).toBe(false);
  });
});

test('viewers can read the history but not change anything', async ({ page }) => {
  await login(page, ADMIN);
  const { id, shas } = await projectWith(page, [doc('one'), doc('two')]);
  const add = await page.request.post(`/api/projects/${id}/members`, { data: { email: ALICE.email, role: 'viewer' } });
  expect(add.ok()).toBeTruthy();
  await login(page, ALICE);
  await openHistory(page, id);
  await page.locator('.hp-version', { hasText: 'version 2' }).click();
  await expect(page.locator('.hd-file ins')).toHaveText('two');
  for (const name of ['Revert this change', 'Add label', 'Restore project', 'Restore older', 'Save'])
    await expect(page.getByRole('button', { name })).toHaveCount(0);
  const url = `/api/projects/${id}/versions`;
  const hunk = { old: [2, 1], new: [2, 1] };
  const writes: [string, object][] = [
    ['restore', { rev: shas[0], path: 'main.tex' }],
    ['revert', { from: shas[0], to: shas[1], path: 'main.tex', hunk }],
    ['labels', { rev: shas[0], name: 'x' }],
  ];
  for (const [what, data] of writes) expect((await page.request.post(`${url}/${what}`, { data })).status(), what).toBe(403);
  for (const rev of ['--help', 'HEAD', 'main', '../x'])
    expect((await page.request.get(`${url}/compare?from=${encodeURIComponent(rev)}&to=current`)).status(), rev).toBe(400);
  for (const path of ['../../lightleaf.db', '.git/config'])
    expect((await page.request.get(`${url}/file?rev=${shas[0]}&path=${encodeURIComponent(path)}`)).status(), path).toBe(400);
});

test('tells what others changed since the last visit', async ({ page, browser }) => {
  await login(page, ALICE);
  const id = await openNewProject(page, 'latex');
  await page.request.post(`/api/projects/${id}/members`, { data: { email: ADMIN.email, role: 'editor' } });
  await setEditorText(page, doc('Written by Alice.'));
  await expect.poll(() => readFile(page, id)).toContain('Written by Alice');
  const seen = page.waitForResponse((r) => r.url().endsWith('/versions/seen'));
  await page.goto('/#/');
  await seen;

  await page.goto(`/#/project/${id}`);
  await expect(page.locator('.cm-content')).toContainText('Written by Alice');
  await expect(page.locator('.since-banner')).toHaveCount(0);
  const left = page.waitForResponse((r) => r.url().endsWith('/versions/seen'));
  await page.goto('/#/');
  await left;
  await page.waitForLoadState('networkidle');

  // The ref that keeps the seen state alive must not reach git clients.
  const { token } = await (await page.request.post('/api/me/tokens', { data: { name: 'e2e' } })).json();
  const refs = await page.request.get(`/git/${id}/info/refs?service=git-upload-pack`, {
    headers: { Authorization: `Basic ${Buffer.from(`${ALICE.email}:${token}`).toString('base64')}` },
  });
  const advertised = await refs.text();
  expect(advertised).toContain('refs/heads/main');
  expect(advertised).not.toContain('lightleaf/seen');

  const other = await browser.newContext();
  const theirs = await other.newPage();
  await login(theirs, ADMIN);
  await theirs.goto(`/#/project/${id}`);
  await setEditorText(theirs, doc('Written by Admin.'));
  await expect.poll(() => readFile(theirs, id)).toContain('Written by Admin');
  await other.close();

  await page.goto(`/#/project/${id}`);
  const banner = page.locator('.since-banner');
  await expect(banner).toContainText('Admin changed 1 file');
  await banner.getByRole('button', { name: 'See what changed' }).click();
  await expect(page.locator('.hd-file del')).toHaveText('Alice');
  await expect(page.locator('.hd-file ins')).toHaveText('Admin');
  await expect(banner).toHaveCount(0);
});
