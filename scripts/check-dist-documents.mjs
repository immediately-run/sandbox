#!/usr/bin/env node
/**
 * check-dist-documents.mjs — the built artifact carries the containment document
 * (roadmap R3-354; `UI_AS_APPS_SPEC` §G1a, `TRUST_MODES_SPEC` §6).
 *
 * ## The failure this exists to make loud
 *
 * `site-main/src/trust/m3Document.ts` is fail-CLOSED at *URL selection*: an M3
 * app always resolves to the hardened document, never back to the baseline one.
 * Nothing verified the document then ARRIVES. Firebase Hosting's SPA rewrite
 * turns a missing file into the baseline document, so a build that emitted no
 * `m3.html` would have served every M3 frame a policy-free document — containment
 * off, with **no error anywhere**: not a 404, not a console warning, not a failed
 * boot. The app would work perfectly, which is the whole problem.
 *
 * The audit found exactly that state one deploy away: production served the right
 * bytes, but a working tree's `dist/` had `index.html` and no `m3.html`.
 *
 * A security control whose absence is indistinguishable from its presence is
 * fail-open by construction. This check is the "distinguishable" part, and it
 * runs at BUILD time so the answer arrives before a deploy rather than after one.
 * (R3-353 tightens the Hosting rewrite so a missing document 404s instead of
 * being fabricated — that is the runtime half of the same fix. Both, because the
 * rewrite is config a deploy could regress and this is not.)
 *
 * ## What it asserts
 *
 * 1. Every document the Hosting config can serve is present in `dist/`.
 * 2. The hardened document carries a policy, and it is the one `m3Csp.ts`
 *    generates, with the `script-src` that `harden-m3-document.mjs` makes for this
 *    build: a hash for each inline script the document really contains. An `m3.html`
 *    that shipped with an empty, stale or wider `<meta>` is a missing document
 *    wearing its name, and one whose hash does not match breaks every M3 app.
 * 3. The two documents load the SAME bundler entry chunk — an M3 app must run the
 *    same bundler as every other stance, or "M3" quietly becomes a different
 *    product.
 * 4. No other document that loads that chunk is deployed to the hardened site. An app
 *    can move its frame there, and would run again without what only `m3.html` has.
 *
 * `node scripts/check-dist-documents.mjs [distDir]`, and `--self-test` proves it
 * fails on each of those faults (a check nobody has watched fail is a check
 * nobody knows works).
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readMetaCsp, strictPolicyFor } from './harden-m3-document.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Every document the Hosting configs can serve, and whether it must be hardened. */
const REQUIRED_DOCUMENTS = [
  { file: 'index.html', hardened: false },
  { file: 'm3.html', hardened: true },
];

/** The entry `<script type="module" src="…">` a document loads. */
const entryScript = (html) => {
  const m = /<script\s+type="module"\s+src="([^"]+)"/i.exec(html);
  return m ? m[1] : null;
};

/** The attribute of the stub that `m3.html` puts in place of `RTCPeerConnection`. */
const WEBRTC_STUB = 'data-m3-webrtc-stub';

/**
 * Whether only that stub runs before the script that takes the rest of WebRTC away. The build
 * adds scripts of its own, and one that ran sooner could keep a constructor. The import map
 * it adds is data, and runs nothing.
 */
const guardRunsFirst = (html) => {
  const scripts = [...html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)];
  const first = scripts.find(
    ([, attributes]) => !/type="importmap"/i.test(attributes) && !attributes.includes(WEBRTC_STUB),
  );
  return first !== undefined && first[2].includes('RTC');
};

/**
 * Read the expected policy, before its `script-src` is tightened, out of the SOURCE
 * OF TRUTH rather than restating it.
 * `m3Csp.ts` is TypeScript, so rather than compile it, take the policy from the
 * checked-in `src/m3.html` — which `src/security/m3Csp.test.ts` already gates
 * against `buildM3Csp()` on every test run. That keeps ONE generator and makes
 * this check about DELIVERY (did the built document keep it?), which is the
 * question it is here to answer.
 */
function expectedPolicy() {
  const src = join(ROOT, 'src', 'm3.html');
  if (!existsSync(src)) return null;
  return readMetaCsp(readFileSync(src, 'utf8'));
}

