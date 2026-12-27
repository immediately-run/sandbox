import { BoundContext } from '@zenfs/core';
import gensync, { Gensync } from 'gensync';

import * as logger from '../utils/logger';
import { Emitter } from '../utils/emitter';
import { ReadOnlyMounts } from './readOnlyMounts';

export interface CachedFSChangeEvent {
  path: string;
  eventType: 'rename' | 'change';
}

/** One hydrated file: an `/app`-rooted path + its content (text for source, bytes
 *  for binary payloads like the bundled `/package/` msgpack). */
export interface FsSnapshotEntry {
  path: string;
  content: string | Uint8Array;
}
/** A bulk filesystem snapshot the host pushes at mount so the bundler reads from
 *  memory instead of per-file Port round-trips (R3-49b ZenFS batch hydration). */
export type FsSnapshot = FsSnapshotEntry[];

/** What a path was last seen to be. 'other' exists but is not a file (a directory), so it
 *  must never answer a read as not found. */
type PathKind = 'file' | 'other' | 'absent';

/**
 * The bundler's filesystem (R3-48 G0-4): a read-memoizing view over a single
 * `@zenfs/core` bound context whose mount table routes `/app` (Port), `/node_modules`
 * (CopyOnWrite over RegistryFS) and `/transpiled` (tmpfs) — replacing the former
 * layered-FS union. Reads under `/node_modules`/`/transpiled` are served by their
 * mounts (never the Port); `/app` reads cross the Port. Successful reads are memoized
 * so repeated reads (e.g. `package.json` lookups during resolution) avoid extra
 * round-trips; the watcher + parent-relayed `markChanged` invalidate. Writes
 * (`registerRuntime`/`addPreloadedModule`/`addLocalModules` → `/node_modules`, and the
 * `/empty.js` stub) write THROUGH to the bound context so subsequent reads see them.
 *
 * Exposes the gensync `readFile`/`isFile` the resolver consumes (async-only; the sync
 * handlers throw, as the bundler always resolves via `resolveAsync`).
 */
export class CachedFS {
  /** Stable name (the asset transform identifies the bundler fs by it). */
  readonly name = 'zenfs';
  private fileCache: Map<string, string> = new Map();
  private bytesCache: Map<string, Uint8Array> = new Map();
  private pathKindCache: Map<string, PathKind> = new Map();
  // In-flight reads, keyed by path: concurrent reads of the SAME path share one
  // underlying `boundContext` read. Without this, N concurrent reads of one file
  // (e.g. every node_modules resolution reading the same package.json under the
  // R3-49d fast path's higher concurrency) issue N overlapping zenfs reads, and
  // zenfs reuses/detaches the read buffer between them — `buffer.set()` then throws
  // "Construct on a detached ArrayBuffer", which (mis)caches the file as absent and
  // breaks resolution. Deduping serializes same-path reads (and saves duplicate work).
  private readInflight: Map<string, Promise<string>> = new Map();
  private pendingChanges: Set<string> = new Set();
  private onFileChangedEmitter = new Emitter<CachedFSChangeEvent>();
  onFileChanged = this.onFileChangedEmitter.event;
  private watcherStarted = false;

  /** The bundler's own folders. Everyone else can only read them. */
  readonly readOnlyMounts = new ReadOnlyMounts();

  /** Gensync wrappers the resolver consumes (async-only — sync handlers throw). */
  readFile: Gensync<(filepath: string) => string>;
  isFile: Gensync<(filepath: string) => boolean>;

  constructor(public boundContext: BoundContext) {
    this.readFile = gensync({
      sync: (path: string): string => {
        throw new Error(`Synchronous file reads are not supported (path: ${path})`);
      },
      async: this.readFileAsync.bind(this),
    });
    this.isFile = gensync({
      sync: (path: string): boolean => {
        throw new Error(`Synchronous file existence checks are not supported (path: ${path})`);
      },
      async: this.isFileAsync.bind(this),
    });
    this.startWatcher().catch((err) => {
      logger.error('CachedFS: failed to start filesystem watcher', err);
    });
  }

