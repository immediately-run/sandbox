import { PLATFORM_PACKAGES } from '@immediately-run/transpiler';

import { fetchManifest } from '../module-registry/module-cdn';
import { unpkgFileUrl } from '../moduleOrigins';
import { createBundlerHarness, installEvalGlobals, SELF_HOSTED_SDK_PACKAGE_JSON } from './bundlerHarness';
import { oneByteChanged, pinnedFixture } from './pinnedFixture';

jest.mock('../module-registry/module-cdn', () => ({
  ...jest.requireActual('../module-registry/module-cdn'),
  fetchManifest: jest.fn(),
}));

it('keeps a failed page out of later imports and refuses a page with a mismatched pinned file', async () => {
  const restore = installEvalGlobals();
  const npm = await pinnedFixture();
  const h = await createBundlerHarness(
    {
      'package.json': JSON.stringify({ name: 'pages', main: 'src/main' }),
      'index.html': '<!doctype html><div id="root"></div>',
      'src/main.ts': 'export default 42;',
      'src/broken.ts': "import './missing';",
      'src/good.ts': "export { default } from './main';",
      'src/pinned.ts': "import 'react/extra.js';",
    },
    { forCompile: true },
  );
  const { bundler } = h;
  try {
    (fetchManifest as jest.Mock).mockResolvedValue([]);
    await bundler.fs.writeFile('/node_modules/@immediately-run/sdk/package.json', SELF_HOSTED_SDK_PACKAGE_JSON);
    bundler.moduleRegistry.setPinnedFetcher(npm.fetcher);
    bundler.setSdkIntegrity(npm.hashes);
    const evaluate = await bundler.compile();
    evaluate();
    const context = bundler.modules.get('/app/src/main.ts')!.evaluation!.context;
    await expect(context.dynamicImport('./broken')).rejects.toThrow(/missing/);
    expect(bundler.getInitiators('/app/src/broken.ts')).toContain('/app/src/main.ts');
    await expect(context.dynamicImport('./good')).resolves.toBe(42);

    const url = unpkgFileUrl('react', PLATFORM_PACKAGES.react.version, 'extra.js');
    expect(npm.requested).not.toContain(url);
    npm.served.set(url, oneByteChanged(npm.served.get(url)!));
    await expect(context.dynamicImport('./pinned')).rejects.toThrow('failed integrity verification (extra.js)');
    expect(bundler.modules.get('/app/src/pinned.ts')!.evaluation).toBeFalsy();
  } finally {
    await h.teardown();
    restore();
  }
}, 60000);
