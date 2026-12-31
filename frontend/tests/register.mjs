/**
 * Lets node's own test runner load the frontend's TypeScript (`npm test`): esbuild, which Vite brings along,
 * strips the types, and imports without an extension resolve to `.ts` as they do in the bundler.
 */
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';

registerHooks({
  resolve(specifier, context, next) {
    const bare = /^\.\.?\//.test(specifier) && !/\.(m?js|ts|json)$/.test(specifier);
    return next(bare ? `${specifier}.ts` : specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith('.ts')) return next(url, context);
    const { code } = transformSync(readFileSync(fileURLToPath(url), 'utf8'), { loader: 'ts', sourcemap: 'inline' });
    return { format: 'module', source: code, shortCircuit: true };
  },
});