  private async startWatcher(): Promise<void> {
    if (this.watcherStarted) return;
    this.watcherStarted = true;

    try {
      const watcher = this.boundContext.fs.promises.watch('/', { recursive: true });
      for await (const event of watcher) {
        const filename = event.filename;
        if (!filename) continue;
        this.invalidate(filename.toString(), event.eventType as 'rename' | 'change');
      }
    } catch (err) {
      logger.error('CachedFS: watcher iteration failed', err);
    }
  }

  /**
   * Records externally-reported changes (relayed from the parent, which is the
   * only side that can observe writes to the shared filesystem). Mirrors what
   * the local watcher would do: invalidate caches and queue the paths so the
   * next compile re-reads and re-transforms them.
   */
  markChanged(paths: string[]): void {
    for (const path of paths) {
      this.invalidate(path, 'change');
    }
  }

  /**
   * The single invalidation step behind both change sources — the local watcher
   * and the parent-relayed `markChanged`. Drops the path from every read memo,
   * queues it for the next compile, and announces it.
   *
   * `/node_modules` is skipped: it is served by its own mount rather than the
   * Port, the bundler owns its contents, and its entries are what batch hydration
   * exists to keep in memory.
   */
  private invalidate(path: string, eventType: 'rename' | 'change'): void {
    const normalized = withLeadingSlash(path);
    if (normalized.includes('node_modules')) return;

    this.fileCache.delete(normalized);
    this.bytesCache.delete(normalized);
    this.pathKindCache.delete(normalized);
    this.pendingChanges.add(normalized);
    this.onFileChangedEmitter.fire({ path: normalized, eventType });
  }

  /** Drains and returns the set of paths that changed since the last call. */
  drainPendingChanges(): string[] {
    const changes = Array.from(this.pendingChanges);
    this.pendingChanges.clear();
    return changes;
  }

  resetCache(): void {
    this.pathKindCache = new Map();
  }

  /**
   * Drop every read memo for ONE exact path, `/node_modules` included. The
   * watcher-driven {@link invalidate} skips `node_modules` because registry
   * content is immutable per compile — the single exception is a lazily
   * materialized esm.sh-fallback SUBPATH (R3-820), which registers mid-boot
   * AFTER the resolver's existence probe may already have memoized its path as
   * absent. The materialization rail calls this for the file it just added, so
   * the retried resolution re-consults the live RegistryFS instead of the
   * stale negative (the `''` extension probe runs first in the resolver's
   * candidate order, so one exact-path drop unblocks the retry).
   */
  dropCachesFor(path: string): void {
    const normalized = withLeadingSlash(path);
    this.fileCache.delete(normalized);
    this.bytesCache.delete(normalized);
    this.pathKindCache.delete(normalized);
  }

  /**
   * Drop the cached BYTES of one path, keeping its existence memo.
   *
   * For a payload that is read once and decoded — a bundled `/package/` msgpack: the
   * decoded module holds every file as a string, so the encoded bytes are dead weight
   * for the rest of the session (tens of MB across a dependency closure). A later read
   * of the same path is still correct; it just crosses the Port again.
   */
  releaseBytes(path: string): void {
    this.bytesCache.delete(withLeadingSlash(path));
  }

  /**
   * Write THROUGH to the mounts — `/node_modules` writes land on the CopyOnWrite
   * writable side, `/empty.js` on the root tmpfs — then update the read memo.
   * Parent dirs are materialized first (the writable tmpfs does not auto-create
   * them). No bundler writes target `/app` (spec §3.4).
   */
  async writeFile(path: string, content: string): Promise<void> {
    const own = this.readOnlyMounts.behind(path);
    if (own) {
      await own.writeFile(content);
    } else {
      const dir = path.slice(0, path.lastIndexOf('/'));
      if (dir) {
        await this.boundContext.fs.promises.mkdir(dir, { recursive: true }).catch(() => undefined);
      }
      await this.boundContext.fs.promises.writeFile(path, content);
    }
    this.fileCache.set(path, content);
    this.pathKindCache.set(path, 'file');
  }

  /**
   * Delete a file (used to drop `/transpiled/<path>.js` on
   * `resetCompilation`, PRETRANSPILED_ARTIFACTS_SPEC §5.3) and update the memo.
   * Tolerates a missing file (the entry may never have been written through).
   */
  async deleteFile(path: string): Promise<void> {
    const own = this.readOnlyMounts.behind(path);
    await (own ? own.unlink() : this.boundContext.fs.promises.unlink(path)).catch(() => undefined);
    this.fileCache.delete(path);
    this.bytesCache.delete(path);
    this.pathKindCache.set(path, 'absent');
  }

