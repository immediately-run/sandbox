/**
 * [harness] The esm.sh fallback follows internal chunks. The live case (2026-12-22): an app
 * pinned `"lucide-react": "1.95.0"`, published to npm that morning; the primary CDN's mirror
 * had not ingested it, and esm.sh serves it as five modules (an entry stub that preloads
 * three chunks and re-exports the root). The single-module fallback refused it, so the app
 * could not load at all. Driven through the real registry, the real transpile chain and the
 * real resolver, with only the package CDN and the esm.sh fetch replaced — the latter by the
 * byte-for-byte recording in fixtures/esm-sh/. Its own file: a harness mounts ZenFS at global
 * points (one per file).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { gunzipSync } from 'zlib';

import { createBundlerHarness, installEvalGlobals, type BundlerHarness } from './bundlerHarness';
import { fetchManifest, fetchModule, type ICDNModule } from '../module-registry/module-cdn';
import { transformFile } from '@immediately-run/transpiler';

jest.mock('../module-registry/module-cdn', () => ({
  ...jest.requireActual('../module-registry/module-cdn'),
  fetchManifest: jest.fn(),
  fetchModule: jest.fn(),
}));

const mockedFetchManifest = fetchManifest as jest.MockedFunction<typeof fetchManifest>;
const mockedFetchModule = fetchModule as jest.MockedFunction<typeof fetchModule>;

const recording = JSON.parse(
  gunzipSync(readFileSync(join(__dirname, 'fixtures/esm-sh/lucide-react@1.95.0.json.gz'))).toString('utf8'),
) as { entry: string; modules: Record<string, string> };

// The app's React, served by the (mocked) primary CDN. Minimal, and marked, so the test can
// tell an element made by THIS React from one made by a second copy esm.sh bundled.
const APP_REACT = [
  'exports.__appReact = true;',
  'exports.forwardRef = (render) => render;',
  'exports.createElement = (type, props, ...children) => ({ __appReact: true, type, props, children });',
  'exports.createContext = (value) => ({ value });',
  'exports.useContext = (ctx) => ctx.value;',
  'exports.useMemo = (fn) => fn();',
].join('\n');

const FIXTURE = {
  'package.json': JSON.stringify({
    name: 'translate',
    main: 'src/main.ts',
    dependencies: { react: '19.1.0', 'lucide-react': '1.95.0' },
  }),
  'index.html': '<!doctype html><div id="root"></div>',
  'src/main.ts':
    "import { Languages, createLucideIcon } from 'lucide-react';\n" +
    'const g = globalThis as Record<string, unknown>;\n' +
    'g.__languages = Languages;\n' +
    'g.__createLucideIcon = createLucideIcon;\n' +
    'export default 1;\n',
};

const g = globalThis as Record<string, unknown>;
const esmUrls: string[] = [];
let h: BundlerHarness;
let restore: () => void;
let warn: jest.SpyInstance;

/** core-js as the primary CDN would serve it, reduced to no-op modules: exactly the
 *  polyfills the shared chain injects into this graph (Node has the builtins; core-js is
 *  not what is under test). Read off the real transpile of the recorded modules. */
async function coreJsModule(): Promise<ICDNModule> {
  const f: ICDNModule['f'] = { 'package.json': { c: '{"name":"core-js","version":"1.0.0"}', d: [], t: false } };
  for (const code of Object.values(recording.modules)) {
    const r = await transformFile({ path: '/node_modules/lucide-react/x.js', code });
    if ('error' in r) continue;
    for (const dep of r.deps)
      if (dep.startsWith('core-js/')) f[dep.slice('core-js/'.length)] = { c: '', d: [], t: false };
  }
  return { f, m: [] };
}

beforeAll(async () => {
  restore = installEvalGlobals();
  const coreJs = await coreJsModule();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  // The primary CDN resolves everything EXCEPT lucide-react (its mirror lags npm).
  mockedFetchManifest.mockImplementation(async (deps) =>
    Object.keys(deps)
      .filter((n) => n !== 'lucide-react')
      .map((n) => ({ n, v: n === 'react' ? '19.1.0' : '1.0.0', d: 0 })),
  );
  mockedFetchModule.mockImplementation(async (name) =>
    name === 'core-js'
      ? coreJs
      : name === 'react'
      ? {
          f: {
            'package.json': { c: '{"name":"react","version":"19.1.0","main":"index.js"}', d: [], t: false },
            'index.js': { c: APP_REACT, d: [], t: false },
          },
          m: [],
        }
      : { f: {}, m: [] },
  );
  h = await createBundlerHarness(FIXTURE, { forCompile: true });
  h.bundler.moduleRegistry.setEsmFallbackFetcher(async (url) => {
    esmUrls.push(url);
    // The entry URL carries this harness's externals; every chunk URL is the recording's.
    if (url.startsWith('https://esm.sh/lucide-react@1.95.0?')) return recording.modules[recording.entry];
    const body = recording.modules[url];
    if (body === undefined) throw new Error(`HTTP 404 fetching ${url}`);
    return body;
  });
  const evaluate = await h.bundler.compile();
  (evaluate as () => unknown)();
}, 120000);

afterAll(async () => {
  delete g.__languages;
  delete g.__createLucideIcon;
  warn.mockRestore();
  await h.teardown();
  restore();
});

describe('esm.sh fallback — a multi-chunk package (lucide-react@1.95.0)', () => {
  it('the app evaluates and imports the icon', () => {
    expect(typeof g.__languages).toBe('function');
    expect(typeof g.__createLucideIcon).toBe('function');
  });

  it('fetched the entry and every recorded chunk from esm.sh, with react externalized', () => {
    expect(esmUrls[0]).toMatch(/^https:\/\/esm\.sh\/lucide-react@1\.95\.0\?external=[^&]*\breact\b/);
    const chunks = Object.keys(recording.modules).filter((u) => u !== recording.entry);
    expect(new Set(esmUrls.slice(1))).toEqual(new Set(chunks));
  });

  it("an icon renders through the APP's React (one React, not esm.sh's)", () => {
    const element = (g.__languages as (props: object, ref: unknown) => Record<string, unknown>)({}, null);
    expect(element.__appReact).toBe(true);
    // The real icon data from the real chunks (createLucideIcon passes `icon: {name, node}`).
    const { icon } = element.props as { icon: { name: string; node: unknown[] } };
    expect(icon.name).toBe('languages');
    expect(icon.node.length).toBeGreaterThan(0);
  });

  it('no deferred-failure warning: the package loaded', () => {
    expect(warn.mock.calls.map((c) => c.join(' ')).filter((m) => m.includes('could not be loaded'))).toEqual([]);
  });
});
