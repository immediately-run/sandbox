#!/usr/bin/env node
// harden-m3-document.mjs — gives the built `dist/m3.html` a `script-src` that allows
// only this build's own scripts.
//
// `src/m3.html` allows `'unsafe-inline'`, `blob:` and `data:`, because Parcel writes an
// inline import map whose text changes with every chunk name. With those three, an app
// can open a page of its own (`blob:`, `data:` or a `srcdoc` frame) and run a script
// there without the WebRTC stub. Such a page keeps the policy of the document it came
// from, so naming the inline scripts by hash instead stops its script.
//
// Only the `<meta>` is changed. The header in `firebase.json` is static and can't carry
// a hash that changes per build, so it keeps the wider list. A browser applies both
// policies, which leaves the stricter one in force.
//
// An app can move its frame to another document of that origin, and those have only the
// wider list. So none of them may start the bundler, which would run the app again:
//   - `index.html` does, so that site doesn't deploy it and redirects to `m3.html`.
//   - `test-realm.html` and `companion-stage/runner.html` don't. The first runs only the
//     tests that its host sends it, and the second refuses to start on that origin.
// `check-dist-documents.mjs` fails the build for a new document that breaks this.
//
//   node scripts/harden-m3-document.mjs [distDir]   # part of `npm run build`
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const META_CSP = /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")([^"]*)"/i;

/** The policy in a document's `<meta>`, or null. */
export const readMetaCsp = (html) => META_CSP.exec(html)?.[2] ?? null;

/** A CSP source for each inline script of a document, in order. */
export const inlineScriptHashes = (html) =>
  [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, attributes]) => !/\ssrc=/i.test(attributes))
    .map(([, , text]) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`);

/** `policy` with a `script-src` that allows this origin, `eval` and the inline scripts of `html`. */
export function strictPolicyFor(policy, html) {
  const directives = policy.split('; ');
  const at = directives.findIndex((directive) => directive.startsWith('script-src '));
  if (at === -1) throw new Error('the M3 policy has no script-src to tighten');
  directives[at] = ['script-src', "'self'", "'unsafe-eval'", ...inlineScriptHashes(html)].join(' ');
  return directives.join('; ');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dist = process.argv[2] || join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
  const file = join(dist, 'm3.html');
  const html = readFileSync(file, 'utf8');
  const policy = readMetaCsp(html);
  if (policy === null) {
    console.error(`❌ ${file} carries no Content-Security-Policy meta — nothing to tighten`);
    process.exit(1);
  }
  const strict = strictPolicyFor(policy, html);
  writeFileSync(
    file,
    html.replace(META_CSP, (_match, before) => `${before}${strict}"`),
  );
  console.log(`✅ m3.html allows its ${inlineScriptHashes(html).length} inline scripts by hash and no others.`);
}
