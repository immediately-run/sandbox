import { isAppRoute, SANDBOX_ROWS } from '../headers';
import { serveStatic } from '../static-site';

export default {
  fetch: (request, env) =>
    serveStatic(request, env.ASSETS, {
      rows: SANDBOX_ROWS,
      fallback: (path) => (isAppRoute(path) ? '/index.html' : null),
    }),
} satisfies ExportedHandler<{ ASSETS: Fetcher }>;
