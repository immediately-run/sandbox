import { PLATFORM_TARBALL_KEY, platformPackage } from '@immediately-run/transpiler';

import { registerImmutableUrlPrefix, retryFetch } from '../../utils/fetch';
import { sha384Bytes } from '../../utils/sri';
import { NPM_TARBALL_ROOT, npmTarballUrl, unpkgFileUrl } from '../moduleOrigins';
import { SelfHostResolutionError } from '../registryResolvedModules';
import type { FileHashes } from '../sdkIntegrity';
import type { ICDNModule } from './module-cdn';
import { unpackNpmTarball } from './npmTarball';

/*
 * A third-party package the host has hashes for (SDK_PACKAGING_SPEC §5.2, IR-150).
 *
 * The hashes are of npm's own files, so the bytes must be npm's too: the module CDN and esm.sh
 * serve compiled forms that nothing outside them can vouch for. The bytes come from the app's
 * cache zip or from npm's files over the network, and every one is checked here before anything
 * reads it. Which of the two carried them does not matter.
 */

registerImmutableUrlPrefix(NPM_TARBALL_ROOT);

/** Fetch the bytes at an immutable URL. `sri` is the hash they should have, for the cache. */
export type PinnedFetcher = (url: string, sri: string) => Promise<Uint8Array>;

export const nativePinnedFetcher: PinnedFetcher = async (url, sri) =>
  new Uint8Array(await (await retryFetch(url, { maxRetries: 5, pinnedSri: sri })).arrayBuffer());

/** Bytes that are not the ones the host has a hash for. The boot stops on it. */
export class PackageIntegrityError extends SelfHostResolutionError {
  constructor(readonly packageName: string, version: string, readonly file: string) {
    super(
      `${packageName}@${version} failed integrity verification (${file}). ` +
        `Its bytes do not match the host's hashes. ` +
        `(SDK_PACKAGING_SPEC §5.2: verification fails closed.)`,
    );
    this.name = 'PackageIntegrityError';
  }
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const zipFiles = (bytes: Uint8Array): Record<string, string> | null => {
  try {
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const files = parsed?.files;
    if (parsed?.schemaVersion !== 1 || !files || typeof files !== 'object' || Array.isArray(files)) return null;
    if (!Object.values(files).every((content) => typeof content === 'string')) return null;
    return files;
  } catch {
    return null;
  }
};

export class PinnedPackage {
  private reads = new Map<string, Promise<string>>();
  /** Files whose bytes are in memory: a zip copy's, still unchecked, or a checked tarball's. */
  private carried = new Map<string, Uint8Array>();
  private tarball = false;

  constructor(
    readonly name: string,
    readonly version: string,
    private readonly hashes: FileHashes,
    private readonly fetcher: PinnedFetcher,
  ) {}

  /**
   * Fetch what a boot reads and return the package's file map. Only `package.json` is inlined:
   * the resolver reads it from the map. Every other file is a number, which `RegistryFS`
   * answers through {@link read}. `zipCopy` is the app zip's copy, when it carries one.
   */
  async load(zipCopy: Uint8Array | null): Promise<ICDNModule> {
    const tarballHash = this.hashes[PLATFORM_TARBALL_KEY];
    if (tarballHash !== undefined) {
      const bytes = zipCopy ?? (await this.fetcher(npmTarballUrl(this.name, this.version), tarballHash));
      await this.check(PLATFORM_TARBALL_KEY, bytes, tarballHash);
      this.carried = await unpackNpmTarball(bytes);
      this.tarball = true;
    } else if (zipCopy) {
      const files = zipFiles(zipCopy);
      if (!files) throw new PackageIntegrityError(this.name, this.version, 'zip copy');
      for (const [rel, content] of Object.entries(files)) {
        this.carried.set(rel, encoder.encode(content));
      }
    }
    const rels = this.tarball ? [...this.carried.keys()] : Object.keys(this.hashes);
    // The size only answers a synchronous stat, which nothing does before the file is read.
    const files: ICDNModule['f'] = Object.fromEntries(rels.map((rel) => [rel, 0]));
    const boot = (platformPackage(this.name, this.version)?.bootFiles ?? []).filter((rel) => rel in files);
    const [manifest] = await Promise.all(['package.json', ...boot].map((rel) => this.read(rel)));
    files['package.json'] = { c: manifest, d: [], t: false };
    return { f: files, m: [] };
  }

  /** One file's text, checked. A failed request is not remembered, so a later read retries. */
  read(rel: string): Promise<string> {
    let promise = this.reads.get(rel);
    if (!promise) {
      promise = this.readChecked(rel);
      promise.catch(() => this.reads.delete(rel));
      this.reads.set(rel, promise);
    }
    return promise;
  }

  private async readChecked(rel: string): Promise<string> {
    const carried = this.carried.get(rel);
    if (this.tarball) {
      if (!carried) throw new Error(`${this.name}@${this.version} has no file ${rel}`);
      return decoder.decode(carried);
    }
    const expected = this.hashes[rel];
    if (expected === undefined) throw new PackageIntegrityError(this.name, this.version, rel);
    const bytes = carried ?? (await this.fetcher(unpkgFileUrl(this.name, this.version, rel), expected));
    await this.check(rel, bytes, expected);
    return decoder.decode(bytes);
  }

  private async check(rel: string, bytes: Uint8Array, expected: string): Promise<void> {
    if ((await sha384Bytes(bytes)) !== expected) throw new PackageIntegrityError(this.name, this.version, rel);
  }
}
