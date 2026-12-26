import { mounts } from '@zenfs/core';
import { withErrno } from 'kerium';

import { APP_ROOT, underAppRoot } from '../fsLayout';
import { createBundlerHarness, installEvalGlobals, type BundlerHarness } from './testHarness/bundlerHarness';

// IR-175: the host lists an image kept in Git LFS, and answers `ENOMEDIUM` when this reader can't
// have its bytes. That must not stop the app. Every other failed read does (R3-899).
jest.setTimeout(60000);

const FIXTURE = {
  'package.json': JSON.stringify({ name: 'unavailable-asset-fixture', main: 'src/main' }),
  'index.html': '<!doctype html><div id="root"></div>',
  'src/main.ts':
    "import logo from './logo.png';\n(globalThis as Record<string, unknown>).__logo = logo;\nexport default 1;\n",
  'src/logo.png': 'png-bytes',
  'src/eio.png': 'png-bytes',
  'src/enoent.png': 'png-bytes',
  'src/value.ts': 'export default 1;\n',
};
const LOGO = underAppRoot('/src/logo.png');

describe('Bundler: an imported file that is listed and cannot be read', () => {
  /** The files that the host lists and refuses to read, with the error it gives. */
  const refused = new Map<string, Parameters<typeof withErrno>[0]>([
    ['/src/logo.png', 'ENOMEDIUM'],
    ['/src/eio.png', 'EIO'],
    ['/src/enoent.png', 'ENOENT'],
    ['/src/value.ts', 'ENOMEDIUM'],
  ]);
  let h: BundlerHarness;
  let restore: () => void;
  let warn: jest.SpyInstance;

  beforeAll(async () => {
    restore = installEvalGlobals();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    h = await createBundlerHarness(FIXTURE, { forCompile: true });
    const host = mounts.get(APP_ROOT)!;
    const read = host.read.bind(host);
    host.read = async (path, ...rest) => {
      const code = refused.get(path);
      if (code) throw withErrno(code, 'the reader may not fetch it');
      return read(path, ...rest);
    };
    const evaluate = await h.bundler.compile();
    (evaluate as () => unknown)();
  });

  afterAll(async () => {
    await h.teardown();
    warn.mockRestore();
    restore();
  });

  it('opens the app when an image is unavailable, with a URL that has no bytes', () => {
    expect((globalThis as { __logo?: unknown }).__logo).toBe('data:image/png;base64,');
  });

  it('names the image, who imports it and the reason on the console', () => {
    const lines = warn.mock.calls.map((call) => call.join(' ')).filter((text) => text.includes(LOGO));
    expect(lines).toEqual([expect.stringContaining(`(imported by ${underAppRoot('/src/main.ts')}) is unavailable`)]);
    expect(lines[0]).toContain('the reader may not fetch it');
  });

  it('gives the image once it can be read, and the empty URL again when it no longer can', async () => {
    h.bundler.enableHMR();
    const recompile = async () => {
      h.bundler.markFilesChanged([LOGO]);
      await h.bundler.compile();
      return h.bundler.modules.get(LOGO)!.compiled;
    };
    refused.delete('/src/logo.png');
    expect(await recompile()).toContain(`"data:image/png;base64,${btoa('png-bytes')}"`);
    refused.set('/src/logo.png', 'ENOMEDIUM');
    expect(await recompile()).toContain('"data:image/png;base64,"');
  });

  it.each([
    ['an asset gives EIO', '/src/eio.png'],
    ['an asset gives ENOENT', '/src/enoent.png'],
    ['code gives ENOMEDIUM, because nothing can stand in for it', '/src/value.ts'],
  ])('fails the compile when %s', async (_, file) => {
    const path = underAppRoot(file);
    await expect(h.bundler.transformModule(path)).rejects.toThrow(path);
    // A compile waits for every import with this.
    await expect(h.bundler.moduleFinishedPromise(path)).rejects.toThrow(`"${path}" is not in the compilation tree`);
  });

  it.each(['/src/eio.png', '/src/enoent.png'])(
    'fails it too when only the bytes of %s give the error',
    async (file) => {
      const path = underAppRoot(file);
      // The host sent the text along with the mount, so only the asset transformer reads the file.
      h.bundler.fs.hydrate([{ path, content: 'png-bytes' }]);
      await expect(h.bundler.compileModuleGraph(path)).rejects.toThrow(path);
    },
  );
});
