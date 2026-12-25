import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { transformFile } from '@immediately-run/transpiler';

import { sha384Bytes } from '../../utils/sri';
import { fetchManifest } from '../module-registry/module-cdn';
import { createBundlerHarness, installEvalGlobals } from '../testHarness/bundlerHarness';
import { pinnedFixture } from '../testHarness/pinnedFixture';
import { recordedSdkZip, SELFHOST_INDEX_PATH } from '../testHarness/recordedSdkZip';

jest.mock('../module-registry/module-cdn', () => ({
  ...jest.requireActual('../module-registry/module-cdn'),
  fetchManifest: jest.fn(),
}));

// Spaces boots with a precompiled SDK but npm's uncompiled React. Exercise both
// kinds of uncompiled import: a file in RegistryFS and a registered SDK sibling.
it('finishes the dependencies of an adopted SDK module before evaluation', async () => {
  const zip = recordedSdkZip();
  const name = '@immediately-run/sdk';
  const root = `/node_modules/${name}`;
  const index = JSON.parse(zip[SELFHOST_INDEX_PATH]);
  const sdk = index.modules[name];
  const bundlePath = `.immediately.run/${sdk.bundle}`;
  const bundle = JSON.parse(zip[bundlePath]);
  const pins = JSON.parse(readFileSync(join(__dirname, 'fixtures/selfhost-sdk-0.93.0/host-pin.json'), 'utf8'));
  bundle.files['package.json'] = JSON.stringify({ name, version: sdk.version, main: 'version.js' });
  pins['package.json'] = await sha384Bytes(new TextEncoder().encode(bundle.files['package.json']));
  const source = `import { version } from 'react';\nglobalThis.__sdkReact = version;\n${bundle.files['version.js']}`;
  const result = await transformFile({ path: `${root}/version.js`, code: source });
  if ('error' in result) throw result.error;
  bundle.files['version.js'] = source;
  pins['version.js'] = await sha384Bytes(new TextEncoder().encode(source));
  const entry = sdk.files['version.js'];
  entry.srcIntegrity = pins['version.js'];
  entry.deps = result.deps;
  delete sdk.files['chunk-VHAA22YE.js'];
  zip[`.immediately.run/${entry.out}`] = result.code;
  zip[SELFHOST_INDEX_PATH] = JSON.stringify(index);
  zip[bundlePath] = JSON.stringify(bundle);

  const npm = await pinnedFixture();
  const h = await createBundlerHarness({
    ...zip,
    'package.json': JSON.stringify({ name: 'app', main: 'src/main', dependencies: { [name]: sdk.version } }),
    'index.html': '<!doctype html><div id="root"></div>',
    'src/main.ts': `import '${name}';\nexport default 1;`,
  });
  const restore = installEvalGlobals();
  try {
    await h.bundler.initPreset('create-react-app');
    h.bundler.setSdkIntegrity({ ...npm.hashes, [name]: { [sdk.version]: pins } });
    h.bundler.moduleRegistry.setPinnedFetcher(npm.fetcher);
    (fetchManifest as jest.Mock).mockResolvedValue(
      Object.entries(npm.hashes).map(([n, versions]) => ({ n, v: Object.keys(versions)[0], d: 0 })),
    );
    const evaluate = await h.bundler.compile();
    expect(h.bundler.modules.get(`${root}/version.js`)?.compiled).toBe(result.code);
    expect(h.bundler.modules.get(`${root}/chunk-VHAA22YE.js`)?.isCompiled).toBe(true);
    expect(h.bundler.modules.get('/node_modules/react/index.js')?.isCompiled).toBe(true);
    evaluate();
    expect((globalThis as Record<string, unknown>).__sdkReact).toBe('npm bytes');
  } finally {
    delete (globalThis as Record<string, unknown>).__sdkReact;
    await h.teardown();
    restore();
  }
}, 60000);
