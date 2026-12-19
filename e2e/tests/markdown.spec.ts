import { expect, test } from '@playwright/test';
import { ADMIN, cursorLine, gotoLine, login, openNewProject, recompile, setEditorText } from './helpers';

test.beforeEach(async ({ page }) => {
  page.on('dialog', (d) => {
    throw new Error(`unexpected dialog: ${d.message()}`);
  });
  await login(page);
});

test('creates a Markdown project from the projects page', async ({ page }) => {
  await page.goto('/#/');
  await page.getByRole('button', { name: 'New Project' }).click();
  await page.getByRole('button', { name: 'Markdown project' }).click();
  await expect(page.getByText('New Markdown project')).toBeVisible();
  await page.getByPlaceholder('Project name').fill('My blog');
  await page.getByRole('button', { name: 'Create', exact: true }).click();

  await expect(page.locator('.crumb')).toHaveText('index.md');
  const body = page.locator('.md-body');
  await expect(body.locator('h1')).toHaveText('My notes');
  await expect(page.locator('.md-links')).toContainText('Hello, world');
  await expect(page.locator('.md-backlinks')).toContainText('Hello, world');
  await expect(page.locator('.pdf-viewer')).toHaveCount(0);

  await page.goto('/#/');
  const row = page.locator('tr', { hasText: 'My blog' });
  await expect(row.locator('.badge')).toHaveText('Markdown');
});

test('follows wiki links and lists backlinks', async ({ page }) => {
  await openNewProject(page, 'markdown');
  const body = page.locator('.md-body');
  await body.getByRole('link', { name: 'hello-world' }).click();

  await expect(page.locator('.crumb')).toHaveText('posts/hello-world.md');
  await expect(body.locator('h1')).toHaveText('Hello, world');
  await expect(page.locator('.md-backlinks')).toContainText('My notes');
  await expect(page.locator('.md-pagebar select')).toHaveValue('posts/hello-world.md');

  await page.locator('.md-backlinks').getByRole('link', { name: 'My notes' }).click();
  await expect(page.locator('.crumb')).toHaveText('index.md');
  await expect(body.locator('h1')).toHaveText('My notes');

  await page.locator('.md-pagebar select').selectOption('posts/hello-world.md');
  await expect(body.locator('h1')).toHaveText('Hello, world');
});

