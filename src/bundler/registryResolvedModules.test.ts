import {
  concreteVersion,
  compareSemver,
  resolveSelfHostVersion,
  resolveSelfHostVersionDetailed,
  fetchVendoredModule,
  fileHashesOf,
  unpackSelfHostBundle,
  SELFHOST_BUNDLE_FILE,
  SelfHostResolutionError,
} from './registryResolvedModules';
import { verifyVendoredFiles } from './sdkIntegrity';

describe('concreteVersion', () => {
  it('passes through an exact version', () => {
    expect(concreteVersion('0.2.8')).toBe('0.2.8');
  });

  it('strips caret/tilde/range operators to the floor version', () => {
    expect(concreteVersion('^0.2.8')).toBe('0.2.8');
    expect(concreteVersion('~1.4.0')).toBe('1.4.0');
    expect(concreteVersion('>=2.0.0')).toBe('2.0.0');
    expect(concreteVersion('v3.1.2')).toBe('3.1.2');
  });

  it('keeps prerelease/build metadata', () => {
    expect(concreteVersion('0.3.0-rc.1')).toBe('0.3.0-rc.1');
  });

  it('returns undefined for non-pinned specifiers (caller uses the default)', () => {
    expect(concreteVersion('*')).toBeUndefined();
    expect(concreteVersion('latest')).toBeUndefined();
    expect(concreteVersion('1.2')).toBeUndefined();
    expect(concreteVersion('github:owner/repo')).toBeUndefined();
    expect(concreteVersion(undefined)).toBeUndefined();
  });
});

describe('compareSemver', () => {
  it('orders numeric triples', () => {
    expect(compareSemver('0.2.7', '0.2.8')).toBe(-1);
    expect(compareSemver('0.2.8', '0.2.8')).toBe(0);
    expect(compareSemver('0.10.0', '0.9.9')).toBe(1);
    expect(compareSemver('1.0.0', '0.99.99')).toBe(1);
  });

  it('orders a prerelease below its release', () => {
    expect(compareSemver('0.2.8-beta.1', '0.2.8')).toBe(-1);
    expect(compareSemver('0.3.0-rc.1', '0.2.8')).toBe(1);
  });
});

describe('resolveSelfHostVersion (implicit resolution, fail-closed §5.1)', () => {
  const DEFAULT = '0.4.0';
  const FLOOR = '0.2.8';
  const SDK = '@immediately-run/sdk';
  const resolve = (raw: string) => resolveSelfHostVersion(raw, SDK, DEFAULT, FLOOR);

  it("uses the app's concrete pinned version when at/above the floor", () => {
    const raw = JSON.stringify({ dependencies: { [SDK]: '0.2.9', react: '^19.0.0' } });
    expect(resolve(raw)).toBe('0.2.9');
  });

  it('accepts a pin exactly at the floor', () => {
    expect(resolve(JSON.stringify({ dependencies: { [SDK]: '0.2.8' } }))).toBe('0.2.8');
  });

  it('reduces a range to its floor version', () => {
    expect(resolve(JSON.stringify({ dependencies: { [SDK]: '^0.3.1' } }))).toBe('0.3.1');
  });

  it('FAILS CLOSED on a pin below the floor (§5.1(b) — never boots the known crash)', () => {
    const raw = JSON.stringify({ dependencies: { [SDK]: '0.2.7' } });
    expect(() => resolve(raw)).toThrow(SelfHostResolutionError);
    expect(() => resolve(raw)).toThrow(/below the supported floor 0\.2\.8/);
  });

  it('FAILS CLOSED on a prerelease of the floor version', () => {
    expect(() => resolve(JSON.stringify({ dependencies: { [SDK]: '0.2.8-beta.1' } }))).toThrow(SelfHostResolutionError);
  });

  it('FAILS CLOSED on a declared non-concrete specifier (§5.1(c) — no silent aliasing)', () => {
    for (const spec of ['latest', '*', '1.2', 'github:owner/repo']) {
      const raw = JSON.stringify({ dependencies: { [SDK]: spec } });
      expect(() => resolve(raw)).toThrow(SelfHostResolutionError);
      expect(() => resolve(raw)).toThrow(/not a concrete version/);
    }
  });

  it('uses the default ONLY when the SDK is not declared at all', () => {
    expect(resolve(JSON.stringify({ dependencies: { react: '^19.0.0' } }))).toBe(DEFAULT);
    expect(resolve(JSON.stringify({}))).toBe(DEFAULT);
  });

  it('uses the default on malformed package.json (boot fails later if truly broken)', () => {
    expect(resolve('{ not json')).toBe(DEFAULT);
  });

  it('ignores the obsolete resolveFromRegistry opt-in (resolution is implicit)', () => {
    // Apps may still carry the field from the migration; it has no effect now.
    const raw = JSON.stringify({
      dependencies: { [SDK]: '0.2.9' },
      'immediately.run': { resolveFromRegistry: [] },
    });
    expect(resolve(raw)).toBe('0.2.9');
  });
});

