/**
 * esm.sh fallback source helpers (esm-fallback.ts): entry-URL construction,
 * module-graph following, specifier classification, and module synthesis.
 * The ModuleRegistry wiring that consumes these (index.ts) is tested in
 * index.test.ts.
 */
import {
  EsmFallbackFetcher,
  esmFallbackEntryUrl,
  ESM_FALLBACK_MAX_BYTES,
  ESM_FALLBACK_MAX_MODULES,
  fetchEsmFallbackGraph,
  isEsmInternal,
  nativeEsmFallbackSubpathLoader,
  nativeEsmFallbackPackageIndexLoader,
  parseBareSubpath,
  relativeFallbackPackage,
  withFallbackSubpathExports,
  EsmFallbackIndexRequired,
  synthesizeEsmFallbackModule,
} from './esm-fallback';
import { ICDNModuleFile } from './module-cdn';
import { retryFetch } from '../../utils/fetch';
import { readFileSync } from 'fs';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { transformFile } from '@immediately-run/transpiler';
import { scanCjsModule } from '../transforms/raw-cjs/scan';
import { processPackageJSON } from '../../resolver/utils/pkg-json';

jest.mock('../../utils/fetch', () => ({ retryFetch: jest.fn() }));
const mockedRetryFetch = retryFetch as jest.MockedFunction<typeof retryFetch>;

const jsonResponse = (body: string, status = 200): Response =>
  ({ ok: status >= 200 && status < 300, status, text: async () => body } as unknown as Response);

/** A recorded esm.sh module graph (scripts/record-esm-graph.mjs): the entry URL and
 *  every module reachable from it, byte-for-byte as esm.sh served it. */
interface RecordedGraph {
  entry: string;
  modules: Record<string, string>;
}
const recorded = (file: string): RecordedGraph =>
  JSON.parse(gunzipSync(readFileSync(join(__dirname, '../testHarness/fixtures/esm-sh', file))).toString('utf8'));
const replay =
  (g: RecordedGraph): EsmFallbackFetcher =>
  async (url) => {
    const body = g.modules[url];
    if (body === undefined) throw new Error(`HTTP 404 fetching ${url}`);
    return body;
  };

describe('esm.sh source helpers', () => {
  it('esmFallbackEntryUrl externalizes the resolved deps (sorted) and pins target', () => {
    expect(esmFallbackEntryUrl('lucide-react', '^1.21.0', ['react-dom', 'react'])).toBe(
      'https://esm.sh/lucide-react@^1.21.0?external=react,react-dom&target=es2022',
    );
  });

  it('isEsmInternal: esm.sh-internal vs bare specifiers', () => {
    expect(isEsmInternal('/lucide-react@1.21.0/es2022/lucide-react.mjs')).toBe(true);
    expect(isEsmInternal('https://esm.sh/x.mjs')).toBe(true);
    expect(isEsmInternal('react')).toBe(false);
    expect(isEsmInternal('react-dom/client')).toBe(false);
  });
});

describe('relative fallback package admission', () => {
  it('accepts the dependency produced by scanning the published core-js wrapper', () => {
    const code = readFileSync(
      join(__dirname, '../testHarness/fixtures/core-js/esnext-iterator-constructor.cjs.txt'),
      'utf8',
    );
    const [dependency] = scanCjsModule(code).requires;
    expect(relativeFallbackPackage(dependency, '/node_modules/core-js/modules/esnext.iterator.constructor.js')).toBe(
      'core-js',
    );
  });

  it('handles scoped packages and nested directory imports without guessing file suffixes', () => {
    expect(relativeFallbackPackage('../other', '/node_modules/@scope/pkg/lib/a.js')).toBe('@scope/pkg');
    expect(relativeFallbackPackage('./data.json', '/node_modules/pkg/lib/a.js')).toBe('pkg');
    expect(relativeFallbackPackage('./', '/node_modules/pkg/lib/a.js')).toBe('pkg');
  });

  it.each([
    ['../../other/file.js', '/node_modules/pkg/lib/a.js'],
    ['../../../private', '/node_modules/pkg/a.js'],
    ['./x.js', '/app/main.js'],
    ['./x.js', '/mnt/corpus/main.js'],
    ['/node_modules/pkg/x.js', '/node_modules/pkg/a.js'],
    ['node:fs', '/node_modules/pkg/a.js'],
    ['other/subpath', '/node_modules/pkg/a.js'],
    ['./%2e%2e/x', '/node_modules/pkg/a.js'],
    ['./x?query', '/node_modules/pkg/a.js'],
    ['./x#fragment', '/node_modules/pkg/a.js'],
    ['./..\\other', '/node_modules/pkg/a.js'],
    ['./x\0y', '/node_modules/pkg/a.js'],
    ['./x', '/node_modules/pkg/a.js?query'],
  ])('refuses outside/ambiguous coordinates %s from %s', (specifier, filename) => {
    expect(relativeFallbackPackage(specifier, filename)).toBeNull();
  });
});

