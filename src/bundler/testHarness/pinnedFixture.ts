import { gzipSync } from 'node:zlib';

import { PLATFORM_PACKAGES, PLATFORM_TARBALL_KEY } from '@immediately-run/transpiler';

import type { RegistryFileFetcher } from '../../FileSystem/RegistryFS';
import { sha384Bytes } from '../../utils/sri';
import type { PinnedFetcher } from '../module-registry/pinnedPackage';
import { npmTarballUrl, unpkgFileUrl } from '../moduleOrigins';
import type { SdkIntegrity } from '../sdkIntegrity';
import { createBundlerHarness, SELF_HOSTED_SDK_PACKAGE_JSON, type BundlerHarness } from './bundlerHarness';

/** An npm-shaped tarball of `files`. */
export function npmTarball(files: Record<string, string>): Uint8Array {
  const blocks: Buffer[] = [];
  for (const [rel, content] of Object.entries(files)) {
    const body = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(`package/${rel}`, 0);
    header.write(`${body.length.toString(8).padStart(11, '0')} `, 124);
    header.write('0', 156);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return new Uint8Array(gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)])));
}

const branch = (name: string): string =>
  `if (process.env.NODE_ENV === 'production') {\n  module.exports = require('./cjs/${name}.production.js');\n} else {\n` +
  `  module.exports = require('./cjs/${name}.development.js');\n}\n`;

/** Small stand-ins for the platform's packages, in the layout npm gives the real ones. */
export const PLATFORM_FILES: Record<keyof typeof PLATFORM_PACKAGES, Record<string, string>> = {
  'core-js': {
    'package.json': '{"name":"core-js","main":"index.js"}',
    'index.js': 'module.exports = {};\n',
    'modules/es.array.push.js': 'globalThis.__push = true;\n',
  },
  react: {
    'package.json': '{"name":"react","main":"index.js","exports":{".":{"default":"./index.js"}}}',
    'index.js': branch('react'),
    'cjs/react.development.js': "exports.version = 'npm bytes';\n",
    'cjs/react.production.js': "exports.version = 'production';\n",
    'extra.js': 'exports.extra = 1;\n',
  },
  'react-dom': {
    'package.json': '{"name":"react-dom","main":"index.js"}',
    'index.js': branch('react-dom'),
    'cjs/react-dom.development.js': "exports.scheduler = require('scheduler');\n",
    'cjs/react-dom.production.js': 'exports.production = true;\n',
  },
  'react-error-boundary': {
    'package.json': '{"name":"react-error-boundary","module":"dist/react-error-boundary.js"}',
    'dist/react-error-boundary.js': "import { version } from 'react';\nexport const reactVersion = version;\n",
  },
  'react-refresh': {
    'package.json': '{"name":"react-refresh","main":"runtime.js"}',
    'runtime.js': 'exports.injectIntoGlobalHook = () => {};\n',
  },
  scheduler: {
    'package.json': '{"name":"scheduler","main":"index.js"}',
    'index.js': 'exports.scheduled = true;\n',
  },
};

export interface PinnedFixture {
  hashes: SdkIntegrity;
  /** What npm serves, by URL. Change an entry to serve other bytes than were hashed. */
  served: Map<string, Uint8Array>;
  requested: string[];
  fetcher: PinnedFetcher;
}

/** The host's hashes of {@link PLATFORM_FILES}, and a fetcher that serves them. */
export async function pinnedFixture(): Promise<PinnedFixture> {
  const hashes: SdkIntegrity = {};
  const served = new Map<string, Uint8Array>();
  for (const [name, { version, ...entry }] of Object.entries(PLATFORM_PACKAGES)) {
    const files = PLATFORM_FILES[name as keyof typeof PLATFORM_FILES];
    const forms: Array<[string, string, Uint8Array]> =
      'bootFiles' in entry
        ? Object.entries(files).map(([rel, c]) => [rel, unpkgFileUrl(name, version, rel), new TextEncoder().encode(c)])
        : [[PLATFORM_TARBALL_KEY, npmTarballUrl(name, version), npmTarball(files)]];
    const own: Record<string, string> = {};
    for (const [rel, url, bytes] of forms) {
      own[rel] = await sha384Bytes(bytes as BufferSource);
      served.set(url, bytes);
    }
    hashes[name] = { [version]: own };
  }
  const requested: string[] = [];
  const fetcher: PinnedFetcher = async (url) => {
    requested.push(url);
    const bytes = served.get(url);
    if (!bytes) throw new Error(`HTTP 404 fetching ${url}`);
    return bytes;
  };
  return { hashes, served, requested, fetcher };
}

/** `bytes` with its last byte changed. */
export const oneByteChanged = (bytes: Uint8Array): Uint8Array => {
  const copy = bytes.slice();
  copy[copy.length - 1] ^= 1;
  return copy;
};

/** What {@link createPinnedHarness}'s app records when it runs. */
export const pinnedAppResult = (): unknown => (globalThis as Record<string, unknown>).__pinned;

/**
 * A bundler whose host sent the hashes of {@link PLATFORM_FILES}, over an app that declares only
 * `app.dependencies`: react and react-dom are the SDK's peers. `app.main` runs before the rest of
 * the app's entry. One per test file, like the harness.
 */
export async function createPinnedHarness(
  npm: PinnedFixture,
  app: { dependencies?: Record<string, string>; main?: string; registryFetcher?: RegistryFileFetcher } = {},
): Promise<BundlerHarness> {
  const h = await createBundlerHarness(
    {
      'package.json': JSON.stringify({ name: 'pinned', main: 'src/main', dependencies: app.dependencies }),
      'index.html': '<!doctype html><div id="root"></div>',
      'src/main.ts':
        (app.main ?? '') +
        "import { reactVersion } from 'react-error-boundary';\n" +
        "import * as dom from 'react-dom';\n" +
        "import { extra } from 'react/extra.js';\n" +
        'const { scheduled } = (dom as any).scheduler;\n' +
        '(globalThis as Record<string, unknown>).__pinned = { reactVersion, scheduled, extra };\n' +
        'export default 1;\n',
    },
    { forCompile: true, registryFetcher: app.registryFetcher },
  );
  await h.bundler.fs.writeFile('/node_modules/@immediately-run/sdk/package.json', SELF_HOSTED_SDK_PACKAGE_JSON);
  h.bundler.moduleRegistry.setPinnedFetcher(npm.fetcher);
  h.bundler.setSdkIntegrity(npm.hashes);
  return h;
}
