import { fs } from '@zenfs/core';

import { underAppRoot } from '../fsLayout';
import { createBundlerHarness, EVAL_FIXTURE, type BundlerHarness } from './testHarness/bundlerHarness';
import { initConfigViaBus } from './testHarness/registerFrame';

/**
 * Which package.json the bundler uses when the host also delivers one.
 *
 * The delivered manifest goes through the real message bus, so each case states what a
 * FRAME does with a host message. `configPackageJSON.test.ts` calls the setter directly
 * and so cannot see whether a message reaches it. The one line joining the two lives in
 * `src/index.ts`, which cannot be imported without booting a frame; `boot` mirrors it.
 */
const PKG = underAppRoot('/package.json');
const REPO_PKG = {
  name: 'repo',
  main: 'src/main',
  dependencies: { '@immediately-run/sdk': '^0.93.0' },
  peerDependencies: { react: '^18.3.0' },
  'immediately.run': { render: 'app' },
};
/** The manifest sandpack-client generates (its createPackageJSON, in immediately-run-sandpack) when a repo has none. */
const GENERATED = { name: 'sandpack-project', main: '/index.js', dependencies: {}, devDependencies: {} };
const NO_MANIFEST: Record<string, string> = {
  'README.md': '# notes',
  'index.tsx': "import { boot } from '@immediately-run/sdk/boot';\nboot();",
};

async function boot(h: BundlerHarness, message: Record<string, unknown>): Promise<void> {
  const config = await initConfigViaBus(message);
  h.bundler.setConfigPackageJSON(config.packageJSON);
}

/** Make reads of /app/package.json fail the way a broken transport does. */
function breakManifestReads(h: BundlerHarness): void {
  const real = h.bundler.fs.readFileAsync.bind(h.bundler.fs);
  jest.spyOn(h.bundler.fs, 'readFileAsync').mockImplementation(async (p: string) => {
    if (p === PKG) throw Object.assign(new Error('EIO: transport lost'), { code: 'EIO' });
    return real(p);
  });
}

const readRaw = (h: BundlerHarness): Promise<string> =>
  (h.bundler as unknown as { readPackageJsonRaw: () => Promise<string> }).readPackageJsonRaw();

describe('a repo that HAS a package.json keeps it', () => {
  let h: BundlerHarness;
  beforeEach(async () => {
    h = await createBundlerHarness({ ...EVAL_FIXTURE, 'package.json': JSON.stringify(REPO_PKG) });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await h.teardown();
  });

  it('uses the whole file when nothing is delivered', async () => {
    await boot(h, {});
    await h.bundler.processPackageJSON();
    expect(h.bundler.parsedPackageJSON).toEqual(REPO_PKG);
  });

  it.each([
    ['a generated manifest', GENERATED],
    ['an empty manifest', {}],
    ['a stale copy of itself', { ...REPO_PKG, dependencies: {} }],
  ])('uses its own file over %s', async (_, delivered) => {
    await boot(h, { packageJSON: delivered });
    await h.bundler.processPackageJSON();
    expect(h.bundler.parsedPackageJSON).toEqual(REPO_PKG);
  });

  it("picks the SDK version from its own file, not the delivered manifest's", async () => {
    await boot(h, { packageJSON: GENERATED });
    expect(JSON.parse(await readRaw(h))).toEqual(REPO_PKG);
  });

  it('never writes to the app mount while resolving the manifest', async () => {
    await boot(h, { packageJSON: GENERATED });
    h.resetSpies();
    await readRaw(h);
    await h.bundler.processPackageJSON();
    // Not `touch`: reading a file updates its access time.
    const changesBytes = ['write', 'createFile', 'unlink', 'rename', 'mkdir'];
    const writes = h.portOps.filter((op) => changesBytes.includes(op.method));
    expect(writes).toEqual([]);
    expect(await fs.promises.readFile(PKG, 'utf8')).toBe(JSON.stringify(REPO_PKG));
  });

  it('a read error other than not-found fails the boot; the delivered manifest is not used', async () => {
    await boot(h, { packageJSON: GENERATED });
    breakManifestReads(h);
    await expect(h.bundler.processPackageJSON()).rejects.toThrow('EIO');
    expect(h.bundler.parsedPackageJSON).toBeNull();
  });

  it('a file that does not parse fails the boot; the delivered manifest is not used', async () => {
    await fs.promises.writeFile(PKG, '{ not json');
    await boot(h, { packageJSON: GENERATED });
    await expect(h.bundler.processPackageJSON()).rejects.toThrow(SyntaxError);
  });

  it('a directory named package.json fails the boot: its listing is not a manifest', async () => {
    await fs.promises.unlink(PKG);
    await fs.promises.mkdir(PKG);
    await boot(h, { packageJSON: GENERATED });
    await expect(h.bundler.processPackageJSON()).rejects.toMatchObject({ code: 'EISDIR' });
    await expect(readRaw(h)).rejects.toMatchObject({ code: 'EISDIR' });
    expect(h.bundler.parsedPackageJSON).toBeNull();
  });

  it('a read error is not "no manifest" when the SDK version is picked', async () => {
    await boot(h, {});
    breakManifestReads(h);
    await expect(readRaw(h)).rejects.toThrow('EIO');
  });
});

