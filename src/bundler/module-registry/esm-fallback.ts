import { packages } from '@babel/standalone';
import { concreteVersion } from '@immediately-run/transpiler';

import { ESM_ORIGIN, unpkgFileUrl } from '../moduleOrigins';
import { ICDNModule } from './module-cdn';
import { retryFetch } from '../../utils/fetch';
import { dirname, join, normalize } from '../../utils/path';
import { parseNodeModulePath } from './cdnLayoutResolve';
import * as logger from '../../utils/logger';

// These spellings can change meaning when placed in an HTTP file URL.
const AMBIGUOUS_PATH_CHARACTERS = /[\\\0%?#]/;

// esm.sh fallback for packages the primary dependency CDN (blazingly.io) cannot
// resolve — most often a version newer than its npm mirror has ingested. esm.sh
// tracks npm in near real time, so it covers the gap.
//
// Approach (transpile-through, shared React): we fetch the package's esm.sh
// SOURCE with the already-resolved deps marked `?external=...`, so esm.sh emits
// bare `import ... from "react"` (etc.) instead of bundling its own copies. That
// source is registered as a synthetic package and transpiled by the SAME chain
// the bundler runs, so its `require("react")` resolves through the bundler to the
// APP's React instance. This is what makes a React component library work: an
// earlier native-`import()` approach gave the fallback its OWN esm.sh React, and
// any package calling a hook against it (lucide-react@1.x reads `IconContext` via
// `useContext`) crashed with a null dispatcher. Sharing React via the bundler's
// own resolution avoids that entirely — no import map, no global, no dual React.
//
// Scope: esm.sh splits a package into internal chunks (its entry is a stub that
// preloads them with side-effect imports and re-exports the root; the root imports
// its siblings — lucide-react@1.95.0 is five modules). `fetchEsmFallbackGraph`
// walks that graph, transpiling every module through the same shared-React chain
// and pointing each internal `require` at the chunk's file inside the synthetic
// package. The walk is bounded (module count, total bytes) and confined to the
// esm.sh origin; past a bound, or on any chunk that fails, it throws the clear
// "could not resolve" error rather than shipping a partial package.
//
// CSP: the BASELINE sandbox document (index.html) ships no CSP, and this is a
// direct cross-origin fetch from the iframe (not parent-forwarded); esm.sh sends
// `access-control-allow-origin: *`. The M3 document (m3.html, §G1a / R3-234) DOES
// carry a CSP, and it lists this origin in `connect-src` — via
// `bundler/moduleOrigins.ts`, which is why ESM_ORIGIN is imported rather than
// declared here.

export type EsmFallbackFetcher = (url: string) => Promise<string>;

/** Default source fetcher — a plain cross-origin `fetch` (CORS-allowed by esm.sh). */
export const nativeEsmFallbackFetcher: EsmFallbackFetcher = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.text();
};

/** Build the esm.sh entry URL. Every already-resolved dependency is externalized
 *  so esm.sh emits bare imports for them — the bundler then resolves each to the
 *  shared instance it already has, instead of esm.sh bundling a duplicate. */
export function esmFallbackEntryUrl(name: string, range: string, externals: readonly string[]): string {
  const ext = externals.length ? `external=${[...externals].sort().join(',')}&` : '';
  return `${ESM_ORIGIN}/${name}@${range}?${ext}target=es2022`;
}

/** The exact version esm.sh serves for a range: its `package.json` redirects to that version's. */
export async function resolveEsmVersion(name: string, range: string, fetcher: EsmFallbackFetcher): Promise<string> {
  const { version } = JSON.parse(await fetcher(`${ESM_ORIGIN}/${name}@${range}/package.json`)) as { version?: unknown };
  if (typeof version !== 'string' || concreteVersion(version) !== version) {
    throw new Error(`esm.sh gives no exact version for ${name}@${range}`);
  }
  return version;
}

/** A specifier that points back into esm.sh (an internal chunk), vs a bare
 *  package name (`react`) that the bundler resolves. */
