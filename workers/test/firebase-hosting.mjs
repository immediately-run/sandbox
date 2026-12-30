import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { client, ROOT } from './wrangler-dev.mjs';

// The server of `firebase emulators:start --only hosting`, which reads the same configuration.
const requireFromFirebaseTools = createRequire(createRequire(import.meta.url).resolve('firebase-tools/package.json'));
const { default: superstatic } = requireFromFirebaseTools('superstatic');

/** One entry of `hosting` in `firebase.json`. */
export function hostingSite(site) {
  const entry = JSON.parse(readFileSync(join(ROOT, 'firebase.json'), 'utf8')).hosting.find((h) => h.site === site);
  if (!entry) throw new Error(`firebase.json has no site ${site}`);
  return entry;
}

/** Serve one site from its own configuration and files, until the test that asked ends. */
export async function startHosting(t, site) {
  const { public: directory, rewrites, redirects, headers } = hostingSite(site);
  const handle = superstatic({ cwd: ROOT, config: { public: directory, rewrites, redirects, headers } });
  const server = createServer((request, response) => {
    // Called for a path with no file and no rewrite.
    handle(request, response, (error) => response.writeHead(error ? 500 : 404).end());
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return client(`http://127.0.0.1:${server.address().port}`);
}

/**
 * The `Cache-Control` of the live site, where its emulator and it differ. Read from the live
 * sites on 2026-12-30: an answer that no rule covers has an hour, and a 404 is never kept.
 */
export const liveCacheControl = (response) =>
  response.status === 404 ? 'no-cache' : response.headers.get('Cache-Control') ?? 'max-age=3600';
