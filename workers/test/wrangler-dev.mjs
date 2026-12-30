import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const wranglerPackage = createRequire(import.meta.url).resolve('wrangler/package.json');
const WRANGLER = join(dirname(wranglerPackage), 'bin', 'wrangler.js');
const START_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

/** `get` sends the path as it is written, and doesn't follow a redirect unless told to. */
export const client = (origin) => ({
  get: (path, init) =>
    fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...init }),
});

/**
 * Run `wrangler dev` for one Worker, with its built assets, until the test that asked ends.
 * `output()` is what the Worker and wrangler printed.
 */
export async function startWorker(t, config, { env } = {}) {
  if (!existsSync(join(ROOT, config))) throw new Error(`${config} does not exist`);
  const args = ['dev', '--config', config, '--ip', '127.0.0.1', '--port', '0', '--inspector-port', '0'];
  if (env) args.push('--env', env);
  const child = spawn(process.execPath, [WRANGLER, ...args], {
    cwd: ROOT,
    env: { ...process.env, CI: 'true', NO_COLOR: '1', WRANGLER_HIDE_BANNER: 'true', WRANGLER_SEND_METRICS: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill('SIGTERM');
    await exited;
  });

  let printed = '';
  const origin = await new Promise((resolve, reject) => {
    const fail = (why) => reject(new Error(`wrangler dev ${config}: ${why}\n${printed}`));
    const timer = setTimeout(() => fail('not ready in time'), START_TIMEOUT_MS);
    const read = (chunk) => {
      printed += chunk;
      const ready = /Ready on (http:\/\/127\.0\.0\.1:\d+)/.exec(printed);
      if (!ready) return;
      clearTimeout(timer);
      resolve(ready[1]);
    };
    child.stdout.setEncoding('utf8').on('data', read);
    child.stderr.setEncoding('utf8').on('data', read);
    child.on('error', reject);
    child.on('exit', (code) => {
      clearTimeout(timer);
      fail(`exited with ${code}`);
    });
  });
  return { output: () => printed, ...client(origin) };
}

/** The headers that a site's table may set. A test names those it expects; the others are absent. */
const TABLE_HEADERS = [
  'Cache-Control',
  'Content-Security-Policy',
  'Content-Security-Policy-Report-Only',
  'Referrer-Policy',
  'Permissions-Policy',
  'Connection-Allowlist',
  'Access-Control-Allow-Origin',
];

export const tableHeaders = (response) =>
  Object.fromEntries(
    TABLE_HEADERS.filter((name) => response.headers.has(name)).map((name) => [name, response.headers.get(name)]),
  );
