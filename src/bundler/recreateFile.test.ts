import { fs } from '@zenfs/core';
import { underAppRoot } from '../fsLayout';
import { createBundlerHarness, installEvalGlobals, type BundlerHarness } from './testHarness/bundlerHarness';

// The 2026-12-23 production re-check of sandbox #166: App.tsx imported './Tagline';
// deleting Tagline.tsx showed "Cannot find module '/app/src/Tagline' from
// '/app/src/App.tsx'" (correct), but creating Tagline.tsx again left that error up until
// App.tsx was edited or the page reloaded. The recreated path was not in the module
// graph, so the incremental compile skipped it, and nothing retried the importer whose
// compile had failed to resolve it. The same holds for any file an importer asked for
// before it existed (an import written ahead of its file).
// The harness runs the real bundler, resolver and Babel over a real ZenFS tree, and the
// tests run in order over one harness.
jest.setTimeout(60000);

const TAGLINE = underAppRoot('/src/Tagline.ts');
const HEADER = underAppRoot('/src/Header.ts');
const MAIN = underAppRoot('/src/main.ts');

function compiledCodeFor(h: BundlerHarness, needle: string): string | undefined {
  const states = h.sentMessages.filter((m) => m.type === 'state');
  const state = states[states.length - 1]?.data as
    | { state?: { transpiledModules?: Record<string, { source?: { compiledCode?: string } }> } }
    | undefined;
  const mods = state?.state?.transpiledModules ?? {};
  return Object.entries(mods).find(([k]) => k.includes(needle))?.[1]?.source?.compiledCode ?? undefined;
}

describe('Bundler: a file that appears is picked up by the importer that failed to resolve it', () => {
  let h: BundlerHarness;
  let restore: () => void;

  const FIXTURE: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'recreate-file', main: 'src/main' }),
    'index.html': '<!doctype html><div id="root"></div>',
    'src/main.ts':
      "import { TAGLINE } from './Tagline';\n(globalThis as Record<string, unknown>).__rcf = TAGLINE;\nexport default 1;\n",
    'src/Tagline.ts': "export const TAGLINE = 'tagline v1';\n",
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

  it('deleting a still-imported file fails the recompile naming the file and its importer', async () => {
    await fs.promises.unlink(TAGLINE);
    h.bundler.markFilesChanged([TAGLINE]);

    await expect(h.bundler.compile()).rejects.toThrow(
      /Cannot find module '\/app\/src\/Tagline(\.ts)?' from '\/app\/src\/main\.ts'/,
    );
    expect(h.bundler.getModule(TAGLINE)).toBeUndefined();
  });

  it('recreating the deleted file recovers without editing the importer, and uses the new content', async () => {
    await fs.promises.writeFile(TAGLINE, "export const TAGLINE = 'tagline v2 (recreated)';\n");
    // Only the recreated file changed: main.ts is untouched.
    h.bundler.markFilesChanged([TAGLINE]);
    h.sentMessages.length = 0;

    // Fails without the fix: the recreated path was not in the graph, so nothing
    // retried main.ts and the compile kept failing on the unresolved import.
    const evaluate = await h.bundler.compile();
    expect(typeof evaluate).toBe('function');
    expect(h.bundler.getModule(MAIN)!.compilationError).toBeNull();
    expect([...h.bundler.getModule(MAIN)!.dependencies]).toEqual([TAGLINE]);
    expect(compiledCodeFor(h, 'Tagline.ts')).toContain('tagline v2 (recreated)');
  });

  it('a file created after an import of it was written is picked up the same way', async () => {
    await fs.promises.writeFile(
      MAIN,
      "import { TAGLINE } from './Tagline';\nimport { HEADER } from './Header';\n" +
        '(globalThis as Record<string, unknown>).__rcf = HEADER + TAGLINE;\nexport default 2;\n',
    );
    h.bundler.markFilesChanged([MAIN]);
    await expect(h.bundler.compile()).rejects.toThrow(/Cannot find module '\/app\/src\/Header(\.ts)?'/);

    await fs.promises.writeFile(HEADER, "export const HEADER = 'header';\n");
    h.bundler.markFilesChanged([HEADER]);
    h.sentMessages.length = 0;

    const evaluate = await h.bundler.compile();
    expect(typeof evaluate).toBe('function');
    expect([...h.bundler.getModule(MAIN)!.dependencies]).toEqual(expect.arrayContaining([TAGLINE, HEADER]));
    expect(compiledCodeFor(h, 'Header.ts')).toContain("'header'");
  });

  it('a new file nothing was looking for leaves compiled modules alone', async () => {
    const before = h.bundler.getModule(MAIN)!;
    const compiledBefore = before.compiled;
    await fs.promises.writeFile(underAppRoot('/src/Unrelated.ts'), 'export const X = 1;\n');
    h.bundler.markFilesChanged([underAppRoot('/src/Unrelated.ts')]);

    await h.bundler.compile();

    // main.ts compiled clean, so it is not re-transformed: same module, same output.
    expect(h.bundler.getModule(MAIN)).toBe(before);
    expect(h.bundler.getModule(MAIN)!.compiled).toBe(compiledBefore);
  });
});
