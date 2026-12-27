import { readFileSync } from 'fs';
import { join } from 'path';
import { PLATFORM_CORE_JS_VERSION } from '@immediately-run/transpiler';

import { createBundlerHarness, installEvalGlobals, type BundlerHarness } from './bundlerHarness';
import { underAppRoot } from '../../fsLayout';
import { ModuleNotFoundError } from '../../errors/ModuleNotFound';
import { fetchManifest, fetchModule } from '../module-registry/module-cdn';
import type { EsmFallbackPackageIndex } from '../module-registry/esm-fallback';
import { EsmFallbackIndexRequired } from '../module-registry/esm-fallback';

jest.mock('../module-registry/module-cdn', () => ({
  ...jest.requireActual('../module-registry/module-cdn'),
  fetchManifest: jest.fn(),
  fetchModule: jest.fn(),
}));
jest.setTimeout(60000);

const wrapper = readFileSync(join(__dirname, 'fixtures/core-js/esnext-iterator-constructor.cjs.txt'), 'utf8');
const sources: Record<string, string> = {
  'modules/esnext.iterator.constructor.js': wrapper,
  'modules/es.iterator.constructor.js': "globalThis.__relativeFallbackResult = require('../internals/deep').answer;",
  'internals/deep.js': "module.exports = require('./choice');",
  'internals/choice/index.js': "module.exports = require('../data.json');",
  'internals/data.json': '{"answer":42}',
  'nested/switch.js': 'module.exports = "original";',
  'nested/package.json': '{"browser":{"./switch.js":"./replacement.js"}}',
  'nested/replacement.js': 'module.exports = "browser";',
  'cycle/a.js': "exports.a = require('./b');",
  'cycle/b.js': "exports.b = require('./a');",
  // An index must not overwrite the synthesized ESM root with raw tarball code.
  'index.js': 'throw new Error("raw root must not replace synthesized root");',
};
const index: EsmFallbackPackageIndex = {
  version: PLATFORM_CORE_JS_VERSION,
  packageJSON: JSON.stringify({
    name: 'core-js',
    version: PLATFORM_CORE_JS_VERSION,
    exports: {
      '.': './different-root.js',
      './answer': { types: './types.d.ts', require: './internals/deep.js', import: './not-chosen.js' },
      './wild/*': './nested/*.js',
    },
  }),
  files: Object.fromEntries(Object.entries(sources).map(([name, code]) => [name, Buffer.byteLength(code)])),
};

let h: BundlerHarness;
let restore: () => void;
const fileReads: Array<[string, string, string]> = [];

beforeAll(async () => {
  restore = installEvalGlobals();
  h = await createBundlerHarness(
    {
      'package.json': JSON.stringify({ name: 'relative-fallback', main: 'src/main.ts' }),
      'src/main.ts': "import 'core-js/modules/esnext.iterator.constructor.js'; export default 1;",
    },
    {
      registryFetcher: async (name, version, file) => {
        fileReads.push([name, version, file]);
        if (!(file in sources)) throw new Error(`not in fixture: ${file}`);
        return sources[file];
      },
    },
  );
  await h.bundler.initPreset('create-react-app');
  (fetchManifest as jest.Mock).mockResolvedValue([]);
  (fetchModule as jest.Mock).mockResolvedValue({ f: {}, m: [] });
  h.bundler.moduleRegistry.setEsmFallbackFetcher(async () => 'export const root = 1;');
  h.bundler.moduleRegistry.setEsmFallbackSubpathLoader(async (_name, _range, file) => {
    if (!(file in sources)) throw new Error(`not in fixture: ${file}`);
    return sources[file];
  });
  await h.bundler.moduleRegistry.fetchManifest({ 'core-js': PLATFORM_CORE_JS_VERSION });
  await h.bundler.moduleRegistry.preloadModules();
});
afterAll(async () => {
  await h.teardown();
  restore();
});

it('an unavailable index keeps the original resolution error, without partial publication', async () => {
  const loader = jest.fn(async () => {
    throw new Error('index offline');
  });
  h.bundler.moduleRegistry.setEsmFallbackPackageIndexLoader(loader);
  await expect(h.bundler.resolveAsync('../internals/deep', '/node_modules/core-js/modules/caller.js')).rejects.toThrow(
    ModuleNotFoundError,
  );
  expect(loader).toHaveBeenCalledTimes(1);
  expect(h.bundler.moduleRegistry.modules.get('core-js')!.files['internals/deep.js']).toBeUndefined();
});

