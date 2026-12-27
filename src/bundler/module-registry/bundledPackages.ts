// Consume side of R3-49a: read resolved dependency CONTENT bundled into the cache
// zip (by `@immediately-run/cli cache-zip --bundle-packages`) instead of fetching
// each `/package/<name@version>` from the CDN at boot. The bundled bytes are the
// VERBATIM `/package/` msgpack `ICDNModule`, so they decode identically to a live
// fetch. The dependency closure dominates cold boot (`loadNodeModules`, ~99%); this
// turns the per-package CDN fetch into a local read, and (with ZenFS batch hydration,
// R3-49b) a single bulk transfer. See plans/dependency-loading-optimization.md.

import { decode as decodeMsgPack } from '@msgpack/msgpack';
import { PACKAGES_DIR } from '@immediately-run/platform-constants';
import { underAppRoot } from '../../fsLayout';
import type { ICDNModule } from './module-cdn';

// In-zip layout written by the CLI (mirrors immediately-run-cli/src/commands/cacheZip).
// The whole platform sidecar (manifest + artifacts + packages) lives under the sidecar
// dir, owned by @immediately-run/platform-constants (R3-104); re-exported under the
// existing name so this module's importers are unchanged.
export const BUNDLED_PACKAGES_DIR = PACKAGES_DIR;

/** App-rooted path of the bundled-package index (`{cdnVersion, packages:[{n,v,key,path}]}`). */
export const bundledIndexPath = (): string => underAppRoot(`/${BUNDLED_PACKAGES_DIR}/index.json`);

/** App-rooted path of a bundled package file, given its index `path` (filename). */
export const bundledPackagePath = (relPath: string): string => underAppRoot(`/${BUNDLED_PACKAGES_DIR}/${relPath}`);

/** The index of an app zip's packages, each keyed `name@version` → in-zip filename. */
export interface BundledIndex {
  /** The CDN's own form, as msgpack. */
  packages: Map<string, string>;
  /** npm's own bytes of the packages the host has hashes for (IR-150): a JSON file map, or
   *  the tarball. A separate list, so a frame that predates it does not read them as `packages`. */
  pinned: Map<string, string>;
}

interface BundledIndexEntry {
  n: string;
  v: string;
  key: string;
  path: string;
}

/**
 * Parse + validate the bundled-package index. Returns `null` if the payload is absent/malformed
 * (the caller then resolves that package live from the CDN — bundling is a pure
 * accelerator, never a correctness dependency).
 */
export const parseBundledIndex = (raw: string): BundledIndex | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const idx = parsed as { packages?: unknown; pinned?: unknown };
  if (!idx || !Array.isArray(idx.packages)) return null;
  return { packages: indexEntries(idx.packages), pinned: indexEntries(idx.pinned) };
};

const indexEntries = (entries: unknown): Map<string, string> => {
  const map = new Map<string, string>();
  if (!Array.isArray(entries)) return map;
  for (const e of entries as Partial<BundledIndexEntry>[]) {
    if (e && typeof e.n === 'string' && typeof e.v === 'string' && typeof e.path === 'string') {
      map.set(`${e.n}@${e.v}`, e.path);
    }
  }
  return map;
};

/** Decode verbatim `/package/` msgpack bytes into an `ICDNModule`. */
export const decodeBundledModule = (bytes: Uint8Array): ICDNModule => decodeMsgPack(bytes) as ICDNModule;
