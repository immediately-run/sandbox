import { PLATFORM_PACKAGES } from '@immediately-run/transpiler';

import { fetchManifest } from '../module-registry/module-cdn';
import { unpkgFileUrl } from '../moduleOrigins';
import { installEvalGlobals } from './bundlerHarness';
import { createPinnedHarness, oneByteChanged, pinnedFixture } from './pinnedFixture';

jest.mock('../module-registry/module-cdn', () => ({
  ...jest.requireActual('../module-registry/module-cdn'),
  fetchManifest: jest.fn(),
}));

// Use a fresh registry: it remembers the first mismatch for the whole session.
it('names a pinned file refused while resolving the dynamic target itself', async () => {
  const npm = await pinnedFixture();
  const h = await createPinnedHarness(npm);
  const restore = installEvalGlobals();
  try {
    (fetchManifest as jest.Mock).mockResolvedValue([]);
    await h.bundler.fs.writeFile('/app/src/main.ts', 'export default 1;');
    const evaluate = await h.bundler.compile();
    evaluate();
    const context = h.bundler.modules.get('/app/src/main.ts')!.evaluation!.context;
    const url = unpkgFileUrl('react', PLATFORM_PACKAGES.react.version, 'extra.js');
    expect(npm.requested).not.toContain(url);
    npm.served.set(url, oneByteChanged(npm.served.get(url)!));
    await expect(context.dynamicImport('react/extra.js')).rejects.toThrow('failed integrity verification (extra.js)');
  } finally {
    await h.teardown();
    restore();
  }
}, 60000);
