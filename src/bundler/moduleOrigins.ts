/**
 * Every network origin the **bundler itself** reaches for module loading, in one
 * place.
 *
 * These used to sit as private constants next to the code that fetches them,
 * which was fine until the M3 per-frame CSP (`security/m3Csp.ts`,
 * `UI_AS_APPS_SPEC §G1a` / R3-234) had to enumerate the same set: an M3 app
 * shares this document with the bundler, so a `connect-src` that misses one of
 * these does not contain the app — it stops every M3 app from booting, in
 * production, with no local signal.
 *
 * So they are single-sourced here and consumed by both the fetchers and the
 * policy (ways_of_working §6: shared vocabularies are published once, not
 * copied). `security/m3Csp.test.ts` asserts the policy still covers each one.
 */

/**
 * The live dependency-resolution CDN (`/dep_tree/` + `/package/`).
 * `PRETRANSPILED_ARTIFACTS_SPEC §0/§5.4` references its endpoints.
 */
export const CDN_ROOT = 'https://sandpack-cdn-staging.blazingly.io/';

/** Registry file reads at registry-resolved exact versions (`RegistryFS`). */
export const UNPKG_ROOT = 'https://unpkg.com/';

/**
 * The unpkg URL of one registry file at an EXACT version — the one address
 * shape both unpkg consumers agree on (`RegistryFS.defaultFetchFile` and the
 * esm-fallback subpath loader). Exact-version URLs are immutable, which is
 * what makes them eligible for the persistent immutable cache; a RANGE in
 * place of `version` is NOT — see `bypassImmutableCache` in utils/fetch.ts.
 */
export const unpkgFileUrl = (name: string, version: string, relPath: string): string =>
  `${UNPKG_ROOT}${name}@${version}/${relPath}`;

/**
 * npm's registry, for one package's tarball: `core-js`, which loads whole (IR-150). The path
 * keeps the frame's reach to that package's downloads, because the registry's other paths
 * accept writes from anyone with a token.
 */
export const NPM_TARBALL_ROOT = 'https://registry.npmjs.org/core-js/-/';

/** The registry URL of a package's tarball at an exact version. Such a URL is immutable. */
export const npmTarballUrl = (name: string, version: string): string =>
  `https://registry.npmjs.org/${name}/-/${name.slice(name.indexOf('/') + 1)}-${version}.tgz`;

/** The esm.sh fallback for packages the primary CDN cannot resolve. */
export const ESM_ORIGIN = 'https://esm.sh';

/**
 * Self-hosted, versioned builds published by a module's own release CI, keyed by
 * module name (`SDK_PACKAGING_SPEC §5/§11`, Option A). Each `<base>/v/<version>/`
 * path encodes the exact version, so its responses are immutable. The map lives in
 * `@immediately-run/platform-constants` since R3-1439, because the cache-zip emitter
 * fetches the same origin to carry the SDK in the zip (PRETRANSPILED_ARTIFACTS_SPEC §4.5).
 */
export { SELF_HOST_BASES } from '@immediately-run/platform-constants';
