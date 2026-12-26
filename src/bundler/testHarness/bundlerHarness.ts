import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { fs, mount, umount, resolveMountConfig, InMemory } from '@zenfs/core';

import { Bundler } from '../bundler';
import type { AuthService } from '../../auth/AuthService';
import type { ThemeService } from '../../theme/ThemeService';
import type { EditorContextService } from '../../editor/EditorContextService';
import type { CatalogService } from '../../catalog/CatalogService';
import type { VcsService } from '../../vcs/VcsService';
import type { FormFactorService } from '../../formFactor/FormFactorService';
import type { MountService } from '../../mounts/MountService';
import type { IFrameParentMessageBus } from '../../protocol/iframe';
import type { RegistryFileFetcher } from '../../FileSystem/RegistryFS';

import { createBundlerFsHarness, type BundlerFsHarness } from './harness';
import { createBabelLoopback, type BabelLoopback } from './babelLoopback';

/**
 * R3-48 G0-0 (compile half, step 2) — boot the real `Bundler` in-process against the
 * harness mount table and drive its transpile pipeline. The bundler reads `/app`
 * through its `CachedFS` over the global zenfs tree (the harness's recorded `/app`
 * stand-in → the Port-traffic spy) and transpiles via the in-process babel loopback.
 * The 6 services are barely touched (only `getBabelPort` + a `sendMessage`), so they
 * are minimal stubs.
 *
 * SCOPE: the smoke drives `transformModule(entry)` — the bundler reading + transpiling
 * the entry module + its LOCAL import graph over the harness fs. Full `compile()`
 * additionally vendors the platform SDK (network) and injects the react-refresh HMR
 * runtime (`react-refresh/runtime` + react), i.e. needs the whole module environment —
 * out of scope for an in-process FS-routing/transpile smoke. As of G0-4 the bundler
 * owns `/node_modules` (a `CopyOnWrite` over `RegistryFS` mounted by
 * `setupModuleMounts`); the network spy is injected via `setRegistryFetcher` so the
 * "node_modules off the mount, zero `/app` Port traffic" + lazy-fetch assertions live
 * in `bundlerHarness.nodeModules.test.ts`.
 */

/** The npm `package.json` of the SDK this repo installs. It is NOT what production
 *  vendors: `vendorModuleFrom` writes the self-host manifest (`SELF_HOSTED_SDK_PACKAGE_JSON`
 *  below) under `/node_modules/@immediately-run/sdk/`. Tests read this one only to pin
 *  `IMPLICIT_SDK_PEERS` to the peers the SDK declares on npm. */
export const INSTALLED_SDK_PACKAGE_JSON: string = readFileSync(
  join(__dirname, '..', '..', '..', 'node_modules', '@immediately-run', 'sdk', 'package.json'),
  'utf-8',
);

/** The bytes `vendorModuleFrom` writes to `/node_modules/@immediately-run/sdk/package.json`
 *  for the default SDK: a recorded copy of
 *  https://immediately-run.github.io/immediately-run-sdk/v/0.102.0/package.json (the gh-pages bytes), recorded
 *  2026-12-26. The SDK's self-host build writes only `{ name, main, module, types }`, so it
 *  carries no `peerDependencies`. */
export const SELF_HOSTED_SDK_PACKAGE_JSON: string = readFileSync(
  join(__dirname, 'fixtures', 'sdk-selfhost', 'v0.102.0.package.json'),
  'utf-8',
);

/** A local-only fixture: an entry `.ts` importing one local `.ts`. `.ts` files get the
 *  babel transform ONLY (no react-refresh HMR runtime — that is `.tsx`/`.jsx`-only,
 *  per ReactPreset.mapTransformers), and there is no JSX, so the transpile graph stays
 *  inside `/app` (no react/runtime/node_modules resolution). */
export const COMPILE_FIXTURE: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'compile-fixture', main: 'src/index.ts' }),
  'index.html': '<!doctype html><div id="root"></div>',
  'src/index.ts': "import answer from './answer';\nexport default answer + 1;\n",
  'src/answer.ts': 'const answer: number = 41;\nexport default answer;\n',
};

/** A full-`compile()` fixture: the entry follows the `src/main` convention the
 *  bundler's compile path expects, and stays JSX-free so the only node_modules
 *  dependency is the react-refresh HMR runtime (stubbed below). */
