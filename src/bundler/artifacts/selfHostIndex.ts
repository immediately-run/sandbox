import { SELFHOST_DIR, SIDECAR_DIR } from '@immediately-run/platform-constants';

import { normalize } from '../../utils/path';
import type { ArtifactToolchain } from './artifactIndex';

/**
 * The zip-carried self-hosted modules (PRETRANSPILED_ARTIFACTS_SPEC §4.5, D-PTA-7; R3-1440).
 *
 * The cache zip carries the SDK version the app pins: its bytes as one `bundle.json` and the
 * compile of each `.js` at `/node_modules/<name>/<rel>`. This module only reads and confines
 * the index. Trust is not decided here: the bundle's bytes are checked against the host pin
 * like a network fetch (SDK_PACKAGING_SPEC §5.2), and an entry is seeded only when its
 * `srcIntegrity` equals the pin of the file the bundler verified (`ArtifactStore.seedSelfHost`).
 */

const SELFHOST_INDEX_SCHEMA_VERSION = 1;

interface SelfHostFileEntry {
  /** `sha384-<base64>` of the source bytes this compile was made from. */
  srcIntegrity: string;
  /** The compile's path, already confined: `.immediately.run/selfhost/...`. */
  out: string;
  deps: string[];
}

export interface SelfHostModuleEntry {
  version: string;
  /** The bundle's path, already confined: `.immediately.run/selfhost/...`. */
  bundle: string;
  files: Record<string, SelfHostFileEntry>;
}

export interface SelfHostIndex {
  schemaVersion: typeof SELFHOST_INDEX_SCHEMA_VERSION;
  toolchain: ArtifactToolchain;
  modules: Record<string, SelfHostModuleEntry>;
}

const SELFHOST_PREFIX = `${SELFHOST_DIR}/`;

/**
 * Confine an index path (relative to the sidecar dir, e.g. `selfhost/<name>/<v>/bundle.json`)
 * to `.immediately.run/selfhost/`, returning the root-relative path or `null`. The same rule
 * as `outWithinArtifacts`: an absolute path, or a `..` that climbs out, names nothing.
 */
export function withinSelfHost(rel: unknown): string | null {
  if (typeof rel !== 'string' || rel === '' || rel.startsWith('/')) return null;
  const joined = normalize(`${SIDECAR_DIR}/${rel}`);
  return joined.startsWith(SELFHOST_PREFIX) && joined.length > SELFHOST_PREFIX.length ? joined : null;
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === 'string');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseFileEntry(value: unknown): SelfHostFileEntry | null {
  if (!isRecord(value)) return null;
  if (typeof value.srcIntegrity !== 'string' || !value.srcIntegrity.startsWith('sha384-')) return null;
  if (!isStringArray(value.deps)) return null;
  const out = withinSelfHost(value.out);
  return out === null ? null : { srcIntegrity: value.srcIntegrity, out, deps: value.deps };
}

function parseModuleEntry(value: unknown): SelfHostModuleEntry | null {
  if (!isRecord(value) || typeof value.version !== 'string' || !isRecord(value.files)) return null;
  const bundle = withinSelfHost(value.bundle);
  if (bundle === null) return null;
  const files: Record<string, SelfHostFileEntry> = {};
  for (const [rel, raw] of Object.entries(value.files)) {
    // A malformed file entry drops that file alone: it live-transpiles. One bad entry must
    // never cost the module its other compiles (R3-843's lesson).
    const entry = parseFileEntry(raw);
    if (entry) files[rel] = entry;
  }
  return { version: value.version, bundle, files };
}

/**
 * Validate a parsed `selfhost/index.json`. `null` for a wrong schema or toolchain block (the
 * caller then reads nothing from the zip); a malformed module or file entry is dropped alone.
 */
export function parseSelfHostIndex(raw: unknown): SelfHostIndex | null {
  if (!isRecord(raw) || raw.schemaVersion !== SELFHOST_INDEX_SCHEMA_VERSION) return null;
  const tc = raw.toolchain;
  if (
    !isRecord(tc) ||
    typeof tc.transpiler !== 'string' ||
    typeof tc.version !== 'string' ||
    typeof tc.toolchainHash !== 'string' ||
    typeof tc.preset !== 'string'
  ) {
    return null;
  }
  if (!isRecord(raw.modules)) return null;
  const modules: Record<string, SelfHostModuleEntry> = {};
  for (const [name, value] of Object.entries(raw.modules)) {
    const entry = parseModuleEntry(value);
    if (entry) modules[name] = entry;
  }
  return {
    schemaVersion: SELFHOST_INDEX_SCHEMA_VERSION,
    toolchain: { transpiler: tc.transpiler, version: tc.version, toolchainHash: tc.toolchainHash, preset: tc.preset },
    modules,
  };
}

/** The index's entry for `name` at exactly `version`, or `null`: a zip built for another
 *  version of the module carries nothing for this one. */
export function selfHostEntry(index: SelfHostIndex, name: string, version: string): SelfHostModuleEntry | null {
  const entry = Object.prototype.hasOwnProperty.call(index.modules, name) ? index.modules[name] : undefined;
  return entry !== undefined && entry.version === version ? entry : null;
}
