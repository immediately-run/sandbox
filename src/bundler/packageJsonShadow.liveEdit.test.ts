import { fs } from '@zenfs/core';

import { underAppRoot } from '../fsLayout';
import {
  createBundlerHarness,
  EVAL_FIXTURE,
  installEvalGlobals,
  type BundlerHarness,
} from './testHarness/bundlerHarness';
import { initConfigViaBus } from './testHarness/registerFrame';

/**
 * A package.json edit made while the app runs must still reach the bundler when the host
 * delivered that same manifest at boot: a boot-time copy that outranks the file would
 * make every later edit invisible. One harness and one compile per file, as in
 * `bundlerHarness.hmr.test.ts` (the babel loopback connects once).
 */
const PKG = underAppRoot('/package.json');
const AT_BOOT = { name: 'eval-fixture', main: 'src/main' };

describe('live package.json edits with a delivered manifest', () => {
  let h: BundlerHarness;
  let restore: () => void;
  const reload = jest.fn();

  beforeAll(async () => {
    const config = await initConfigViaBus({ packageJSON: AT_BOOT });

    restore = installEvalGlobals();
    (globalThis as unknown as { location: { reload: () => void } }).location.reload = reload;
    h = await createBundlerHarness({ ...EVAL_FIXTURE, 'package.json': JSON.stringify(AT_BOOT) }, { forCompile: true });
    h.bundler.setConfigPackageJSON(config.packageJSON);
    ((await h.bundler.compile()) as () => unknown)();
  }, 60000);

  afterAll(async () => {
    await h.teardown();
    restore();
  });

  it('rewriting the same manifest does not reload', async () => {
    reload.mockClear();
    await fs.promises.writeFile(PKG, JSON.stringify(AT_BOOT, null, 2));
    h.bundler.markFilesChanged([PKG]);
    await h.bundler.compile();
    expect(reload).not.toHaveBeenCalled();
  }, 60000);

  it('adding a dependency reloads the app', async () => {
    reload.mockClear();
    await fs.promises.writeFile(PKG, JSON.stringify({ ...AT_BOOT, dependencies: { lodash: '^4.0.0' } }));
    h.bundler.markFilesChanged([PKG]);
    await h.bundler.compile();
    expect(reload).toHaveBeenCalledTimes(1);
  }, 60000);

  it('rejects a malformed live edit instead of using a stale or delivered manifest', async () => {
    reload.mockClear();
    await fs.promises.writeFile(PKG, '{ not json');
    h.bundler.markFilesChanged([PKG]);
    await expect(h.bundler.compile()).rejects.toThrow(SyntaxError);
    expect(reload).not.toHaveBeenCalled();
  }, 60000);
});