/** The `ignore` list of the hardened Hosting site: what it does not deploy from `dist/`. */
function notDeployedToHardenedSite() {
  const { hosting } = JSON.parse(readFileSync(join(ROOT, 'firebase.json'), 'utf8'));
  return hosting.find(({ site }) => site.endsWith('-m3')).ignore;
}

export function checkDistDocuments(distDir, expected, notDeployed) {
  const problems = [];
  const present = new Map();

  for (const { file, hardened } of REQUIRED_DOCUMENTS) {
    const path = join(distDir, file);
    if (!existsSync(path)) {
      problems.push(
        `MISSING ${file} — the build emitted no ${file}. ` +
          (hardened
            ? 'Every M3 frame would be served a document with no containment policy.'
            : 'The baseline bundler document is not in the artifact set.'),
      );
      continue;
    }
    const html = readFileSync(path, 'utf8');
    present.set(file, html);
    if (hardened) {
      const policy = readMetaCsp(html);
      if (!policy) {
        problems.push(`UNPROTECTED ${file} — present but carries no Content-Security-Policy meta.`);
      } else if (expected && policy !== strictPolicyFor(expected, html)) {
        problems.push(
          `STALE ${file} — its policy is not the one src/m3.html carries, with this build's inline scripts by hash.\n` +
            `    built:    ${policy}\n` +
            `    expected: ${strictPolicyFor(expected, html)}`,
        );
      }
      if (!guardRunsFirst(html)) {
        problems.push(`UNGUARDED ${file} — a script other than the stub runs before the one that takes WebRTC away.`);
      }
    }
  }

  const baseline = present.get('index.html');
  const m3 = present.get('m3.html');
  if (baseline && m3) {
    const a = entryScript(baseline);
    const b = entryScript(m3);
    if (!a || !b) {
      problems.push('UNREADABLE entry — one of the documents has no `<script type="module" src>`.');
    } else if (a !== b) {
      problems.push(
        `DIVERGED entry — the two documents load different bundlers (${a} vs ${b}). ` +
          'An M3 app must run the same bundler as every other stance.',
      );
    }
  }

  const bundler = m3 && entryScript(m3);
  if (bundler) {
    const others = readdirSync(distDir, { recursive: true }).filter(
      (file) => file.endsWith('.html') && file !== 'm3.html' && !notDeployed.includes(file),
    );
    for (const file of others) {
      if (!readFileSync(join(distDir, file), 'utf8').includes(basename(bundler))) continue;
      problems.push(
        `EXPOSED ${file} — it starts the bundler, and the hardened site would serve it without the WebRTC stub ` +
          "and the strict script-src of m3.html. Add it to that site's `ignore` and `redirects` in firebase.json.",
      );
    }
  }
  return problems;
}