describe('native fallback file index', () => {
  it('accepts the recorded real UNPKG metadata response for the staged frontmatter package', async () => {
    const metadata = readFileSync(join(__dirname, '../testHarness/fixtures/unpkg/mdx-plugins-0.8.0.meta.json'), 'utf8');
    mockedRetryFetch.mockReset();
    mockedRetryFetch.mockResolvedValueOnce(jsonResponse('{"version":"0.8.0"}'));
    mockedRetryFetch.mockResolvedValueOnce(jsonResponse(metadata));
    const index = await nativeEsmFallbackPackageIndexLoader('@immediately-run/mdx-plugins', '0.8.0');
    expect(index.version).toBe('0.8.0');
    expect(index.files['dist/frontmatter.cjs']).toBe(20820);
    expect(Object.keys(index.files)).toHaveLength(15);
    expect(mockedRetryFetch.mock.calls[1][0]).toBe('https://unpkg.com/@immediately-run/mdx-plugins@0.8.0/?meta');
  });

  let serial = 0;
  const load = async (change: (data: any) => void = () => undefined) => {
    const name = `index-fixture-${serial++}`;
    const data = {
      package: name,
      version: '1.2.3',
      prefix: '/',
      files: [
        { path: '/lib/a.js', size: 17 },
        { path: '/__proto__', size: 0 },
      ],
    };
    change(data);
    mockedRetryFetch.mockReset();
    mockedRetryFetch.mockResolvedValueOnce(jsonResponse(JSON.stringify({ version: '1.2.3' })));
    mockedRetryFetch.mockResolvedValueOnce(jsonResponse(JSON.stringify(data)));
    return nativeEsmFallbackPackageIndexLoader(name, '^1');
  };

  it('pins the file index to the resolved version and produces a prototype-free map', async () => {
    const index = await load();
    expect(index.version).toBe('1.2.3');
    expect(index.files['lib/a.js']).toBe(17);
    expect(index.files['__proto__']).toBe(0);
    expect(Object.getPrototypeOf(index.files)).toBeNull();
    expect(mockedRetryFetch.mock.calls[1][0]).toContain('@1.2.3/?meta');
  });

  it('accepts a realistic package-sized file index without fetching file contents', async () => {
    const index = await load((data) => {
      data.files = Array.from({ length: 4000 }, (_, i) => ({ path: `/modules/m${i}.js`, size: 512 }));
    });
    expect(Object.keys(index.files)).toHaveLength(4000);
    expect(mockedRetryFetch).toHaveBeenCalledTimes(2); // version + index only
  });

  it.each(['\\', '\0', '%', '?', '#'])(
    'skips URL-ambiguous file names without hiding valid files (%#)',
    async (character) => {
      const index = await load((data) => {
        data.files.push({ path: `/unsafe${character}name.js`, size: 1 });
      });
      expect(Object.keys(index.files)).toEqual(['lib/a.js', '__proto__']);
    },
  );

  it('reports a non-ok metadata response rather than accepting an empty index', async () => {
    mockedRetryFetch.mockReset();
    mockedRetryFetch.mockResolvedValueOnce(jsonResponse('{"version":"9.8.7"}'));
    mockedRetryFetch.mockResolvedValueOnce(jsonResponse('{}', 503));
    await expect(nativeEsmFallbackPackageIndexLoader('index-http-fixture', '9.8.7')).rejects.toThrow(/HTTP 503/);
  });

  it.each([
    (data: any) => {
      data.version = '2.0.0';
    },
    (data: any) => {
      data.package = 'another-package';
    },
    (data: any) => {
      data.prefix = '/subset/';
    },
    (data: any) => {
      data.files = null;
    },
    (data: any) => {
      data.files[0] = null;
    },
    (data: any) => {
      data.files[0] = 17;
    },
    (data: any) => {
      data.files[0].size = -1;
    },
    (data: any) => {
      data.files[0].size = '17';
    },
    (data: any) => {
      data.files[0].size = 1.5;
    },
    (data: any) => {
      data.files[0].size = Number.MAX_SAFE_INTEGER + 1;
    },
  ])('rejects an invalid index rather than publishing partial file metadata (%#)', async (change) => {
    await expect(load(change)).rejects.toThrow(/Invalid/);
  });
});

