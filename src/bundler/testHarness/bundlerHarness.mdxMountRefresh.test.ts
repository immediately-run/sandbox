import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fs } from '@zenfs/core';

import { applyMountChange } from '../../protocol/fsChange';
import { createBundlerHarness, installEvalGlobals, mountInMemoryFs } from './bundlerHarness';

// Jest's CJS VM cannot import MDX's ESM compiler. Run only that compiler in native
// Node; all other worker methods, the MessagePort RPC, transforms and HMR are real.
// The adapter returns the real compiler's output/errors, never fixture JS.
jest.mock('@immediately-run/transpiler', () => {
  const actual = jest.requireActual('@immediately-run/transpiler');
  const { execFileSync } = require('node:child_process');
  return {
    ...actual,
    compileMdx: async (code: string, path: string) => {
      const script = `
        const { compileMdx } = require(process.argv[1]);
        const { code, path } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
        compileMdx(code, path).then(
          code => process.stdout.write(JSON.stringify({ code })),
          error => process.stdout.write(JSON.stringify({ error: {
            message: error.message, line: error.line, column: error.column
          } }))
        );
      `;
      const result = JSON.parse(
        execFileSync(process.execPath, ['-e', script, require.resolve('@immediately-run/transpiler')], {
          input: JSON.stringify({ code, path }),
          encoding: 'utf8',
          timeout: 30000,
        }),
      );
      if (result.error) throw Object.assign(new Error(result.error.message), result.error);
      return result.code;
    },
  };
});

jest.setTimeout(60000);

it('refreshes an imported mounted MDX body and recovers from a syntax error without reloading', async () => {
  const restore = installEvalGlobals();
  const reload = jest.spyOn(location, 'reload');
  const h = await createBundlerHarness(
    {
      'package.json': JSON.stringify({ name: 'mdx-mount-refresh', main: 'src/main' }),
      'src/main.ts': "import Body from '/mnt/corpus/section.mdx'; export default Body;",
    },
    { forCompile: true },
  );
  const unmount = await mountInMemoryFs('/mnt/corpus', { 'section.mdx': 'Before.\n' });
  try {
    // Real Refresh family registration/acceptance; a renderer is not needed to
    // assert recompilation and execution of the new component's body.
    await h.bundler.addPreloadedModule(
      'react-refresh/runtime',
      readFileSync(
        join(dirname(require.resolve('react-refresh/runtime')), 'cjs/react-refresh-runtime.development.js'),
        'utf8',
      ),
    );
    await h.bundler.addPreloadedModule(
      'react/jsx-runtime',
      'exports.jsx = exports.jsxs = (type, props) => typeof type === "function" ? type(props) : ({ type, props });',
    );
    await h.bundler.addPreloadedModule('@immediately-run/sdk/MDXProvider', 'exports.useMDXComponents = () => ({});');
    const evaluate = await h.bundler.compile();
    (evaluate as () => unknown)();
    const module = h.bundler.getModule('/mnt/corpus/section.mdx')!;
    const body = () => module.evaluate().context.exports.default().props.children;
    expect(body()).toBe('Before.');
    expect(module.isHot()).toBe(true);

    const edit = async (source: string) => {
      await fs.promises.writeFile('/mnt/corpus/section.mdx', source);
      let compile: ReturnType<typeof h.bundler.compile> | undefined;
      applyMountChange(
        { path: '/mnt/corpus', changes: [{ path: '/section.mdx', kind: 'change' }], recompile: true },
        {
          emit: () => undefined,
          getModule: (path) => h.bundler.getModule(path),
          markFilesChanged: (paths) => h.bundler.markFilesChanged(paths),
          scheduleCompile: () => {
            compile = h.bundler.compile();
          },
          warn: (message) => {
            throw new Error(message);
          },
        },
      );
      expect(compile).toBeDefined();
      await compile;
    };
    await edit('After, with substantially longer text.\n');
    expect(body()).toBe('After, with substantially longer text.');
    const lastGood = module.evaluate().context.exports.default;
    await expect(edit('<Broken\n')).rejects.toBeDefined();
    expect(lastGood().props.children).toBe('After, with substantially longer text.');
    await edit('Repaired.\n');
    expect(body()).toBe('Repaired.');

    // Unknown changed paths are not marked directly, but a newly added import in
    // the already-loaded MDX must still discover and compile its dependency.
    await fs.promises.writeFile('/mnt/corpus/new.mdx', 'Newly imported section.\n');
    expect(h.bundler.getModule('/mnt/corpus/new.mdx')).toBeUndefined();
    await edit("import Extra from './new.mdx'\n\n<Extra />\n");
    expect(body()).toBe('Newly imported section.');
    expect(h.bundler.getModule('/mnt/corpus/new.mdx')!.isHot()).toBe(true);
    expect(reload).not.toHaveBeenCalled();
  } finally {
    unmount();
    await h.teardown();
    reload.mockRestore();
    restore();
  }
});
