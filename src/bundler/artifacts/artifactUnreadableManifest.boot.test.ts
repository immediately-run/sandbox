import { CONTRIBUTE_MANIFEST_PATH } from '@immediately-run/platform-constants';

import { ARTIFACTS_DIR } from './artifactIndex';
import { getEmbeddedToolchain } from './embeddedToolchain';
import {
  createBundlerHarness,
  EVAL_FIXTURE,
  installEvalGlobals,
  type BundlerHarness,
} from '../testHarness/bundlerHarness';

// IR-261 — a real compile() over a zip with a current stamp and a truncated manifest: the
// modules are live-transpiled, and the boot says why. In its own file because compile() tests
// want a fresh module registry.

const FIXTURE: Record<string, string> = {
  ...EVAL_FIXTURE,
  [CONTRIBUTE_MANIFEST_PATH]: '{"schemaVersion":1,"entries":[{"path":"src/ans',
  [`${ARTIFACTS_DIR}/index.json`]: JSON.stringify({
    schemaVersion: 1,
    toolchain: { transpiler: '@immediately-run/transpiler', preset: 'react', ...getEmbeddedToolchain() },
    files: { '/src/answer.ts': { srcSha: 'sha-answer', out: 'transpiled/src/answer.ts.js', deps: [] } },
  }),
  [`${ARTIFACTS_DIR}/transpiled/src/answer.ts.js`]: '/* never served */ exports.x = 1;\n',
};

describe('IR-261 — the unreadable-manifest boot line', () => {
  let h: BundlerHarness;
  afterEach(() => h?.teardown());

  it('names the root once, beside the seeded-0 count', async () => {
    const restoreGlobals = installEvalGlobals();
    const spy = jest.spyOn(console, 'info').mockImplementation(() => {});
    let lines: string[];
    try {
      h = await createBundlerHarness(FIXTURE, { forCompile: true });
      await h.bundler.compile();
      lines = spy.mock.calls.map((c) => String(c[0]));
    } finally {
      spy.mockRestore();
      restoreGlobals();
    }
    expect(lines.filter((l) => l.includes('manifest cannot be read'))).toEqual([
      '[ir-artifacts] /app: its manifest cannot be read, so its modules are live-transpiled',
    ]);
    expect(lines.some((l) => l.startsWith('[ir-artifacts] seeded 0 '))).toBe(true);
  }, 30000);
});