export const FULL_COMPILE_FIXTURE: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'full-compile-fixture', main: 'src/main' }),
  'index.html': '<!doctype html><div id="root"></div>',
  'src/main.ts': "import answer from './answer';\nexport default answer + 1;\n",
  'src/answer.ts': 'const answer: number = 41;\nexport default answer;\n',
};

/** A no-op `react-refresh/runtime` stub so the HMR runtime the react preset injects
 *  RESOLVES at compile (the real HMR behavior is an evaluate-time concern, out of
 *  scope for a transpile/FS-routing compile smoke). */
const REACT_REFRESH_RUNTIME_STUB =
  'module.exports = { injectIntoGlobalHook(){}, register(){}, ' +
  'createSignatureFunctionForTransform(){ return function(){}; }, performReactRefresh(){}, ' +
  'isLikelyComponentType(){ return false; }, getFamilyByType(){}, setSignature(){}, ' +
  'collectCustomHooksForSignature(){} };';

/** An EVALUATE fixture whose entry records a global side effect, so a test can assert
 *  the compiled graph actually EXECUTED (and resolved its import) — not just compiled.
 *  Re-editing `answer` + recompiling lets a test assert the edit is picked up. */
export const EVAL_FIXTURE: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'eval-fixture', main: 'src/main' }),
  'index.html': '<!doctype html><div id="root"></div>',
  'src/main.ts':
    "import answer from './answer';\n" +
    '(globalThis as Record<string, unknown>).__evalResult = answer + 1;\n' +
    'export default 1;\n',
  'src/answer.ts': 'const answer: number = 41;\nexport default answer;\n',
};

/** Install the minimal browser globals the bundler's `evaluate()` reads at run time
 *  (the compiled app + the react-refresh runtime touch `location`/`window`/`document`).
 *  Returns a restore fn — the jest node env has none of these, and leaving `window`
 *  defined would change `typeof window` for other suites. */
export function installEvalGlobals(): () => void {
  const g = globalThis as Record<string, unknown>;
  const prev = { location: g.location, window: g.window, document: g.document };
  g.location = {
    href: 'http://localhost/',
    protocol: 'http:',
    host: 'localhost',
    pathname: '/',
    search: '',
    hash: '',
    origin: 'http://localhost',
    reload() {},
  };
  g.window = globalThis;
  g.document = {
    createElement: () => ({ setAttribute() {}, appendChild() {}, style: {} }),
    head: { appendChild() {} },
    body: { appendChild() {} },
    getElementById: () => null,
    querySelector: () => null,
    createTextNode: () => ({}),
  };
  return () => {
    g.location = prev.location;
    g.window = prev.window;
    g.document = prev.document;
  };
}

const stub = <T>(): T => ({} as unknown as T);

/** The bundler's private MDX-frontmatter store, for tests that assert what seeding produced.
 *  Keyed by absolute root-joined module path. */
export const lastMetadataOf = (h: BundlerHarness): Map<string, Record<string, unknown>> =>
  (h.bundler as unknown as { lastMetadata: Map<string, Record<string, unknown>> }).lastMetadata;

/** Stand in for the parent's COW bookkeeping: the repo-relative paths the app has edited.
 *  It is both the dirty set and the writable layer, exactly as `preloadMDXMetadata` passes them. */
export const setDirty = (h: BundlerHarness, paths: string[]): void => {
  (h.bundler as unknown as { dirtyPaths: Set<string> }).dirtyPaths = new Set(paths);
};

/** A contribute-manifest sidecar as a cache zip carries it — the blob-sha attestation every
 *  artifact and frontmatter entry is confined against. */
export const contributeManifest = (entries: Array<{ path: string; sha: string }>): string =>
  JSON.stringify({ schemaVersion: 1, entries: entries.map((e) => ({ ...e, type: 'blob' })) });

/**
 * Mount an in-memory filesystem at `mountPath` and write `files` (repo-relative keys)
 * into it, returning the unmount. This is how a test stands up a SIBLING root beside
 * `/app` — a git-mounted library, or a dispatched content mount — the way the host does
 * at `/mnt/{hash}`, without a real host or a real zip.
 */
