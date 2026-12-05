import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createBundlerHarness, type BundlerHarness } from '../testHarness/bundlerHarness';

// R3-1440 review round 1 (#159, 1-A-3): the vendoring → seeding join through the real
// `compile()`, not the two halves called by hand (selfHostSeeding.boot.test.ts). Its own
// file because a compile-ready harness in a file that already booted one stalls the Babel
// loopback (module-level state the per-file module registry resets).

const FIXTURE_DIR = join(__dirname, 'fixtures', 'selfhost-sdk-0.93.0');
const ZIP: Record<string, string> = JSON.parse(readFileSync(join(FIXTURE_DIR, 'zip-entries.json'), 'utf8'));
const PIN: Record<string, string> = JSON.parse(readFileSync(join(FIXTURE_DIR, 'host-pin.json'), 'utf8'));
const INDEX_PATH = '.immediately.run/selfhost/index.json';
const SDK = '/node_modules/@immediately-run/sdk';
const MODULE_FILES = ['RoutingSpec.js', 'chunk-VHAA22YE.js', 'version.js'];
const compileOf = (rel: string) =>
  ZIP[`.immediately.run/${JSON.parse(ZIP[INDEX_PATH]).modules['@immediately-run/sdk'].files[rel].out}`];
const appFixture = (zip: Record<string, string>): Record<string, string> => ({
  'index.html': '<!doctype html><div id="root"></div>',
  ...zip,
});

describe('R3-1440 — compile() boots the SDK from the cache zip', () => {
  let h: BundlerHarness;
  let fetchSource: jest.SpyInstance;
  let infos: string[];
  let infoSpy: jest.SpyInstance;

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

  // The join under test is compile()'s order: `seedSelfHost` seeds only what vendoring
  // recorded, so a compile that seeded before it vendored would seed nothing and log no
  // line. The app does not import the SDK: the harness's Babel loopback stalls on a bare
  // SDK specifier in an app file (a harness gap, not this path), and adoption alone shows
  // the modules will be served compiled.
  it('a real compile() vendors before it seeds: the SDK modules come out adopted, with no SDK transform', async () => {
    h = await createBundlerHarness(
      {
        ...appFixture(ZIP),
        'package.json': JSON.stringify({
          name: 'selfhost-app',
          main: 'src/main',
          dependencies: { '@immediately-run/sdk': '0.93.0' },
        }),
        'src/main.ts': 'export default 1;\n',
      },
      { forCompile: true },
    );
    // The harness no-ops vendoring for its network-free compiles; this case is about
    // vendoring, so restore the real method (the fetch below serves nothing it needs).
    delete (h.bundler as unknown as { addLocalModules?: unknown }).addLocalModules;
    h.bundler.setSdkIntegrity({ '@immediately-run/sdk': { '0.93.0': PIN } });
    fetchSource = jest.spyOn(h.bundler, 'fetchSource').mockRejectedValue(new Error('no network in this case'));
    const registry = (h.bundler as unknown as { moduleRegistry: { fetchManifest: () => Promise<unknown> } })
      .moduleRegistry;
    jest.spyOn(registry, 'fetchManifest').mockResolvedValue(undefined);

    await h.bundler.compile();

    expect(fetchSource).not.toHaveBeenCalled();
    expect(h.babel.transformRequests).toContain('/app/src/main.ts');
    expect(h.babel.transformRequests.filter((p) => p.startsWith(`${SDK}/`))).toEqual([]);
    for (const rel of MODULE_FILES) {
      expect(h.bundler.modules.get(`${SDK}/${rel}`)?.compiled).toBe(compileOf(rel));
    }
    expect(selfHostLine()).toBe('[ir-artifacts] selfhost @immediately-run/sdk@0.93.0: bytes from zip, seeded 3/3');
  });
});
