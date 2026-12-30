/** No Worker writes a header, a cookie, a token or an address to its log. */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWorker } from './wrangler-dev.mjs';

const SECRET = 'log-canary';

for (const name of ['sandbox', 'sandbox-m3']) {
  test(name, async (t) => {
    const worker = await startWorker(t, `workers/${name}/wrangler.toml`);
    const headers = {
      Authorization: `Bearer ${SECRET}`,
      Cookie: `session=${SECRET}`,
      'CF-Connecting-IP': '203.0.113.7',
      'X-Forwarded-For': '203.0.113.7',
      'User-Agent': SECRET,
    };
    for (const path of ['/', '/index.html', '/m3.html', '/x.js', '/x', '//x', '/%zz']) {
      for (const method of ['GET', 'OPTIONS', 'POST']) {
        await (await worker.get(path, { method, headers })).arrayBuffer();
      }
    }
    // wrangler prints a line per request, so this shows that the output of these requests is here.
    assert.match(worker.output(), /GET \/m3\.html 200/);
    assert.doesNotMatch(worker.output(), new RegExp(`${SECRET}|203\\.0\\.113\\.7`));
  });
}
