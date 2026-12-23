import { BundlerError } from '../../errors/BundlerError';
import { Bundler } from '../bundler';
import { CircularImportError, detectCycle } from './circularImport';
import { Evaluation } from './Evaluation';
import { HotContext } from './hot';

export interface IDependencyEvent {
  specifier: string;
}

export class Module {
  id: string;
  filepath: string;
  isEntry = false;
  source: string;
  compiled: string | null;
  /**
   * True once {@link releaseText} has dropped this module's `source`/`compiled` text.
   * The module is still COMPILED — ask {@link isCompiled}, never `compiled != null`,
   * which stopped meaning that the moment the text could be released.
   */
  private textReleased = false;
  bundler: Bundler;
  evaluation: Evaluation | null = null;
  hot: HotContext;

  compilationError: BundlerError | null = null;

  dependencies: Set<string>;
  // Keeping this seperate from dependencies as there might be duplicates otherwise
  dependencyMap: Map<string, string>;

  constructor(filepath: string, source: string, isCompiled: boolean = false, bundler: Bundler) {
    this.id = filepath;
    this.filepath = filepath;
    this.source = source;
    this.compiled = isCompiled ? source : null;
    this.dependencies = new Set();
    this.dependencyMap = new Map();
    this.bundler = bundler;
    this.hot = new HotContext(this);
  }

  /**
   * Whether this module has compiled output — the question `compiled != null` used to
   * answer. It holds across {@link releaseText}: an evaluated dependency keeps its
   * place in the graph (and its `evaluation`) after its text is gone.
   */
  get isCompiled(): boolean {
    return this.compiled != null || this.textReleased;
  }

  /**
   * Whether the text may be dropped once this module has evaluated.
   *
   * Only `/node_modules` code qualifies. Nothing reads a dependency's text after its
   * one evaluation: the error overlay returns `node_modules` frames unmapped
   * (`error-listener/mapper.ts`), the `state` message carries app modules only, and a
   * reset re-reads the source from the filesystem before recompiling. App modules keep
   * theirs — the overlay maps their frames through the inline source map in `compiled`,
   * and hot reload re-evaluates them.
   */
  private canReleaseText(): boolean {
    return this.filepath.startsWith('/node_modules/') && !this.hot.hmrConfig;
  }

  /**
   * Drop the retained `source` and `compiled` strings of an evaluated dependency.
   *
   * V8 keeps the evaluated script's own text for as long as any function from it is
   * alive, so before this a large dependency was held up to three times: its source,
   * its compiled output and the wrapped copy `eval` received. These two are the copies
   * nothing reads again. (A package file the registry inlined is still referenced from
   * `NodeModule.files`, which serves filesystem reads — releasing here frees the
   * COMPILED copy of a Babel-transformed dependency, not that registry copy.)
   */
  private releaseText(): void {
    this.source = '';
    this.compiled = null;
    this.textReleased = true;
  }

  get initiators() {
    return this.bundler.getInitiators(this.id);
  }

  isHot(): boolean {
    return Boolean(this.hot.hmrConfig?.isHot());
  }

  /** Add dependency */
  async addDependency(depSpecifier: string): Promise<void> {
    const resolved = await this.bundler.resolveAsync(depSpecifier, this.filepath);
    this.dependencies.add(resolved);
    this.dependencyMap.set(depSpecifier, resolved);
    this.bundler.addInitiator(resolved, this.id);
  }

  async compile(): Promise<void> {
    if (this.isCompiled || this.compilationError != null) {
      return;
    }
    // A compile derives the dependency set from THIS source, so it starts empty. A
    // module reset by an edit kept its previous compile's set, and `_transformModule`
    // walks `dependencies` after compiling — so an import the edit removed was still
    // resolved. When the removed import's file had been deleted (an agent deletes
    // `Nav.tsx`, then rewrites `App.tsx` without it), that resolve threw
    // "Cannot find module" on every recompile and the preview never recovered.
    this.dependencies.clear();
    this.dependencyMap.clear();
    try {
      const preset = this.bundler.preset;
      if (!preset) {
        throw new Error('Preset has not been initialized');
      }

      const transformers = preset.getTransformers(this);
      if (!transformers.length) {
        throw new Error(`No transformers found for ${this.filepath}`);
      }

      let code = this.source;
      for (const [transformer, config] of transformers) {
        const transformationResult = await transformer.transform(
          {
            module: this,
            code,
          },
          config,
        );

        if (transformationResult instanceof BundlerError) {
          this.compilationError = transformationResult;
          break;
        } else {
          code = transformationResult.code;
          await Promise.all(
            Array.from(transformationResult.dependencies).map((d) => {
              return this.addDependency(d);
            }),
          );
        }
      }

      this.compiled = code;
    } catch (err: any) {
      this.compilationError = err;
    }
  }

