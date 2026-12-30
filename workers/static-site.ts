/**
 * How a static site is served from Workers assets. The assets are configured to do nothing by
 * themselves (no redirects, no fallback, no 404 page), so every answer comes from this file.
 */

/** The headers of the paths that `match` accepts. A row states all of them: rows never merge. */
export interface HeaderRow {
  readonly match: RegExp;
  readonly headers: Readonly<Record<string, string>> & { readonly 'Cache-Control': string };
}

export interface StaticSite {
  /** The first row that matches wins, so the most specific comes first and the last matches all. */
  readonly rows: readonly HeaderRow[];
  /** The asset to serve for a path that has none, or null for a 404. */
  readonly fallback: (path: string) => string | null;
  /** Paths answered with a 302, before any asset is looked up. */
  readonly redirects?: Readonly<Record<string, string>>;
}

/** Hosting sends this on every custom domain. A year, so losing it would show up late. */
const STRICT_TRANSPORT_SECURITY = 'max-age=31556926';

const ALLOW = 'GET, HEAD, OPTIONS';

const decodeSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch (error) {
    // `%zz` and `%ff` have no decoded form. No asset has such a name, so the path stays a miss.
    if (error instanceof URIError) return segment;
    throw error;
  }
};

const collapseSlashes = (path: string): string => path.replace(/\/{2,}/g, '/');

/**
 * The path that rows, redirects and fallbacks are matched against. The asset lookup decodes a
 * path too, so matching the raw one would let `/m3%2Ehtml` serve a document without its headers.
 */
const decodedPath = (pathname: string): string => collapseSlashes(pathname.split('/').map(decodeSegment).join('/'));

const encodedPath = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

const headersFor = (rows: readonly HeaderRow[], path: string): Headers => {
  const row = rows.find(({ match }) => match.test(path));
  if (!row) throw new Error('the header table has no row that matches every path');
  return new Headers({ ...row.headers, 'Strict-Transport-Security': STRICT_TRANSPORT_SECURITY });
};

/** Answer `request` from `assets`, as `site` says. */
export const serveStatic = async (request: Request, assets: Fetcher, site: StaticSite): Promise<Response> => {
  const url = new URL(request.url);
  if (url.pathname.includes('//')) {
    const headers = headersFor(site.rows, decodedPath(url.pathname));
    headers.set('Cache-Control', 'no-cache');
    headers.set('Location', collapseSlashes(url.pathname) + url.search);
    return new Response(null, { status: 307, headers });
  }

  const path = decodedPath(url.pathname);
  const headers = headersFor(site.rows, path);

  if (request.method === 'OPTIONS') {
    headers.set('Allow', ALLOW);
    return new Response(null, { status: 200, headers });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    headers.set('Allow', ALLOW);
    headers.set('Cache-Control', 'no-cache');
    return new Response(null, { status: 405, headers });
  }

  const redirect = site.redirects && Object.hasOwn(site.redirects, path) ? site.redirects[path] : undefined;
  if (redirect !== undefined) {
    headers.set('Cache-Control', 'no-cache');
    headers.set('Location', redirect + url.search);
    return new Response(null, { status: 302, headers });
  }

  // The request goes along for its method and its `If-None-Match`.
  const lookUp = (asset: string) => assets.fetch(new Request(new URL(encodedPath(asset), url), request));
  let response = await lookUp(path);
  if (response.status === 404) {
    const fallback = site.fallback(path);
    if (fallback !== null) response = await lookUp(fallback);
  }

  if (response.status === 404) {
    // A year of `Cache-Control` belongs to a file. It must not keep a missing one missing.
    headers.set('Cache-Control', 'no-cache');
    headers.set('Content-Type', 'text/plain; charset=utf-8');
    return new Response('Not found', { status: 404, headers });
  }

  const answer = new Response(response.body, response);
  headers.forEach((value, name) => answer.headers.set(name, value));
  return answer;
};
