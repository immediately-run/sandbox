// LOCAL_COMPANION_SPEC §3.1. The host verifies the Git tree and each blob before
// answering this worker's private source port. This compiler has no registry,
// HTTP, overlay or snapshot resolver.
import { build, initialize } from 'esbuild-wasm';

async function prepareCompiler() {
  const response = await fetch(new URL(__COMPANION_WASM__, import.meta.url), { redirect: 'error' });
  if (!response.ok) throw new Error('Companion compiler unavailable');
  const bytes = await response.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (btoa(String.fromCharCode(...hash)) !== __COMPANION_WASM_SHA__) throw new Error('Wrong companion compiler digest');
  await initialize({ wasmModule: await WebAssembly.compile(bytes), worker: false });
}
const ready = prepareCompiler();
void ready.catch(() => undefined);

const loaders = { ts: 'ts', tsx: 'tsx', js: 'js', mjs: 'js', jsx: 'jsx', json: 'json' };
const loaderFor = (name) => {
  const extension = name.split('.').at(-1);
  return Object.hasOwn(loaders, extension) ? loaders[extension] : undefined;
};
const isSource = (name) =>
  typeof name === 'string' &&
  name.split('/').every((part) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part)) &&
  Boolean(loaderFor(name));

addEventListener(
  'message',
  async ({ data: { entry }, ports: [source] }) => {
    const awaiting = new Map();
    let nextId = 0;
    source.onmessage = ({ data: { id, text } }) => {
      const resolve = awaiting.get(id);
      awaiting.delete(id);
      resolve?.(text);
    };
    const read = async (path) => {
      const text = await new Promise((resolve) => {
        const id = ++nextId;
        awaiting.set(id, resolve);
        source.postMessage({ id, path });
      });
      if (typeof text !== 'string') throw new Error('Missing verified source input');
      return text;
    };
    try {
      await ready;
      if (!isSource(entry)) throw new Error('Invalid stage entry');
      const { outputFiles } = await build({
        entryPoints: [entry],
        platform: 'browser',
        format: 'iife',
        bundle: true,
        minify: true,
        write: false,
        logLevel: 'silent',
        plugins: [
          {
            name: 'verified-sources',
            setup(builder) {
              builder.onResolve({ filter: /.*/ }, ({ kind, path, importer }) => {
                if (kind === 'entry-point') return { path, namespace: 'verified' };
                const origin = 'https://verified.invalid';
                const prefix = '/bundle/';
                if (path.startsWith('./') || path.startsWith('../')) {
                  const target = new URL(path, `${origin}${prefix}${importer}`);
                  const name = target.pathname.slice(prefix.length);
                  if (
                    target.origin === origin &&
                    target.pathname.startsWith(prefix) &&
                    !target.search &&
                    !target.hash &&
                    isSource(name)
                  )
                    return { path: name, namespace: 'verified' };
                }
                return { errors: [{ text: 'Only imports inside the verified bundle are allowed' }] };
              });
              builder.onLoad({ filter: /.*/, namespace: 'verified' }, async ({ path }) => ({
                contents: await read(path),
                loader: loaderFor(path),
              }));
            },
          },
        ],
      });
      postMessage({ compiled: { code: outputFiles[0].text } });
    } catch {
      postMessage({ error: 'Could not compile the verified stage.' });
    } finally {
      source.close();
    }
  },
  { once: true },
);
