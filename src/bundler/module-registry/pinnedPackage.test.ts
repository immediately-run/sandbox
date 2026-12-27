import { PLATFORM_PACKAGES } from '@immediately-run/transpiler';

import { retryFetch } from '../../utils/fetch';
import type { Bundler } from '../bundler';
import { npmTarballUrl, unpkgFileUrl } from '../moduleOrigins';
import { SelfHostResolutionError } from '../registryResolvedModules';
import { oneByteChanged, pinnedFixture, PLATFORM_FILES, type PinnedFixture } from '../testHarness/pinnedFixture';
import { ModuleRegistry } from './index';
import { bundledIndexPath, bundledPackagePath } from './bundledPackages';
import { fetchManifest, fetchModule } from './module-cdn';
import { unpackNpmTarball } from './npmTarball';
import { nativePinnedFetcher } from './pinnedPackage';

jest.mock('./module-cdn', () => ({
  ...jest.requireActual('./module-cdn'),
  fetchManifest: jest.fn(),
  fetchModule: jest.fn(),
}));
jest.mock('../../utils/fetch', () => ({
  ...jest.requireActual('../../utils/fetch'),
  retryFetch: jest.fn(),
}));
const mockedRetryFetch = retryFetch as jest.MockedFunction<typeof retryFetch>;
const cdnManifest = fetchManifest as jest.MockedFunction<typeof fetchManifest>;
const cdnModule = fetchModule as jest.MockedFunction<typeof fetchModule>;

const v = (name: keyof typeof PLATFORM_PACKAGES): string => PLATFORM_PACKAGES[name].version;
const REB = 'react-error-boundary';
const rebUrl = unpkgFileUrl(REB, v(REB), 'dist/react-error-boundary.js');
const coreJsUrl = npmTarballUrl('core-js', v('core-js'));
/** What the presets ask for in every app. */
const PLATFORM_DEPS = { react: v('react'), 'react-dom': v('react-dom'), [REB]: v(REB), 'core-js': v('core-js') };
const CDN_FORM = { f: { 'package.json': { c: '{}', d: [], t: false } }, m: [] };

