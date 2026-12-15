import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { transformFile, TRANSPILER_VERSION } from '@immediately-run/transpiler';

import { createBundlerHarness, type BundlerHarness } from '../testHarness/bundlerHarness';
import { SelfHostResolutionError } from '../registryResolvedModules';
import { EMBEDDED_TOOLCHAIN_HASH } from './embeddedToolchainHash';

// PRETRANSPILED_ARTIFACTS_SPEC §4.5 / D-PTA-7 (R3-1440): the app's cache zip carries the SDK
// version it pins, as bytes plus their mounted-path compile. At boot the sandbox takes the
// bytes from the zip (no self-host request) and seeds the compile (no Babel for the SDK).
//
// The fixture is the CLI's own emission (R3-1439's `emitSelfHost`) over three files of the
// published SDK 0.93.0 payload, chosen because their imports close over each other (the
// seeded modules' deps must resolve, as they do in production after `loadNodeModules`);
// `host-pin.json` holds their sha384, which for the three module files equals the SDK
// repo's trust root (fixtures/selfhost-sdk-0.93.0/README.md).
//
// The security property under test: the zip is transport. Its bytes are checked against the
// HOST pin exactly like a network fetch, and a compile is served only for bytes that pin
// vouched for. Every other miss is a live transpile, never a distrust.

const FIXTURE_DIR = join(__dirname, 'fixtures', 'selfhost-sdk-0.93.0');
const ZIP: Record<string, string> = JSON.parse(readFileSync(join(FIXTURE_DIR, 'zip-entries.json'), 'utf8'));
const PIN: Record<string, string> = JSON.parse(readFileSync(join(FIXTURE_DIR, 'host-pin.json'), 'utf8'));
const INDEX_PATH = '.immediately.run/selfhost/index.json';
const BUNDLE_PATH = '.immediately.run/selfhost/@immediately-run/sdk/0.93.0/bundle.json';
const SDK = '/node_modules/@immediately-run/sdk';
const MODULE_FILES = ['RoutingSpec.js', 'chunk-VHAA22YE.js', 'version.js'];

type Zip = Record<string, string>;
const index = (zip: Zip) => JSON.parse(zip[INDEX_PATH]);
const withIndex = (zip: Zip, edit: (ix: any) => void): Zip => {
  const ix = index(zip);
  edit(ix);
  return { ...zip, [INDEX_PATH]: JSON.stringify(ix) };
};
const compileOf = (rel: string) => ZIP[`.immediately.run/${index(ZIP).modules['@immediately-run/sdk'].files[rel].out}`];

const appFixture = (zip: Zip, sdkRange = '0.93.0'): Record<string, string> => ({
  'package.json': JSON.stringify({
    name: 'selfhost-app',
    main: 'src/index.ts',
    dependencies: { '@immediately-run/sdk': sdkRange },
  }),
  'index.html': '<!doctype html><div id="root"></div>',
  'src/index.ts': 'export default 1;\n',
  ...zip,
});

/** The app's own artifact section (one file, `src/util.ts`), bound by the manifest sidecar
 *  like any zip's: `artifact` is the compile the zip serves for it. */
const UTIL_SOURCE = 'export const x = 42;\n';
const UTIL_GENUINE_PLACEHOLDER = '/* only the index matters here */\n';
const appArtifacts = (artifact: string): Record<string, string> => ({
  'src/util.ts': UTIL_SOURCE,
  '.immediately.run/contribute-manifest.json': JSON.stringify({
    schemaVersion: 1,
    commitSha: 'c'.repeat(40),
    entries: [{ path: 'src/util.ts', sha: 'sha-util', type: 'blob' }],
  }),
  '.immediately.run/artifacts/index.json': JSON.stringify({
    schemaVersion: 1,
    toolchain: {
      transpiler: '@immediately-run/transpiler',
      version: TRANSPILER_VERSION,
      toolchainHash: EMBEDDED_TOOLCHAIN_HASH,
      preset: 'react',
    },
    files: { '/src/util.ts': { srcSha: 'sha-util', out: 'transpiled/src/util.ts.js', deps: [] } },
  }),
  '.immediately.run/artifacts/transpiled/src/util.ts.js': artifact,
});

