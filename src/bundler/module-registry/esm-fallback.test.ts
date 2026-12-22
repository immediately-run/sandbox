/**
 * esm.sh fallback source helpers (esm-fallback.ts): entry-URL construction,
 * re-export-stub following, specifier classification, and module synthesis.
 * The ModuleRegistry wiring that consumes these (index.ts) is tested in
 * index.test.ts.
 */
import {
  EsmFallbackFetcher,
  esmFallbackEntryUrl,
  fetchEsmFallbackSource,
  importedSpecifiers,
  isEsmInternal,
  nativeEsmFallbackSubpathLoader,
  nativeEsmFallbackPackageIndexLoader,
  parseBareSubpath,
  relativeFallbackPackage,
  withFallbackSubpathExports,
  EsmFallbackIndexRequired,
  parseReexportStub,
  synthesizeEsmFallbackModule,
} from './esm-fallback';
import { ICDNModuleFile } from './module-cdn';
import { retryFetch } from '../../utils/fetch';
import { readFileSync } from 'fs';
import { join } from 'path';
import { scanCjsModule } from '../transforms/raw-cjs/scan';
import { processPackageJSON } from '../../resolver/utils/pkg-json';

jest.mock('../../utils/fetch', () => ({ retryFetch: jest.fn() }));
const mockedRetryFetch = retryFetch as jest.MockedFunction<typeof retryFetch>;

const jsonResponse = (body: string, status = 200): Response =>
  ({ ok: status >= 200 && status < 300, status, text: async () => body } as unknown as Response);

// A stand-in for the esm.sh `.mjs`: bare `import ... from "react"` + real code, so
// the transpile yields `require("react")` resolved by the bundler to the app React.
const LUCIDE_MJS = [
  'import { createElement, forwardRef, useContext, createContext } from "react";',
  'const IconContext = createContext({});',
  'export const Search = forwardRef((p, ref) => { useContext(IconContext); return createElement("svg", { ...p, ref }); });',
  'export const Camera = forwardRef((p, ref) => createElement("svg", { ...p, ref }));',
].join('\n');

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

  it('importedSpecifiers collects static + dynamic specifiers', () => {
    const src = 'import a from "react";\nexport * from "/chunk.mjs";\nconst x = import("./y.mjs");';
    expect(importedSpecifiers(src).sort()).toEqual(['./y.mjs', '/chunk.mjs', 'react']);
  });

  it('parseReexportStub returns the single internal target, else null', () => {
    expect(parseReexportStub('/* esm.sh */\nexport * from "/lucide-react@1.21.0/es2022/lucide-react.mjs";')).toBe(
      'https://esm.sh/lucide-react@1.21.0/es2022/lucide-react.mjs',
    );
    expect(parseReexportStub(LUCIDE_MJS)).toBeNull(); // real module, not a stub
    expect(parseReexportStub('export * from "/a.mjs"; export * from "/b.mjs";')).toBeNull(); // multi-target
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
    synthesizeEsmFallbackModule('pkg', '^1', 'exports.root = 1;', []).f['package.json'] as ICDNModuleFile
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

describe('fetchEsmFallbackSource', () => {
  it('follows a re-export stub to the real self-contained module', async () => {
    const fetcher: EsmFallbackFetcher = async (url) =>
      url.includes('lucide-react.mjs') ? LUCIDE_MJS : 'export * from "/lucide-react@1.21.0/es2022/lucide-react.mjs";';
    const src = await fetchEsmFallbackSource('https://esm.sh/lucide-react@^1.21.0?external=react', fetcher);
    expect(src).toBe(LUCIDE_MJS);
  });

  it('throws when the module still references esm.sh-internal chunks', async () => {
    const fetcher: EsmFallbackFetcher = async () => 'import x from "/chunk-abc.mjs";\nexport default x;';
    await expect(fetchEsmFallbackSource('https://esm.sh/big@1.0.0', fetcher)).rejects.toThrow(/internal chunk/);
  });
});

describe('synthesizeEsmFallbackModule', () => {
  it('packages the transpiled CJS as main with its require() deps', () => {
    const mod = synthesizeEsmFallbackModule('lucide-react', '^1.21.0', 'module.exports = {};', ['react']);
    expect(JSON.parse((mod.f['package.json'] as ICDNModuleFile).c)).toMatchObject({
      name: 'lucide-react',
      main: 'index.js',
    });
    const index = mod.f['index.js'] as ICDNModuleFile;
    expect(index.t).toBe(true);
    expect(index.d).toEqual(['react']);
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
