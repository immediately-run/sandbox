/**
 * IR-150 [harness]: `compile()` with the platform's packages loaded against the host's hashes.
 */
import { PLATFORM_PACKAGES } from '@immediately-run/transpiler';

import { ModuleNotFoundError } from '../../errors/ModuleNotFound';
import { fetchManifest, fetchModule } from '../module-registry/module-cdn';
import { unpkgFileUrl } from '../moduleOrigins';
import { installEvalGlobals, type BundlerHarness } from './bundlerHarness';
import { createPinnedHarness, pinnedAppResult, pinnedFixture, type PinnedFixture } from './pinnedFixture';

jest.mock('../module-registry/module-cdn', () => ({
  ...jest.requireActual('../module-registry/module-cdn'),
  fetchManifest: jest.fn(),
  fetchModule: jest.fn(),
}));

const reactUrl = (rel: string): string => unpkgFileUrl('react', PLATFORM_PACKAGES.react.version, rel);

let h: BundlerHarness;
let npm: PinnedFixture;
let restore: () => void;
let warn: jest.SpyInstance;

beforeAll(async () => {
  restore = installEvalGlobals();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  (fetchManifest as jest.Mock).mockResolvedValue([]);
  (fetchModule as jest.Mock).mockRejectedValue(new Error('the module CDN was asked for a hashed package'));
  npm = await pinnedFixture();
  h = await createPinnedHarness(npm);
}, 120000);

afterAll(async () => {
  warn.mockRestore();
  await h.teardown();
  restore();
});

it("checks both React branches and runs npm's development build", async () => {
  ((await h.bundler.compile()) as () => unknown)();
  expect(pinnedAppResult()).toEqual({ reactVersion: 'npm bytes', scheduled: true, extra: 1 });
  expect(npm.requested).toContain(reactUrl('cjs/react.development.js'));
  expect(npm.requested).toContain(reactUrl('cjs/react.production.js'));
}, 120000);

it('a file the host has no hash for is not in the package, whatever unpkg serves', async () => {
  const unlisted = reactUrl('unlisted.js');
  npm.served.set(unlisted, new TextEncoder().encode('evil();\n'));
  await h.bundler.compile();
  await expect(h.bundler.resolveAsync('react/unlisted.js', '/src/main.ts')).rejects.toBeInstanceOf(ModuleNotFoundError);
  expect(npm.requested).not.toContain(unlisted);
  expect(warn.mock.calls.map((c) => String(c[0])).join()).not.toContain('sdk-integrity:mismatch');
}, 120000);