describe('packages the host has hashes for (IR-150)', () => {
  let npm: PinnedFixture;
  let warn: jest.SpyInstance;
  let esm: jest.Mock;
  let resolveFallback: jest.Mock;

  beforeEach(async () => {
    npm = await pinnedFixture();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    esm = jest.fn(async () => 'export default {};\n');
    resolveFallback = jest.fn();
    cdnManifest.mockReset().mockResolvedValue([]);
    cdnModule.mockReset().mockResolvedValue(CDN_FORM);
  });
  afterEach(() => warn.mockRestore());

  /** A registry over an app zip that holds `zip`: file path → bytes. */
  const registry = (zip: Record<string, Uint8Array> = {}, hashes = npm.hashes): ModuleRegistry => {
    const read = async (path: string): Promise<Uint8Array> => {
      if (!zip[path]) throw new Error('ENOENT');
      return zip[path];
    };
    const bundler = {
      registryResolvedNames: () => new Set(),
      fs: {
        readFileAsync: async (path: string) => new TextDecoder().decode(await read(path)),
        readBytesAsync: read,
        releaseBytes: () => {},
      },
    } as unknown as Bundler;
    const reg = new ModuleRegistry(bundler, esm, undefined, undefined, resolveFallback);
    reg.setHostHashes(hashes);
    reg.setPinnedFetcher(npm.fetcher);
    return reg;
  };

  const boot = async (reg: ModuleRegistry, deps: Record<string, string> = PLATFORM_DEPS): Promise<void> => {
    await reg.fetchManifest(deps);
    await reg.preloadModules();
  };

  const zipWith = (name: keyof typeof PLATFORM_PACKAGES, bytes: Uint8Array, list = 'pinned') => ({
    [bundledIndexPath()]: new TextEncoder().encode(
      JSON.stringify({ packages: [], [list]: [{ n: name, v: v(name), path: 'copy' }] }),
    ),
    [bundledPackagePath('copy')]: bytes,
  });
  const jsonCopy = (files: Record<string, string>): Uint8Array =>
    new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, files }));

  const mismatchEvents = (): string[] =>
    warn.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('[security] sdk-integrity:mismatch'));

  it("load npm's own bytes, and never the CDN's or esm.sh's form", async () => {
    const reg = registry();
    await boot(reg);
    expect([...reg.modules.keys()].sort()).toEqual(['core-js', 'react', 'react-dom', REB, 'scheduler'].sort());
    expect(cdnModule).not.toHaveBeenCalled();
    expect(esm).not.toHaveBeenCalled();
    expect(await reg.readPinned('react', 'cjs/react.development.js')).toBe(
      PLATFORM_FILES.react['cjs/react.development.js'],
    );
    expect(await reg.readPinned('core-js', 'modules/es.array.push.js')).toBe(
      PLATFORM_FILES['core-js']['modules/es.array.push.js'],
    );
  });

  it('fetch only what a boot reads, and any other file when it is read', async () => {
    const reg = registry();
    await boot(reg);
    const extra = unpkgFileUrl('react', v('react'), 'extra.js');
    expect(npm.requested).not.toContain(extra);
    expect(npm.requested).toContain(unpkgFileUrl('react', v('react'), 'cjs/react.production.js'));
    await reg.readPinned('react', 'extra.js');
    expect(npm.requested).toContain(extra);
  });

  it("keep the platform's version when the CDN answers another one", async () => {
    cdnManifest.mockResolvedValue([
      { n: 'react', v: '19.9.9', d: 0 },
      { n: 'scheduler', v: '0.99.0', d: 1 },
    ]);
    const reg = registry();
    await boot(reg);
    expect(reg.modules.get('react')?.version).toBe(v('react'));
    expect(reg.modules.get('scheduler')?.version).toBe(v('scheduler'));
  });

  it('preloads checked copies when a fallback range resolves to platform react-dom', async () => {
    resolveFallback.mockResolvedValue({ version: v('react-dom') });
    const reg = registry();
    await boot(reg, { 'react-dom': '^19.0.0' });
    expect(resolveFallback).toHaveBeenCalledWith('react-dom', '^19.0.0');
    expect(reg.modules.get('react-dom')?.version).toBe(v('react-dom'));
    expect(reg.modules.get('scheduler')?.version).toBe(v('scheduler'));
    expect(reg.hasEsmFallback('react-dom')).toBe(false);
    expect(esm).not.toHaveBeenCalled();
    expect(npm.requested).toContain(unpkgFileUrl('react-dom', v('react-dom'), 'package.json'));
  });

  it('uses the exact resolved version in the ordinary esm.sh fallback', async () => {
    resolveFallback.mockResolvedValue({ version: '18.3.1' });
    const reg = registry();
    await boot(reg, { react: '^18.0.0' });
    expect(esm).toHaveBeenCalledWith(expect.stringContaining('/react@18.3.1?'));
    expect(reg.modules.get('react')?.version).toBe('18.3.1');
    expect(npm.requested).toEqual([]);
  });

  it("keep the platform's version when the CDN insists on a prerelease nobody asked for", async () => {
    cdnManifest.mockResolvedValue([
      { n: 'react', v: '19.4.0-canary-1', d: 0 },
      { n: 'react-dom', v: '19.4.0-canary-1', d: 0 },
      { n: 'scheduler', v: '0.29.0-canary-1', d: 1 },
    ]);
    const reg = registry();
    await boot(reg);
    expect(reg.modules.get('react')?.version).toBe(v('react'));
    expect(reg.modules.get('scheduler')?.version).toBe(v('scheduler'));
    expect(cdnManifest).toHaveBeenCalledTimes(1);
  });

  it("do not excuse another package's unrequested prerelease", async () => {
    cdnManifest.mockResolvedValue([
      { n: 'react', v: '19.4.0-canary-1', d: 0 },
      { n: 'motion', v: '2.0.0-beta.1', d: 0 },
    ]);
    await expect(boot(registry(), { react: v('react'), motion: '^1.0.0' })).rejects.toThrow('("motion"→2.0.0-beta.1)');
  });

  describe("when the CDN drops an app's range and unpkg cannot say what it means", () => {
    /** esm.sh's answer to the version question; any other URL gets a module. */
    const esmSays = (packageJSON: string): void => {
      resolveFallback.mockRejectedValue(new Error('unpkg is down'));
      esm.mockImplementation(async (url: string) =>
        url.endsWith('/package.json') ? packageJSON : 'export default {};\n',
      );
    };

    it('loads what esm.sh serves for a version the host has no hashes for', async () => {
      esmSays('{"version":"18.3.1"}');
      const reg = registry();
      await boot(reg, { react: '^18.0.0' });
      expect(esm.mock.calls[0]).toEqual(['https://esm.sh/react@^18.0.0/package.json']);
      expect(esm).toHaveBeenLastCalledWith(expect.stringContaining('/react@18.3.1?'));
      expect(reg.modules.get('react')?.version).toBe('18.3.1');
      expect(reg.deferredFailure('react')).toBeUndefined();
    });

    it("loads the checked copy when the range means the platform's version", async () => {
      esmSays(JSON.stringify({ version: v('react-dom') }));
      const reg = registry();
      await boot(reg, { 'react-dom': '^19.0.0' });
      expect(esm).toHaveBeenCalledTimes(1);
      expect(reg.modules.get('scheduler')?.version).toBe(v('scheduler'));
      expect(npm.requested).toContain(unpkgFileUrl('react-dom', v('react-dom'), 'package.json'));
    });

    it.each(['{"version":"^19.0.0"}', '{}', 'not json'])(
      'defers the package when esm.sh answers %s, and loads nothing unchecked',
      async (answer) => {
        esmSays(answer);
        const reg = registry();
        await boot(reg, { react: '^19.0.0' });
        expect(reg.deferredFailure('react')).toBeDefined();
        expect(esm).toHaveBeenCalledTimes(1);
      },
    );
  });

  it.each([
    ['a file', REB, rebUrl],
    ['a tarball', 'core-js', coreJsUrl],
  ])('one byte changed in %s stops the boot and reports it', async (_what, name, url) => {
    npm.served.set(url, oneByteChanged(npm.served.get(url)!));
    const reg = registry();
    await expect(boot(reg)).rejects.toThrow(`${name}@`);
    expect(() => reg.assertIntegrity()).toThrow(SelfHostResolutionError);
    expect(mismatchEvents()).toEqual([`[security] sdk-integrity:mismatch ${name}`]);
    // A declared package that fails to load is otherwise deferred to its import (R3-1383).
    expect(reg.deferredFailure(name)).toBeUndefined();
  });

  it('one byte changed in a file read later is refused too', async () => {
    const url = unpkgFileUrl('react', v('react'), 'extra.js');
    npm.served.set(url, oneByteChanged(npm.served.get(url)!));
    const reg = registry();
    await boot(reg);
    expect(() => reg.assertIntegrity()).not.toThrow();
    await expect(reg.readPinned('react', 'extra.js')).rejects.toThrow('failed integrity verification (extra.js)');
    expect(() => reg.assertIntegrity()).toThrow('react@');
  });

  it('a request that fails is tried again by the next read, and is not a mismatch', async () => {
    const url = unpkgFileUrl('react', v('react'), 'extra.js');
    const bytes = npm.served.get(url)!;
    npm.served.delete(url);
    const reg = registry();
    await boot(reg);
    await expect(reg.readPinned('react', 'extra.js')).rejects.toThrow('HTTP 404');
    expect(() => reg.assertIntegrity()).not.toThrow();
    npm.served.set(url, bytes);
    expect(await reg.readPinned('react', 'extra.js')).toBe(PLATFORM_FILES.react['extra.js']);
  });

  it('an undeclared import of one loads the hashed copy, not the esm.sh rescue', async () => {
    cdnManifest.mockResolvedValue([{ n: 'motion', v: '1.0.0', d: 0 }]);
    cdnModule.mockResolvedValue({ f: { 'index.js': { c: '', d: ['react'], t: true } }, m: ['react'] });
    const reg = registry();
    await boot(reg, { motion: '^1.0.0' });
    expect(reg.modules.get('react')?.version).toBe(v('react'));
    expect(esm).not.toHaveBeenCalled();
  });

  describe('carried by the app zip', () => {
    it('are read from it with no request', async () => {
      const reg = registry(zipWith(REB, jsonCopy(PLATFORM_FILES[REB])));
      await boot(reg, { [REB]: v(REB) });
      expect(npm.requested).toEqual([]);
      expect(await reg.readPinned(REB, 'dist/react-error-boundary.js')).toContain('reactVersion');
    });

    it('boot a React-only app with no request for a file, its implicit peers included', async () => {
      // What `immediately cache-zip` carries for `{ react: '^19.0.0' }`.
      const names = Object.keys(PLATFORM_PACKAGES) as Array<keyof typeof PLATFORM_PACKAGES>;
      const zip = Object.fromEntries(
        names.map((name) => [
          bundledPackagePath(name),
          name === 'core-js' ? npm.served.get(coreJsUrl)! : jsonCopy(PLATFORM_FILES[name]),
        ]),
      );
      const index = { packages: [], pinned: names.map((name) => ({ n: name, v: v(name), path: name })) };
      zip[bundledIndexPath()] = new TextEncoder().encode(JSON.stringify(index));
      cdnManifest.mockResolvedValue([
        { n: 'react', v: v('react'), d: 0 },
        { n: 'react-dom', v: v('react-dom'), d: 0 },
      ]);
      const reg = registry(zip);
      const range = '^19.0.0';
      const presetDeps = { [REB]: v(REB), 'core-js': v('core-js'), 'react-refresh': v('react-refresh') };
      await boot(reg, { ...presetDeps, react: range, 'react-dom': range });
      expect([...reg.modules.keys()].sort()).toEqual([...names].sort());
      expect(npm.requested).toEqual([]);
      expect(cdnModule).not.toHaveBeenCalled();
      expect(esm).not.toHaveBeenCalled();
    });

    it('as a tarball are read from it with no request', async () => {
      const reg = registry(zipWith('core-js', npm.served.get(coreJsUrl)!));
      await boot(reg, { 'core-js': v('core-js') });
      expect(npm.requested).toEqual([]);
    });

    it.each([
      ['a file', REB, () => jsonCopy({ ...PLATFORM_FILES[REB], 'dist/react-error-boundary.js': 'evil();' })],
      ['a tarball', 'core-js', () => oneByteChanged(npm.served.get(coreJsUrl)!)],
    ] as const)('stop the boot when %s differs', async (_what, name, copy) => {
      const reg = registry(zipWith(name, copy()));
      await expect(boot(reg, { [name]: v(name) })).rejects.toThrow('failed integrity verification');
      expect(mismatchEvents()).toEqual([`[security] sdk-integrity:mismatch ${name}`]);
    });

    it('fetches a file a valid copy does not carry', async () => {
      const { 'package.json': manifest } = PLATFORM_FILES[REB];
      await boot(registry(zipWith(REB, jsonCopy({ 'package.json': manifest }))), { [REB]: v(REB) });
      expect(npm.requested).toEqual([rebUrl]);
    });

    it('refuses to boot when an indexed copy cannot be parsed', async () => {
      const reg = registry(zipWith(REB, oneByteChanged(jsonCopy(PLATFORM_FILES[REB]))));
      await expect(boot(reg, { [REB]: v(REB) })).rejects.toThrow('failed integrity verification (zip copy)');
      expect(mismatchEvents()).toEqual([`[security] sdk-integrity:mismatch ${REB}`]);
      expect(npm.requested).toEqual([]);
    });

    it('refuses to boot when an indexed copy cannot be read', async () => {
      const { [bundledIndexPath()]: index } = zipWith(REB, jsonCopy(PLATFORM_FILES[REB]));
      const reg = registry({ [bundledIndexPath()]: index });
      await expect(boot(reg, { [REB]: v(REB) })).rejects.toThrow('failed integrity verification (zip copy)');
      expect(mismatchEvents()).toEqual([`[security] sdk-integrity:mismatch ${REB}`]);
      expect(npm.requested).toEqual([]);
    });

    it("ignore an older zip's copy, which has the CDN's form", async () => {
      const reg = registry(zipWith(REB, new Uint8Array([0x80]), 'packages'));
      await boot(reg, { [REB]: v(REB) });
      expect(npm.requested).toContain(rebUrl);
    });
  });

  describe('do not cover', () => {
    it("a version the host has no hashes for, which is the app's choice and loads as before", async () => {
      cdnManifest.mockResolvedValue([{ n: 'react', v: '18.3.1', d: 0 }]);
      const reg = registry();
      await boot(reg, { react: '^18.3.0' });
      expect(cdnModule).toHaveBeenCalledWith('react', '18.3.1');
      expect(npm.requested).toEqual([]);
    });

    it('a frame whose host sent no hashes', async () => {
      cdnManifest.mockResolvedValue([{ n: REB, v: v(REB), d: 0 }]);
      const reg = registry();
      reg.setHostHashes(undefined);
      await boot(reg, { [REB]: v(REB) });
      expect(cdnModule).toHaveBeenCalledWith(REB, v(REB));
    });
  });
});

describe('nativePinnedFetcher', () => {
  it('returns the bytes as npm serves them, and gives the cache their hash', async () => {
    const bytes = new Uint8Array([0, 0x80, 0xff]);
    mockedRetryFetch.mockResolvedValue({ arrayBuffer: async () => bytes.slice().buffer } as Response);
    expect(await nativePinnedFetcher(rebUrl, 'sha384-x')).toEqual(bytes);
    expect(mockedRetryFetch.mock.calls).toEqual([[rebUrl, expect.objectContaining({ pinnedSri: 'sha384-x' })]]);
  });
});

describe('unpackNpmTarball', () => {
  it('reads the files of a tarball by their path in the package', async () => {
    const { served } = await pinnedFixture();
    const files = await unpackNpmTarball(served.get(coreJsUrl)!);
    const text = [...files].map(([rel, bytes]) => [rel, new TextDecoder().decode(bytes)]);
    expect(Object.fromEntries(text)).toEqual(PLATFORM_FILES['core-js']);
  });
});
