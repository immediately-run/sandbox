import { fs } from '@zenfs/core';
import { underAppRoot } from '../fsLayout';
import { createBundlerHarness, installEvalGlobals, type BundlerHarness } from './testHarness/bundlerHarness';

// The 2026-12-23 field-test shape: an in-browser agent deleted the app's Nav component
// BEFORE it rewrote the app's App.tsx without that import. The preview showed
// "Cannot find module '/app/src/components/Nav' from '/app/src/App.tsx'" and stayed on it
// after the rewrite, until a full reload. Two faults stacked:
//   1. A module reset by an edit kept its PREVIOUS compile's dependency set, and
//      `_transformModule` walks that set after compiling — so the removed import was
//      still resolved, and threw, on every recompile.
//   2. The deleted file itself was "re-transformed", which can only fail, with a
//      misleading "failed fetch" message from a transform nothing awaited.
// The harness runs the real bundler, resolver and Babel over a real ZenFS tree, and the
// tests run in order over one harness (one babel loopback per file).
jest.setTimeout(60000);

const NAV = underAppRoot('/src/components/Nav.ts');
const FOOTER = underAppRoot('/src/components/Footer.ts');
const MAIN = underAppRoot('/src/main.ts');

function compiledCodeFor(h: BundlerHarness, needle: string): string | undefined {
  const states = h.sentMessages.filter((m) => m.type === 'state');
  const state = states[states.length - 1]?.data as
    | { state?: { transpiledModules?: Record<string, { source?: { compiledCode?: string } }> } }
    | undefined;
  const mods = state?.state?.transpiledModules ?? {};
  return Object.entries(mods).find(([k]) => k.includes(needle))?.[1]?.source?.compiledCode ?? undefined;
}

describe('Bundler: delete an imported file, then rewrite its importer without it', () => {
  let h: BundlerHarness;
  let restore: () => void;

  const FIXTURE: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'delete-then-rewrite', main: 'src/main' }),
    'index.html': '<!doctype html><div id="root"></div>',
    'src/main.ts':
      "import { NAV } from './components/Nav';\nimport { FOOTER } from './components/Footer';\n" +
      '(globalThis as Record<string, unknown>).__dtr = NAV + FOOTER;\nexport default 1;\n',
    'src/components/Nav.ts': "export const NAV = 'nav';\n",
    'src/components/Footer.ts': "export const FOOTER = 'footer';\n",
  };

  beforeAll(async () => {
    restore = installEvalGlobals();
    h = await createBundlerHarness(FIXTURE, { forCompile: true });
    ((await h.bundler.compile()) as () => unknown)();
    h.bundler.enableHMR();
  }, 60000);

  afterAll(async () => {
    await h.teardown();
    restore();
  });

  it('the starting graph imports both files', () => {
    expect([...h.bundler.getModule(MAIN)!.dependencies]).toEqual(expect.arrayContaining([NAV, FOOTER]));
  });

  it('deleting a still-imported file fails the recompile naming the file AND its importer — not a "failed fetch"', async () => {
    await fs.promises.unlink(NAV);
    h.bundler.markFilesChanged([NAV]);

    await expect(h.bundler.compile()).rejects.toThrow(
      /Cannot find module '\/app\/src\/components\/Nav(\.ts)?' from '\/app\/src\/main\.ts'/,
    );
    // The deleted file left the graph rather than being re-read.
    expect(h.bundler.getModule(NAV)).toBeUndefined();
  });

  it('rewriting the importer without the deleted import recovers the preview', async () => {
    await fs.promises.writeFile(
      MAIN,
      "import { FOOTER } from './components/Footer';\n(globalThis as Record<string, unknown>).__dtr = FOOTER;\nexport default 2;\n",
    );
    h.bundler.markFilesChanged([MAIN]);
    h.sentMessages.length = 0;

    // Fails without the fix: the stale dependency set re-resolved the deleted Nav.
    const evaluate = await h.bundler.compile();
    expect(typeof evaluate).toBe('function');
    const compiled = compiledCodeFor(h, 'main.ts');
    expect(compiled).toContain('FOOTER');
    expect(compiled).not.toContain('Nav');
    expect([...h.bundler.getModule(MAIN)!.dependencies]).toEqual([FOOTER]);
  });

  it('an import removed by an edit leaves the dependency set even when its file still exists', async () => {
    await fs.promises.writeFile(MAIN, "(globalThis as Record<string, unknown>).__dtr = 'none';\nexport default 3;\n");
    h.bundler.markFilesChanged([MAIN]);

    await h.bundler.compile();

    // Footer.ts is still on disk; main no longer imports it.
    expect(await fs.promises.exists(FOOTER)).toBe(true);
    expect([...h.bundler.getModule(MAIN)!.dependencies]).toEqual([]);
    expect(h.bundler.getModule(MAIN)!.dependencyMap.size).toBe(0);
  });
});