export function isEsmInternal(spec: string): boolean {
  return spec.startsWith('/') || spec.startsWith('./') || spec.startsWith('../') || spec.startsWith(ESM_ORIGIN);
}

/** The module-graph bounds of one fallback package. lucide-react@1.95.0 is five
 *  modules and ~1 MB; these leave room for real packages while stopping a hostile
 *  or runaway graph from spending the frame's network and memory. */
export const ESM_FALLBACK_MAX_MODULES = 256;
export const ESM_FALLBACK_MAX_BYTES = 32 * 1024 * 1024;

/** One transpiled module of a fallback package: its path inside the package, its
 *  CommonJS code, and the specifiers it `require()`s. */
export interface EsmFallbackFile {
  path: string;
  code: string;
  deps: string[];
}

/** The per-file transpile the registry runs (the shared chain, `transformFile`),
 *  given the module's package-relative path. Throws on a transpile error. */
export type EsmFallbackTransform = (path: string, source: string) => Promise<{ code: string; deps: string[] }>;

/** The path a chunk lands at inside the synthetic package: a flat `esm/` directory,
 *  numbered in discovery order (the number keeps two chunks with one basename
 *  apart), named after the URL's last segment for readable stacks. */
function chunkPath(index: number, url: URL): string {
  const last = url.pathname.split('/').filter(Boolean).pop() ?? 'chunk';
  const base =
    last
      .replace(/\.m?js$/, '')
      .replace(/[^A-Za-z0-9_.-]/g, '_')
      .slice(0, 60) || 'chunk';
  return `esm/${index}-${base}.js`;
}

/** `to` relative to the directory of `from`, both package-relative, as a `./` or `../` specifier. */
function relativeSpecifier(from: string, to: string): string {
  const fromDir = from.split('/').slice(0, -1);
  const toParts = to.split('/');
  let common = 0;
  while (common < fromDir.length && common < toParts.length - 1 && fromDir[common] === toParts[common]) common++;
  const up = fromDir.length - common;
  const rest = toParts.slice(common).join('/');
  return up === 0 ? `./${rest}` : `${'../'.repeat(up)}${rest}`;
}

// esm.sh can expose a CommonJS package's interop marker as a named export.
// Babel creates that marker itself and rejects the duplicate. Only remove the
// export specifier: its local binding, other aliases and module side effects stay.
// Target esm.sh's literal specifier form. Babel still rejects declaration
// exports and escaped names when the literal marker is absent from the source.
function withoutInteropExport(source: string): string {
  if (!source.includes('__esModule')) return source;
  const ast = packages.parser.parse(source, { sourceType: 'module' });
  let changed = false;
  for (const statement of ast.program.body) {
    if (statement.type !== 'ExportNamedDeclaration') continue;
    const kept = statement.specifiers.filter(
      ({ exported }) => ('name' in exported ? exported.name : exported.value) !== '__esModule',
    );
    if (kept.length === statement.specifiers.length) continue;
    statement.specifiers = kept;
    changed = true;
  }
  return changed ? packages.generator.default(ast, { compact: true }, source).code : source;
}

/**
 * Fetch and transpile a package's esm.sh module graph from its entry URL. The
 * entry becomes `index.js`; every esm.sh-internal module it reaches becomes a file
 * under `esm/`. Which modules a file reaches is read from the TRANSPILER's
 * dependency list (a real parse — a regex scan of minified esm.sh output finds
 * `from"` inside string literals), resolved against the importing module's URL;
 * each internal `require("<spec>")` in the compiled code is rewritten to the
 * relative path of its file. Bare specifiers (the externalized deps) are left for
 * the bundler to resolve to the shared instances.
 *
 * Throws, naming the cause, when a chunk fails to fetch or transpile, when the
 * graph leaves the esm.sh origin, when a dependency has no `require` call to
 * rewrite, or past `ESM_FALLBACK_MAX_MODULES` / `ESM_FALLBACK_MAX_BYTES`. Never
 * returns a partial graph.
 */
