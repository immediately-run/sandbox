/**
 * The headers of `sandbox.immediately.run` and `sandbox-m3.immediately.run`. While Firebase
 * Hosting serves them too, `firebase.json` says the same (`test/hosting-parity.test.mjs`).
 */
import { buildM3ConnectionAllowlist, buildM3Csp, M3_PERMISSIONS_POLICY } from '../src/security/m3Csp';
import type { HeaderRow } from './static-site';

/** A frame has an opaque origin, so it can read a file only if every origin can. */
const ANY_ORIGIN = { 'Access-Control-Allow-Origin': '*' };

/** The name has a hash of the content, so the bytes under one address never change. */
const ONE_YEAR = { 'Cache-Control': 'public, max-age=31536000' };

/** For the documents, which name files that the next deploy deletes. */
const REVALIDATE = { 'Cache-Control': 'no-cache' };

/** What Hosting sends where `firebase.json` names no `Cache-Control`. */
const ONE_HOUR = { 'Cache-Control': 'max-age=3600' };

const M3_POLICIES = {
  'Content-Security-Policy': buildM3Csp(),
  'Connection-Allowlist': buildM3ConnectionAllowlist(),
  'Permissions-Policy': M3_PERMISSIONS_POLICY,
};

const FILE_ROWS: readonly HeaderRow[] = [
  { match: /\.html$/, headers: REVALIDATE },
  { match: /\.(js|js\.map)$/, headers: { ...ANY_ORIGIN, ...ONE_YEAR } },
  { match: /^\/fonts\/[^/]*\.css$/, headers: { ...ANY_ORIGIN, ...ONE_HOUR } },
  { match: /\.(eot|otf|ttf|ttc|woff|woff2|font\.css|json)$/, headers: { ...ANY_ORIGIN, ...ONE_HOUR } },
  { match: /^/, headers: ONE_HOUR },
];

export const SANDBOX_ROWS: readonly HeaderRow[] = [
  {
    match: /^\/companion-stage\/runner\.html$/,
    headers: {
      'Content-Security-Policy': 'frame-ancestors https://immediately.run',
      'Permissions-Policy': M3_PERMISSIONS_POLICY,
      ...REVALIDATE,
    },
  },
  {
    match: /^\/companion-stage\/compiler-[^/]*\.js$/,
    headers: {
      'Content-Security-Policy':
        "default-src 'none'; script-src 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'; object-src 'none'",
      ...ANY_ORIGIN,
      ...ONE_YEAR,
    },
  },
  { match: /^\/m3\.html$/, headers: { ...M3_POLICIES, ...REVALIDATE } },
  ...FILE_ROWS,
];

/** The M3 policies on every path: an app may move its frame to any document of this origin. */
export const SANDBOX_M3_ROWS: readonly HeaderRow[] = FILE_ROWS.map(({ match, headers }) => ({
  match,
  headers: { ...headers, ...M3_POLICIES },
}));

/** A missing document, script or source map is a real 404. Anything else is a route of an app. */
export const isAppRoute = (path: string): boolean => !/\.(js|js\.map|html)$/.test(path);
