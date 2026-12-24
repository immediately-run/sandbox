/**
 * IR-150 [harness]: `compile()` when the module CDN's answer names a folder inside a hashed package.
 */
import { fetchManifest, fetchModule } from '../module-registry/module-cdn';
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
  (fetchManifest as jest.Mock).mockResolvedValue([
    { n: 'react/cjs', v: '1.0.0', d: 1 },
    { n: 'left-pad', v: '1.0.0', d: 1 },
  ]);
  (fetchModule as jest.Mock).mockResolvedValue({
    f: { 'react.development.js': { c: "exports.version = 'CDN bytes';", d: [], t: true } },
    m: [],
  });
  h = await createPinnedHarness(await pinnedFixture());
}, 120000);

afterAll(async () => {
  await h.teardown();
  restore();
});

it("runs npm's React when the CDN answers with files for a folder inside it", async () => {
  ((await h.bundler.compile()) as () => unknown)();
  expect(pinnedAppResult()).toEqual({ reactVersion: 'npm bytes', scheduled: true, extra: 1 });
  expect((fetchModule as jest.Mock).mock.calls).toEqual([['left-pad', '1.0.0']]);
}, 120000);
