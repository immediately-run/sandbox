import { concreteVersion } from '@immediately-run/transpiler';
import { IPackageJSON } from '../types';

// `concreteVersion` (a dependency range → its concrete floor) lives in
// @immediately-run/transpiler's depmap beside the prerelease guard that re-pins
// with it (R3-600; PRETRANSPILED_ARTIFACTS_SPEC §4.4: one home). Re-exported
// here so this module's existing consumers keep their import.
export { concreteVersion };

/**
 * A self-host resolution failure that must surface to the user as a boot error
 * (SDK_PACKAGING_SPEC §5.1 "Resolution failure semantics"): resolution FAILS
 * CLOSED — we never silently substitute a different version, because an app
 * author who pinned X must get X or a clear error, not Y (that aliasing is the
 * exact bug implicit per-app resolution exists to fix).
 */
export class SelfHostResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SelfHostResolutionError';
  }
}

/**
 * Minimal semver comparison for floor checks: numeric major.minor.patch, with
 * any prerelease ordering below its release (`0.2.8-beta < 0.2.8`). Build
 * metadata is ignored. Sufficient for comparing two concrete versions; not a
 * general range evaluator.
 */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre] = v.split('+')[0].split(/-(.*)/s);
    const nums = core.split('.').map((n) => parseInt(n, 10));
    return { nums, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if ((pa.nums[i] ?? 0) !== (pb.nums[i] ?? 0)) return (pa.nums[i] ?? 0) < (pb.nums[i] ?? 0) ? -1 : 1;
  }
  // Same numeric triple: a prerelease sorts below the plain release.
  if (pa.pre && !pb.pre) return -1;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && pb.pre) return pa.pre < pb.pre ? -1 : pa.pre > pb.pre ? 1 : 0;
  return 0;
}

/**
 * The self-hosted version to fetch for `moduleName`, given the app's raw
 * package.json (SDK_PACKAGING_SPEC §5/§5.1, implicit resolution).
 *
 * - The app's concrete pinned version wins — but a pin below `floor` FAILS
 *   CLOSED (`SelfHostResolutionError`) at resolve time rather than booting
 *   into a known-broken runtime (the 0.2.7 import-cycle crash).
 * - A declared but non-concrete specifier (`latest`, `*`, multi-ranges) also
 *   FAILS CLOSED: implicit self-host resolution serves exact published
 *   versions only, and silently substituting `defaultVersion` would alias the
 *   author's declared intent (§5.1(c): the default applies ONLY when the app
 *   declares no dependency at all).
 * - A declaration in EITHER `dependencies` or `peerDependencies` binds (R3-289:
 *   the root of a run has no consumer, so a root peer is a runtime need);
 *   `dependencies` wins when both declare it.
 * - No declaration → `defaultVersion` ("a plain dependency that just works") —
 *   and the caller WARNS when it takes that branch (a silent stale default is
 *   the R3-289 landmine; see `resolveSelfHostVersionDetailed`).
 * - Unparseable package.json → `defaultVersion` (intent unknowable here; a
 *   truly broken package.json fails the boot later in processPackageJSON).
 */
/**
 * Where a self-host module's version came from (R3-289): a `dependencies` pin,
 * an equally-binding root `peerDependencies` pin (the root of a run has no
 * consumer — a peer IS a runtime need there), or the platform default (no
 * declaration at all).
 */
export type SelfHostVersionSource = 'dependency' | 'peer' | 'default';

export interface SelfHostVersionResolution {
  version: string;
  source: SelfHostVersionSource;
}

/**
 * The detailed form of {@link resolveSelfHostVersion}: same fail-closed
 * semantics, but reports WHICH declaration produced the version so the caller
 * can warn when it fell back to the default (a silent 0.16.0 is a landmine —
 * the app runs an SDK dozens of releases stale with nothing naming it).
 */
export function resolveSelfHostVersionDetailed(
  raw: string,
  moduleName: string,
  defaultVersion: string,
  floor: string,
): SelfHostVersionResolution {
  let parsed: IPackageJSON | undefined;
  try {
    parsed = JSON.parse(raw) as IPackageJSON;
  } catch {
    return { version: defaultVersion, source: 'default' };
  }
  // R3-289: at the root of a run a peer declaration binds exactly like a
  // dependency — the platform is the environment, and there is no consumer to
  // answer the peer. `dependencies` still wins when both declare it.
  const declaredIn =
    parsed?.dependencies?.[moduleName] !== undefined
      ? ('dependency' as const)
      : parsed?.peerDependencies?.[moduleName] !== undefined
      ? ('peer' as const)
      : null;
  if (declaredIn === null) {
    return { version: defaultVersion, source: 'default' };
  }
  const declared = (declaredIn === 'dependency' ? parsed?.dependencies : parsed?.peerDependencies)?.[moduleName];
  const version = concreteVersion(declared);
  if (version === undefined) {
    throw new SelfHostResolutionError(
      `This app declares ${moduleName}@"${declared}", which is not a concrete version. ` +
        `Self-hosted resolution serves exact published versions only — pin one ` +
        `(e.g. "${defaultVersion}") in package.json. ` +
        `(SDK_PACKAGING_SPEC §5.1: resolution fails closed, never silently substitutes.)`,
    );
  }
  if (compareSemver(version, floor) < 0) {
    throw new SelfHostResolutionError(
      `This app requires ${moduleName}@${version}, which is below the supported ` +
        `floor ${floor} (older versions are known-broken at boot). ` +
        `Update the pin to ${floor} or newer. ` +
        `(SDK_PACKAGING_SPEC §5.1: resolution fails closed at resolve time.)`,
    );
  }
  return { version, source: declaredIn };
}