export async function fetchEsmFallbackGraph(
  entryUrl: string,
  fetcher: EsmFallbackFetcher,
  transform: EsmFallbackTransform,
): Promise<EsmFallbackFile[]> {
  const origin = new URL(ESM_ORIGIN).origin;
  const paths = new Map<string, string>([[entryUrl, 'index.js']]);
  const queue = [entryUrl];
  const files: EsmFallbackFile[] = [];
  let bytes = 0;
  while (queue.length) {
    const url = queue.shift()!;
    const path = paths.get(url)!;
    let source: string;
    try {
      source = await fetcher(url);
    } catch (err) {
      throw new Error(`esm.sh chunk ${url} could not be fetched: ${err instanceof Error ? err.message : String(err)}`);
    }
    bytes += source.length;
    if (bytes > ESM_FALLBACK_MAX_BYTES) {
      throw new Error(`esm.sh module graph exceeds ${ESM_FALLBACK_MAX_BYTES} bytes (at ${url})`);
    }
    try {
      source = withoutInteropExport(source);
    } catch (err) {
      throw new Error(`esm.sh chunk ${url} could not be parsed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const transformed = await transform(path, source);
    let code = transformed.code;
    const deps: string[] = [];
    for (const spec of transformed.deps) {
      if (!isEsmInternal(spec)) {
        deps.push(spec);
        continue;
      }
      const target = new URL(spec, url);
      if (target.origin !== origin) {
        throw new Error(`esm.sh module ${url} imports ${target.href}, outside ${ESM_ORIGIN}`);
      }
      let targetPath = paths.get(target.href);
      if (!targetPath) {
        if (paths.size >= ESM_FALLBACK_MAX_MODULES) {
          throw new Error(`esm.sh module graph exceeds ${ESM_FALLBACK_MAX_MODULES} modules (at ${target.href})`);
        }
        targetPath = chunkPath(paths.size, target);
        paths.set(target.href, targetPath);
        queue.push(target.href);
      }
      const relative = relativeSpecifier(path, targetPath);
      const call = `require(${JSON.stringify(spec)})`;
      if (!code.includes(call)) {
        throw new Error(`esm.sh module ${url}: the compiled code has no ${call} to point at ${relative}`);
      }
      code = code.split(call).join(`require(${JSON.stringify(relative)})`);
      deps.push(relative);
    }
    files.push({ path, code, deps: [...new Set(deps)] });
  }
  return files;
}

/** Path a fallback package file lands at — the one spelling shared by the root
 *  graph's transpile paths, the registry's subpath materialization write and the
 *  bundler's CachedFS negative drop, whose byte-for-byte agreement the retry
 *  depends on (R3-820 round 1). */
export const esmFallbackSubpathPath = (name: string, subpath: string): string => `/node_modules/${name}/${subpath}`;

/**
 * Shape the transpiled fallback as an `ICDNModule` so it flows through the normal
 * NodeModule → RegistryFS → resolution path. Each file's `code` is already CJS
 * (transpiled by the shared chain); its `deps` are its `require()` specifiers —
 * bare ones (e.g. `react`) resolve to the shared instances, relative ones to the
 * package's own `esm/` chunks. `index.js` is the entry. `t: true` keeps the files
 * from being re-transpiled.
 */
export function synthesizeEsmFallbackModule(
  name: string,
  range: string,
  files: ReadonlyArray<EsmFallbackFile>,
): ICDNModule {
  const f: ICDNModule['f'] = {
    'package.json': { c: JSON.stringify({ name, version: range, main: 'index.js' }), d: [], t: true },
  };
  for (const file of files) f[file.path] = { c: file.code, d: [...file.deps], t: true };
  return { f, m: [] };
}

/**
 * Split a BARE specifier (`name`, `name/sub`, `@scope/name`, `@scope/name/sub`) into its
 * package name and the package-relative subpath (`''` for the package root). Null for
 * everything that names no package: relative (`./x`, `../y`), absolute (`/x`), `node:`
 * builtins, URL schemes (`https:`, `data:`) and a bare `@scope`. The one home of the
 * bare-specifier rule: `parseBareSubpath` and the deferred-failure lookup (R3-1383) both
 * build on it.
 */
export function splitBareSpecifier(specifier: string): { name: string; subpath: string } | null {
  if (!specifier || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) {
    return null;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) return null; // URL scheme (https:, data:, …)
  const segs = specifier.split('/');
  const scoped = segs[0].startsWith('@');
  const nameSegs = scoped ? 2 : 1;
  if (segs.length < nameSegs || segs.slice(0, nameSegs).some((seg) => !seg)) return null;
  return { name: segs.slice(0, nameSegs).join('/'), subpath: segs.slice(nameSegs).join('/') };
}

/**
 * Split a BARE specifier with a subpath (`name/sub`, `@scope/name/sub`) into its
 * package name and the package-relative subpath. Null for everything else: a
 * bare package ROOT (`name`, `@scope/name` — no subpath to materialize) and every
 * specifier `splitBareSpecifier` refuses. The esm.sh fallback synthesizes ONLY the
 * package root (`synthesizeEsmFallbackModule`), so a bare subpath of a fallback
 * package is the one resolution shape whose target can still be missing — this
 * predicate names exactly that case for the resolution-retry hook.
 */
export function parseBareSubpath(specifier: string): { name: string; subpath: string } | null {
  const split = splitBareSpecifier(specifier);
  return split && split.subpath ? split : null;
}

/** A relative dependency may hydrate only its importer's own fallback package,
 * never another package, an app/mount path, or a URL-shaped spelling. */
export function relativeFallbackPackage(specifier: string, filename: string): string | null {
  if (!(specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../'))) {
    return null;
  }
  if (AMBIGUOUS_PATH_CHARACTERS.test(specifier) || AMBIGUOUS_PATH_CHARACTERS.test(filename)) return null;
  const importer = parseNodeModulePath(filename);
  const target = parseNodeModulePath(join(dirname(filename), specifier));
  return importer && target?.pkg === importer.pkg ? importer.pkg : null;
}

export interface EsmFallbackPackageIndex {
  version: string;
  files: Record<string, number>;
  packageJSON: string;
}
export type EsmFallbackPackageIndexLoader = (name: string, range: string) => Promise<EsmFallbackPackageIndex>;

function publishedSubpathExports(packageJSON: string): Record<string, unknown> {
  const exports = JSON.parse(packageJSON)?.exports;
  if (!exports || typeof exports !== 'object' || Array.isArray(exports)) return {};
  return Object.fromEntries(Object.entries(exports).filter(([key]) => key.startsWith('./')));
}

/** Raw URL redirects do not preserve a named export's actual file directory. */
export class EsmFallbackIndexRequired extends Error {}

/** Retain the synthesized root's identity, while exposing published named and
 * wildcard subpaths to the existing conditional-exports resolver. */
export function withFallbackSubpathExports(syntheticJSON: string, publishedJSON: string): string {
  const subpaths = publishedSubpathExports(publishedJSON);
  if (Object.keys(subpaths).length === 0) return syntheticJSON;
  const synthetic = JSON.parse(syntheticJSON);
  return JSON.stringify({ ...synthetic, exports: { ...subpaths, '.': `./${synthetic.main}` } });
}

/**
 * Raw-tarball file loader for subpaths of an esm.sh-fallback package. esm.sh
 * serves a package's SUBPATH as a re-export stub whose real chunk imports
 * esm.sh-internal `/node/*.mjs` shims — a multi-chunk shape the single-module
 * fallback refuses by design. The npm tarball carries the same file RAW
 * (`sql.js/dist/sql-asm.js` is the published Emscripten CJS itself), so the
 * subpath rail fetches from unpkg exactly the bytes the primary CDN would have
 * served had it carried the version.
 */
export type EsmFallbackSubpathLoader = (name: string, range: string, subpath: string) => Promise<string>;

// Range → exact version, memoized for this worker's lifetime — a deliberate
// pin: every subpath file fetch of the frame reuses it, so unpkg's range
// redirect can never skew two files of one package onto different releases
// mid-boot. The PROBE itself must stay out of the persistent immutable cache
// (`bypassImmutableCache`): a `name@^range/package.json` URL does not encode
// the exact version, and caching it would freeze the floating resolution
// across sessions. A failed resolution is not a fact — the memo entry is
// dropped so the next materialization re-probes.
const exactVersions = new Map<string, Promise<{ version: string; packageJSON: string }>>();

export async function resolveExactPackage(
  name: string,
  range: string,
): Promise<{ version: string; packageJSON: string }> {
  const key = `${name}@${range}`;
  let promise = exactVersions.get(key);
  if (!promise) {
    promise = (async () => {
      const response = await retryFetch(`${unpkgFileUrl(name, range, 'package.json')}`, {
        maxRetries: 5,
        bypassImmutableCache: true,
      });
      // No ok check needed here: bypassing the immutable cache routes through
      // retryFetchUncached, which throws a FetchError on any non-ok response.
      const packageJSON = await response.text();
      const pkg = JSON.parse(packageJSON) as { version?: string };
      if (typeof pkg.version !== 'string' || !pkg.version)
        throw new Error(`unpkg package.json for ${name}@${range} carries no version`);
      if (concreteVersion(pkg.version) !== pkg.version)
        throw new Error(`unpkg package.json for ${name}@${range} carries a non-exact version`);
      return { version: pkg.version, packageJSON };
    })();
    exactVersions.set(key, promise);
    promise.catch(() => exactVersions.delete(key));
  }
  return promise;
}

export const nativeEsmFallbackSubpathLoader: EsmFallbackSubpathLoader = async (name, range, subpath) => {
  const { version, packageJSON } = await resolveExactPackage(name, range);
  if (Object.keys(publishedSubpathExports(packageJSON)).length > 0) {
    throw new EsmFallbackIndexRequired(`Resolve ${name}/${subpath} through its published export map`);
  }
  // Exact-version URLs are immutable — this fetch MAY ride the persistent cache.
  const response = await retryFetch(unpkgFileUrl(name, version, subpath), { maxRetries: 5 });
  // Not strictly dead: the parent-forwarded immutable bridge can hand back a
  // non-ok Response with the status passed through (utils/fetch.ts).
  if (!response.ok) throw new Error(`HTTP ${response.status} fetching unpkg ${name}@${version}/${subpath}`);
  return response.text();
};

/** Fetch file names/sizes, not executable contents. RegistryFS then lazily reads
 * reached files at this same exact version, using the normal resolver's extension,
 * directory, JSON and package-alias rules rather than guessing sibling suffixes. */
export const nativeEsmFallbackPackageIndexLoader: EsmFallbackPackageIndexLoader = async (name, range) => {
  const { version, packageJSON } = await resolveExactPackage(name, range);
  const response = await retryFetch(`${unpkgFileUrl(name, version, '')}?meta`, { maxRetries: 5 });
  if (!response.ok) throw new Error(`HTTP ${response.status} fetching unpkg file index for ${name}@${version}`);
  const data = JSON.parse(await response.text());
  if (data?.package !== name || data?.version !== version || data?.prefix !== '/' || !Array.isArray(data?.files)) {
    throw new Error(`Invalid unpkg file index for ${name}@${version}`);
  }
  const files: Record<string, number> = Object.create(null);
  let skipped = 0;
  for (const file of data.files) {
    if (typeof file?.path !== 'string' || !Number.isSafeInteger(file.size) || file.size < 0) {
      throw new Error(`Invalid file entry in unpkg index for ${name}@${version}`);
    }
    if (
      !file.path.startsWith('/') ||
      file.path.endsWith('/') ||
      normalize(file.path) !== file.path ||
      AMBIGUOUS_PATH_CHARACTERS.test(file.path)
    ) {
      // An unrelated asset with an unrepresentable URL must not prevent valid
      // JavaScript siblings from loading. Never publish the unsafe coordinate.
      skipped += 1;
      continue;
    }
    files[file.path.slice(1)] = file.size;
  }
  if (skipped) logger.warn(`Ignored ${skipped} unrepresentable file path(s) in fallback index for ${name}@${version}`);
  return { version, files, packageJSON };
};
