import { isAppRoute, SANDBOX_M3_ROWS } from '../headers';
import { serveStatic } from '../static-site';

export default {
  fetch: (request, env) =>
    serveStatic(request, env.ASSETS, {
      rows: SANDBOX_M3_ROWS,
      fallback: (path) => (isAppRoute(path) ? '/m3.html' : null),
      // `index.html` starts the bundler without the WebRTC stub and the strict `script-src` of
      // `m3.html`. It isn't among this Worker's assets either.
      redirects: { '/': '/m3.html', '/index.html': '/m3.html' },
    }),
} satisfies ExportedHandler<{ ASSETS: Fetcher }>;
