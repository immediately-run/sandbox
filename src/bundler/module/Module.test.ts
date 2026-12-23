import { Bundler } from '../bundler';
import { Module } from './Module';

// A compile derives the dependency set from the source it compiles. A module whose
// compiled output was reset by an edit used to carry its previous compile's set into
// the next one, so an import the edit removed was still resolved by the bundler's
// post-compile walk (the delete-then-rewrite flow in ../deleteThenRewrite.test.ts).
describe('Module.compile — the dependency set is rebuilt from the compiled source', () => {
  /** A one-transformer preset whose result lists `deps(code)` as the dependencies. */
  function moduleWith(source: string, deps: (code: string) => string[]): Module {
    const bundler = {
      preset: {
        getTransformers: () => [
          [{ transform: async ({ code }: { code: string }) => ({ code, dependencies: new Set(deps(code)) }) }, {}],
        ],
      },
      resolveAsync: async (specifier: string) => `/app/src/${specifier.replace(/^\.\//, '')}.ts`,
      addInitiator: () => {},
    } as unknown as Bundler;
    return new Module('/app/src/main.ts', source, false, bundler);
  }
  const importsIn = (code: string): string[] => [...code.matchAll(/from '([^']+)'/g)].map((m) => m[1]);

  it('a recompile of edited source drops the imports the edit removed', async () => {
    const module = moduleWith("import a from './Nav';\nimport b from './Footer';\n", importsIn);
    await module.compile();
    expect([...module.dependencies].sort()).toEqual(['/app/src/Footer.ts', '/app/src/Nav.ts']);

    // What the bundler does for an edited module: new source, compiled output cleared.
    module.source = "import b from './Footer';\n";
    module.compiled = null;
    await module.compile();

    expect([...module.dependencies]).toEqual(['/app/src/Footer.ts']);
    expect([...module.dependencyMap.keys()]).toEqual(['./Footer']);
  });

  it('a compiled module is not recompiled, so its set is left alone', async () => {
    const module = moduleWith("import a from './Nav';\n", importsIn);
    await module.compile();
    await module.compile();
    expect([...module.dependencies]).toEqual(['/app/src/Nav.ts']);
  });
});