// ── self-test ────────────────────────────────────────────────────────────────
// Fault injection, not inspection: build a good fixture, prove it passes, then
// break it and prove each fault is caught by name.
function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), 'dist-doc-selftest-'));
  const POLICY = "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:; connect-src 'self'";
  // The stub starts and ends with white space, which counts in a hash.
  const STUB = `<script ${WEBRTC_STUB}>\n  stub();\n</script>`;
  const INLINE = `<script type="importmap">{"imports":{}}</script>${STUB}<script>/^RTC/</script>`;
  // Written out, so that `harden-m3-document.mjs` isn't checked against itself. Each is
  //   printf '%s' '<the text of the script>' | openssl dgst -sha256 -binary | base64
  const STRICT =
    "default-src 'none'; script-src 'self' 'unsafe-eval' " +
    "'sha256-URrTy+Il/Nz0lHojVUx275hWqAWhkSF0VsHbUM4/6Hw=' " +
    "'sha256-GIysXCknhovWcaO7vGtOucKFtzLKn6zBdVv9ZHiLrC0=' " +
    "'sha256-UKVotGevuy8x6CIc/pVO80E+DD2DiPrsuP7qjntjOUc='; connect-src 'self'";
  const doc = (csp) =>
    `<!DOCTYPE html><html><head>${INLINE}${
      csp ? `<meta http-equiv="Content-Security-Policy" content="${csp}" />` : ''
    }</head><body><script type="module" src="./index.abc123.js"></script></body></html>`;

  const cases = [
    {
      name: 'a healthy artifact set passes',
      write: () => {
        writeFileSync(join(dir, 'index.html'), doc(null));
        writeFileSync(join(dir, 'm3.html'), doc(STRICT));
      },
      expect: null,
    },
    {
      name: 'a MISSING m3.html is caught (the R3-354 finding)',
      write: () => {
        writeFileSync(join(dir, 'index.html'), doc(null));
        rmSync(join(dir, 'm3.html'), { force: true });
      },
      expect: /MISSING m3\.html/,
    },
    {
      name: 'an m3.html with NO policy is caught',
      write: () => {
        writeFileSync(join(dir, 'index.html'), doc(null));
        writeFileSync(join(dir, 'm3.html'), doc(null));
      },
      expect: /UNPROTECTED m3\.html/,
    },
    {
      name: 'an m3.html with a STALE policy is caught',
      write: () => {
        writeFileSync(join(dir, 'index.html'), doc(null));
        writeFileSync(join(dir, 'm3.html'), doc("default-src 'none'"));
      },
      expect: /STALE m3\.html/,
    },
    {
      name: 'an m3.html with a script before its stub and its guard is caught',
      write: () => {
        writeFileSync(join(dir, 'index.html'), doc(null));
        writeFileSync(join(dir, 'm3.html'), doc(STRICT).replace(STUB, `<script src="./early.js"></script>${STUB}`));
      },
      expect: /UNGUARDED m3\.html/,
    },
    {
      name: 'an m3.html whose script-src was never tightened is caught',
      write: () => {
        writeFileSync(join(dir, 'index.html'), doc(null));
        writeFileSync(join(dir, 'm3.html'), doc(POLICY));
      },
      expect: /STALE m3\.html/,
    },
    {
      name: 'an m3.html whose hash does not match its inline script is caught',
      write: () => {
        writeFileSync(join(dir, 'index.html'), doc(null));
        writeFileSync(join(dir, 'm3.html'), doc(STRICT).replace('stub()', 'other()'));
      },
      expect: /STALE m3\.html/,
    },
    {
      name: 'two documents on DIFFERENT bundlers are caught',
      write: () => {
        writeFileSync(join(dir, 'index.html'), doc(null));
        writeFileSync(join(dir, 'm3.html'), doc(STRICT).replace('./index.abc123.js', './other.def456.js'));
      },
      expect: /DIVERGED entry/,
    },
    {
      name: 'an index.html that the hardened site would serve is caught',
      write: () => {
        writeFileSync(join(dir, 'index.html'), doc(null));
        writeFileSync(join(dir, 'm3.html'), doc(STRICT));
      },
      notDeployed: [],
      expect: /EXPOSED index\.html/,
    },
    {
      name: 'a NEW document that starts the bundler is caught',
      write: () => writeFileSync(join(dir, 'other.html'), doc(null)),
      expect: /EXPOSED other\.html/,
    },
  ];

  let failed = 0;
  for (const c of cases) {
    c.write();
    const problems = checkDistDocuments(dir, POLICY, c.notDeployed ?? ['index.html']);
    const joined = problems.join('\n');
    const ok = c.expect ? c.expect.test(joined) : problems.length === 0;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.name}`);
    if (!ok) {
      failed++;
      console.log(`      got: ${joined || '(no problems)'}`);
    }
  }
  rmSync(dir, { recursive: true, force: true });
  console.log(`\n${cases.length - failed}/${cases.length} self-test cases.`);
  return failed === 0 ? 0 : 1;
}

const args = process.argv.slice(2);
if (args.includes('--self-test')) {
  process.exit(selfTest());
}

const dist = args[0] || join(ROOT, 'dist');
if (!existsSync(dist)) {
  console.error(`❌ no ${dist} — run \`npm run build\` first`);
  process.exit(2);
}
const problems = checkDistDocuments(dist, expectedPolicy(), notDeployedToHardenedSite());
if (problems.length > 0) {
  console.error('❌ dist document check FAILED (R3-354):\n');
  for (const p of problems) console.error(`  - ${p}`);
  console.error(
    '\nA missing or unprotected containment document does NOT fail at runtime — the\n' +
      'Hosting rewrite serves the baseline document in its place and every M3 app boots\n' +
      'happily with no CSP. That is why this is a red build.',
  );
  process.exit(1);
}
console.log(
  `✅ dist documents OK — ${REQUIRED_DOCUMENTS.map((d) => d.file).join(', ')} present, ` +
    'm3.html carries the generated policy, both load the same bundler entry, ' +
    'and the hardened site serves no other document that starts it.',
);