describe('a repo with NO package.json', () => {
  let h: BundlerHarness;
  beforeEach(async () => {
    h = await createBundlerHarness(NO_MANIFEST);
    await h.bundler.initPreset('create-react-app');
  });
  afterEach(async () => h.teardown());

  it('fails with the missing path named when nothing is delivered', async () => {
    await boot(h, {});
    await expect(h.bundler.processPackageJSON()).rejects.toThrow(/package\.json/);
  });

  it('boots on the manifest the host delivered', async () => {
    await boot(h, { packageJSON: GENERATED });
    await h.bundler.processPackageJSON();
    expect(h.bundler.parsedPackageJSON).toEqual(GENERATED);
  });

  it('picks the SDK version from the delivered manifest, or from nothing when none is delivered', async () => {
    await boot(h, {});
    expect(await readRaw(h)).toBe('');
    await boot(h, { packageJSON: GENERATED });
    expect(JSON.parse(await readRaw(h))).toEqual(GENERATED);
  });

  it('both readers agree when the first read cached the absence', async () => {
    await boot(h, { packageJSON: GENERATED });
    await readRaw(h);
    await h.bundler.processPackageJSON();
    expect(h.bundler.parsedPackageJSON).toEqual(GENERATED);
  });

  it('a package.json added while running replaces the delivered manifest', async () => {
    await boot(h, { packageJSON: GENERATED });
    await h.bundler.processPackageJSON();
    await fs.promises.writeFile(PKG, JSON.stringify(REPO_PKG));
    h.bundler.markFilesChanged([PKG]);
    await h.bundler.processPackageJSON();
    expect(h.bundler.parsedPackageJSON).toEqual(REPO_PKG);
  });

  it("the generated manifest's missing /index.js falls through to the built-in index.tsx", async () => {
    // Set directly: the subject is entry resolution, not delivery.
    h.bundler.parsedPackageJSON = GENERATED as never;
    expect(await h.bundler.resolveEntryPoint()).toBe(underAppRoot('/index.tsx'));
  });

  it('a declared entry that exists wins over the built-in index.tsx', async () => {
    await fs.promises.mkdir(underAppRoot('/src'), { recursive: true });
    await fs.promises.writeFile(underAppRoot('/src/main.ts'), 'export default 1;');
    h.bundler.parsedPackageJSON = { ...GENERATED, main: 'src/main.ts' } as never;
    expect(await h.bundler.resolveEntryPoint()).toBe(underAppRoot('/src/main.ts'));
  });
});