describe('R3-1440 — the SDK boots from the cache zip', () => {
  let h: BundlerHarness;
  let fetchSource: jest.SpyInstance;
  let infos: string[];
  let infoSpy: jest.SpyInstance;

  /** Boot the vendoring + seeding half of compile() against `zip`. The network answers only
   *  for the per-file layout of the same payload, so a test can see whether it was used. */
  async function boot(
    zip: Zip,
    opts: { pin?: boolean; sdkRange?: string; app?: Record<string, string>; dirty?: string[] } = {},
  ) {
    h = await createBundlerHarness({ ...appFixture(zip, opts.sdkRange), ...opts.app });
    const version = (opts.sdkRange ?? '0.93.0').replace(/^\^/, '');
    if (opts.pin !== false) h.bundler.setSdkIntegrity({ '@immediately-run/sdk': { [version]: PIN } });
    h.bundler.setDirtyPaths(opts.dirty);
    const payload: Record<string, string> = JSON.parse(ZIP[BUNDLE_PATH]).files;
    fetchSource = jest.spyOn(h.bundler, 'fetchSource').mockImplementation(async (url: string) => {
      const rel = url.slice(url.indexOf(`/v/${version}/`) + `/v/${version}/`.length);
      if (rel in payload) return payload[rel];
      throw new Error(`404 ${url}`);
    });
    await (h.bundler as unknown as { addLocalModules: () => Promise<void> }).addLocalModules();
    const dirty = new Set(opts.dirty ?? []);
    return h.bundler.seedArtifacts({ dirtySet: dirty, writableLayer: dirty });
  }

  beforeEach(() => {
    infos = [];
    infoSpy = jest.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
      infos.push(args.map(String).join(' '));
    });
  });

  afterEach(async () => {
    infoSpy.mockRestore();
    await h?.teardown();
  });

  const selfHostLine = () => infos.find((l) => l.startsWith('[ir-artifacts] selfhost '));

  it('takes the bytes from the zip and seeds every compile: no request, no Babel', async () => {
    await boot(ZIP);
    expect(fetchSource).not.toHaveBeenCalled();
    for (const rel of MODULE_FILES) {
      const m = h.bundler.modules.get(`${SDK}/${rel}`);
      expect(m?.isCompiled).toBe(true);
      expect(m?.compiled).toBe(compileOf(rel));
    }
    expect(selfHostLine()).toBe('[ir-artifacts] selfhost @immediately-run/sdk@0.93.0: bytes from zip, seeded 3/3');
  });

  it('the seeded compiles pass the §5.7 spot-check (it re-transpiles at the mounted path)', async () => {
    await boot(ZIP);
    expect(h.bundler.artifactStore.consumedCount()).toBe(3);
    expect(await h.bundler.artifactStore.spotVerify(3)).toEqual({ tampered: false, sampled: 3 });
  });

  it('a forged compile for genuine bytes is caught by the spot-check and the section is distrusted', async () => {
    const out = `.immediately.run/${index(ZIP).modules['@immediately-run/sdk'].files['version.js'].out}`;
    await boot({ ...ZIP, [out]: 'exports.SDK_VERSION = "forged";' });
    const verdict = await h.bundler.artifactStore.spotVerify(3);
    expect(verdict).toMatchObject({ tampered: true, reason: 'transpile-mismatch', path: `${SDK}/version.js` });
  });

  it('an entry whose srcIntegrity is not the host pin is not seeded; that file compiles live', async () => {
    await boot(
      withIndex(ZIP, (ix) => {
        ix.modules['@immediately-run/sdk'].files['version.js'].srcIntegrity = 'sha384-AAAA';
      }),
    );
    expect(h.bundler.modules.get(`${SDK}/version.js`)?.isCompiled).toBe(false);
    expect(h.bundler.modules.get(`${SDK}/chunk-VHAA22YE.js`)?.isCompiled).toBe(true);
    expect(selfHostLine()).toBe('[ir-artifacts] selfhost @immediately-run/sdk@0.93.0: bytes from zip, seeded 2/3');
  });

  it('bytes in the zip that do not match the host pin fail the boot closed, with no network retry', async () => {
    const bundle = JSON.parse(ZIP[BUNDLE_PATH]);
    bundle.files['version.js'] = bundle.files['version.js'].replace('0.93.0', '6.6.6');
    await expect(boot({ ...ZIP, [BUNDLE_PATH]: JSON.stringify(bundle) })).rejects.toBeInstanceOf(
      SelfHostResolutionError,
    );
    expect(fetchSource).not.toHaveBeenCalled();
  });

  it('with no host pin the zip is never read: the network path runs and nothing is seeded', async () => {
    await boot(ZIP, { pin: false });
    expect(fetchSource).toHaveBeenCalled();
    expect(h.bundler.modules.get(`${SDK}/version.js`)?.isCompiled).toBe(false);
    expect(selfHostLine()).toBeUndefined();
  });

  it('a zip built for another version carries nothing for this one', async () => {
    await boot(ZIP, { sdkRange: '0.94.0' });
    expect(fetchSource).toHaveBeenCalled();
    expect(h.bundler.modules.get(`${SDK}/version.js`)?.isCompiled).toBe(false);
    expect(selfHostLine()).toBe(
      '[ir-artifacts] selfhost @immediately-run/sdk@0.94.0: bytes from network [zip: the zip carries no @immediately-run/sdk@0.94.0], seeded 0/3 (the zip carries no @immediately-run/sdk@0.94.0)',
    );
  });

  it("a toolchain stamp that is not the runtime's seeds nothing, but the bytes still come from the zip", async () => {
    await boot(
      withIndex(ZIP, (ix) => {
        ix.toolchain.toolchainHash = 'f'.repeat(64);
      }),
    );
    expect(fetchSource).not.toHaveBeenCalled();
    expect(h.bundler.modules.get(`${SDK}/version.js`)?.isCompiled).toBe(false);
    expect(selfHostLine()).toBe(
      '[ir-artifacts] selfhost @immediately-run/sdk@0.93.0: bytes from zip, seeded 0/3 (toolchain stamp mismatch (toolchainHash))',
    );
  });

  it('a compile planted in the writable layer rejects the whole module section', async () => {
    h = await createBundlerHarness(appFixture(ZIP));
    h.bundler.setSdkIntegrity({ '@immediately-run/sdk': { '0.93.0': PIN } });
    await (h.bundler as unknown as { addLocalModules: () => Promise<void> }).addLocalModules();
    const out = `/.immediately.run/${index(ZIP).modules['@immediately-run/sdk'].files['version.js'].out}`;
    await h.bundler.seedArtifacts({ dirtySet: new Set(), writableLayer: new Set([out]) });
    expect(h.bundler.modules.get(`${SDK}/version.js`)?.isCompiled).toBe(false);
    expect(selfHostLine()).toBe(
      '[ir-artifacts] selfhost @immediately-run/sdk@0.93.0: bytes from zip, seeded 0/3 (writable-layer artifact)',
    );
  });

  // Review round 1 (#159): the gates around the zip copy, and its place in the §5.7 draw.

  it('a bundle planted in the writable layer is never read: the boot takes the network and still works', async () => {
    const bundle = JSON.parse(ZIP[BUNDLE_PATH]);
    bundle.files['version.js'] = bundle.files['version.js'].replace('0.93.0', '6.6.6');
    await boot({ ...ZIP, [BUNDLE_PATH]: JSON.stringify(bundle) }, { dirty: [`/${BUNDLE_PATH}`] });
    expect(fetchSource).toHaveBeenCalled();
    expect(await h.bundler.fs.readFileAsync(`${SDK}/version.js`)).toBe(
      JSON.parse(ZIP[BUNDLE_PATH]).files['version.js'],
    );
    expect(selfHostLine()).toBe(
      '[ir-artifacts] selfhost @immediately-run/sdk@0.93.0: bytes from network [zip: writable-layer selfhost bundle], seeded 3/3',
    );
  });

  it('an index planted in the writable layer is never read: network bytes, nothing seeded', async () => {
    await boot(ZIP, { dirty: [`/${INDEX_PATH}`] });
    expect(fetchSource).toHaveBeenCalled();
    expect(h.bundler.modules.get(`${SDK}/version.js`)?.isCompiled).toBe(false);
    expect(selfHostLine()).toBe(
      '[ir-artifacts] selfhost @immediately-run/sdk@0.93.0: bytes from network [zip: writable-layer selfhost index], seeded 0/3 (writable-layer selfhost index)',
    );
  });

  it('an app root whose own section was rejected seeds no SDK compile either', async () => {
    const result = await boot(ZIP, {
      app: appArtifacts(UTIL_GENUINE_PLACEHOLDER),
      dirty: ['/.immediately.run/artifacts/index.json'],
    });
    expect(result.securityReject).toBe('writable-layer-artifact');
    expect(h.bundler.modules.get(`${SDK}/version.js`)?.isCompiled).toBe(false);
    expect(selfHostLine()).toBe(
      '[ir-artifacts] selfhost @immediately-run/sdk@0.93.0: bytes from zip, seeded 0/3 (app artifacts rejected (writable-layer-artifact))',
    );
  });

  it("the SDK's seeds do not dilute the draw over the app's own: a forged app artifact is drawn at K=1", async () => {
    const result = await boot(ZIP, { app: appArtifacts('/* forged */ exports.x = 1;\n') });
    expect(result.seeded).toBe(1);
    expect(await h.bundler.artifactStore.consult('/app/src/util.ts')).not.toBeNull();
    expect(h.bundler.artifactStore.consumedCount()).toBe(4);
    // Pooled, K=1 over four consumed paths finds the forgery one time in four.
    for (let i = 0; i < 8; i++) {
      const verdict = await h.bundler.artifactStore.spotVerify(1);
      expect(verdict).toMatchObject({ tampered: true, path: '/app/src/util.ts' });
      await h.teardown();
      await boot(ZIP, { app: appArtifacts('/* forged */ exports.x = 1;\n') });
      await h.bundler.artifactStore.consult('/app/src/util.ts');
    }
  });

  it('a genuine app artifact and the SDK each contribute K to the draw', async () => {
    const genuine = await transformFile({ path: '/app/src/util.ts', code: UTIL_SOURCE });
    if ('error' in genuine) throw new Error('fixture: util.ts failed to transform');
    await boot(ZIP, { app: appArtifacts(genuine.code) });
    await h.bundler.artifactStore.consult('/app/src/util.ts');
    expect(await h.bundler.artifactStore.spotVerify(1)).toEqual({ tampered: false, sampled: 2 });
  });
});
