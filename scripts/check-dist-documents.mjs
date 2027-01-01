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
 * 4. Both documents link the brand fonts, and the files are there. Apps name those
 *    fonts without bringing them, and Hosting answers a missing file with a document,
 *    so without them every app would show another font and nothing would report it.
 * 5. No other deployed HTML file on the hardened site mentions the entry chunk's
 *    filename. This is a conservative build check, not an audit of executable references.
 *
 * `node scripts/check-dist-documents.mjs [distDir]`, and `--self-test` proves it
 * fails on each of those faults (a check nobody has watched fail is a check
 * nobody knows works).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Use the pinned Hosting CLI's deployment file selection, including its ignore globs.
import { listFiles } from 'firebase-tools/lib/listFiles.js';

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

/** The stylesheet of the brand fonts, which both documents link from their own origin. */
const BRAND_STYLESHEET = 'fonts/brand.css';

/** What is missing of the brand fonts in `distDir`, whose documents are `present`. */
function brandFontProblems(distDir, present) {
  const problems = [];
  for (const [file, html] of present) {
    if (!html.includes(`<link rel="stylesheet" href="/${BRAND_STYLESHEET}">`)) {
      problems.push(`NO FONTS in ${file} — it does not link /${BRAND_STYLESHEET}.`);
    }
  }
  const sheet = join(distDir, BRAND_STYLESHEET);
  if (!existsSync(sheet)) return [...problems, `MISSING ${BRAND_STYLESHEET} — the build did not copy static/fonts.`];
  for (const [, url] of readFileSync(sheet, 'utf8').matchAll(/url\('([^']+)'\)/g)) {
    if (!existsSync(join(dirname(sheet), url))) problems.push(`MISSING font ${url}, which ${BRAND_STYLESHEET} names.`);
  }
  return problems;
}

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

  problems.push(...brandFontProblems(distDir, present));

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
    const others = listFiles(distDir, notDeployed).filter((file) => file.endsWith('.html') && file !== 'm3.html');
    const filename = basename(bundler);
    for (const file of others) {
      if (!readFileSync(join(distDir, file), 'utf8').includes(filename)) continue;
      problems.push(
        `ENTRY FILENAME in ${file} — only m3.html may mention ${filename} in HTML deployed to the hardened site. ` +
          'Remove the reference or exclude the document from that site in firebase.json.',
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
    }<link rel="stylesheet" href="/${BRAND_STYLESHEET}"></head><body><script type="module" src="./index.abc123.js"></script></body></html>`;

  const writeFonts = () => {
    mkdirSync(join(dir, 'fonts'), { recursive: true });
    writeFileSync(join(dir, BRAND_STYLESHEET), "@font-face { src: url('a.woff2') format('woff2'); }");
    writeFileSync(join(dir, 'fonts', 'a.woff2'), 'font');
  };
  const writeHealthy = () => {
    writeFileSync(join(dir, 'index.html'), doc(null));
    writeFileSync(join(dir, 'm3.html'), doc(STRICT));
  };

  const cases = [
    {
      name: 'a healthy artifact set passes',
      expect: null,
    },
    {
      name: 'a MISSING m3.html is caught (the R3-354 finding)',
      write: () => rmSync(join(dir, 'm3.html')),
      expect: /MISSING m3\.html/,
    },
    {
      name: 'an m3.html with NO policy is caught',
      write: () => writeFileSync(join(dir, 'm3.html'), doc(null)),
      expect: /UNPROTECTED m3\.html/,
    },
    {
      name: 'an m3.html with a STALE policy is caught',
      write: () => writeFileSync(join(dir, 'm3.html'), doc("default-src 'none'")),
      expect: /STALE m3\.html/,
    },
    {
      name: 'an m3.html with a script before its stub and its guard is caught',
      write: () =>
        writeFileSync(join(dir, 'm3.html'), doc(STRICT).replace(STUB, `<script src="./early.js"></script>${STUB}`)),
      expect: /UNGUARDED m3\.html/,
    },
    {
      name: 'an m3.html whose script-src was never tightened is caught',
      write: () => writeFileSync(join(dir, 'm3.html'), doc(POLICY)),
      expect: /STALE m3\.html/,
    },
    {
      name: 'an m3.html whose hash does not match its inline script is caught',
      write: () => writeFileSync(join(dir, 'm3.html'), doc(STRICT).replace('stub()', 'other()')),
      expect: /STALE m3\.html/,
    },
    {
      name: 'two documents on DIFFERENT bundlers are caught',
      write: () => writeFileSync(join(dir, 'm3.html'), doc(STRICT).replace('./index.abc123.js', './other.def456.js')),
      expect: /DIVERGED entry/,
    },
    {
      name: 'an index.html that the hardened site would serve is caught',
      notDeployed: [],
      expect: /ENTRY FILENAME in index\.html/,
    },
    {
      name: 'a NEW document that starts the bundler is caught',
      write: () => writeFileSync(join(dir, 'other.html'), doc(null)),
      expect: /ENTRY FILENAME in other\.html/,
    },
    {
      name: 'an HTML-named directory and files matched by Hosting ignore globs are not scanned',
      write: () => {
        mkdirSync(join(dir, 'examples.html'));
        mkdirSync(join(dir, 'nested', 'types'), { recursive: true });
        writeFileSync(join(dir, 'nested', 'types', 'notes.html'), doc(null));
      },
      notDeployed: ['index.html', '**/types/**'],
      expect: null,
    },
    {
      name: 'even a non-executable mention of the entry filename is reported as a mention',
      write: () => writeFileSync(join(dir, 'notes.html'), '<p>index.abc123.js</p>'),
      expect: /ENTRY FILENAME in notes\.html — only m3\.html may mention index\.abc123\.js/,
    },
    {
      name: 'a document that does not link the brand fonts is caught',
      write: () => writeFileSync(join(dir, 'm3.html'), doc(STRICT).replace(/<link[^>]*>/, '')),
      expect: /NO FONTS in m3\.html/,
    },
    {
      name: 'a missing brand stylesheet is caught',
      write: () => rmSync(join(dir, BRAND_STYLESHEET)),
      expect: /MISSING fonts\/brand\.css/,
    },
    {
      name: 'a missing font file is caught',
      write: () => rmSync(join(dir, 'fonts', 'a.woff2')),
      expect: /MISSING font a\.woff2/,
    },
  ];

  let failed = 0;
  for (const c of cases) {
    rmSync(dir, { recursive: true });
    writeFonts();
    writeHealthy();
    c.write?.();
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
    'm3.html carries the generated policy, both load the same bundler entry and link the brand fonts. ' +
    'No other HTML file selected for the hardened site mentions the entry filename.',
);
