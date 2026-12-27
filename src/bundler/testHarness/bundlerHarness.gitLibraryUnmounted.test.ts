/**
 * IR-299 [harness]: `compile()` of an app that takes libraries from Git whose mounts did not arrive,
 * because the user declined or the host could not fetch them. Their published versions, which other
 * packages depend on, are all there is.
 */
import { fetchManifest, fetchModule } from '../module-registry/module-cdn';
import { installEvalGlobals, mountInMemoryFs, type BundlerHarness } from './bundlerHarness';
import { createPinnedHarness, pinnedFixture } from './pinnedFixture';

jest.mock('../module-registry/module-cdn', () => ({
  ...jest.requireActual('../module-registry/module-cdn'),
  fetchManifest: jest.fn(),
  fetchModule: jest.fn(),
}));

const g = globalThis as Record<string, unknown>;
let h: BundlerHarness;
let unmount: () => void;
let restore: () => void;

beforeAll(async () => {
  restore = installEvalGlobals();
  // An npm package that depends on the published `@scope/lib` brings its entry.
  (fetchManifest as jest.Mock).mockImplementation(async (deps: Record<string, string>) => [
    ...Object.keys(deps).map((n) => ({ n, v: '1.0.0', d: 0 })),
    { n: '@scope/lib', v: '1.0.0', d: 1 },
  ]);
  (fetchModule as jest.Mock).mockImplementation(async (name: string) => ({
    f: {
      'package.json': { c: JSON.stringify({ name, main: 'index.js' }), d: [], t: false },
      'index.js': { c: `module.exports = 'the CDN copy of ${name}';`, d: [], t: true },
    },
    m: [],
  }));
  h = await createPinnedHarness(await pinnedFixture(), {
    dependencies: {
      '@scope/lib': 'github:owner/lib#abc',
      '@scope/needed': 'github:owner/needed#abc',
      '@scope/mounted': 'github:owner/mounted#abc',
    },
    main:
      "import lib from '@scope/lib';\nimport mounted from '@scope/mounted';\n" +
      '(globalThis as Record<string, unknown>).__libraries = [lib, mounted];\n',
  });
  unmount = await mountInMemoryFs('/mnt/mounted', {
    'package.json': JSON.stringify({
      name: '@scope/mounted',
      main: 'index.js',
      dependencies: { '@scope/needed': '^1.0.0' },
    }),
    'index.js': "module.exports = ['the mounted library', require('@scope/needed')];\n",
  });
  await h.bundler.registerGitLibraryMount('@scope/mounted', '/mnt/mounted');
  ((await h.bundler.compile()) as () => unknown)();
}, 120000);

afterAll(async () => {
  delete g.__libraries;
  await h.teardown();
  unmount();
  restore();
});

it("runs with the CDN's copy of a library that an npm package or a mounted library needs", () => {
  expect(g.__libraries).toEqual([
    'the CDN copy of @scope/lib',
    ['the mounted library', 'the CDN copy of @scope/needed'],
  ]);
});
