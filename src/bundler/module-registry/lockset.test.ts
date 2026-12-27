/**
 * @jest-environment jsdom
 *
 * Lockset consumption tests (PRETRANSPILED_ARTIFACTS_SPEC §5.4 + plan phase 01
 * exit criteria): a valid, exactly-matching sidecar lockset replaces the
 * blocking dep_tree request; every mismatch falls back to live resolution.
 * (jsdom: importing ModuleRegistry transitively loads the evaluation runtime,
 * which references `window`/`self` at module scope.)
 */
import { ModuleRegistry } from '.';
import { Bundler } from '../bundler';
import { depMapsEqual, locksetClosureValid, locksetEchoContextFor, validateLockset } from './lockset';
import { CDN_VERSION, fetchManifest } from './module-cdn';
import {
  computeInputDepMap,
  PLATFORM_CORE_JS_VERSION,
  PLATFORM_PACKAGES,
  rootRuntimeDependencies,
} from '@immediately-run/transpiler';

jest.mock('./module-cdn', () => ({
  ...jest.requireActual('./module-cdn'),
  fetchManifest: jest.fn(),
  fetchModule: jest.fn(),
}));

const mockedFetchManifest = fetchManifest as jest.MockedFunction<typeof fetchManifest>;

// A realistic resolved set: every declared dep present at depth 0 (the registry
// now enforces this completeness on the lockset path too — a lockset missing a
// declared dep is the silent-drop bug it guards against), plus a transitive.
const RESOLVED = [
  { n: 'core-js', v: PLATFORM_CORE_JS_VERSION, d: 0 },
  { n: 'react', v: '18.3.1', d: 0 },
  { n: 'react-error-boundary', v: PLATFORM_PACKAGES['react-error-boundary'].version, d: 0 },
  { n: 'react-refresh', v: PLATFORM_PACKAGES['react-refresh'].version, d: 0 },
  { n: 'scheduler', v: '0.23.0', d: 1 },
];

// The input DepMap as loadNodeModules computes it for { react: ^18.2.0 } under
// the react preset (augmented; no build deps present).
const DEPS = {
  'core-js': PLATFORM_CORE_JS_VERSION,
  react: '^18.2.0',
  'react-error-boundary': PLATFORM_PACKAGES['react-error-boundary'].version,
  'react-refresh': PLATFORM_PACKAGES['react-refresh'].version,
};

const lockset = (overrides: Record<string, unknown> = {}) => ({
  cdnVersion: CDN_VERSION,
  dependencies: { ...DEPS },
  resolved: RESOLVED,
  ...overrides,
});

describe('validateLockset', () => {
  it('accepts a well-formed lockset at the current CDN version', () => {
    expect(validateLockset(lockset())).not.toBeNull();
  });

  it.each([
    ['null', null],
    ['non-object', 'lockset'],
    ['wrong cdnVersion', lockset({ cdnVersion: CDN_VERSION + 1 })],
    ['non-string range', lockset({ dependencies: { react: 18 } })],
    ['dependencies array', lockset({ dependencies: ['react'] })],
    ['malformed resolved entry', lockset({ resolved: [{ n: 'react', v: 18, d: 0 }] })],
    ['resolved not an array', lockset({ resolved: {} })],
  ])('rejects %s', (_label, value) => {
    expect(validateLockset(value)).toBeNull();
  });
});

describe('locksetClosureValid (PT-2: no injected top-level package)', () => {
  it('accepts a lockset whose depth-0 entries are all declared', () => {
    expect(locksetClosureValid(lockset())).toBe(true); // react d0 ∈ declared
  });

  it('rejects a lockset with an injected top-level package not in declared deps', () => {
    const poisoned = lockset({
      resolved: [...RESOLVED, { n: 'evil-pkg', v: '1.0.0', d: 0 }],
    });
    expect(locksetClosureValid(poisoned as never)).toBe(false);
  });

  it('does NOT reject an extra transitive (depth>0) entry — documented residual', () => {
    const withTransitive = lockset({
      resolved: [...RESOLVED, { n: 'some-transitive', v: '2.0.0', d: 2 }],
    });
    expect(locksetClosureValid(withTransitive as never)).toBe(true);
  });
});

describe('depMapsEqual', () => {
  it('is order-independent and exact', () => {
    expect(depMapsEqual({ a: '1', b: '2' }, { b: '2', a: '1' })).toBe(true);
    expect(depMapsEqual({ a: '1' }, { a: '2' })).toBe(false);
    expect(depMapsEqual({ a: '1' }, { a: '1', b: '2' })).toBe(false);
    expect(depMapsEqual({ a: '1', b: '2' }, { a: '1' })).toBe(false);
    expect(depMapsEqual({}, {})).toBe(true);
  });
});