  /**
   * Batch hydration (R3-49b): pre-warm the read caches from a bulk snapshot the
   * host pushes at mount, so the bundler reads `/app` source + the bundled
   * `/node_modules` packages from memory instead of one Port round-trip per file
   * (the `loadNodeModules` cost — ~99% of cold boot). Coherence is unchanged: a
   * later edit invalidates the entry via `markChanged`/the watcher, exactly as for
   * a Port-read entry. Returns the number of files hydrated. Idempotent.
   */
  hydrate(snapshot: FsSnapshot): number {
    for (const { path, content } of snapshot) {
      const normalized = withLeadingSlash(path);
      if (typeof content === 'string') {
        this.fileCache.set(normalized, content);
      } else {
        this.bytesCache.set(normalized, content);
      }
      this.pathKindCache.set(normalized, 'file');
    }
    return snapshot.length;
  }

  async readFileAsync(path: string): Promise<string> {
    const cached = this.fileCache.get(path);
    if (cached !== undefined) {
      return cached;
    }

    const kind = this.pathKindCache.get(path);
    if (kind === 'absent') {
      // With the code a first read reports, so that `isNotFoundError` sees both alike.
      throw Object.assign(new Error(`File ${path} not found`), { code: 'ENOENT' });
    }
    // ZenFS answers a directory read with the directory's encoded listing, not an error.
    if (kind === 'other') {
      throw Object.assign(new Error(`${path} is not a file`), { code: 'EISDIR' });
    }

    // Share one underlying read across concurrent callers for the same path.
    const inflight = this.readInflight.get(path);
    if (inflight) return inflight;

    const promise = (async (): Promise<string> => {
      try {
        const content = await this.boundContext.fs.promises.readFile(path, 'utf8');
        const str = content as unknown as string;
        this.fileCache.set(path, str);
        this.pathKindCache.set(path, 'file');
        return str;
      } catch (err) {
        // Only a GENUINE absence may negatively cache the path. A transient error
        // (e.g. a zenfs detached-buffer TypeError under concurrent reads) must not
        // permanently mark an existing file as missing — leave it uncached so a
        // later read retries.
        if (isNotFoundError(err)) {
          this.pathKindCache.set(path, 'absent');
        }
        throw err;
      } finally {
        this.readInflight.delete(path);
      }
    })();
    this.readInflight.set(path, promise);
    return promise;
  }

  /** Read a file as raw bytes (no utf8 decode) — for binary payloads such as the
   *  bundled `/package/` msgpack (R3-49a). Served from the bytes cache when present
   *  (batch-hydrated or previously read), so a hydrated package never crosses the
   *  Port; invalidated alongside the text cache on change. */
  async readBytesAsync(path: string): Promise<Uint8Array> {
    const cached = this.bytesCache.get(path);
    if (cached !== undefined) {
      return cached;
    }
    const content = (await this.boundContext.fs.promises.readFile(path)) as unknown as Uint8Array;
    this.bytesCache.set(path, content);
    this.pathKindCache.set(path, 'file');
    return content;
  }

  async isFileAsync(path: string): Promise<boolean> {
    if (this.fileCache.has(path)) {
      return true;
    }

    const cached = this.pathKindCache.get(path);
    if (cached !== undefined) {
      return cached === 'file';
    }

    try {
      const stats = await this.boundContext.fs.promises.stat(path);
      const isFile = stats.isFile();
      this.pathKindCache.set(path, isFile ? 'file' : 'other');
      return isFile;
    } catch (err) {
      // A genuine absence is cached as "not a file"; a transient/unexpected error
      // is NOT cached (else a one-off failure permanently hides an existing file),
      // and is reported as "not currently a file" without poisoning the cache.
      if (isNotFoundError(err)) {
        this.pathKindCache.set(path, 'absent');
      }
      return false;
    }
  }
}

/** Every cache key is an absolute path; watcher filenames and host-relayed paths
 *  may arrive without the leading slash, so one place adds it. */
export function withLeadingSlash(path: string): string {
  return path.startsWith('/') ? path : `/${path}`;
}

/** True for a genuine filesystem "not found" (vs a transient/unexpected error). */
export function isNotFoundError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}
