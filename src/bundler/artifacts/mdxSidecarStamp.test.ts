import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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

  it('an index whose read fails in passing proves no stamp: its rows are not seeded', async () => {
    h = await createBundlerHarness(ZIP);
    const { fs } = h.bundler;
    const readFile = fs.readFileAsync.bind(fs);
    let failed = false;
    jest.spyOn(fs, 'readFileAsync').mockImplementation((path) => {
      if (failed || path !== `/app/${INDEX}`) return readFile(path);
      failed = true;
      return Promise.reject(new TypeError('Cannot perform Construct on a detached ArrayBuffer'));
    });
    await h.bundler.preloadMDXMetadata();

    expect(failed).toBe(true);
    expect(lastMetadataOf(h).get('/app/content/list.mdx')).toEqual(LIVE_LIST);
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain('artifact index cannot be read');
  });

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
});
