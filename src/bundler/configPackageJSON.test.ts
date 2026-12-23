import { createBundlerHarness, type BundlerHarness } from './testHarness/bundlerHarness';

// BOOT_SCAFFOLDING_SPEC §3.3 — the repo's own package.json is the manifest; the one
// delivered via IInitConfig stands in only when the repo has none.
// `packageJsonShadow.test.ts` drives the same rule through the real message bus.
describe('Bundler out-of-band package.json (BOOT_SCAFFOLDING §3)', () => {
  let h: BundlerHarness;

  // The seeded fixture's package.json has main 'src/index.ts' (COMPILE_FIXTURE).
  afterEach(() => h.teardown());

  it('reads the filesystem package.json when no config is supplied', async () => {
    h = await createBundlerHarness();
    h.bundler.setConfigPackageJSON(undefined);

    await h.bundler.processPackageJSON();

    // The seeded COMPILE_FIXTURE package.json.
    expect(h.bundler.parsedPackageJSON?.main).toBe('src/index.ts');
  });

  it('an on-disk package.json wins over a different delivered one', async () => {
    h = await createBundlerHarness();
    h.bundler.setConfigPackageJSON({ main: '/index.tsx', dependencies: {} });

    await h.bundler.processPackageJSON();

    expect(h.bundler.parsedPackageJSON?.main).toBe('src/index.ts');
  });
});
