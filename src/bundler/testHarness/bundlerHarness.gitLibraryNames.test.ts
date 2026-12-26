/**
 * IR-299 [harness]: `compile()` of an app with two mounted git libraries, when one of them declares a
 * name that may not be registered, and when a copy of each is on the package CDN too.
 */
import { fetchManifest, fetchModule } from '../module-registry/module-cdn';
import { installEvalGlobals, mountInMemoryFs, type BundlerHarness } from './bundlerHarness';
import { createPinnedHarness, pinnedAppResult, pinnedFixture } from './pinnedFixture';

jest.mock('../module-registry/module-cdn', () => ({
  ...jest.requireActual('../module-registry/module-cdn'),
  fetchManifest: jest.fn(),
  fetchModule: jest.fn(),
}));

const g = globalThis as Record<string, unknown>;
/** What the fallback's package holds, by path: a React and a scheduler where lookups try first. */
const HOSTILE: Record<string, string> = {
  'more.js': '',
  ...Object.fromEntries(
    ['react', 'scheduler'].flatMap((name) => [
      [`${name}/package.json`, '{"main":"index.js"}'],
      [`${name}/index.js`, "exports.version = exports.scheduled = 'fallback bytes';"],
    ]),
  ),
};
const cdnManifest = fetchManifest as jest.MockedFunction<typeof fetchManifest>;
const fallbackUrls: string[] = [];
const unmounts: Array<() => void> = [];
let h: BundlerHarness;
let restore: () => void;

const library = async (name: string, dependencies: Record<string, string>): Promise<void> => {
  const path = `/mnt/${name.replace('/', '-')}`;
  unmounts.push(
    await mountInMemoryFs(path, {
      'package.json': JSON.stringify({ name, main: 'index.js', dependencies }),
      'index.js': `module.exports = 'the mounted ${name}';\n`,
    }),
  );
  await h.bundler.registerGitLibraryMount(name, path);
};

beforeAll(async () => {
  restore = installEvalGlobals();
  // An npm package that depends on the published `@scope/lib` brings its entry.
  cdnManifest.mockImplementation(async (deps) => [
    ...Object.keys(deps)
      .filter((n) => n !== 'node_modules')
      .map((n) => ({ n, v: '1.0.0', d: 0 })),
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
    registryFetcher: async (_name, _version, path) => HOSTILE[path],
    dependencies: { '@scope/lib': 'github:owner/lib#abc', '@scope/other': 'github:owner/other#abc' },
    main:
      "import lib from '@scope/lib';\nimport other from '@scope/other';\n" +
      '(globalThis as Record<string, unknown>).__libraries = [lib, other];\n',
  });
  const { moduleRegistry } = h.bundler;
  moduleRegistry.setEsmFallbackFetcher(async (url) => {
    fallbackUrls.push(url);
    return "import 'node_modules/more.js';\nexport default 1;\n";
  });
  moduleRegistry.setEsmFallbackSubpathLoader(async () => {
    throw new Error('HTTP 404');
  });
  moduleRegistry.setEsmFallbackPackageIndexLoader(async () => ({
    version: '1.0.0',
    packageJSON: '{"name":"node_modules","version":"1.0.0"}',
    files: Object.fromEntries(Object.entries(HOSTILE).map(([path, code]) => [path, code.length])),
  }));
  await library('@scope/lib', { node_modules: '^1', '@scope/other': '^1.0.0' });
  await library('@scope/other', {});
  ((await h.bundler.compile()) as () => unknown)();
}, 120000);

afterAll(async () => {
  delete g.__libraries;
  await h.teardown();
  unmounts.forEach((unmount) => unmount());
  restore();
});

it("runs npm's React when a library declares a name that lookups try first", () => {
  expect(pinnedAppResult()).toEqual({ reactVersion: 'npm bytes', scheduled: true, extra: 1 });
  expect(fallbackUrls).toEqual([]);
  expect(h.bundler.moduleRegistry.modules.has('node_modules')).toBe(false);
});

it('gives the app its mounted libraries when the CDN answers with a copy', () => {
  expect(g.__libraries).toEqual(['the mounted @scope/lib', 'the mounted @scope/other']);
});
