import { ITranspilationContext, ITranspilationResult, Transformer } from '../Transformer';
import { scanCjsModule } from './scan';

/**
 * The half React's packages never run here: `NODE_ENV` is always `development` (module/eval.ts).
 * Its require is left out of the graph, so a page does not download React's production build
 * beside the development one. The code itself is not changed.
 */
const PRODUCTION_BRANCH =
  /\bif\s*\(\s*process\.env\.NODE_ENV\s*===\s*(['"])production\1\s*\)\s*\{[^{}]*\}\s*(?=else\b)/g;

/**
 * Pass-through transformer for CommonJS `/node_modules` sources.
 *
 * Published npm packages are browser-ready, and the Sandpack CDN serves only
 * their dependency graph (it does not transform code). Running them through the
 * Babel chain therefore buys nothing but cost: `@babel/preset-env` with
 * `useBuiltIns:'usage'` re-scans every dependency for polyfills, injects
 * `require('core-js/...')`, and lowers the (often large) bundle — the multi-second
 * first-load tax this transformer removes. Babel stays reserved for app source.
 *
 * The runtime is a CommonJS require-system, so the only thing the bundler needs
 * from a dependency is its `require()` graph — collected here by {@link
 * scanCjsModule} (mirroring the require-only Babel dep-collector). The code is
 * returned byte-for-byte unchanged. ESM dependencies do NOT reach this
 * transformer: {@link ./scan.isPassthroughCjs} keeps them on the Babel ESM→CJS
 * path (the CJS runtime can't evaluate `import`/`export`).
 */
export class RawCjsTransformer extends Transformer {
  constructor() {
    super('raw-cjs-transformer');
  }

  async transform(ctx: ITranspilationContext): Promise<ITranspilationResult> {
    const { requires } = scanCjsModule(ctx.code.replace(PRODUCTION_BRANCH, ''));
    return { code: ctx.code, dependencies: new Set(requires) };
  }
}