describe('fallback named exports preserve the synthesized root', () => {
  const synthetic = (
    synthesizeEsmFallbackModule('pkg', '^1', [{ path: 'index.js', code: 'exports.root = 1;', deps: [] }]).f[
      'package.json'
    ] as ICDNModuleFile
  ).c;

  it('adds conditional and wildcard subpaths using the normal resolver, without changing the root', () => {
    const published = JSON.stringify({
      main: './different-root.cjs',
      exports: {
        '.': { import: './different-root.js' },
        './frontmatter': { types: './types.d.ts', import: './dist/frontmatter.js', require: './dist/frontmatter.cjs' },
        './features/*': './dist/*.js',
      },
    });
    const result = JSON.parse(withFallbackSubpathExports(synthetic, published));
    expect(result.main).toBe('index.js');
    const { aliases } = processPackageJSON(result, '/node_modules/pkg');
    expect(aliases['/node_modules/pkg']).toBe('/node_modules/pkg/index.js');
    expect(aliases['/node_modules/pkg/frontmatter']).toBe('/node_modules/pkg/dist/frontmatter.cjs');
    expect(aliases['/node_modules/pkg/features/*']).toBe('/node_modules/pkg/dist/$1.js');
  });

  it.each([undefined, null, './root.js', ['./a.js'], { import: './root.js' }])(
    'leaves a root-only exports value unchanged (%#)',
    (exports) => {
      expect(withFallbackSubpathExports(synthetic, JSON.stringify({ exports }))).toBe(synthetic);
    },
  );

  it('routes named export packages through the file index before fetching a raw alias URL', async () => {
    const manifest = JSON.stringify({ version: '7.8.9', exports: { './frontmatter': './dist/frontmatter.js' } });
    mockedRetryFetch.mockReset();
    mockedRetryFetch.mockResolvedValueOnce(jsonResponse(manifest));
    await expect(nativeEsmFallbackSubpathLoader('named-index-fixture', '^7', 'frontmatter')).rejects.toBeInstanceOf(
      EsmFallbackIndexRequired,
    );
    expect(mockedRetryFetch).toHaveBeenCalledTimes(1); // no misleading /frontmatter raw URL
    mockedRetryFetch.mockResolvedValueOnce(
      jsonResponse(
        JSON.stringify({
          package: 'named-index-fixture',
          version: '7.8.9',
          prefix: '/',
          files: [{ path: '/dist/frontmatter.js', size: 17 }],
        }),
      ),
    );
    const index = await nativeEsmFallbackPackageIndexLoader('named-index-fixture', '^7');
    expect(index.packageJSON).toBe(manifest);
    expect(index.version).toBe('7.8.9');
    expect(mockedRetryFetch).toHaveBeenCalledTimes(2); // shares resolved manifest/version
  });
});

describe('parseBareSubpath — the subpath-retry predicate', () => {
  it('splits a bare subpath specifier, scoped and plain', () => {
    expect(parseBareSubpath('sql.js/dist/sql-asm.js')).toEqual({ name: 'sql.js', subpath: 'dist/sql-asm.js' });
    expect(parseBareSubpath('@scope/pkg/lib/thing.js')).toEqual({ name: '@scope/pkg', subpath: 'lib/thing.js' });
  });

  it('a bare package ROOT is not a subpath (the synthesis already covers it)', () => {
    expect(parseBareSubpath('react')).toBeNull();
    expect(parseBareSubpath('@scope/pkg')).toBeNull();
    expect(parseBareSubpath('')).toBeNull();
  });

  it('relative, absolute, node: and URL specifiers are out of scope', () => {
    expect(parseBareSubpath('./x.js')).toBeNull();
    expect(parseBareSubpath('../y.js')).toBeNull();
    expect(parseBareSubpath('/chunk.mjs')).toBeNull();
    expect(parseBareSubpath('node:fs')).toBeNull();
    expect(parseBareSubpath('https://esm.sh/x.mjs')).toBeNull();
    expect(parseBareSubpath('data:text/plain,x')).toBeNull();
  });
});

