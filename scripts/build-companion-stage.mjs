import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = new URL('../', import.meta.url);
const source = new URL('src/companion-stage/', root);
const output = process.argv[2] ? pathToFileURL(resolve(process.argv[2]) + sep) : new URL('dist/companion-stage/', root);
const hash = (bytes, encoding = 'hex') => createHash('sha256').update(bytes).digest(encoding);

async function script(name, define) {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL(`${name}.js`, source))],
    bundle: true,
    minify: true,
    platform: 'browser',
    format: 'esm',
    write: false,
    define,
  });
  const { contents } = outputFiles[0];
  const filename = `${name}-${hash(contents)}.js`;
  await writeFile(new URL(filename, output), contents);
  return filename;
}

await mkdir(output, { recursive: true });
const wasm = await readFile(new URL('node_modules/esbuild-wasm/esbuild.wasm', root));
const wasmFile = `compiler-${hash(wasm)}.wasm`;
await writeFile(new URL(wasmFile, output), wasm);
const compiler = await script('compiler', {
  __COMPANION_WASM__: JSON.stringify(`./${wasmFile}`),
  __COMPANION_WASM_SHA__: JSON.stringify(hash(wasm, 'base64')),
});
const runner = await script('runner', { __COMPANION_COMPILER__: JSON.stringify(`./${compiler}`) });
const html = await readFile(new URL('runner.html', source), 'utf8');
await writeFile(new URL('runner.html', output), html.replace('"./runner.js"', `"./${runner}"`));