describe('ModuleRegistry.fetchManifest with a lockset', () => {
  // fetchManifest never touches the bundler; a bare stub suffices.
  const registry = () => new ModuleRegistry({} as Bundler);

  beforeEach(() => {
    mockedFetchManifest.mockReset();
    // The live CDN echoes every requested top-level dep back in the resolved
    // manifest; stub it that way so the resolution-completeness invariant
    // (assertDependenciesResolved) holds. These tests exercise the lockset-vs-live
    // decision; the silent-drop failure mode itself is unit-tested in the shared
    // @immediately-run/transpiler package (depmap.test.mjs).
    mockedFetchManifest.mockImplementation(async (deps) => Object.keys(deps).map((n) => ({ n, v: '1.0.0', d: 0 })));
  });

  it('uses a matching lockset and skips the dep_tree request', async () => {
    const r = registry();
    await r.fetchManifest({ ...DEPS }, true, lockset());
    expect(r.manifest).toEqual(RESOLVED);
    expect(mockedFetchManifest).not.toHaveBeenCalled();
  });

  it.each(['the lockset', 'the live answer'])(
    'IR-150: drops an entry that is not a package name from %s',
    async (source) => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const names = [
        ...['react/cjs', '@babel/runtime/helpers', 'react/', '../react', '', '..', '@babel/..'],
        ...['node_modules', '@immediately-run/node_modules', '__csb_runtimes', '_x', '.x'],
      ];
      const hostile = [...names, '@immediately-run/sdk'].map((n) => ({ n, v: '1.0.0', d: 1 }));
      const resolved = [
        ...RESOLVED,
        ...['@babel/runtime', '@immediately-run/mdx-plugins', 'JSONStream', 'lodash._root', '@node_modules/x'].map(
          (n) => ({ n, v: '7.0.0', d: 1 }),
        ),
      ];
      const r = registry();
      if (source === 'the lockset') {
        await r.fetchManifest({ ...DEPS }, true, lockset({ resolved: [...hostile, ...resolved] }));
        expect(mockedFetchManifest).not.toHaveBeenCalled();
      } else {
        mockedFetchManifest.mockResolvedValue([...hostile, ...resolved]);
        await r.fetchManifest({ ...DEPS });
      }
      expect(r.manifest).toEqual(resolved);
      // Not for the SDK: a package that depends on it brings that entry.
      expect(warn.mock.calls.map(([message]) => /entry "(.*)"/.exec(message)?.[1])).toEqual(names);
      warn.mockRestore();
    },
  );

  it('matches against the post-filter DepMap (build deps stripped)', async () => {
    const r = registry();
    // vite is a build dep: filtered out before comparison, so the lockset
    // (computed over the filtered map) still matches.
    await r.fetchManifest({ ...DEPS, vite: '^5.0.0' }, true, lockset());
    expect(r.manifest).toEqual(RESOLVED);
    expect(mockedFetchManifest).not.toHaveBeenCalled();
  });

  it('resolves live when the dependency echo mismatches (edited deps)', async () => {
    const r = registry();
    await r.fetchManifest({ ...DEPS, zod: '^3.0.0' }, true, lockset());
    expect(mockedFetchManifest).toHaveBeenCalledTimes(1);
    // Live resolution, not the lockset's RESOLVED: includes the edited-in dep.
    expect(r.manifest.map((d) => d.n)).toContain('zod');
  });

  it('resolves live with no lockset', async () => {
    const r = registry();
    await r.fetchManifest({ ...DEPS }, true, undefined);
    expect(mockedFetchManifest).toHaveBeenCalledTimes(1);
  });

  it('rejects a lockset with an injected root and resolves live (PT-2)', async () => {
    const r = registry();
    // Echo matches the declared deps, but `resolved` smuggles an extra
    // top-level package — the whole lockset is rejected, not partially trusted.
    const poisoned = lockset({ resolved: [...RESOLVED, { n: 'evil-pkg', v: '1.0.0', d: 0 }] });
    await r.fetchManifest({ ...DEPS }, true, poisoned as never);
    expect(mockedFetchManifest).toHaveBeenCalledTimes(1);
    // Came from live resolution, not the rejected lockset (no smuggled evil-pkg).
    expect(r.manifest.map((d) => d.n)).not.toContain('evil-pkg');
    expect(r.manifest.map((d) => d.n)).toEqual(Object.keys(DEPS).sort());
  });

  it('catches a lockset MISSING a declared dep (baked-in CDN drop), not silently skipping it', async () => {
    // Fallback disabled (null) to isolate the completeness guard: the CLI builds
    // the sidecar lockset against the SAME primary CDN, so a CDN drop is frozen
    // out of `resolved`. The echo matches and closure passes (closure only rejects
    // INJECTED roots), so this would silently skip before — now the guard fires on
    // the lockset path too. (With the fallback enabled it would instead route the
    // dropped dep to esm.sh; that path is covered in esm-fallback.test.ts.)
    const r = new ModuleRegistry({} as Bundler, null);
    const deps = { ...DEPS, 'lucide-react': '^1.21.0' };
    const incomplete = lockset({ dependencies: { ...deps } }); // resolved=RESOLVED lacks lucide-react
    // R3-1383: caught, and recorded for the import rather than failing the boot.
    await expect(r.fetchManifest(deps, true, incomplete)).resolves.toBeUndefined();
    expect(r.deferredFailure('lucide-react')?.message).toMatch(/Could not resolve.*lucide-react@\^1\.21\.0/);
    expect(mockedFetchManifest).not.toHaveBeenCalled(); // lockset echo matched; no live fetch attempted
  });
});