test('renders edits, headings anchors, broken links and inert HTML', async ({ page }) => {
  await openNewProject(page, 'markdown');
  await setEditorText(
    page,
    [
      '# Changed title',
      '',
      'Jump to [the end](#the-end) or [[missing page]].',
      '',
      '<script>window.pwned = 1</script>',
      '',
      '<img src=x onerror="window.pwned = 2">',
      '',
      '[bad](javascript:window.pwned=3) and [site](https://example.org)',
      '',
      '| a | b |',
      '|---|---|',
      '| 1 | 2 |',
      '',
      '## The end',
    ].join('\n'),
  );
  const r = await recompile(page);
  expect(r.status).toBe('success');

  const body = page.locator('.md-body');
  await expect(body.locator('h1')).toHaveText('Changed title');
  await expect(body.locator('table td')).toHaveText(['1', '2']);
  await expect(body.locator('a.md-broken')).toHaveText('missing page');
  await expect(body.locator('script')).toHaveCount(0);
  await expect(body.locator('img')).toHaveCount(0);
  await expect(body).toContainText('<script>window.pwned = 1</script>');
  await expect(body.locator('a', { hasText: 'bad' })).toHaveCount(0);
  await expect(body.getByRole('link', { name: 'site' })).toHaveAttribute('target', '_blank');
  expect(await page.evaluate(() => (window as any).pwned)).toBeUndefined();

  await expect(page.locator('.logs-btn .count.warn')).toHaveText('2');
  await page.locator('.logs-btn').click();
  await expect(page.locator('.issue')).toHaveCount(2);
  await expect(page.locator('.issues')).toContainText("no page or file named 'missing page'");
  await page.locator('.logs-btn').click();

  await body.getByRole('link', { name: 'the end' }).click();
  await expect(body.locator('#md-the-end')).toBeInViewport();
  await expect(page).toHaveURL(/#\/project\//);
});

test('jumps between source and preview both ways', async ({ page }) => {
  await openNewProject(page, 'markdown');
  const lines = ['# Sync test', ''];
  for (let i = 1; i <= 120; i++) lines.push(`Paragraph number ${i}.`, '');
  await setEditorText(page, lines.join('\n'));
  await recompile(page);
  const body = page.locator('.md-body');
  await expect(body.locator('p')).toHaveCount(120);

  // Forward: line 63 is "Paragraph number 31.".
  await gotoLine(page, 63);
  await page.getByRole('button', { name: /cursor's position in the preview/ }).click();
  const p31 = body.locator('p', { hasText: 'Paragraph number 31.' });
  await expect(p31).toHaveClass(/md-flash/);
  await expect(p31).toBeInViewport();

  // The keyboard shortcut does the same.
  await gotoLine(page, 11);
  await page.keyboard.press('ControlOrMeta+Alt+j');
  await expect(body.locator('p', { hasText: 'Paragraph number 5.' })).toHaveClass(/md-flash/);

  // Backward: double-clicking a paragraph puts the cursor on its line.
  await gotoLine(page, 1);
  await body.locator('p', { hasText: 'Paragraph number 20.' }).dblclick();
  await expect.poll(() => cursorLine(page)).toBe(41);

  // ← finds the code for the part of the preview in view.
  await body.locator('p', { hasText: 'Paragraph number 31.' }).scrollIntoViewIfNeeded();
  await page.locator('.md-preview').evaluate((el) => {
    const p = [...el.querySelectorAll('p')].find((p) => p.textContent === 'Paragraph number 31.')!;
    el.scrollTop += p.getBoundingClientRect().top - el.getBoundingClientRect().top - 40;
  });
  await page.getByRole('button', { name: /code for the part of the preview/ }).click();
  await expect.poll(() => cursorLine(page)).toBeGreaterThanOrEqual(59);
  expect(await cursorLine(page)).toBeLessThanOrEqual(63);
});

test('a jump to the preview is not replayed by later rebuilds', async ({ page }) => {
  await openNewProject(page, 'markdown');
  const lines = ['# Replay test', ''];
  for (let i = 1; i <= 120; i++) lines.push(`Paragraph number ${i}.`, '');
  await setEditorText(page, lines.join('\n'));
  await recompile(page);
  const body = page.locator('.md-body');
  await gotoLine(page, 63);
  await page.getByRole('button', { name: /cursor's position in the preview/ }).click();
  await expect(body.locator('p', { hasText: 'Paragraph number 31.' })).toHaveClass(/md-flash/);
  await expect(body.locator('.md-flash')).toHaveCount(0, { timeout: 5000 });

  const preview = page.locator('.md-preview');
  await gotoLine(page, 63);
  await preview.evaluate((el) => (el.scrollTop = 0));
  await page.keyboard.press('End');
  await page.keyboard.insertText(' Edited.');
  await recompile(page);
  await expect(body).toContainText('Paragraph number 31. Edited.');
  await page.waitForTimeout(300);
  expect(await preview.evaluate((el) => el.scrollTop)).toBe(0);
  await expect(body.locator('.md-flash')).toHaveCount(0);
});

test('shows AI edit markup and accepts it from the editor', async ({ page }) => {
  await openNewProject(page, 'markdown');
  await setEditorText(
    page,
    'Intro \\AIadd[bot]{**fresh** words} and \\AIdel[bot]{stale words} plus \\AInote{check 100% of this}.\n\n\\AIdelmoved[bot]{the end}{Moved paragraph.}\n',
  );
  await recompile(page);
  const body = page.locator('.md-body');
  await expect(body.locator('ins.ai-add')).toHaveText('fresh words');
  await expect(body.locator('ins.ai-add strong')).toHaveText('fresh');
  await expect(body.locator('del.ai-del')).toHaveText('stale words');
  await expect(body.locator('.ai-note')).toHaveText('check 100% of this');
  await expect(body.locator('del.ai-delmoved')).toHaveAttribute('title', 'AI: moved to the end · bot');
  await expect(body).not.toContainText('AIadd');

  // keep: `%` is not a comment in Markdown, so the note is a complete mark in the editor too.
  await expect(page.locator('.cm-ai-panel')).toContainText('4 AI edits (1 add, 2 delete, 1 note)');
  await page.locator('.cm-ai-panel').getByRole('button', { name: 'Accept all' }).click();
  await expect(page.locator('.cm-content')).toHaveText('Intro **fresh** words and plus.');
  await expect(page.locator('.cm-ai-panel')).toHaveCount(0);

  await recompile(page);
  await expect(body.locator('.ai')).toHaveCount(0);
  await expect(body).toContainText('Intro fresh words and plus.');
});

test('highlights \\ANG comments and resolves them from the editor', async ({ page }) => {
  await openNewProject(page, 'markdown');
  await setEditorText(page, 'Keep this \\ANG{reword?} and \\ANG[me]{cite} \\AIadd{new}.\n');
  await expect(page.locator('.cm-ai-comment.cm-ai-body')).toHaveText(['reword?', 'cite']);
  await expect(page.locator('.cm-ai-panel')).toContainText('1 AI edit (1 add, 0 delete, 0 note) · 2 comments');
  await page.locator('.cm-ai-btns-comment').first().getByRole('button', { name: '✓' }).click();
  await expect(page.locator('.cm-content')).toHaveText('Keep this and Comment · me✓\\ANG[me]{cite} AI add✓✗\\AIadd{new}.');
  await page.locator('.cm-ai-panel').getByRole('button', { name: 'Reject all' }).click();
  await expect(page.locator('.cm-content')).toHaveText('Keep this and.');
});

test('review markup macros are configured per account in settings', async ({ page }) => {
  // keep: another account than the other tests, and reset at the end, because prefs persist in the reused data dir.
  await login(page, ADMIN);
  const reset = async () => expect((await page.request.put('/api/me/review-markup', { data: { settings: null } })).ok()).toBeTruthy();
  await reset();
  try {
    await page.goto('/#/settings');
    const rules = page.locator('#rm-rules');
    await expect(rules).toHaveValue(/"macro":"ANG"/);
    await rules.fill('[{"macro": "TODO", "action": "comment", "label": "Todo", "color": "#123456"}, {"macro": "bad name", "action": "add"}]');
    await expect(page.locator('.review-markup .alert')).toContainText('1 rules loaded');
    await expect(page.locator('.review-markup .alert')).toContainText('Rule 2: "macro" must be letters only');
    await page.locator('.review-markup').getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('.review-markup').getByRole('button', { name: 'Save' })).toBeDisabled();

    await openNewProject(page, 'markdown');
    await setEditorText(page, 'Fix \\TODO{this} and \\AIadd{that}.\n');
    await expect(page.locator('.cm-ai-comment.cm-ai-body')).toHaveText('this');
    await expect(page.locator('.cm-ai-comment.cm-ai-body')).toHaveCSS('color', 'rgb(18, 52, 86)');
    await expect(page.locator('.cm-ai-btns-comment')).toContainText('Todo');
    await expect(page.locator('.cm-ai-add')).toHaveCount(0);
    await expect(page.locator('.cm-ai-panel')).toContainText('1 comment');

    // Rules that arrive after the text is shown restyle the existing marks.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    await page.route('**/api/me/review-markup', async (route) => {
      await held;
      await route.continue();
    });
    await page.reload();
    await expect(page.locator('.cm-ai-add.cm-ai-body')).toHaveText('that');
    release();
    await expect(page.locator('.cm-ai-comment.cm-ai-body')).toHaveText('this');
    await expect(page.locator('.cm-ai-add')).toHaveCount(0);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await reset();
  }
});

test('renders HTML lists with links, such as a TL;DR box', async ({ page }) => {
  await openNewProject(page, 'markdown');
  await setEditorText(
    page,
    [
      '<div class="tldr">',
      '<div class="tldr-title">TL;DR</div>',
      '<ul class="tldr-list">',
      '<li><a class="tldr-tag t1" href="#the-end">1. Self-enforcing</a><strong>Bold claim.</strong> Detail.</li>',
      '</ul>',
      '</div>',
      '',
      '## The end',
      '',
      'Last words.',
      '',
    ].join('\n'),
  );
  await recompile(page);
  const body = page.locator('.md-body');
  await expect(body.locator('.md-tldr .md-tldr-title')).toHaveText('TL;DR');
  await expect(body.locator('ul.md-tldr-list > li strong')).toHaveText('Bold claim.');
  await expect(body).not.toContainText('<li>');
  const tag = body.locator('a.md-tldr-tag');
  await expect(tag).toHaveText('1. Self-enforcing');
  await expect(tag).toHaveAttribute('href', '#md-the-end');
});

test('resolves Distill citations against the front matter bibliography', async ({ page }) => {
  const id = await openNewProject(page, 'markdown');
  const bib = '@article{smith2020, author = {Smith, John and Doe, Jane}, title = {{Deep} Things}, year = 2020, url = {https://example.org/deep}}\n';
  expect((await page.request.post(`/api/projects/${id}/files`, { data: { path: 'refs.bib', content: bib } })).ok()).toBeTruthy();
  await setEditorText(
    page,
    ['---', 'bibliography: refs.bib', '---', '', 'As shown <d-cite key="smith2020"></d-cite>, and <d-cite key="nope"></d-cite>.', '', ...Array(40).fill('Filler.\n'), 'End.', ''].join('\n'),
  );
  await recompile(page);
  const body = page.locator('.md-body');
  const cite = body.locator('.md-cite a').first();
  await expect(cite).toHaveText('1');
  await expect(cite).toHaveAttribute('title', 'Smith and Doe, 2020. Deep Things');
  await expect(body.locator('.md-cite a.md-broken')).toHaveText('?');
  const ref = body.locator('.md-references li#md-cite-1');
  await expect(ref).toContainText('John Smith and Jane Doe (2020).');
  await expect(ref.locator('a')).toHaveAttribute('href', 'https://example.org/deep');
  await cite.click();
  await expect(ref).toBeInViewport();
  await expect(page).toHaveURL(new RegExp(`#/project/${id}`));
});

test('formats with Markdown shortcuts and outlines headings', async ({ page }) => {
  await openNewProject(page, 'markdown');
  await setEditorText(page, '# Top\n\nword\n\n## Section two\n\n```\n# not a heading\n```\n');
  await gotoLine(page, 3);
  await page.keyboard.press('Shift+End');
  await page.keyboard.press('ControlOrMeta+b');
  await expect(page.locator('.cm-line').nth(2)).toHaveText('**word**');
  await expect(page.locator('.outline li')).toHaveText(['Top', 'Section two']);
});

test('shows project images and links to attachments', async ({ page }) => {
  const id = await openNewProject(page, 'markdown');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  const up = await page.request.post(`/api/projects/${id}/upload`, {
    multipart: {
      folder: 'img',
      file: { name: 'dot.png', mimeType: 'image/png', buffer: png },
    },
  });
  expect(up.ok()).toBeTruthy();
  await setEditorText(page, '![a dot](img/dot.png)\n\n![[dot.png]]\n\n[download](img/dot.png)\n');
  await recompile(page);
  const imgs = page.locator('.md-body img');
  await expect(imgs).toHaveCount(2);
  for (const img of await imgs.all()) {
    await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(1);
  }
  await expect(page.locator('.md-body').getByRole('link', { name: 'download' })).toHaveAttribute(
    'href',
    `/api/projects/${id}/file?path=img/dot.png`,
  );
});

test('a zip of Markdown files is imported as a Markdown project', async ({ page }) => {
  const zip = await buildZip({ 'README.md': '# Readme\n\nSee [[notes]].\n', 'notes.md': '# Notes\n' });
  const r = await page.request.post('/api/projects/import', {
    multipart: { name: 'Imported notes', file: { name: 'notes.zip', mimeType: 'application/zip', buffer: zip } },
  });
  expect(r.ok()).toBeTruthy();
  const { id, compiler } = (await r.json()) as { id: string; compiler: string };
  expect(compiler).toBe('markdown');
  await page.goto(`/#/project/${id}`);
  await expect(page.locator('.md-body h1')).toHaveText('Readme');
  await expect(page.locator('.md-links')).toContainText('Notes');
});

/** A stored (uncompressed) zip, enough for the importer. */
async function buildZip(files: Record<string, string>): Promise<Buffer> {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const n = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

test('embeds project HTML figures in a sandbox', async ({ page }) => {
  const id = await openNewProject(page, 'markdown');
  const files = {
    'assets/lib/mod.js': 'export const word = "ran";',
    'assets/html/fig/anim.html': [
      '<!DOCTYPE html><html><body><p id="out">waiting</p>',
      '<script type="module">',
      "import { word } from '../../lib/mod.js';",
      "const me = await fetch('/api/me', { credentials: 'include' }).then((r) => r.status, () => 'blocked');",
      "let cookie; try { cookie = document.cookie; } catch { cookie = 'denied'; }",
      "document.getElementById('out').textContent = `${word} ${me} ${cookie}`;",
      '</script></body></html>',
    ].join('\n'),
  };
  for (const [path, content] of Object.entries(files)) {
    const r = await page.request.post(`/api/projects/${id}/files`, { data: { path, content } });
    expect(r.ok()).toBeTruthy();
  }
  await setEditorText(
    page,
    [
      '# Figures',
      '',
      '\\AIadd[fig]{<div class="l-page">',
      `  <iframe src="{{ 'assets/html/fig/anim.html' | relative_url }}" frameborder="0" height="200px" width="100%"></iframe>`,
      '</div>',
      '<div class="fig-caption"><strong>Figure 1.</strong> A caption.</div>}',
    ].join('\n'),
  );
  const fromFrame: string[] = [];
  page.on('request', async (req) => {
    if (req.url().endsWith('/api/me') && req.frame() !== page.mainFrame()) {
      fromFrame.push((await req.allHeaders())['cookie'] ?? '');
    }
  });
  const r = await recompile(page);
  expect(r.status).toBe('success');

  const body = page.locator('.md-body');
  await expect(body.locator('ins.ai .md-fig-caption strong')).toHaveText('Figure 1.');
  await expect(body.locator('ins.ai .md-l-page iframe')).toHaveCount(1);
  await expect(body).not.toContainText('<div');
  const frame = body.locator('iframe.md-embed');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  // keep: the figure does not run until play is pressed, then keeps running across recompiles.
  await expect(frame).not.toHaveAttribute('src', /./);
  await page.waitForTimeout(300);
  expect(fromFrame).toEqual([]);
  await body.getByRole('button', { name: '▶ Run' }).click();
  await expect(body.getByRole('button', { name: '▶ Run' })).toHaveCount(0);
  await expect(page.frameLocator('.md-body iframe.md-embed').locator('#out')).toHaveText(/^ran (401|blocked) (denied)?$/);
  expect(fromFrame).toEqual(['']);
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.insertText('\n\nMore text.\n');
  await recompile(page);
  await expect(body).toContainText('More text.');
  await expect(frame).toHaveAttribute('src', /embed/);
  await expect(body.getByRole('button', { name: '▶ Run' })).toHaveCount(0);

  const src = (await frame.getAttribute('src'))!;
  expect((await page.request.get(src.replace(/embed\/[0-9a-f]+\//, 'embed/' + '0'.repeat(64) + '/'))).status()).toBe(404);
  const direct = await page.request.get(src);
  expect(direct.headers()['content-security-policy']).toContain('sandbox allow-scripts;');
});
