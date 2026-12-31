import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { searchSymbols, SYMBOL_GROUPS } from '../src/writing/symbols';

const all = SYMBOL_GROUPS.flatMap((g) => g.symbols);

test('every symbol has its fields', () => {
  assert.ok(all.length > 230);
  for (const s of all) {
    assert.ok(s.char && s.latex && s.typst, JSON.stringify(s));
    assert.ok(s.pkg === null || /^[a-z]+$/.test(s.pkg), JSON.stringify(s));
    assert.equal(s.latex.includes('□'), s.typst.includes('□') && s.latex !== '\\square', JSON.stringify(s));
  }
});

test('search ranks exact names first', () => {
  assert.equal(searchSymbols('\\in')[0]!.char, '∈');
  assert.equal(searchSymbols('phi')[0]!.latex, '\\phi');
  assert.equal(searchSymbols('tensor')[0]!.latex, '\\otimes');
  assert.equal(searchSymbols('not subset')[0]!.latex, '\\nsubseteq');
  assert.deepEqual(searchSymbols('zzz'), []);
});

/** Compiles a document in which every line is one symbol, and returns the undefined ones. */
function undefinedIn(packages: string[], symbols: typeof all): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'll-symbols-'));
  try {
    const lines = symbols.map((s) => (s.text ? s.latex : `$${s.latex.replace('□', 'x')}$`));
    const head = ['\\documentclass{article}', ...packages.map((p) => `\\usepackage{${p}}`), '\\begin{document}'];
    writeFileSync(join(dir, 't.tex'), [...head, ...lines, '\\end{document}'].join('\n'));
    spawnSync('pdflatex', ['-interaction=nonstopmode', '-file-line-error', 't.tex'], { cwd: dir });
    const log = readFileSync(join(dir, 't.log'), 'latin1');
    return [...log.matchAll(/^\.\/t\.tex:(\d+): (.*)$/gm)].map((m) => `${lines[Number(m[1]) - head.length - 1]}: ${m[2]}`);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

let latex = true;
try {
  execFileSync('pdflatex', ['--version']);
} catch {
  latex = false;
}

test('LaTeX knows every command, with only the package the palette names', { skip: !latex }, () => {
  for (const pkg of new Set(all.map((s) => s.pkg))) {
    assert.deepEqual(undefinedIn(pkg ? [pkg] : [], all.filter((s) => s.pkg === pkg)), [], `package ${pkg}`);
  }
});
