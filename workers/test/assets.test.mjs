/** What `scripts/build-worker-assets.mjs` makes of `dist/`. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildWorkerAssets, MAX_ASSET_BYTES, withoutPackageSources } from '../../scripts/build-worker-assets.mjs';
import { addressesOf } from './built-files.mjs';
import { ROOT } from './wrangler-dev.mjs';

const temporary = (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'worker-assets-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

const built = addressesOf('dist').filter((address) => !address.startsWith('/.'));

for (const [worker, leftOut] of [
  ['sandbox', []],
  ['sandbox-m3', ['/index.html']],
]) {
  test(`${worker} uploads dist/ without ${JSON.stringify(leftOut)}, and nothing too large`, () => {
    const out = `dist-workers/${worker}`;
    buildWorkerAssets(worker, join(ROOT, 'dist'), join(ROOT, out));
    const uploaded = addressesOf(out);
    assert.deepEqual(
      uploaded,
      built.filter((address) => !leftOut.includes(address)),
    );
    for (const address of uploaded) assert.ok(statSync(join(ROOT, out, address)).size <= MAX_ASSET_BYTES, address);
  });
}

test('what Hosting ignores is not uploaded, and neither is a file of the build before', (t) => {
  const dist = temporary(t);
  const out = join(temporary(t), 'sandbox');
  for (const directory of [dist, out]) mkdirSync(join(directory, 'types'), { recursive: true });
  for (const name of ['a.js', '.stamp.json', 'firebase.json', 'types/a.d.ts']) writeFileSync(join(dist, name), '');
  writeFileSync(join(out, 'old.js'), '');
  buildWorkerAssets('sandbox', dist, out);
  assert.deepEqual(statSync(join(out, 'a.js')).isFile(), true);
  for (const name of ['old.js', '.stamp.json', 'firebase.json', 'types']) {
    assert.throws(() => statSync(join(out, name)), { code: 'ENOENT' }, name);
  }
});

test('a source map over the limit loses the text of the packages, and nothing else', () => {
  const map = {
    version: 3,
    mappings: 'AAAA',
    names: ['a'],
    sources: ['src/index.ts', 'node_modules/p/index.js', '<anon>'],
    sourcesContent: ['ours', 'theirs', 'generated'],
  };
  assert.deepEqual(withoutPackageSources(map), { ...map, sourcesContent: ['ours', null, null] });
});

test('any other file over the limit stops the deploy', (t) => {
  const dist = temporary(t);
  writeFileSync(join(dist, 'large.js'), '');
  truncateSync(join(dist, 'large.js'), MAX_ASSET_BYTES + 1);
  assert.throws(() => buildWorkerAssets('sandbox', dist, join(temporary(t), 'out')), /large\.js has \d+ bytes/);
});

test('an unknown Worker and a missing build are refused', (t) => {
  assert.throws(() => buildWorkerAssets('sandbox-m4', join(ROOT, 'dist'), temporary(t)), /no Worker is called/);
  assert.throws(() => buildWorkerAssets('sandbox', join(temporary(t), 'none'), temporary(t)), /npm run build/);
});
