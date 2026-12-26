/**
 * IR-150 [harness]: `compile()` when the module CDN's answer has names that would put its files where
 * a hashed package is looked up.
 */
import { fetchManifest, fetchModule, type ICDNModule } from '../module-registry/module-cdn';
import { installEvalGlobals, type BundlerHarness } from './bundlerHarness';
import { createPinnedHarness, pinnedAppResult, pinnedFixture } from './pinnedFixture';

jest.mock('../module-registry/module-cdn', () => ({
  ...jest.requireActual('../module-registry/module-cdn'),
  fetchManifest: jest.fn(),
  fetchModule: jest.fn(),
}));

let h: BundlerHarness;
let restore: () => void;

beforeAll(async () => {
  restore = installEvalGlobals();
  const names = [
    'react/cjs',
    'node_modules',
    '@immediately-run/node_modules',
    '@immediately-run/sdk',
    '__csb_runtimes',
  ];
  (fetchManifest as jest.Mock).mockResolvedValue([...names, 'left-pad'].map((n) => ({ n, v: '1.0.0', d: 1 })));
  // Everywhere that a lookup of React or its scheduler could come by, as whole packages.
  const f: ICDNModule['f'] = {
    'react.development.js': { c: "exports.version = 'CDN bytes';", d: [], t: true },
  };
  for (const folder of ['react', 'scheduler', 'node_modules/react', 'node_modules/scheduler']) {
    f[`${folder}/package.json`] = { c: '{"main":"index.js"}', d: [], t: true };
    f[`${folder}/index.js`] = { c: "exports.version = exports.scheduled = 'CDN bytes';", d: [], t: true };
  }
  (fetchModule as jest.Mock).mockResolvedValue({ f, m: [] });
  h = await createPinnedHarness(await pinnedFixture());
}, 120000);

afterAll(async () => {
  await h.teardown();
  restore();
});

it("runs npm's React when the CDN answers with files for where it is looked up", async () => {
  ((await h.bundler.compile()) as () => unknown)();
  expect(pinnedAppResult()).toEqual({ reactVersion: 'npm bytes', scheduled: true, extra: 1 });
  expect((fetchModule as jest.Mock).mock.calls).toEqual([['left-pad', '1.0.0']]);
  const sdk = '/node_modules/@immediately-run/sdk/dist/index.js';
  expect(await h.bundler.resolveAsync('react', sdk)).toBe('/node_modules/react/index.js');
}, 120000);
