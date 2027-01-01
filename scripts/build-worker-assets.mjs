#!/usr/bin/env node
/**
 * Copy `dist/` to `dist-workers/<worker>/`, the files that one Worker uploads. Each Worker's
 * `wrangler.toml` runs this before `wrangler dev` and `wrangler deploy`.
 *
 *   node scripts/build-worker-assets.mjs sandbox
 *   node scripts/build-worker-assets.mjs sandbox-m3
 */
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Workers refuses a deploy that has a larger asset. */
export const MAX_ASSET_BYTES = 25 * 1024 * 1024;

/** What Firebase Hosting ignores too (`ignore` in `firebase.json`). */
const NOT_SERVED = (path) =>
  basename(path).startsWith('.') ||
  path === 'firebase.json' ||
  path.split(sep).some((part) => part === 'types' || part === 'node_modules');

/** What each Worker leaves out of the shared `dist/`, besides that. */
const LEFT_OUT = {
  sandbox: [],
  // It starts the bundler without the WebRTC stub and the strict `script-src` of `m3.html`.
  'sandbox-m3': ['index.html'],
};

/**
 * A source map without the text of any package, which makes up most of it. Positions and
 * names still resolve, and so does the text of this repository's own files.
 */
export function withoutPackageSources(map) {
  return {
    ...map,
    sourcesContent: map.sourcesContent?.map((text, i) => (map.sources[i]?.startsWith('src/') ? text : null)),
  };
}

export function buildWorkerAssets(worker, dist, out) {
  if (!Object.hasOwn(LEFT_OUT, worker)) throw new Error(`no Worker is called ${worker}`);
  if (!existsSync(dist)) throw new Error(`${dist} does not exist. Run \`npm run build\` first.`);
  rmSync(out, { recursive: true, force: true });
  cpSync(dist, out, {
    recursive: true,
    filter: (source) => {
      const path = relative(dist, source);
      return path === '' || (!NOT_SERVED(path) && !LEFT_OUT[worker].includes(path));
    },
  });
  for (const name of readdirSync(out, { recursive: true })) {
    const file = join(out, name);
    if (statSync(file).size <= MAX_ASSET_BYTES) continue;
    if (name.endsWith('.map')) {
      writeFileSync(file, JSON.stringify(withoutPackageSources(JSON.parse(readFileSync(file, 'utf8')))));
    }
    const { size } = statSync(file);
    if (size > MAX_ASSET_BYTES) throw new Error(`${name} has ${size} bytes, and Workers takes ${MAX_ASSET_BYTES}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const worker = process.argv[2];
  buildWorkerAssets(worker, join(ROOT, 'dist'), join(ROOT, 'dist-workers', worker));
}
