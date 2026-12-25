import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { CONTRIBUTE_MANIFEST_PATH } from '@immediately-run/platform-constants';

import { ARTIFACTS_DIR } from './artifactIndex';
import { getEmbeddedToolchain } from './embeddedToolchain';
import {
  createBundlerHarness,
  lastMetadataOf,
  mountInMemoryFs,
  type BundlerHarness,
} from '../testHarness/bundlerHarness';

// R3-1354 — the frontmatter sidecar is refused when its root's artifact index carries another
// toolchain's stamp (MDX_CONTENT_COLLECTIONS_SPEC §4, fall-through). Its rows are what that
// toolchain's parser returned, so seeding them makes a cached boot disagree with a live scan.
//
// The zip is a real one, written by CLI 0.13.0 with transpiler 0.9.1
// (fixtures/sidecar-cli-0.13.0/README.md). Its row for the list page is the disagreement: today's
// parser rejects that block, so a live scan writes a row that says so (R3-1352) and the stale
// `{ excerpt }` row would hide it.

type Zip = Record<string, string>;
const ZIP: Zip = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'sidecar-cli-0.13.0', 'zip-entries.json'), 'utf8'),
);
const INDEX = `${ARTIFACTS_DIR}/index.json`;
const MOUNT = '/mnt/wiki';

/** The same zip with its index stamped by this runtime's own toolchain. */
const restamped = (zip: Zip): Zip => {
  const index = JSON.parse(zip[INDEX]);
  return {
    ...zip,
    [INDEX]: JSON.stringify({ ...index, toolchain: { ...index.toolchain, ...getEmbeddedToolchain() } }),
  };
};
/** The same zip with an index that is there but does not parse. */
const withIndex = (zip: Zip, index: string): Zip => ({ ...zip, [INDEX]: index });
const UNREADABLE: [string, string][] = [
  ['is of a later schema', JSON.stringify({ ...JSON.parse(ZIP[INDEX]), schemaVersion: 2 })],
  ['has a malformed entry', JSON.stringify({ ...JSON.parse(ZIP[INDEX]), files: { 'src/App.tsx': {} } })],
  ['is truncated', ZIP[INDEX].slice(0, -20)],
];
/** The same zip as `cache-zip --no-artifacts` writes it: a sidecar and no stamp. */
const withoutIndex = (zip: Zip): Zip =>
  Object.fromEntries(Object.entries(zip).filter(([path]) => path !== INDEX && !path.includes('/transpiled/')));

const withCode = (code: string): Error => Object.assign(new Error(code), { code });
/** What one read rejects with when it fails in passing. */
const PASSING_FAILURES: [string, Error][] = [
  ['a TypeError', new TypeError('Cannot perform Construct on a detached ArrayBuffer')],
  ['EIO', withCode('EIO')],
  ['ETIMEDOUT', withCode('ETIMEDOUT')],
];

const SEEDED_LIST = { excerpt: '\nThe teaser.\n\n' };
const LIVE_LIST = { frontmatterRejected: expect.objectContaining({ kind: 'not-a-map' }) };
const SEEDED_POST = { title: 'Hello', tags: ['a'] };
/** A live read adds `headings`, which no sidecar row carries. */
const LIVE_POST = { ...SEEDED_POST, headings: [{ id: 'hello', text: 'Hello', depth: 1 }] };