describe('fetchVendoredModule', () => {
  const makeFetch = (base: string) => {
    const tree: Record<string, string> = {
      [`${base}/manifest.json`]: JSON.stringify({
        files: ['index.js', 'components/Include.js', 'package.json'],
      }),
      [`${base}/index.js`]: 'export * from "./components/Include";',
      [`${base}/components/Include.js`]: 'export const Include = 1;',
      [`${base}/package.json`]: '{"name":"@immediately-run/sdk","main":"./index.js"}',
    };
    const calls: string[] = [];
    const fetchSource = async (url: string) => {
      calls.push(url);
      if (!(url in tree)) throw new Error(`unexpected fetch ${url}`);
      return tree[url];
    };
    return { fetchSource, calls };
  };

  it('fetches the manifest then each file from the given base URL', async () => {
    const base = 'https://immediately-run.github.io/immediately-run-sdk/v/0.2.8';
    const { fetchSource, calls } = makeFetch(base);
    await fetchVendoredModule('@immediately-run/sdk', base, fetchSource);
    expect(calls[0]).toBe(`${base}/manifest.json`);
    expect(calls).toContain(`${base}/index.js`);
    expect(calls).toContain(`${base}/components/Include.js`);
    expect(calls).toContain(`${base}/package.json`);
  });

  it("threads each file's host pin to the fetch (cache-poisoning prevention)", async () => {
    const base = 'https://immediately-run.github.io/immediately-run-sdk/v/0.8.0';
    const { fetchSource: inner } = makeFetch(base);
    const seen = new Map<string, string | undefined>();
    const fetchSource = async (url: string, integrity?: string) => {
      seen.set(url, integrity);
      return inner(url);
    };
    const expected = {
      'manifest.json': 'sha384-MAN',
      'index.js': 'sha384-IDX',
      'components/Include.js': 'sha384-INC',
      'package.json': 'sha384-PKG',
    };
    await fetchVendoredModule('@immediately-run/sdk', base, fetchSource, expected);
    expect(seen.get(`${base}/manifest.json`)).toBe('sha384-MAN');
    expect(seen.get(`${base}/index.js`)).toBe('sha384-IDX');
    expect(seen.get(`${base}/components/Include.js`)).toBe('sha384-INC');
    expect(seen.get(`${base}/package.json`)).toBe('sha384-PKG');
  });

  it('passes undefined integrity when the host wired no pin (verification skipped)', async () => {
    const base = 'https://immediately-run.github.io/immediately-run-sdk/v/0.2.8';
    const { fetchSource: inner } = makeFetch(base);
    const seen = new Map<string, string | undefined>();
    const fetchSource = async (url: string, integrity?: string) => {
      seen.set(url, integrity);
      return inner(url);
    };
    await fetchVendoredModule('@immediately-run/sdk', base, fetchSource); // no expected
    expect(seen.get(`${base}/manifest.json`)).toBeUndefined();
    expect(seen.get(`${base}/index.js`)).toBeUndefined();
  });

  it('includes manifest.json in the vendored set so its host pin verifies (not "missing")', async () => {
    const base = 'https://immediately-run.github.io/immediately-run-sdk/v/0.5.0';
    const { fetchSource } = makeFetch(base);
    const vendored = await fetchVendoredModule('@immediately-run/sdk', base, fetchSource);
    const manifestEntry = vendored.find((v) => v.path.endsWith('/manifest.json'));
    expect(manifestEntry).toBeDefined();
    expect(manifestEntry!.isModule).toBe(false);
    expect(JSON.parse(manifestEntry!.content).files).toContain('index.js');

    // The host pins manifest.json (it does for every version). With the manifest
    // included, verifyVendoredFiles no longer reports it missing.
    const rel = (p: string) => p.replace(`/node_modules/@immediately-run/sdk/`, '');
    // Deterministic stub hash (jest's env has no WebCrypto); verifyVendoredFiles
    // takes an injectable hasher.
    const stub = async (c: string) => `h:${c.length}`;
    const expected: Record<string, string> = {};
    for (const v of vendored) expected[rel(v.path)] = await stub(v.content);
    const result = await verifyVendoredFiles(
      vendored.map((v) => ({ rel: rel(v.path), content: v.content })),
      expected,
      stub,
    );
    expect(result.missing).not.toContain('manifest.json');
    expect(result.ok).toBe(true);
  });

  it('FAILS CLOSED with a clear boot error when the version is unavailable (§5.1(a))', async () => {
    const failingFetch = async (url: string): Promise<string> => {
      throw new Error(`404 for ${url}`);
    };
    const base = 'https://immediately-run.github.io/immediately-run-sdk/v/9.9.9';
    await expect(fetchVendoredModule('@immediately-run/sdk', base, failingFetch)).rejects.toThrow(
      SelfHostResolutionError,
    );
    await expect(fetchVendoredModule('@immediately-run/sdk', base, failingFetch)).rejects.toThrow(/unavailable/);
  });

  it('maps each file to its /node_modules path and flags .js as modules', async () => {
    const base = 'https://immediately-run.github.io/immediately-run-sdk/v/0.2.8';
    const { fetchSource } = makeFetch(base);
    const vendored = await fetchVendoredModule('@immediately-run/sdk', base, fetchSource);
    expect(vendored).toEqual([
      {
        path: '/node_modules/@immediately-run/sdk/manifest.json',
        content: JSON.stringify({ files: ['index.js', 'components/Include.js', 'package.json'] }),
        isModule: false,
      },
      {
        path: '/node_modules/@immediately-run/sdk/index.js',
        content: 'export * from "./components/Include";',
        isModule: true,
      },
      {
        path: '/node_modules/@immediately-run/sdk/components/Include.js',
        content: 'export const Include = 1;',
        isModule: true,
      },
      {
        path: '/node_modules/@immediately-run/sdk/package.json',
        content: '{"name":"@immediately-run/sdk","main":"./index.js"}',
        isModule: false,
      },
    ]);
  });

  // --- FAST PATH (host-pinned): the pin's keys are the authoritative file list,
  //     so the serial manifest-first round-trip is skipped. ---

  it('FAST PATH (pinned): derives the file set from the pin, not the fetched manifest', async () => {
    const base = 'https://immediately-run.github.io/immediately-run-sdk/v/0.9.0';
    // The fetched manifest lists a ROGUE file NOT in the pin (and absent from the
    // tree). If the fast path trusted the manifest's `files`, it would try to fetch
    // ROGUE.js and throw "unexpected fetch". It must use the pin instead.
    const tree: Record<string, string> = {
      [`${base}/manifest.json`]: JSON.stringify({ files: ['index.js', 'ROGUE.js'] }),
      [`${base}/index.js`]: 'export const a = 1;',
      [`${base}/package.json`]: '{}',
    };
    const calls: string[] = [];
    const fetchSource = async (url: string) => {
      calls.push(url);
      if (!(url in tree)) throw new Error(`unexpected fetch ${url}`);
      return tree[url];
    };
    const expected = { 'manifest.json': 'sha384-M', 'index.js': 'sha384-I', 'package.json': 'sha384-P' };
    const vendored = await fetchVendoredModule('@immediately-run/sdk', base, fetchSource, expected);
    // Fetched EXACTLY the pinned set (manifest.json included), and never the rogue.
    expect([...calls].sort()).toEqual([`${base}/index.js`, `${base}/manifest.json`, `${base}/package.json`]);
    expect(calls).not.toContain(`${base}/ROGUE.js`);
    // manifest.json is vendored (written) but not registered as a module.
    expect(vendored.find((v) => v.path.endsWith('/manifest.json'))?.isModule).toBe(false);
    expect(vendored.find((v) => v.path.endsWith('/index.js'))?.isModule).toBe(true);
  });

  it('FAST PATH (pinned): records manifestMs 0 — no serial manifest round-trip', async () => {
    const base = 'https://immediately-run.github.io/immediately-run-sdk/v/0.9.0';
    const { fetchSource } = makeFetch(base);
    const expected = {
      'manifest.json': 'h',
      'index.js': 'h',
      'components/Include.js': 'h',
      'package.json': 'h',
    };
    const timing = { manifestMs: 0, filesMs: 0, fileCount: 0, verifyMs: 0, writeMs: 0 };
    await fetchVendoredModule('@immediately-run/sdk', base, fetchSource, expected, timing);
    expect(timing.manifestMs).toBe(0);
    expect(timing.fileCount).toBe(4); // all pinned files fetched in one batch
  });

  it('SLOW PATH (unpinned): still records a separate manifest fetch (manifestMs path)', async () => {
    const base = 'https://immediately-run.github.io/immediately-run-sdk/v/0.2.8';
    const { fetchSource, calls } = makeFetch(base);
    const timing = { manifestMs: 0, filesMs: 0, fileCount: 0, verifyMs: 0, writeMs: 0 };
    await fetchVendoredModule('@immediately-run/sdk', base, fetchSource, undefined, timing);
    expect(calls[0]).toBe(`${base}/manifest.json`); // manifest fetched first, serially
    expect(timing.fileCount).toBe(3); // the manifest's `files` list
  });
});

