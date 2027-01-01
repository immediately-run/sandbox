/** Which document each path gets, and which paths get a real 404. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { builtFile } from './built-files.mjs';
import { ROOT, startWorker } from './wrangler-dev.mjs';

const SCRIPT = builtFile('dist', /^\/sandbox\.[^/]+\.js$/);
const dist = (name) => readFileSync(join(ROOT, 'dist', name), 'utf8');
const INDEX = dist('index.html');
const M3 = dist('m3.html');

const MISSING = ['/x.html', '/x.js', '/x.js.map', '/deep/x.html', '/deep/x.js', '/x%2Ehtml', '/x.html?a=b', '/%ff.js'];
const ROUTES = ['/deep/path', '/deep/path/', '/x.json', '/x.HTML', '/m3.html/', '/a%20b/%C3%A9', '/%zz'];

const documentAt = async (worker, path) => {
  const response = await worker.get(path);
  const text = await response.text();
  if (response.status !== 200) return `${response.status} ${response.headers.get('Location') ?? text}`;
  return { [INDEX]: 'index.html', [M3]: 'm3.html' }[text] ?? 'another document';
};

for (const { env } of [{}, { env: 'staging' }]) {
  const suffix = env ? ` (${env})` : '';

  test(`sandbox${suffix}`, async (t) => {
    const worker = await startWorker(t, 'workers/sandbox/wrangler.toml', { env });
    for (const path of ['/', '/index.html', '/?a=b', '/%69ndex.html', ...ROUTES]) {
      await t.test(`${path} is the entry page`, async () => {
        assert.equal(await documentAt(worker, path), 'index.html');
      });
    }
    await t.test('/m3.html is the hardened document', async () => {
      assert.equal(await documentAt(worker, '/m3.html'), 'm3.html');
    });
    for (const path of MISSING) {
      await t.test(`${path} is a 404`, async () => {
        assert.equal(await documentAt(worker, path), '404 Not found');
      });
    }
  });

  test(`sandbox-m3${suffix}`, async (t) => {
    const worker = await startWorker(t, 'workers/sandbox-m3/wrangler.toml', { env });
    for (const path of ['/m3.html', ...ROUTES]) {
      await t.test(`${path} is the hardened document`, async () => {
        assert.equal(await documentAt(worker, path), 'm3.html');
      });
    }
    for (const path of ['/', '/index.html', '/%69ndex.html', '/index%2Ehtml']) {
      await t.test(`${path} redirects to it`, async () => {
        assert.equal(await documentAt(worker, path), '302 /m3.html');
      });
    }
    await t.test('a redirect keeps the query', async () => {
      assert.equal(await documentAt(worker, '/index.html?a=b'), '302 /m3.html?a=b');
    });
    for (const path of MISSING) {
      await t.test(`${path} is a 404`, async () => {
        assert.equal(await documentAt(worker, path), '404 Not found');
      });
    }
    for (const path of ['//index.html', '/%2Findex.html', '/.//index.html', '/index.html/', '/x/..%2Findex.html']) {
      await t.test(`${path} never leads to index.html`, async () => {
        const response = await worker.get(path, { redirect: 'follow' });
        assert.notEqual(await response.text(), INDEX);
      });
    }
  });
}

test('requests that are not a plain GET', async (t) => {
  const worker = await startWorker(t, 'workers/sandbox/wrangler.toml');

  await t.test('two slashes redirect to one, on this origin', async () => {
    const at = async (path) => {
      const response = await worker.get(path);
      return `${response.status} ${response.headers.get('Location')}`;
    };
    assert.equal(await at('//index.html?a=b'), '307 /index.html?a=b');
    assert.equal(await at('//example.com/x'), '307 /example.com/x');
  });

  await t.test('HEAD has the headers and no body', async () => {
    const response = await worker.get(SCRIPT, { method: 'HEAD' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    assert.equal(await response.text(), '');
  });

  for (const path of ['/index.html', '/deep/path']) {
    await t.test(`${path} is revalidated by its ETag`, async () => {
      const first = await worker.get(path);
      await first.text();
      const again = await worker.get(path, { headers: { 'If-None-Match': first.headers.get('ETag') } });
      assert.equal(again.status, 304);
      assert.equal(again.headers.get('Cache-Control'), first.headers.get('Cache-Control'));
    });
  }

  await t.test('OPTIONS names the methods', async () => {
    const response = await worker.get(SCRIPT, { method: 'OPTIONS' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Allow'), 'GET, HEAD, OPTIONS');
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
  });

  await t.test('POST is refused', async () => {
    const response = await worker.get('/', { method: 'POST', body: 'a=b' });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('Allow'), 'GET, HEAD, OPTIONS');
  });
});