describe('R3-1354 — the sidecar honours its root’s toolchain stamp', () => {
  let h: BundlerHarness;
  let warn: jest.SpyInstance;
  let unmount: (() => void) | null = null;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => {
    warn.mockRestore();
    unmount?.();
    unmount = null;
    await h.teardown();
  });
  const said = () =>
    warn.mock.calls.map((c) => c.join(' ')).filter((line) => line.includes('cannot be tied to this toolchain'));
  /** Reject the first read of `target` with `err`; every other read is real. */
  const failFirstRead = (target: string, err: Error): { failed: boolean } => {
    const { fs } = h.bundler;
    const readFile = fs.readFileAsync.bind(fs);
    const read = { failed: false };
    jest.spyOn(fs, 'readFileAsync').mockImplementation((path) => {
      if (read.failed || path !== target) return readFile(path);
      read.failed = true;
      return Promise.reject(err);
    });
    return read;
  };

  it('a mismatched stamp seeds no /app row: the tree is live-scanned, and the log says why', async () => {
    h = await createBundlerHarness(ZIP);
    await h.bundler.preloadMDXMetadata();

    const meta = lastMetadataOf(h);
    expect(meta.get('/app/content/list.mdx')).toEqual(LIVE_LIST);
    expect(meta.get('/app/content/post.mdx')).toEqual(LIVE_POST);
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain('version: zip 0.9.1');
    // An old CLI is no sign of tampering, so the parent persists no distrust mark.
    expect(h.sentMessages.find((m) => m.type === 'artifact-distrust')).toBeUndefined();
  });

  it('the same sidecar under a matching stamp seeds its rows, with no scan', async () => {
    h = await createBundlerHarness(restamped(ZIP));
    await h.bundler.preloadMDXMetadata();

    const meta = lastMetadataOf(h);
    expect(meta.get('/app/content/list.mdx')).toEqual(SEEDED_LIST);
    expect(meta.get('/app/content/post.mdx')).toEqual(SEEDED_POST);
    expect(said()).toEqual([]);
  });

  it('a sidecar with no index has no stamp to compare, and seeds', async () => {
    h = await createBundlerHarness(withoutIndex(ZIP));
    await h.bundler.preloadMDXMetadata();

    expect(lastMetadataOf(h).get('/app/content/post.mdx')).toEqual(SEEDED_POST);
    expect(said()).toEqual([]);
  });

  it.each(UNREADABLE)('an index that %s proves no stamp: its rows are not seeded', async (_, index) => {
    h = await createBundlerHarness(withIndex(ZIP, index));
    await h.bundler.preloadMDXMetadata();

    expect(lastMetadataOf(h).get('/app/content/list.mdx')).toEqual(LIVE_LIST);
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain('artifact index cannot be read');
  });

  it.each(PASSING_FAILURES)(
    'an index whose read fails with %s proves no stamp: its rows are not seeded',
    async (_, err) => {
      h = await createBundlerHarness(ZIP);
      const read = failFirstRead(`/app/${INDEX}`, err);
      await h.bundler.preloadMDXMetadata();

      expect(read.failed).toBe(true);
      expect(lastMetadataOf(h).get('/app/content/list.mdx')).toEqual(LIVE_LIST);
      expect(said()).toHaveLength(1);
      expect(said()[0]).toContain('artifact index cannot be read');
    },
  );

  it('an index already known to be missing is as absent as on its first read', async () => {
    h = await createBundlerHarness(withoutIndex(ZIP));
    await expect(h.bundler.fs.readFileAsync(`/app/${INDEX}`)).rejects.toThrow();
    await h.bundler.preloadMDXMetadata();

    expect(lastMetadataOf(h).get('/app/content/post.mdx')).toEqual(SEEDED_POST);
    expect(said()).toEqual([]);
  });

  it('a mount with an unreadable index seeds nothing and is named', async () => {
    h = await createBundlerHarness(restamped(ZIP));
    unmount = await mountInMemoryFs(MOUNT, withIndex(restamped(ZIP), '{'));
    h.bundler.artifactStore.addRoot(MOUNT);
    await h.bundler.preloadMDXMetadata();

    expect([...lastMetadataOf(h).keys()].filter((key) => key.startsWith(MOUNT))).toEqual([]);
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain(`for root ${MOUNT}`);
  });

  it('a stale mount seeds nothing and is named, while /app keeps its rows', async () => {
    h = await createBundlerHarness(restamped(ZIP));
    unmount = await mountInMemoryFs(MOUNT, ZIP);
    h.bundler.artifactStore.addRoot(MOUNT);
    await h.bundler.preloadMDXMetadata();

    const meta = lastMetadataOf(h);
    expect([...meta.keys()].filter((key) => key.startsWith(MOUNT))).toEqual([]);
    expect(meta.get('/app/content/post.mdx')).toEqual(SEEDED_POST);
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain(`for root ${MOUNT}`);
  });

  it('a stale /app does not cost a current mount its rows', async () => {
    h = await createBundlerHarness(ZIP);
    unmount = await mountInMemoryFs(MOUNT, restamped(ZIP));
    h.bundler.artifactStore.addRoot(MOUNT);
    await h.bundler.preloadMDXMetadata();

    expect(lastMetadataOf(h).get(`${MOUNT}/content/post.mdx`)).toEqual(SEEDED_POST);
    expect(lastMetadataOf(h).get('/app/content/post.mdx')).toEqual(LIVE_POST);
  });

  it('the store reports a stale root apart from an unusable one, and reads its index once', async () => {
    h = await createBundlerHarness(ZIP);
    const read = jest.spyOn(h.bundler.fs, 'readFileAsync');
    const ctx = { dirtySet: new Set<string>(), writableLayer: new Set<string>() };
    const metadata = await h.bundler.artifactStore.seedMdxMetadata(ctx);
    const artifacts = await h.bundler.artifactStore.seed(ctx);

    expect(metadata.staleToolchain).toMatchObject({ stamped: { version: '0.9.1' } });
    expect(metadata.unusable).toBeUndefined();
    // One stamp, one verdict, for both halves of the section.
    expect(artifacts.stampMismatches).toEqual([{ root: '/app', mismatch: metadata.staleToolchain }]);
    expect(read.mock.calls.filter(([path]) => path === `/app/${INDEX}`)).toHaveLength(1);
  });

  // IR-261 — the rows are checked against the manifest's hashes, so without it none can be used.
  describe('a sidecar whose manifest is not there to check it', () => {
    const MANIFEST = CONTRIBUTE_MANIFEST_PATH;
    const { [MANIFEST]: _manifest, ...WITHOUT_MANIFEST } = restamped(ZIP);
    const warned = () => warn.mock.calls.map((c) => c.join(' ')).filter((line) => line.includes('metadata sidecar'));
    const expectLiveScan = (reason: string) => {
      const meta = lastMetadataOf(h);
      expect(meta.get('/app/content/list.mdx')).toEqual(LIVE_LIST);
      expect(meta.get('/app/content/post.mdx')).toEqual(LIVE_POST);
      expect(warned()).toEqual([expect.stringContaining(`unusable (${reason})`)]);
      expect(h.sentMessages.find((m) => m.type === 'artifact-distrust')).toBeUndefined();
    };

    it.each(PASSING_FAILURES)('live-scans, and says so once, when its read fails with %s', async (_, err) => {
      h = await createBundlerHarness(restamped(ZIP));
      const read = failFirstRead(`/app/${MANIFEST}`, err);
      await h.bundler.preloadMDXMetadata();

      expect(read.failed).toBe(true);
      expectLiveScan('manifest-unreadable');
    });

    it.each([
      ['is truncated', ZIP[MANIFEST].slice(0, -20)],
      ['has no list of files', '{}'],
    ])('live-scans when it %s', async (_, manifest) => {
      h = await createBundlerHarness({ ...restamped(ZIP), [MANIFEST]: manifest });
      await h.bundler.preloadMDXMetadata();

      expectLiveScan('manifest-unreadable');
    });

    it('live-scans when it is missing', async () => {
      h = await createBundlerHarness(WITHOUT_MANIFEST);
      await h.bundler.preloadMDXMetadata();

      expectLiveScan('manifest-missing');
    });

    it('names the mount, while /app keeps its rows', async () => {
      h = await createBundlerHarness(restamped(ZIP));
      unmount = await mountInMemoryFs(MOUNT, restamped(ZIP));
      h.bundler.artifactStore.addRoot(MOUNT);
      failFirstRead(`${MOUNT}/${MANIFEST}`, withCode('EIO'));
      await h.bundler.preloadMDXMetadata();

      const meta = lastMetadataOf(h);
      expect([...meta.keys()].filter((key) => key.startsWith(MOUNT))).toEqual([]);
      expect(meta.get('/app/content/post.mdx')).toEqual(SEEDED_POST);
      expect(warned()).toEqual([expect.stringContaining(`unusable (manifest-unreadable) for root ${MOUNT}`)]);
    });

    it('seeds no compiled file, and the store names the root only when the manifest is there', async () => {
      const ctx = { dirtySet: new Set<string>(), writableLayer: new Set<string>() };
      h = await createBundlerHarness(restamped(ZIP));
      failFirstRead(`/app/${MANIFEST}`, withCode('EIO'));
      expect(await h.bundler.artifactStore.seed(ctx)).toEqual({ seeded: 0, unreadableManifests: ['/app'] });
      await h.teardown();

      h = await createBundlerHarness(WITHOUT_MANIFEST);
      expect(await h.bundler.artifactStore.seed(ctx)).toEqual({ seeded: 0 });
    });
  });
});
