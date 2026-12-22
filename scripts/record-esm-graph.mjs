#!/usr/bin/env node
// Record an esm.sh module graph as a test fixture: every module reachable from the
// entry through esm.sh-internal specifiers (static, side-effect, re-export, dynamic),
// written as gzipped JSON `{ entry, recordedAt, modules: { url: body } }`.
//
//   node scripts/record-esm-graph.mjs <entry-url> <out.json.gz>
//
// The fixtures under src/bundler/testHarness/fixtures/esm-sh/ were recorded with the
// externals the production sandbox sends (see esmFallbackEntryUrl). A regex scan is
// good enough for RECORDING (a false positive only records one extra 404-free URL or
// fails loudly); the runtime walk reads the transpiler's dependency list instead.
import { writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const [entry, out] = process.argv.slice(2);
if (!entry || !out) {
  console.error('usage: record-esm-graph.mjs <entry-url> <out.json.gz>');
  process.exit(2);
}
const patterns = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\s*["']([^"']+)["']/g,
];
const internal = (s) => s.startsWith('/') || s.startsWith('./') || s.startsWith('../');
const modules = new Map();
const queue = [entry];
while (queue.length) {
  const url = queue.shift();
  if (modules.has(url)) continue;
  if (modules.size >= 256) throw new Error('more than 256 modules; refusing to record');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const body = await res.text();
  modules.set(url, body);
  for (const re of patterns) for (const m of body.matchAll(re)) if (internal(m[1])) queue.push(new URL(m[1], url).href);
}
const doc = { entry, recordedAt: new Date().toISOString(), modules: Object.fromEntries(modules) };
writeFileSync(out, gzipSync(JSON.stringify(doc), { level: 9 }));
console.log(`${out}: ${modules.size} modules`);