describe('fetchEsmFallbackGraph — the recorded esm.sh graphs', () => {
  // The registry's transpile: the real shared chain, at the package path.
  const transpile = async (path: string, code: string) => {
    const r = await transformFile({ path: `/node_modules/pkg/${path}`, code });
    if ('error' in r) throw new Error(r.error.message);
    return r;
  };
  // Every package file must resolve: each relative dep lands on a file of the graph,
  // its `require` is in the code, and no esm.sh-internal specifier survives.
  const assertClosed = (files: { path: string; code: string; deps: string[] }[]): void => {
    const paths = new Set(files.map((f) => f.path));
    for (const { path, code, deps } of files) {
      for (const spec of deps) {
        expect(spec.startsWith('/') || spec.startsWith('https:')).toBe(false);
        if (!spec.startsWith('.')) continue;
        expect(code).toContain(`require(${JSON.stringify(spec)})`);
        const target = new URL(spec, `file:///pkg/${path}`).pathname.replace('/pkg/', '');
        expect(paths.has(target)).toBe(true);
      }
      expect(code).not.toMatch(/require\("\/|require\("https:/);
    }
  };

  it('compiles the platform-constants graph that stopped both Spaces panels on a CDN miss', async () => {
    const g = recorded('platform-constants@0.24.0.json.gz');
    const files = await fetchEsmFallbackGraph(g.entry, replay(g), transpile);
    expect(files).toHaveLength(2);
    assertClosed(files);
    expect(files[1].code).toContain('exports.MAX_SPACE_NAME_LENGTH');
  });

  it('keeps other aliases, the default, literal text and side effects when dropping the interop export', async () => {
    const source = [
      'const flag = "export { flag as __esModule }";',
      'export { flag as default, flag as __esModule, flag as value };',
    ].join('\n');
    const [file] = await fetchEsmFallbackGraph('https://esm.sh/p', async () => source, transpile);
    expect(file.code).toContain('exports.default');
    expect(file.code).toContain('exports.value');
    expect(file.code).toContain('export { flag as __esModule }');
    const [only] = await fetchEsmFallbackGraph(
      'https://esm.sh/p',
      async () => 'export { flag as "__esModule" } from "side-effect";',
      transpile,
    );
    expect(only.deps).toContain('side-effect');
  });

  it('lucide-react@1.95.0 (stub with chunk preloads + root + 3 chunks) becomes closed files', async () => {
    const g = recorded('lucide-react@1.95.0.json.gz');
    const files = await fetchEsmFallbackGraph(g.entry, replay(g), transpile);
    expect(files).toHaveLength(Object.keys(g.modules).length);
    expect(files[0].path).toBe('index.js');
    assertClosed(files);
    // The bare imports left are the externalized react and the chain's own core-js helpers.
    const bare = new Set(files.flatMap((f) => f.deps.filter((s) => !s.startsWith('.'))));
    expect([...bare].filter((s) => !s.startsWith('core-js/'))).toEqual(['react']);
  }, 60000);

  it('csv-parse@7.0.3 (nested dirs, a self-import, esm.sh node polyfills) becomes closed files', async () => {
    const g = recorded('csv-parse@7.0.3.json.gz');
    const files = await fetchEsmFallbackGraph(g.entry, replay(g), transpile);
    expect(files).toHaveLength(Object.keys(g.modules).length);
    assertClosed(files);
  }, 60000);

  it('a chunk that fails to fetch fails the graph, naming the chunk', async () => {
    const g = recorded('lucide-react@1.95.0.json.gz');
    const missing = Object.keys(g.modules).find((u) => u.endsWith('/context.mjs'))!;
    const modules = { ...g.modules };
    delete modules[missing];
    await expect(fetchEsmFallbackGraph(g.entry, replay({ ...g, modules }), transpile)).rejects.toThrow(
      `esm.sh chunk ${missing} could not be fetched: HTTP 404`,
    );
  }, 60000);

  it('names the failing chunk when parsing an interop export fails', async () => {
    const fetcher: EsmFallbackFetcher = async (url) =>
      url.endsWith('/bad.mjs') ? 'export { invalid as __esModule;' : 'export * from "./bad.mjs";';
    await expect(fetchEsmFallbackGraph('https://esm.sh/p@1.0.0', fetcher, transpile)).rejects.toThrow(
      /esm\.sh chunk https:\/\/esm\.sh\/bad\.mjs could not be parsed: .+/,
    );
  });

  it('refuses a module that imports from another origin', async () => {
    const fetcher: EsmFallbackFetcher = async () => 'export * from "//evil.example/x.mjs";';
    await expect(fetchEsmFallbackGraph('https://esm.sh/p@1.0.0', fetcher, transpile)).rejects.toThrow(
      'imports https://evil.example/x.mjs, outside https://esm.sh',
    );
  });

  it(`stops past ${ESM_FALLBACK_MAX_MODULES} modules`, async () => {
    // An endless chain: every chunk imports a new one. A stub transform keeps it fast.
    const fetcher: EsmFallbackFetcher = async (url) => String(Number(url.match(/c(\d+)/)?.[1] ?? 0) + 1);
    const chain = async (_path: string, n: string) => ({ code: `require("/c${n}.mjs")`, deps: [`/c${n}.mjs`] });
    await expect(fetchEsmFallbackGraph('https://esm.sh/p@1.0.0', fetcher, chain)).rejects.toThrow(
      `exceeds ${ESM_FALLBACK_MAX_MODULES} modules`,
    );
  });

  it(`stops past ${ESM_FALLBACK_MAX_BYTES} bytes`, async () => {
    const big = 'x'.repeat(ESM_FALLBACK_MAX_BYTES / 2 + 1);
    const fetcher: EsmFallbackFetcher = async () => big;
    const twoChunks = async (path: string) =>
      path === 'index.js' ? { code: 'require("/b.mjs")', deps: ['/b.mjs'] } : { code: '', deps: [] };
    await expect(fetchEsmFallbackGraph('https://esm.sh/p@1.0.0', fetcher, twoChunks)).rejects.toThrow(
      `exceeds ${ESM_FALLBACK_MAX_BYTES} bytes`,
    );
  });

  it('fails loud when a dependency has no require call to rewrite', async () => {
    const odd = async () => ({ code: 'void 0;', deps: ['/x.mjs'] });
    await expect(fetchEsmFallbackGraph('https://esm.sh/p@1.0.0', async () => '', odd)).rejects.toThrow(
      'has no require("/x.mjs")',
    );
  });
});

describe('synthesizeEsmFallbackModule', () => {
  it('packages every transpiled file, index.js as main, each with its require() deps', () => {
    const mod = synthesizeEsmFallbackModule('lucide-react', '1.95.0', [
      { path: 'index.js', code: 'module.exports = require("./esm/1-Icon.js");', deps: ['./esm/1-Icon.js'] },
      { path: 'esm/1-Icon.js', code: 'module.exports = {};', deps: ['react'] },
    ]);
    expect(JSON.parse((mod.f['package.json'] as ICDNModuleFile).c)).toMatchObject({
      name: 'lucide-react',
      main: 'index.js',
    });
    const index = mod.f['index.js'] as ICDNModuleFile;
    expect(index.t).toBe(true);
    expect(index.d).toEqual(['./esm/1-Icon.js']);
    expect((mod.f['esm/1-Icon.js'] as ICDNModuleFile).d).toEqual(['react']);
  });
});

// ---------------------------------------------------------------------------
// The native subpath rail (R3-820): range→exact version probe + raw file fetch.
// Network stubbed at retryFetch; the memo, its eviction and the cache-bypass
// routing are the units under test.
// ---------------------------------------------------------------------------
describe('nativeEsmFallbackSubpathLoader — version pin + raw file fetch', () => {
  beforeEach(() => {
    mockedRetryFetch.mockReset();
  });

  it('probes the range OUTSIDE the immutable cache, then fetches the file at the exact version', async () => {
    mockedRetryFetch.mockImplementation(async (input: RequestInfo, init?: { bypassImmutableCache?: boolean }) => {
      const url = String(input);
      if (url.endsWith('/package.json')) {
        expect(init?.bypassImmutableCache).toBe(true); // a range URL must not ride the persistent cache
        return jsonResponse(JSON.stringify({ version: '1.14.2' }));
      }
      expect(init?.bypassImmutableCache).toBeUndefined(); // exact-version URLs may cache
      return jsonResponse('// raw tarball bytes');
    });
    await expect(nativeEsmFallbackSubpathLoader('sql.js', '^1.14.2', 'dist/sql-asm.js')).resolves.toBe(
      '// raw tarball bytes',
    );
    expect(mockedRetryFetch).toHaveBeenNthCalledWith(1, 'https://unpkg.com/sql.js@^1.14.2/package.json', {
      maxRetries: 5,
      bypassImmutableCache: true,
    });
    expect(mockedRetryFetch).toHaveBeenNthCalledWith(2, 'https://unpkg.com/sql.js@1.14.2/dist/sql-asm.js', {
      maxRetries: 5,
    });
  });

  it('pins the range: a second subpath of the same package reuses the resolved version, no re-probe', async () => {
    mockedRetryFetch.mockImplementation(async (input: RequestInfo) => {
      const url = String(input);
      if (url.endsWith('/package.json')) return jsonResponse(JSON.stringify({ version: '2.3.4' }));
      return jsonResponse(`bytes of ${url}`);
    });
    await nativeEsmFallbackSubpathLoader('pin-fixture', '^2', 'a.js');
    await nativeEsmFallbackSubpathLoader('pin-fixture', '^2', 'b.js');
    const urls = mockedRetryFetch.mock.calls.map((c) => String(c[0]));
    expect(urls.filter((u) => u.endsWith('/package.json'))).toHaveLength(1); // probe ran once
    expect(urls).toContain('https://unpkg.com/pin-fixture@2.3.4/b.js'); // both files at the SAME exact version
  });

  it('a failed probe is not memoized: the next materialization re-probes and succeeds', async () => {
    let attempts = 0;
    mockedRetryFetch.mockImplementation(async (input: RequestInfo) => {
      const url = String(input);
      if (url.endsWith('/package.json')) {
        attempts += 1;
        if (attempts === 1) throw new Error('transient network failure');
        return jsonResponse(JSON.stringify({ version: '3.1.0' }));
      }
      return jsonResponse('bytes');
    });
    await expect(nativeEsmFallbackSubpathLoader('evict-fixture', '^3', 'a.js')).rejects.toThrow(
      'transient network failure',
    );
    await expect(nativeEsmFallbackSubpathLoader('evict-fixture', '^3', 'a.js')).resolves.toBe('bytes');
    expect(attempts).toBe(2); // the eviction re-issued the probe
  });

  it('a package.json without a version field fails with the package named', async () => {
    mockedRetryFetch.mockImplementation(async (input: RequestInfo) =>
      String(input).endsWith('/package.json')
        ? jsonResponse(JSON.stringify({ name: 'noversion-fixture' }))
        : jsonResponse('bytes'),
    );
    await expect(nativeEsmFallbackSubpathLoader('noversion-fixture', '^4', 'a.js')).rejects.toThrow(
      /noversion-fixture@\^4.*carries no version/,
    );
  });

  it('a package.json that answers a range with a range fails, and no file is asked for', async () => {
    mockedRetryFetch.mockImplementation(async () => jsonResponse(JSON.stringify({ version: '^4.0.0' })));
    await expect(nativeEsmFallbackSubpathLoader('rangeversion-fixture', '^4', 'a.js')).rejects.toThrow(
      /rangeversion-fixture@\^4.*carries a non-exact version/,
    );
    expect(mockedRetryFetch).toHaveBeenCalledTimes(1);
  });

  it('a non-ok file response (the parent-forwarded bridge path) surfaces as an HTTP error', async () => {
    mockedRetryFetch.mockImplementation(async (input: RequestInfo) =>
      String(input).endsWith('/package.json')
        ? jsonResponse(JSON.stringify({ version: '5.0.0' }))
        : jsonResponse('not found', 404),
    );
    await expect(nativeEsmFallbackSubpathLoader('notfound-fixture', '^5', 'gone.js')).rejects.toThrow(
      /HTTP 404 fetching unpkg notfound-fixture@5\.0\.0\/gone\.js/,
    );
  });
});