it('concurrent relative misses share one index; normal resolution then follows JS, directory and JSON dependencies', async () => {
  const registry = h.bundler.moduleRegistry;
  await registry.ensureEsmFallbackSubpath('core-js', 'nested/switch.js');
  const importer = '/node_modules/core-js/nested/main.js';
  expect(await h.bundler.resolveAsync('./switch.js', importer)).toBe('/node_modules/core-js/nested/switch.js');
  const rootBefore = registry.modules.get('core-js')!.files['index.js'];

  let release: (value: EsmFallbackPackageIndex) => void = () => undefined;
  const held = new Promise<EsmFallbackPackageIndex>((resolve) => {
    release = resolve;
  });
  const loader = jest.fn(() => held);
  registry.setEsmFallbackPackageIndexLoader(loader);
  const ensure = registry.ensureEsmFallbackPackageIndex.bind(registry);
  let entered = 0;
  let bothEntered: () => void = () => undefined;
  const barrier = new Promise<void>((resolve) => {
    bothEntered = resolve;
  });
  const spy = jest.spyOn(registry, 'ensureEsmFallbackPackageIndex').mockImplementation((name) => {
    entered += 1;
    if (entered === 2) bothEntered();
    return ensure(name);
  });
  const lookups = Promise.all([
    h.bundler.resolveAsync('../internals/deep', '/node_modules/core-js/modules/a.js'),
    h.bundler.resolveAsync('./deep', '/node_modules/core-js/internals/b.js'),
  ]);
  try {
    await Promise.race([barrier, lookups]);
    expect(entered).toBe(2);
    expect(loader).toHaveBeenCalledTimes(1);
    release(index);
    expect(await lookups).toEqual([
      '/node_modules/core-js/internals/deep.js',
      '/node_modules/core-js/internals/deep.js',
    ]);
  } finally {
    release(index);
    await lookups.catch(() => undefined);
    spy.mockRestore();
  }
  expect(registry.modules.get('core-js')!.files['index.js']).toBe(rootBefore);
  expect(await h.bundler.resolveAsync('core-js', underAppRoot('/src/main.ts'))).toBe('/node_modules/core-js/index.js');
  expect(await h.bundler.resolveAsync('core-js/answer', underAppRoot('/src/main.ts'))).toBe(
    '/node_modules/core-js/internals/deep.js',
  );
  expect(await h.bundler.resolveAsync('core-js/wild/replacement', underAppRoot('/src/main.ts'))).toBe(
    '/node_modules/core-js/nested/replacement.js',
  );
  // Cached positive results, cached absent package configs, and fast-path
  // eligibility must all be invalidated when nested package metadata appears.
  expect(await h.bundler.resolveAsync('./switch.js', importer)).toBe('/node_modules/core-js/nested/replacement.js');

  const entry = await h.bundler.transformModule(underAppRoot('/src/main.ts'));
  await h.bundler.transformationQueue.onIdle();
  await h.bundler.moduleFinishedPromise(entry.filepath);
  h.bundler.getModule('/node_modules/core-js/modules/esnext.iterator.constructor.js')!.evaluate();
  expect((globalThis as Record<string, unknown>).__relativeFallbackResult).toBe(42);
  expect(fileReads.some(([, , file]) => file === 'internals/data.json')).toBe(true);
  expect(fileReads.every(([name, version]) => name === 'core-js' && version === PLATFORM_CORE_JS_VERSION)).toBe(true);
  expect(loader).toHaveBeenCalledTimes(1);
});

it('compiles a cyclic sibling graph without waiting on its own index request', async () => {
  const module = await h.bundler.transformModule('/node_modules/core-js/cycle/a.js');
  await h.bundler.transformationQueue.onIdle();
  await expect(h.bundler.moduleFinishedPromise(module.filepath)).resolves.toBeUndefined();
});

it('genuine misses, other packages and mount/app paths do not broaden the index rail', async () => {
  const loader = jest.fn(async () => index);
  h.bundler.moduleRegistry.setEsmFallbackPackageIndexLoader(loader);
  for (const [specifier, importer] of [
    ['./absent.js', '/node_modules/core-js/modules/a.js'],
    ['../../other/absent.js', '/node_modules/core-js/modules/a.js'],
    ['./absent.js', '/node_modules/regular/a.js'],
    ['./absent.js', '/app/main.js'],
    ['./absent.js', '/mnt/corpus/main.js'],
  ]) {
    await expect(h.bundler.resolveAsync(specifier, importer)).rejects.toThrow(ModuleNotFoundError);
  }
  expect(loader).not.toHaveBeenCalled();
});

it('a named export miss hydrates its canonical target and keeps the synthesized root', async () => {
  const registry = h.bundler.moduleRegistry;
  await registry.fetchManifest({ 'named-export-fixture': '^1.2.3' });
  await registry.preloadModules();
  await h.bundler.fs.readFileAsync('/node_modules/named-export-fixture/package.json'); // old manifest cached
  const rootBefore = registry.modules.get('named-export-fixture')!.files['index.js'];
  const code = 'module.exports = { answer: 7 };';
  sources['dist/named.cjs'] = code;
  registry.setEsmFallbackSubpathLoader(async () => {
    throw new EsmFallbackIndexRequired();
  });
  const loader = jest.fn(async () => ({
    version: '1.2.3',
    packageJSON: JSON.stringify({
      dependencies: {
        'declared-child': '^2.1.0',
        'core-js': '^1',
        'app-selected': '^1',
        fs: '^1',
        '@immediately-run/sdk': '^1',
        node_modules: '^1',
        '@immediately-run/node_modules': '^1',
        '__node-unsupported': '^1',
        '.hidden': '^1',
      },
      exports: { '.': './different.js', './answer': { require: './dist/named.cjs' } },
    }),
    files: { 'dist/named.cjs': Buffer.byteLength(code) },
  }));
  registry.setEsmFallbackPackageIndexLoader(loader);
  const warning = jest.spyOn(console, 'warn');
  let target: string;
  try {
    target = await h.bundler.resolveAsync('named-export-fixture/answer', underAppRoot('/src/main.ts'));
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('raw package files pinned to 1.2.3'));
  } finally {
    warning.mockRestore();
  }
  expect(target).toBe('/node_modules/named-export-fixture/dist/named.cjs');
  const module = await h.bundler.transformModule(target);
  await h.bundler.moduleFinishedPromise(target);
  expect(module.evaluate().context.exports.answer).toBe(7);
  expect(registry.modules.get('named-export-fixture')!.files['index.js']).toBe(rootBefore);
  expect(await h.bundler.resolveAsync('named-export-fixture', underAppRoot('/src/main.ts'))).toBe(
    '/node_modules/named-export-fixture/index.js',
  );
  expect(loader).toHaveBeenCalledTimes(1);
});