  resetCompilation(): void {
    // We always reset compilation errors as this will be non-null while compilation is null
    this.compilationError = null;

    // Skip modules that don't have any compilation
    if (!this.isCompiled) return;

    this.compiled = null;
    // A reset module recompiles from a fresh filesystem read (`_transformModule`), so a
    // released module is simply uncompiled again.
    this.textReleased = false;
    this.evaluation = null;

    // §5.3 reset-delete: drop this module's seed and any `/transpiled/<path>.js` so an
    // invalidated module can never resurrect stale output. The async unlink is
    // tracked by the store; a queued re-transform's consult awaits it.
    this.bundler.artifactStore.invalidate(this.filepath);

    if (this.hot.hmrConfig && this.hot.hmrConfig.isHot()) {
      this.hot.hmrConfig.setDirty(true);
    } else {
      // for (let initiator of this.initiators) {
      //   const module = this.bundler.getModule(initiator);
      //   module?.resetCompilation();
      // }

      // // If this is an entry we want all direct entries to be reset as well.
      // // Entries generally have side effects
      // if (this.isEntry) {
      //   for (let dependency of this.dependencies) {
      //     const module = this.bundler.getModule(dependency);
      //     module?.resetCompilation();
      //   }
      // }

      location.reload();
    }

    this.bundler.transformModule(this.filepath);
  }

  evaluate(): Evaluation {
    if (this.evaluation) {
      return this.evaluation;
    }

    // R3-899 — a module whose COMPILATION failed must not be evaluated at all.
    // Before this guard, `module.compiled` was `null` for a failed compile, and
    // `new Evaluation` happily ran the string "null" as no-op code, handing the
    // module's dependents EMPTY exports: a missing `./avatar.jpg` surfaced as
    // `TypeError: Cannot read properties of undefined (reading 'map')` in an
    // unrelated component, with neither the user nor an in-browser agent ever
    // told which import failed (the owner report's exact 44-tool-call rabbit
    // hole). Fail HERE, carrying the original cause — the dependent's require
    // then throws it, so the FIRST error shown is the FIRST error that happened.
    if (this.compilationError != null) {
      throw this.compilationError;
    }
    if (this.compiled == null) {
      throw new BundlerError(
        `Module "${this.filepath}" cannot be evaluated — it was never compiled ` +
          `(its source likely failed to load, or its transform never ran).`,
      );
    }

    // Detect an import cycle BEFORE re-entering evaluation. `new Evaluation`
    // runs this module's code synchronously, which require()s its deps; if one
    // of them require()s back into a module already mid-evaluation (this one),
    // `evaluation` is not yet set and we would recurse forever. Throw a cycle
    // error naming the exact loop instead of overflowing the stack.
    const cycle = detectCycle(this.bundler.evaluationStack, this.filepath);
    if (cycle) {
      // `cycle` starts at this module (the re-entered one); the formatter adds
      // the closing edge back to it.
      throw new CircularImportError(cycle);
    }

    if (this.hot.hmrConfig) {
      // this.bundler.setHmrStatus('dispose');
      // Call module.hot.dispose handler
      // https://webpack.js.org/api/hot-module-replacement/#dispose-or-adddisposehandler-
      this.hot.hmrConfig.callDisposeHandler();
      // this.bundler.setHmrStatus('apply');
    }

    // Reset hmr context while keeping the previous hot data
    this.hot = this.hot.clone();
    this.bundler.evaluationStack.push(this.filepath);
    try {
      this.evaluation = new Evaluation(this);
    } finally {
      this.bundler.evaluationStack.pop();
    }

    // this.bundler.setHmrStatus('apply');
    if (this.hot.hmrConfig && this.hot.hmrConfig.isHot()) {
      this.hot.hmrConfig.setDirty(false);
      this.hot.hmrConfig.callAcceptCallback();
    }
    // this.bundler.setHmrStatus('idle');

    // Evaluated without throwing: a dependency's text has no reader left.
    if (this.canReleaseText()) {
      this.releaseText();
    }

    return this.evaluation;
  }
}