export async function mountInMemoryFs(mountPath: string, files: Record<string, string>): Promise<() => void> {
  const backing = await resolveMountConfig({ backend: InMemory });
  await fs.promises.mkdir(mountPath, { recursive: true }).catch(() => undefined);
  mount(mountPath, backing);
  for (const [rel, content] of Object.entries(files)) {
    const abs = `${mountPath}/${rel}`;
    await fs.promises.mkdir(abs.slice(0, abs.lastIndexOf('/')), { recursive: true }).catch(() => undefined);
    await fs.promises.writeFile(abs, content);
  }
  return () => {
    try {
      umount(mountPath);
    } catch {
      /* not mounted */
    }
  };
}

export interface BundlerHarness extends BundlerFsHarness {
  bundler: Bundler;
  babel: BabelLoopback;
  /** Messages the bundler emitted via the messageBus double, by type. */
  sentMessages: Array<{ type: string; data?: unknown }>;
  teardown(): Promise<void>;
}

/** Boot a `Bundler` wired to the harness fs + an in-process babel loopback.
 *
 * `forCompile` makes the returned bundler ready for a full `compile()`: it no-ops the
 * platform SDK vendoring (`addLocalModules` → network, out of scope), runs
 * `initPreset('create-react-app')`, and injects the `react-refresh/runtime` stub the
 * preset's HMR runtime imports. Without it the harness is for the transpile path
 * (`transformModule`) — the caller drives `initPreset` itself. */
export async function createBundlerHarness(
  fixture: Record<string, string | Uint8Array> = COMPILE_FIXTURE,
  opts: { forCompile?: boolean; registryFetcher?: RegistryFileFetcher } = {},
): Promise<BundlerHarness> {
  const fsHarness = await createBundlerFsHarness(fixture);
  const babel = await createBabelLoopback();
  const sentMessages: Array<{ type: string; data?: unknown }> = [];

  // The bundler only calls `getBabelPort` (via BabelTransformer.init) + `sendMessage`
  // during a compile; the rest are inert stubs so the double satisfies the type.
  const messageBus = {
    getBabelPort: () => Promise.resolve(babel.babelPort),
    sendMessage: (type: string, data?: unknown) => sentMessages.push({ type, data }),
    onMessage: () => ({ dispose: () => {} }),
    getFsPort: () => Promise.resolve(undefined),
    getInitConfig: () => Promise.resolve({ template: 'react' }),
    protocolRequest: () => Promise.resolve(undefined),
  } as unknown as IFrameParentMessageBus;

  const bundler = new Bundler({
    messageBus,
    auth: stub<AuthService>(),
    theme: stub<ThemeService>(),
    editorContext: stub<EditorContextService>(),
    catalog: stub<CatalogService>(),
    vcs: stub<VcsService>(),
    formFactor: stub<FormFactorService>(),
    mounts: stub<MountService>(),
  });

  // The bundler owns `/node_modules` + `/transpiled` now (G0-4). Inject the network
  // spy BEFORE assembling the mounts (the fetcher is captured into RegistryFS there),
  // then assemble them BEFORE any `initPreset`/`compile` — `initPreset` writes the HMR
  // runtime under `/node_modules`, so the mount must exist first.
  bundler.setRegistryFetcher(opts.registryFetcher ?? fsHarness.fetcher);
  await bundler.setupModuleMounts();

  if (opts.forCompile) {
    // SDK vendoring fetches `@immediately-run/sdk` from the self-host origin (network,
    // no transport under jest) and is out of scope for an FS-routing/transpile compile.
    (bundler as unknown as { addLocalModules: () => Promise<void> }).addLocalModules = () => Promise.resolve();
    await bundler.initPreset('create-react-app');
    // The react preset's HMR runtime `require('react-refresh/runtime')` — resolve it.
    await bundler.addPreloadedModule('react-refresh/runtime', REACT_REFRESH_RUNTIME_STUB);
  }

  return {
    ...fsHarness,
    bundler,
    babel,
    sentMessages,
    teardown: async () => {
      babel.dispose();
      // Git-library aliases are separate mount-table entries UNDER /node_modules, so
      // umounting /node_modules does not take them with it (R3-292).
      bundler.unmountGitLibraryAliases();
      // Drop the bundler-owned mounts so the next test's fresh bundler can re-mount
      // (ZenFS `configure()` does not clear the table; `mount()` throws if in use).
      try {
        umount('/node_modules');
      } catch {
        /* not mounted */
      }
      try {
        umount('/transpiled');
      } catch {
        /* not mounted */
      }
      await fsHarness.teardown();
    },
  };
}
