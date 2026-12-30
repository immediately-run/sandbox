/**
 * While both serve, a Worker and Firebase Hosting answer alike. Each address goes to the Worker
 * and to the emulator of Hosting, which reads `firebase.json`. Delete this with that file.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { addressesOf } from './built-files.mjs';
import { hostingSite, liveCacheControl, startHosting } from './firebase-hosting.mjs';
import { startWorker, tableHeaders } from './wrangler-dev.mjs';

const files = addressesOf('dist').filter((address) => !address.startsWith('/.'));
const MISSES = ['html', 'js', 'js.map', 'css', 'json', 'eot', 'otf', 'ttf', 'ttc', 'woff', 'woff2', 'font.css', 'txt'];
const directories = ['/', '/fonts/', '/companion-stage/', '/missing/', '/missing/deep/'];
const addresses = [
  ...files,
  ...directories,
  ...directories.map((directory) => `${directory}route`),
  ...directories.flatMap((directory) => MISSES.map((extension) => `${directory}missing.${extension}`)),
  '/fonts',
  '/companion-stage/compiler-0.js',
  '/companion-stage/deep/compiler-0.js',
];

/** What a browser acts on. A 404 has another text here, and only a document's text is compared. */
const answer = async (response, cacheControl) => {
  const text = await response.text();
  const isDocument = response.status === 200 && response.headers.get('Content-Type').startsWith('text/html');
  return {
    status: response.status,
    location: response.headers.get('Location'),
    headers: { ...tableHeaders(response), 'Cache-Control': cacheControl },
    document: isDocument ? text : null,
  };
};

for (const [name, site, differs] of [
  ['sandbox', 'tinkerable-site-sandbox', []],
  // These two are redirects here, which `fallback.test.mjs` covers.
  ['sandbox-m3', 'tinkerable-site-sandbox-m3', ['/', '/index.html']],
]) {
  test(`${name} answers as ${site} does`, async (t) => {
    assert.equal(hostingSite(site).public, 'dist');
    const hosting = await startHosting(t, site);
    const worker = await startWorker(t, `workers/${name}/wrangler.toml`);
    for (const address of addresses.filter((a) => !differs.includes(a))) {
      const expected = await hosting.get(address);
      const actual = await worker.get(address);
      assert.deepEqual(
        await answer(actual, actual.headers.get('Cache-Control')),
        await answer(expected, liveCacheControl(expected)),
        address,
      );
    }
  });
}
