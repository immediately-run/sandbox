import { underAppRoot } from '../../fsLayout';
import { createBundlerHarness, FULL_COMPILE_FIXTURE, installEvalGlobals, type BundlerHarness } from './bundlerHarness';

// ASYNC_EXECUTION_SPEC §18.4: the app's own entry does not run in a job. The bundler otherwise
// applies the side-effect imports of `src/main` whatever the entry is.
const FIXTURE = {
  ...FULL_COMPILE_FIXTURE,
  'package.json': JSON.stringify({ name: 'job-fixture', main: 'src/job' }),
  'src/job.ts': 'export default 1;\n',
  'src/main.ts': "import './effect';\nexport default 1;\n",
  'src/effect.ts': 'export default 1;\n',
};

describe('the side-effect imports of the app entry', () => {
  let h: BundlerHarness;
  let restore: () => void;

  beforeAll(async () => {
    restore = installEvalGlobals();
    h = await createBundlerHarness(FIXTURE, { forCompile: true });
  }, 60000);

  afterAll(async () => {
    await h.teardown();
    restore();
  });

  /** Is the module in the graph after a first load in a frame with this query? */
  const bundledIn = async (search: string) => {
    (globalThis.location as { search: string }).search = search;
    h.bundler.isFirstLoad = true;
    await h.bundler.compile();
    expect(h.bundler.modules.has(underAppRoot('/src/job.ts'))).toBe(true);
    return h.bundler.modules.has(underAppRoot('/src/effect.ts'));
  };

  it('are left out of an unattended run, and applied in an attended frame', async () => {
    expect(await bundledIn('?unattended=1&href=x')).toBe(false);
    expect(await bundledIn('?href=x')).toBe(true);
  }, 60000);
});
