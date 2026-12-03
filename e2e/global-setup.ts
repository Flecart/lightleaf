import { readdirSync } from 'node:fs';
import type { FullConfig } from '@playwright/test';

/**
 * Fetches every frontend asset once before the tests. The server brotli-compresses assets in the
 * background at startup and a request waits for its asset; in a debug build that takes tens of
 * seconds for the PDF worker, long enough to time out the first test that opens a PDF.
 */
export default async function globalSetup(config: FullConfig) {
  const base = config.projects[0]!.use.baseURL!;
  const dir = new URL('../frontend/dist/assets/', import.meta.url);
  const names = readdirSync(dir);
  await Promise.all(
    names.map(async (name) => {
      const r = await fetch(`${base}/assets/${name}`, { headers: { 'Accept-Encoding': 'br, gzip' } });
      await r.arrayBuffer();
    }),
  );
}
