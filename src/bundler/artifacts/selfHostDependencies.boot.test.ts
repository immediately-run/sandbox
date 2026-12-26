import { transformFile } from '@immediately-run/transpiler';

import { sha384Bytes } from '../../utils/sri';
import { fetchManifest } from '../module-registry/module-cdn';
import { createBundlerHarness, installEvalGlobals } from '../testHarness/bundlerHarness';
import { pinnedFixture } from '../testHarness/pinnedFixture';
import { recordedSdkPins, recordedSdkZip, SELFHOST_INDEX_PATH } from '../testHarness/recordedSdkZip';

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
  const pins = recordedSdkPins();
  bundle.files['package.json'] = JSON.stringify({ name, version: sdk.version, main: 'version.js' });
  pins['package.json'] = await sha384Bytes(new TextEncoder().encode(bundle.files['package.json']));
  const prepend = async (file: string, imports: string) => {
    const code = `${imports}\n${bundle.files[file]}`;
    const result = await transformFile({ path: `${root}/${file}`, code });
    if ('error' in result) throw result.error;
    bundle.files[file] = code;
    pins[file] = await sha384Bytes(new TextEncoder().encode(code));
    const entry = sdk.files[file];
    entry.srcIntegrity = pins[file];
    entry.deps = result.deps;
    zip[`.immediately.run/${entry.out}`] = result.code;
    return result.code;
  };
  const version = await prepend('version.js', "import { version } from 'react';\nglobalThis.__sdkReact = version;");
  const routing = await prepend('RoutingSpec.js', "export { extra } from 'react/extra.js';");
  delete sdk.files['chunk-VHAA22YE.js'];
  zip[SELFHOST_INDEX_PATH] = JSON.stringify(index);
  zip[bundlePath] = JSON.stringify(bundle);

  const npm = await pinnedFixture();
  const h = await createBundlerHarness({
    ...zip,
    'package.json': JSON.stringify({ name: 'app', main: 'src/main', dependencies: { [name]: sdk.version } }),
    'index.html': '<!doctype html><div id="root"></div>',
    'src/main.ts': `import '${name}';\nexport default 1;`,
    'src/page.ts': `export { extra as default } from '${name}/RoutingSpec.js';`,
    'src/ready.ts': 'export default 42;',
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
    expect(h.bundler.modules.get(`${root}/version.js`)?.compiled).toBe(version);
    expect(h.bundler.modules.get(`${root}/chunk-VHAA22YE.js`)?.isCompiled).toBe(true);
    expect(h.bundler.modules.get('/node_modules/react/index.js')?.isCompiled).toBe(true);
    // RoutingSpec is adopted too, but only the dynamically loaded page imports it.
    const unused = h.bundler.modules.get(`${root}/RoutingSpec.js`);
    expect(unused?.compiled).toBe(routing);
    expect(unused?.dependencies).toContain('/node_modules/react/extra.js');
    expect(h.bundler.modules.has('/node_modules/react/extra.js')).toBe(false);
    evaluate();
    expect((globalThis as Record<string, unknown>).__sdkReact).toBe('npm bytes');
    const context = h.bundler.modules.get('/app/src/main.ts')!.evaluation!.context;
    // The host opens the app through this API after the initial compile.
    await expect(context.dynamicImport('./page')).resolves.toBe(1);
    await expect(context.dynamicImport('./page', '*')).resolves.toMatchObject({ default: 1 });
    const ready = await h.bundler.transformModule('/app/src/ready.ts');
    expect(ready.evaluation).toBeFalsy();
    await expect(context.dynamicImport('./ready')).resolves.toBe(42);
  } finally {
    delete (globalThis as Record<string, unknown>).__sdkReact;
    await h.teardown();
    restore();
  }
}, 60000);
