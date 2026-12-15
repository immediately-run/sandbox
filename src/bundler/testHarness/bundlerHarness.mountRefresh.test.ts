import { fs } from '@zenfs/core';

import { applyMountChange } from '../../protocol/fsChange';
import { createBundlerHarness, installEvalGlobals, mountInMemoryFs } from './bundlerHarness';

jest.setTimeout(60000);

it('a flagged mount edit recompiles and re-evaluates an imported hot module without a reload', async () => {
  const restore = installEvalGlobals();
  const reload = jest.spyOn(location, 'reload');
  const h = await createBundlerHarness(
    {
      'package.json': JSON.stringify({ name: 'mount-refresh', main: 'src/main' }),
      'src/main.ts': "import value from '/mnt/corpus/section.ts'; export default value;",
    },
    { forCompile: true },
  );
  const section = (value: string) => `module.hot.accept(); export default ${JSON.stringify(value)};`;
  const unmount = await mountInMemoryFs('/mnt/corpus', { 'section.ts': section('before') });
  try {
    const evaluate = await h.bundler.compile();
    (evaluate as () => unknown)();
    const module = h.bundler.getModule('/mnt/corpus/section.ts')!;
    expect(module.isHot()).toBe(true);
    expect(module.evaluate().context.exports.default).toBe('before');

    await fs.promises.writeFile('/mnt/corpus/section.ts', section('after, with longer text'));
    let compile: ReturnType<typeof h.bundler.compile> | undefined;
    const emit = jest.fn();
    applyMountChange(
      {
        path: '/mnt/corpus',
        changes: [{ path: '/section.ts', kind: 'change' }],
        recompile: true,
      },
      {
        emit,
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
    expect(module.evaluate().context.exports.default).toBe('after, with longer text');
    expect(reload).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledTimes(1);
  } finally {
    unmount();
    await h.teardown();
    reload.mockRestore();
    restore();
  }
});