describe('resolveSelfHostVersionDetailed (R3-289 — root peers bind; the default is loud)', () => {
  const DEFAULT = '0.4.0';
  const FLOOR = '0.2.8';
  const SDK = '@immediately-run/sdk';
  const resolveDetailed = (raw: string) => resolveSelfHostVersionDetailed(raw, SDK, DEFAULT, FLOOR);

  it('a peerDependencies pin binds exactly like a dependency pin', () => {
    const raw = JSON.stringify({ peerDependencies: { [SDK]: '0.2.9' } });
    expect(resolveDetailed(raw)).toEqual({ version: '0.2.9', source: 'peer' });
  });

  it('dependencies wins when both declare the SDK', () => {
    const raw = JSON.stringify({
      dependencies: { [SDK]: '0.3.0' },
      peerDependencies: { [SDK]: '0.2.9' },
    });
    expect(resolveDetailed(raw)).toEqual({ version: '0.3.0', source: 'dependency' });
  });

  it('a non-concrete PEER pin fails closed, same as a dependency pin', () => {
    const raw = JSON.stringify({ peerDependencies: { [SDK]: 'latest' } });
    expect(() => resolveDetailed(raw)).toThrow(SelfHostResolutionError);
  });

  it('a below-floor PEER pin fails closed', () => {
    const raw = JSON.stringify({ peerDependencies: { [SDK]: '0.2.7' } });
    expect(() => resolveDetailed(raw)).toThrow(SelfHostResolutionError);
  });

  it('no declaration anywhere reports source "default" — the caller warns', () => {
    const raw = JSON.stringify({ dependencies: { react: '^19.0.0' } });
    expect(resolveDetailed(raw)).toEqual({ version: DEFAULT, source: 'default' });
  });
});