/** The plain form: the version string alone (see {@link resolveSelfHostVersionDetailed}). */
export function resolveSelfHostVersion(raw: string, moduleName: string, defaultVersion: string, floor: string): string {
  return resolveSelfHostVersionDetailed(raw, moduleName, defaultVersion, floor).version;
}

/**
 * The single-file transport of a self-hosted version: `{ schemaVersion: 1, files:
 * { <rel>: <content> } }` holding every pinned file, written beside them by the SDK's
 * `build-selfhost.mjs`. A version that ships one lists it in its integrity pin under
 * this name, which is how the bundler knows to ask for it.
 *
 * It is TRANSPORT ONLY and carries no trust of its own: each file unpacked from it is
 * verified against that file's own host-pinned hash, exactly as a separately fetched
 * file is (`verifyVendoredFiles`). It exists because the per-file layout costs one
 * request per module — about a hundred per SDK version, per frame.
 */
export const SELFHOST_BUNDLE_FILE = 'bundle.json';

/** The pinned hashes of a version's FILES — the pin without its transport entry. What
 *  `verifyVendoredFiles` must be given: the bundle is never vendored, so leaving its
 *  key in would report it missing. */
export function fileHashesOf(expected: Record<string, string>): Record<string, string> {
  if (!(SELFHOST_BUNDLE_FILE in expected)) return expected;
  const { [SELFHOST_BUNDLE_FILE]: _bundle, ...files } = expected;
  return files;
}

/**
 * Read every one of `rels` out of a fetched bundle, or `null` when the payload is not
 * a bundle this code understands or lacks any of them. `null` sends the caller to the
 * per-file layout, which every version still publishes — a bundle can make a load
 * faster, never make it fail.
 */
export function unpackSelfHostBundle(raw: string, rels: readonly string[]): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const bundle = parsed as { schemaVersion?: unknown; files?: unknown } | null;
  if (!bundle || bundle.schemaVersion !== 1 || typeof bundle.files !== 'object' || bundle.files === null) {
    return null;
  }
  const files = bundle.files as Record<string, unknown>;
  const contents: string[] = [];
  for (const rel of rels) {
    const content = Object.prototype.hasOwnProperty.call(files, rel) ? files[rel] : undefined;
    if (typeof content !== 'string') return null;
    contents.push(content);
  }
  return contents;
}

/** One file resolved for a self-hosted module, ready to write + register. */
export interface VendoredFile {
  /** Absolute in-sandbox path: `/node_modules/<moduleName>/<rel>`. */
  path: string;
  content: string;
  /** `.js` files are registered as bundler Modules; others (package.json) only written. */
  isModule: boolean;
}

/**
 * Fetch a module's `manifest.json` from `baseUrl` and then every file it lists,
 * mapping each to its in-sandbox `/node_modules/<moduleName>/<rel>` path. The
 * manifest is generated alongside the files (the SDK release CI's
 * build-selfhost.mjs), so its list cannot drift from the directory contents.
 *
 * Pure but for the injected `fetchSource`, so the manifest-driven fetch + path
 * derivation is unit-testable without a bundler.
 */
/** Optional sub-phase timing sink for `[ir-perf:addlocal]` boot profiling
 *  (LOAD_PROFILING_SPEC §2 phase 3). Accumulated across modules; never affects
 *  behaviour. */
export interface VendorTiming {
  manifestMs: number;
  filesMs: number;
  fileCount: number;
  verifyMs: number;
  writeMs: number;
}

const vendorNow = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

