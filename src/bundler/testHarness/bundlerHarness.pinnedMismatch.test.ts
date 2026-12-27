/**
 * IR-150 [harness]: one byte changed in a file that only an import in the app reaches, after the
 * boot files were checked. `compile()` refuses the boot by name, and nothing in the app runs.
 */
import { PLATFORM_PACKAGES } from '@immediately-run/transpiler';

import { fetchManifest, fetchModule } from '../module-registry/module-cdn';
import { unpkgFileUrl } from '../moduleOrigins';
import { installEvalGlobals, type BundlerHarness } from './bundlerHarness';
import {
  createPinnedHarness,
  oneByteChanged,
  pinnedAppResult,
  pinnedFixture,
  type PinnedFixture,
} from './pinnedFixture';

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

it('refuses the boot and reports the package', async () => {
  npm.served.set(reactUrl('extra.js'), oneByteChanged(npm.served.get(reactUrl('extra.js'))!));
  await expect(h.bundler.compile()).rejects.toThrow('failed integrity verification (extra.js)');
  expect(pinnedAppResult()).toBeUndefined();
  expect(warn.mock.calls.map((c) => String(c[0]))).toContain('[security] sdk-integrity:mismatch react');
  // The refusal does not wait for the app's other imports, and the teardown takes their files away.
  await h.bundler.transformModule('/node_modules/react-dom/index.js');
  await h.bundler.moduleFinishedPromise('/node_modules/react-dom/index.js');
}, 120000);
