/** A test per row of `../headers.ts`: a document, a file and a miss, from the built assets. */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { builtFile } from './built-files.mjs';
import { hostingSite } from './firebase-hosting.mjs';
import { startWorker, tableHeaders } from './wrangler-dev.mjs';

const ANY = { 'Access-Control-Allow-Origin': '*' };
const YEAR = { 'Cache-Control': 'public, max-age=31536000' };
const HOUR = { 'Cache-Control': 'max-age=3600' };
const NO_CACHE = { 'Cache-Control': 'no-cache' };

/** The headers that `firebase.json` has under exactly this source. */
const hostingRule = (site, source) => {
  const rule = hostingSite(site).headers.find((r) => r.source === source);
  if (!rule) throw new Error(`firebase.json has no rule for ${source}`);
  return Object.fromEntries(rule.headers.map(({ key, value }) => [key, value]));
};

const SCRIPT = builtFile('dist', /^\/sandbox\.[^/]+\.js$/);
const SOURCE_MAP = builtFile('dist', /^\/sandbox\.[^/]+\.js\.map$/);
const COMPILER = builtFile('dist', /^\/companion-stage\/compiler-[^/]+\.js$/);
const FONT = builtFile('dist', /^\/fonts\/[^/]+\.woff2$/);
const LICENCE = builtFile('dist', /^\/fonts\/LICENSE[^/]+\.txt$/);

const HTML = /^text\/html/;
const TEXT = /^text\/plain/;

/** [what, path, status, content type, headers of the table] */
const fileCases = [
  ['a script', SCRIPT, 200, /javascript/, { ...ANY, ...YEAR }],
  ['a source map', SOURCE_MAP, 200, /json/, { ...ANY, ...YEAR }],
  ['a missing script', '/missing.js', 404, TEXT, { ...ANY, ...NO_CACHE }],
  ['a missing source map', '/missing.js.map', 404, TEXT, { ...ANY, ...NO_CACHE }],
  ['another document', '/test-realm.html', 200, HTML, NO_CACHE],
  ['a missing document', '/missing.html', 404, TEXT, NO_CACHE],
  ['the font stylesheet', '/fonts/brand.css', 200, /^text\/css/, { ...ANY, ...HOUR }],
  ['a missing font stylesheet', '/fonts/missing.css', 200, HTML, { ...ANY, ...HOUR }],
  ['a font', FONT, 200, /^font\/woff2/, { ...ANY, ...HOUR }],
  ['a missing font', '/missing.woff', 200, HTML, { ...ANY, ...HOUR }],
  ['a missing JSON file', '/missing.json', 200, HTML, { ...ANY, ...HOUR }],
  ['a file that no other row names', LICENCE, 200, TEXT, HOUR],
  ['a route of an app', '/deep/path', 200, HTML, HOUR],
];

const checkCases = async (t, worker, cases) => {
  for (const [what, path, status, contentType, headers] of cases) {
    await t.test(`${what}: ${path}`, async () => {
      const response = await worker.get(path);
      await response.arrayBuffer();
      assert.equal(response.status, status);
      assert.match(response.headers.get('Content-Type'), contentType);
      assert.deepEqual(tableHeaders(response), headers);
      assert.equal(response.headers.get('Strict-Transport-Security'), 'max-age=31556926');
    });
  }
};

test('sandbox', async (t) => {
  const site = 'tinkerable-site-sandbox';
  const m3 = hostingRule(site, '/m3.html');
  assert.deepEqual(Object.keys(m3).sort(), [
    'Cache-Control',
    'Connection-Allowlist',
    'Content-Security-Policy',
    'Permissions-Policy',
  ]);
  const compiler = hostingRule(site, '/companion-stage/compiler-*.js');
  const worker = await startWorker(t, 'workers/sandbox/wrangler.toml');
  await checkCases(t, worker, [
    ...fileCases,
    ['the entry page', '/', 200, HTML, HOUR],
    ['the entry page by name', '/index.html', 200, HTML, NO_CACHE],
    ['the hardened document', '/m3.html', 200, HTML, m3],
    ['the hardened document, encoded', '/m3%2Ehtml', 200, HTML, m3],
    [
      'the companion runner',
      '/companion-stage/runner.html',
      200,
      HTML,
      { ...hostingRule(site, '/companion-stage/runner.html'), ...NO_CACHE },
    ],
    ['the companion compiler', COMPILER, 200, /javascript/, { ...compiler, ...ANY, ...YEAR }],
    ['a missing companion compiler', '/companion-stage/compiler-0.js', 404, TEXT, { ...compiler, ...ANY, ...NO_CACHE }],
  ]);
});

test('sandbox-m3 has the M3 policies on every path', async (t) => {
  const policies = hostingRule('tinkerable-site-sandbox-m3', '**');
  assert.deepEqual(Object.keys(policies).sort(), [
    'Connection-Allowlist',
    'Content-Security-Policy',
    'Permissions-Policy',
  ]);
  const worker = await startWorker(t, 'workers/sandbox-m3/wrangler.toml');
  await checkCases(
    t,
    worker,
    [
      ...fileCases,
      ['the hardened document', '/m3.html', 200, HTML, NO_CACHE],
      ['the companion runner', '/companion-stage/runner.html', 200, HTML, NO_CACHE],
      ['the companion compiler', COMPILER, 200, /javascript/, { ...ANY, ...YEAR }],
    ].map(([what, path, status, type, headers]) => [what, path, status, type, { ...headers, ...policies }]),
  );

  for (const path of ['/', '/index.html', '//index.html']) {
    await t.test(`a redirect: ${path}`, async () => {
      assert.deepEqual(tableHeaders(await worker.get(path)), { ...NO_CACHE, ...policies });
    });
  }
});