export async function fetchVendoredModule(
  moduleName: string,
  baseUrl: string,
  fetchSource: (url: string, integrity?: string) => Promise<string>,
  /** Per-file expected `sha384-…` (the host pin for this version), so the fetch
   *  layer's immutable cache can verify before caching + evict stale hits
   *  (cache-poisoning prevention). Keyed by the same rel paths as the manifest
   *  (incl. `manifest.json`). Omitted when the host wired no pin for the version. */
  expected?: Record<string, string>,
  /** Boot-profiling sink (optional); accumulates manifest- vs files-fetch ms. */
  timing?: VendorTiming,
  /** The zip-carried copy (PRETRANSPILED_ARTIFACTS_SPEC §4.5, R3-1440). `zipBundle` reads
   *  the app zip's `bundle.json` for this exact version, or says why there is none to use;
   *  it is consulted only on the host-pinned path. `source.from` reports where the bytes
   *  came from and `source.miss` why the zip copy was not used, for the boot log. */
  zip?: {
    zipBundle: () => Promise<{ raw: string } | { miss: string }>;
    source?: { from: 'zip' | 'network'; miss?: string };
  },
): Promise<VendoredFile[]> {
  const toVendored = (rel: string, content: string): VendoredFile => ({
    path: `/node_modules/${moduleName}/${rel}`,
    content,
    // `manifest.json` (and any non-`.js`) is written but not registered as a Module.
    isModule: rel.endsWith('.js'),
  });
  const unavailable = (): never => {
    // A pinned version that 404s (or is unreachable) FAILS CLOSED with a clear
    // boot error — never a silent fallback to another version
    // (SDK_PACKAGING_SPEC §5.1(a)).
    throw new SelfHostResolutionError(
      `This app requires ${moduleName} from ${baseUrl}/, which is unavailable ` +
        `(missing or unreachable). The pinned version may not be published to the ` +
        `self-hosted origin. Fix the pin in package.json or publish the version. ` +
        `(SDK_PACKAGING_SPEC §5.1: resolution fails closed, no fallback.)`,
    );
  };

  // FAST PATH — the host pinned this version (`expected` provided). The pin's keys
  // ARE the authoritative file list (`manifest.json` + every module file), so fetch
  // them all in ONE parallel batch and skip the serial `manifest.json`-first
  // round-trip that otherwise gates boot on a cold cross-origin connection — the
  // dominant `addLocalModules` cost (LOAD_PROFILING_SPEC §2 phase 3:
  // manifestFetch ~332ms cold vs the parallel file batch ~19ms). It's also a small
  // security win: the trusted pin — not the fetched manifest's `files` array —
  // decides what gets fetched, so a tampered manifest can't influence the fetch set
  // (every file, manifest included, is hash-verified downstream regardless).
  if (expected) {
    const rels = Object.keys(fileHashesOf(expected));
    const tFiles0 = vendorNow();
    let contents: string[] | null = null;
    // ZERO requests when the app's cache zip carries this version (§4.5). The zip is
    // transport, exactly like the network bundle below: every file it yields is verified
    // against the host pin downstream, and a zip copy that is absent, unreadable, or short
    // of a pinned file falls through to the network rather than failing the boot.
    if (zip) {
      let miss: string | undefined;
      try {
        const read = await zip.zipBundle();
        if ('miss' in read) {
          miss = read.miss;
        } else {
          contents = unpackSelfHostBundle(read.raw, rels);
          if (contents === null) miss = 'the zip bundle does not parse or lacks a pinned file';
        }
      } catch (e) {
        miss = `the zip read failed (${(e as Error).message})`;
      }
      if (zip.source) {
        if (contents !== null) zip.source.from = 'zip';
        else zip.source.miss = miss;
      }
    }
    // ONE request when the version ships a bundle (see SELFHOST_BUNDLE_FILE). Any
    // failure here — the fetch, the shape, a file it does not carry — falls through to
    // the per-file batch below rather than failing the boot: the bundle is an
    // accelerator, and the files it would have carried are still published singly.
    const bundlePin = expected[SELFHOST_BUNDLE_FILE];
    if (contents === null && bundlePin !== undefined) {
      try {
        contents = unpackSelfHostBundle(await fetchSource(`${baseUrl}/${SELFHOST_BUNDLE_FILE}`, bundlePin), rels);
      } catch {
        contents = null;
      }
    }
    if (contents === null) {
      try {
        contents = await Promise.all(rels.map((rel) => fetchSource(`${baseUrl}/${rel}`, expected[rel])));
      } catch (err) {
        unavailable();
      }
    }
    if (timing) {
      // manifestMs stays 0 — there is no serial manifest round-trip on this path.
      timing.filesMs += vendorNow() - tFiles0;
      timing.fileCount += rels.length;
    }
    return rels.map((rel, ix) => toVendored(rel, contents![ix]));
  }

  // SLOW PATH — unpinned (standalone / no host integrity wired). We don't know the
  // file list ahead of time, so fetch `manifest.json` first to learn it, then the
  // files. (The manifest is still vendored: `verifyVendoredFiles` — when integrity
  // is later wired — requires every pinned file present, and the manifest doesn't
  // list itself in `files`.)
  let manifestRaw: string;
  const tManifest0 = vendorNow();
  try {
    manifestRaw = await fetchSource(`${baseUrl}/manifest.json`);
  } catch (err) {
    unavailable();
  }
  const tManifest1 = vendorNow();
  const { files } = JSON.parse(manifestRaw!) as { files: string[] };
  const contents = await Promise.all(files.map((rel) => fetchSource(`${baseUrl}/${rel}`)));
  const tFiles1 = vendorNow();
  if (timing) {
    timing.manifestMs += tManifest1 - tManifest0;
    timing.filesMs += tFiles1 - tManifest1;
    timing.fileCount += files.length;
  }
  const vendored = files.map((rel, ix) => toVendored(rel, contents[ix]));
  vendored.unshift(toVendored('manifest.json', manifestRaw!));
  return vendored;
}