// R3-844 — the git-library consumer's lockset. The CLI's echo (written with the
// shared `computeInputDepMap`) INCLUDES the app's git-form entries; this
// runtime's fetch input EXCLUDES them (mount-resolved). The exact comparator
// could never hold, so the lockset never applied and a dependency-CDN outage
// blanked exactly the apps the library-mount rail serves (the R3-815 drill,
// 2026-09-29). The echo context closes it: match against the pre-strip map,
// drop the git names when applying.
describe("R3-844 — a git-library consumer's lockset applies (echo parity)", () => {
  const registry = () => new ModuleRegistry({} as Bundler);

  beforeEach(() => {
    mockedFetchManifest.mockReset();
    mockedFetchManifest.mockImplementation(async (deps) => Object.keys(deps).map((n) => ({ n, v: '1.0.0', d: 0 })));
  });

  // The drill's app shape: landing-page with omnibox pinned as a git library.
  const GIT_NAME = '@immediately-run/omnibox';
  const GIT_RANGE = 'github:immediately-run/omnibox#main';
  const PKG = { dependencies: { react: '^18.2.0', [GIT_NAME]: GIT_RANGE } };

  // The context is the SHIPPED constructor's, not a hand-built mirror — the
  // construction (pre-strip, over the root runtime deps) is the placement the
  // suite pins (review round 1: every test hand-building {echoMap, gitNames}
  // left that decision untested).
  const ctx = locksetEchoContextFor(rootRuntimeDependencies(PKG as never));
  const cliEcho = ctx.echoMap;
  // The runtime side (loadNodeModules): strip git (+self-host) names, then
  // augment + filter build deps — the map the old comparator compared.
  const runtimeInput = computeInputDepMap(rootRuntimeDependencies(PKG as never));
  const gitNames = ctx.gitNames;
  const strippedInput = Object.fromEntries(Object.entries(runtimeInput).filter(([n]) => !gitNames.has(n)));

  it('parity: what the CLI writes equals what the runtime recomputes pre-strip (and differs post-strip — the defect)', () => {
    // The parity the fix establishes.
    expect(cliEcho).toEqual(runtimeInput);
    // The defect, demonstrated: the OLD comparator's two sides, unequal forever
    // for a git-library consumer (this is the assertion that was red).
    expect(depMapsEqual(strippedInput, cliEcho)).toBe(false);
    // The stripped set is exactly the git names.
    expect(Object.keys(runtimeInput).length - Object.keys(strippedInput).length).toBe(gitNames.size);
    expect(gitNames.has(GIT_NAME)).toBe(true);
  });

  it('the drill: the echo includes the git entry, the runtime input does not — the lockset APPLIES anyway', async () => {
    const r = registry();
    // The lockset as today's CLI writes it: echo = cliEcho (omnibox included);
    // resolved carries the CDN closure plus a gap-filled omnibox entry (R3-567
    // fills from the installed tree) — which must NOT reach the manifest.
    const ls = lockset({
      dependencies: { ...cliEcho },
      resolved: [...RESOLVED, { n: GIT_NAME, v: '0.3.0', d: 0 }],
    });
    await r.fetchManifest({ ...strippedInput }, true, ls as never, ctx);
    expect(mockedFetchManifest).not.toHaveBeenCalled(); // the blocking /dep_tree call is SKIPPED
    // The git name resolves from the mount, never the lockset.
    expect(r.manifest.map((d) => d.n)).not.toContain(GIT_NAME);
    expect(r.manifest).toEqual(RESOLVED);
  });

  it("an entry that an npm package's dependency brought goes only if the library is mounted (IR-299)", async () => {
    const transitive = { n: GIT_NAME, v: '0.3.0', d: 1 };
    const ls = lockset({ dependencies: { ...cliEcho }, resolved: [...RESOLVED, transitive] });
    const manifestWith = async (mounted: string[]) => {
      const r = registry();
      await r.fetchManifest({ ...strippedInput }, true, ls as never, ctx, new Set(mounted));
      return r.manifest;
    };
    expect(await manifestWith([])).toEqual([...RESOLVED, transitive]);
    expect(await manifestWith([GIT_NAME])).toEqual(RESOLVED);
  });

  it('a git-pinned AUGMENTED name is kept in the manifest — the runtime still requests it (round-1 blocking)', async () => {
    // An app git-pins core-js (a fork). Augmentation overwrites the value on
    // BOTH sides (echo and runtime input get PLATFORM_CORE_JS_VERSION), so the echo matches and
    // the naive git-drop would remove core-js from the manifest while the input
    // still requests it — the completeness assert dies on a package.json that
    // boots fine live. The drop is scoped to names ABSENT from the input.
    const FORK_PKG = { dependencies: { react: '^18.2.0', 'core-js': 'github:fork/core-js#fix' } };
    const forkCtx = locksetEchoContextFor(rootRuntimeDependencies(FORK_PKG as never));
    // Augmentation replaced the git value in the echo map…
    expect(forkCtx.gitNames.has('core-js')).toBe(true);
    expect(forkCtx.echoMap['core-js']).toBe(PLATFORM_CORE_JS_VERSION);
    // …so the runtime input still requests it (it is NOT stripped by name).
    const forkInput = Object.fromEntries(
      Object.entries(forkCtx.echoMap).filter(([n]) => !forkCtx.gitNames.has(n) || n === 'core-js'),
    );
    // Without the esm.sh fallback, which would put a dropped name back.
    const r = new ModuleRegistry({} as Bundler, null);
    const ls = lockset({ dependencies: { ...forkCtx.echoMap } });
    await r.fetchManifest({ ...forkInput }, true, ls as never, forkCtx, new Set(['core-js']));
    expect(mockedFetchManifest).not.toHaveBeenCalled();
    expect(r.manifest.map((d) => d.n)).toContain('core-js');
  });

  it("a mounted library's CONTRIBUTED dep (in the input, not the echo) still resolves from the lockset", async () => {
    // R3-293: the runtime folds the mounted git library's own deps into its
    // input AFTER the strip; the CLI's echo never sees them. The lockset still
    // applies (identity is the echo), and the completeness assert below passes
    // when the CLI's resolved closure covers the contributed name — as it does
    // when the CDN answered the echo's git entry with its transitive closure.
    const r = registry();
    const ls = lockset({
      dependencies: { ...cliEcho },
      resolved: [...RESOLVED, { n: 'lib-contrib-dep', v: '2.4.1', d: 1 }],
    });
    await r.fetchManifest({ ...strippedInput, 'lib-contrib-dep': '^2.0.0' }, true, ls as never, ctx);
    expect(mockedFetchManifest).not.toHaveBeenCalled();
    expect(r.manifest.map((d) => d.n)).toContain('lib-contrib-dep');
  });

  it('a forged non-git extra in the echo still fails the match (no widened identity)', async () => {
    const r = registry();
    const forged = lockset({
      dependencies: { ...cliEcho, 'evil-pkg': 'github:attacker/evil#main' },
    });
    // The runtime's own git parse never named evil-pkg, so its pre-strip echo map
    // does not contain it → no match → live resolution.
    await r.fetchManifest({ ...strippedInput }, true, forged as never, ctx);
    expect(mockedFetchManifest).toHaveBeenCalledTimes(1);
    expect(r.manifest.map((d) => d.n)).not.toContain('evil-pkg');
  });

  it('a git-name resolved entry the CLI did NOT gap-fill is simply absent — the mount serves it', async () => {
    const r = registry();
    const ls = lockset({ dependencies: { ...cliEcho } }); // resolved = RESOLVED, no git entry
    await r.fetchManifest({ ...strippedInput }, true, ls as never, ctx);
    expect(mockedFetchManifest).not.toHaveBeenCalled();
    expect(r.manifest).toEqual(RESOLVED);
  });

  it('without an echo context the old exact contract is unchanged (git entry in the echo mismatches)', async () => {
    const r = registry();
    const ls = lockset({ dependencies: { ...cliEcho } });
    await r.fetchManifest({ ...strippedInput }, true, ls as never);
    expect(mockedFetchManifest).toHaveBeenCalledTimes(1); // fell back to live
  });
});