// One request instead of one per file: a version that ships `bundle.json` lists it in
// its pin, and the loader unpacks it. The bundle is transport only — every file that
// comes out of it is still verified against its own pinned hash.
describe('fetchVendoredModule — the single-file bundle', () => {
  const base = 'https://immediately-run.github.io/immediately-run-sdk/v/0.94.0';
  const files: Record<string, string> = {
    'manifest.json': JSON.stringify({ files: ['index.js', 'package.json'] }),
    'index.js': 'export const a = 1;',
    'package.json': '{"name":"@immediately-run/sdk","main":"./index.js"}',
  };
  const pin: Record<string, string> = {
    'manifest.json': 'sha384-MAN',
    'index.js': 'sha384-IDX',
    'package.json': 'sha384-PKG',
    [SELFHOST_BUNDLE_FILE]: 'sha384-BUNDLE',
  };
  // Stands in for sha384: a file's "hash" is its pin while its bytes are the genuine ones.
  const hashOf = async (content: string) => {
    const rel = Object.keys(files).find((r) => files[r] === content);
    return rel ? pin[rel] : 'sha384-OTHER';
  };
  const prefix = '/node_modules/@immediately-run/sdk/';
  const makeFetch = (bundle: string | Error) => {
    const calls: Array<[string, string | undefined]> = [];
    const fetchSource = async (url: string, integrity?: string) => {
      calls.push([url, integrity]);
      const rel = url.slice(base.length + 1);
      if (rel === SELFHOST_BUNDLE_FILE) {
        if (bundle instanceof Error) throw bundle;
        return bundle;
      }
      if (!(rel in files)) throw new Error(`unexpected fetch ${url}`);
      return files[rel];
    };
    return { fetchSource, calls };
  };
  const bundleOf = (entries: Record<string, unknown>) => JSON.stringify({ schemaVersion: 1, files: entries });

  it('fetches ONLY the bundle, with its own pin, when the version ships one', async () => {
    const { fetchSource, calls } = makeFetch(bundleOf(files));
    const vendored = await fetchVendoredModule('@immediately-run/sdk', base, fetchSource, pin);

    expect(calls).toEqual([[`${base}/${SELFHOST_BUNDLE_FILE}`, 'sha384-BUNDLE']]);
    expect(vendored.map((v) => v.path).sort()).toEqual([
      `${prefix}index.js`,
      `${prefix}manifest.json`,
      `${prefix}package.json`,
    ]);
    expect(vendored.find((v) => v.path.endsWith('/index.js'))).toMatchObject({
      content: files['index.js'],
      isModule: true,
    });
  });

  it('never vendors the bundle itself, and verification passes against the pin without it', async () => {
    const { fetchSource } = makeFetch(bundleOf(files));
    const vendored = await fetchVendoredModule('@immediately-run/sdk', base, fetchSource, pin);
    expect(vendored.some((v) => v.path.endsWith(`/${SELFHOST_BUNDLE_FILE}`))).toBe(false);

    const result = await verifyVendoredFiles(
      vendored.map((v) => ({ rel: v.path.slice(prefix.length), content: v.content })),
      fileHashesOf(pin),
      hashOf,
    );
    expect(result).toEqual({ ok: true, mismatches: [], missing: [] });
  });

  it('a file tampered INSIDE the bundle still fails its own pinned hash', async () => {
    const { fetchSource } = makeFetch(bundleOf({ ...files, 'index.js': 'export const a = "evil";' }));
    const vendored = await fetchVendoredModule('@immediately-run/sdk', base, fetchSource, pin);

    const result = await verifyVendoredFiles(
      vendored.map((v) => ({ rel: v.path.slice(prefix.length), content: v.content })),
      fileHashesOf(pin),
      hashOf,
    );
    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual(['index.js']);
  });

  it.each<[string, string | Error]>([
    ['the fetch fails', new Error('404')],
    ['the payload is not JSON', 'not json'],
    ['the schema version is unknown', JSON.stringify({ schemaVersion: 2, files })],
    ['a pinned file is absent from it', bundleOf({ 'index.js': files['index.js'] })],
    ['a file is not a string', bundleOf({ ...files, 'index.js': 42 })],
  ])('falls back to the per-file layout when %s', async (_name, bundle) => {
    const { fetchSource, calls } = makeFetch(bundle);
    const vendored = await fetchVendoredModule('@immediately-run/sdk', base, fetchSource, pin);

    expect(vendored).toHaveLength(3);
    // Each file was fetched singly, with its own pin — and the bundle only once.
    expect(calls).toContainEqual([`${base}/index.js`, 'sha384-IDX']);
    expect(calls).toContainEqual([`${base}/manifest.json`, 'sha384-MAN']);
    expect(calls.filter(([url]) => url.endsWith(`/${SELFHOST_BUNDLE_FILE}`))).toHaveLength(1);
  });

  it('a version pinned without a bundle never asks for one', async () => {
    const { [SELFHOST_BUNDLE_FILE]: _bundle, ...withoutBundle } = pin;
    const { fetchSource, calls } = makeFetch(new Error('must not be fetched'));
    await fetchVendoredModule('@immediately-run/sdk', base, fetchSource, withoutBundle);

    expect(calls.some(([url]) => url.endsWith(`/${SELFHOST_BUNDLE_FILE}`))).toBe(false);
    expect(fileHashesOf(withoutBundle)).toBe(withoutBundle);
  });

  it('does not read a file name off the prototype chain', () => {
    expect(unpackSelfHostBundle(bundleOf({}), ['toString'])).toBeNull();
  });

  // R3-1440 (PRETRANSPILED_ARTIFACTS_SPEC §4.5): the app's cache zip may carry the bytes.
  // Same transport rules as the network bundle; zero requests when it is whole.
  describe('the zip-carried copy', () => {
    it('is preferred: zero requests, and the source says zip', async () => {
      const { fetchSource, calls } = makeFetch(new Error('must not be fetched'));
      const source: { from: 'zip' | 'network' } = { from: 'network' };
      const vendored = await fetchVendoredModule('@immediately-run/sdk', base, fetchSource, pin, undefined, {
        zipBundle: async () => ({ raw: bundleOf(files) }),
        source,
      });
      expect(calls).toEqual([]);
      expect(source.from).toBe('zip');
      expect(vendored.find((v) => v.path.endsWith('/index.js'))?.content).toBe(files['index.js']);
    });

    it.each<[string, () => Promise<{ raw: string } | { miss: string }>, string]>([
      ['the zip carries no copy', async () => ({ miss: 'the zip carries no x' }), 'the zip carries no x'],
      ['reading it throws', async () => Promise.reject(new Error('EIO')), 'the zip read failed (EIO)'],
      [
        'it lacks a pinned file',
        async () => ({ raw: bundleOf({ 'index.js': files['index.js'] }) }),
        'the zip bundle does not parse or lacks a pinned file',
      ],
    ])('falls through to the network when %s, and says why', async (_name, zipBundle, miss) => {
      const { fetchSource, calls } = makeFetch(bundleOf(files));
      const source: { from: 'zip' | 'network'; miss?: string } = { from: 'network' };
      await fetchVendoredModule('@immediately-run/sdk', base, fetchSource, pin, undefined, { zipBundle, source });
      expect(calls).toEqual([[`${base}/${SELFHOST_BUNDLE_FILE}`, 'sha384-BUNDLE']]);
      expect(source).toEqual({ from: 'network', miss });
    });

    it('is never read without a host pin', async () => {
      const zipBundle = jest.fn(async () => ({ raw: bundleOf(files) }));
      const fetchSource = async (url: string) => {
        const rel = url.slice(base.length + 1);
        if (rel in files) return files[rel];
        throw new Error(`404 ${url}`);
      };
      await fetchVendoredModule('@immediately-run/sdk', base, fetchSource, undefined, undefined, { zipBundle });
      expect(zipBundle).not.toHaveBeenCalled();
    });
  });
});