it('loads declared dependencies on demand at their published range, sharing concurrent requests and recursive manifests', async () => {
  const registry = h.bundler.moduleRegistry;
  sources['child/index.cjs'] = 'module.exports = require("declared-leaf");';
  sources['leaf/index.cjs'] = 'module.exports = 91;';
  const loader = jest.fn(async (name: string, range: string) => {
    const child = name === 'declared-child';
    expect(range).toBe(child ? '^2.1.0' : '~3.0.0');
    const file = child ? 'child/index.cjs' : 'leaf/index.cjs';
    return {
      version: child ? '2.1.9' : '3.0.2',
      packageJSON: JSON.stringify({ name, main: file, dependencies: child ? { 'declared-leaf': '~3.0.0' } : {} }),
      files: { [file]: Buffer.byteLength(sources[file]) },
    };
  });
  registry.setEsmFallbackPackageIndexLoader(loader);
  const importer = '/node_modules/named-export-fixture/dist/named.cjs';
  const targets = await Promise.all([
    h.bundler.resolveAsync('declared-child', importer),
    h.bundler.resolveAsync('declared-child', '/node_modules/named-export-fixture/dist/other.cjs'),
  ]);
  expect(targets).toEqual([
    '/node_modules/declared-child/child/index.cjs',
    '/node_modules/declared-child/child/index.cjs',
  ]);
  expect(loader).toHaveBeenCalledTimes(1);
  const module = await h.bundler.transformModule(targets[0]);
  await h.bundler.transformationQueue.onIdle();
  await h.bundler.moduleFinishedPromise(targets[0]);
  expect(module.evaluate().context.exports).toBe(91);
  expect(loader).toHaveBeenCalledTimes(2);
  expect(await registry.ensureFallbackDeclaredDependency('undeclared-name', importer)).toBe(false);
  expect(await registry.ensureFallbackDeclaredDependency('fs', importer)).toBe(false);
  expect(await registry.ensureFallbackDeclaredDependency('@immediately-run/sdk', importer)).toBe(false);
  expect(await registry.ensureFallbackDeclaredDependency('core-js', importer)).toBe(false);
  for (const name of ['node_modules', '@immediately-run/node_modules', '__node-unsupported', '.hidden']) {
    expect(await registry.ensureFallbackDeclaredDependency(`${name}/react`, importer)).toBe(false);
  }
  const original = h.bundler.parsedPackageJSON;
  h.bundler.parsedPackageJSON = {
    ...JSON.parse(await h.bundler.fs.readFileAsync(underAppRoot('/package.json'))),
    dependencies: { 'app-selected': '9.9.9' },
  };
  try {
    expect(await registry.ensureFallbackDeclaredDependency('app-selected', importer)).toBe(false);
  } finally {
    h.bundler.parsedPackageJSON = original;
  }
  expect(loader).toHaveBeenCalledTimes(2);
});

it('concurrent immutable package reads never copy files up solely to update atime', async () => {
  const cow = h.bundler.fs.readOnlyMounts['mounted'].get('/node_modules')!.fs as unknown as {
    writable: { exists(path: string): Promise<boolean> };
  };
  // This path has not been opened by the resolver or compiler above.
  expect(await cow.writable.exists('/core-js/leaf/index.cjs')).toBe(false);
  const file = 'unused/read-race.js';
  sources[file] = 'export const untouched = true;';
  h.bundler.moduleRegistry.modules.get('core-js')!.files[file] = Buffer.byteLength(sources[file]);
  // Bypass CachedFS deliberately: exercise independent real ZenFS readers, the
  // path that used to race in CopyOnWriteFS.copyForWrite during atime updates.
  const reads = await Promise.all(
    Array.from({ length: 12 }, () =>
      h.bundler.fs.boundContext.fs.promises.readFile(`/node_modules/core-js/${file}`, 'utf8'),
    ),
  );
  expect(reads.every((text) => text === sources[file])).toBe(true);
  expect(await cow.writable.exists(`/core-js/${file}`)).toBe(false);
});
