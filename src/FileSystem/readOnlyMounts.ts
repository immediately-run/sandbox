/**
 * The folders that belong to the bundler, `/node_modules` and `/transpiled`. An app can read them,
 * and no call of its `fs` changes them (PRETRANSPILED_ARTIFACTS_SPEC §5.7).
 *
 * This prevents mistakes, not attacks: an app runs in the same frame, and only harms itself. It can
 * still mount another folder in their place with ZenFS's `mount`, which is on `globalThis`, change
 * ZenFS's own classes or a library at the library's own mount, or write through the bundler, which
 * it reaches from its own `module`.
 *
 * What is mounted there is a view that refuses every change with `EROFS`. ZenFS has many calls that
 * write, and a path can be relative, a `Buffer` or a link. But all of them end at the mounted
 * filesystem, so none has to be known here. The bundler writes past the view, through this class.
 */
import { FileSystem, isDirectory, mount, Readonly, umount, type InodeLike } from '@zenfs/core';
import { dirname, resolve } from '@zenfs/core/path';
import { withErrno } from 'kerium';

class ReadOnlyView extends Readonly(FileSystem) {
  // Private, because an app gets hold of the view: it is a property of every open file.
  readonly #fs: FileSystem;

  constructor(fs: FileSystem) {
    super(fs.type, fs.name);
    this.#fs = fs;
    this.label = fs.label;
    for (const [name, value] of fs.attributes) this.attributes.set(name, value);
    // With `no_write`, which `Readonly` sets, ZenFS drops some changes without an error.
    this.attributes.delete('no_write');
    // This one makes it refuse to open a file for `w`, before it gets to a write. ZenFS reads it,
    // but its types don't have it.
    this.attributes.set('readonly' as 'no_write');
    // Otherwise closing a file that was only read stores the date of the read, which is a change too.
    // It would also copy the file into the writable half of `/node_modules`.
    this.attributes.set('no_atime');
    // `Object.freeze` doesn't freeze what is in a `Map`, so everybody gets a copy of it.
    const attributes = [...this.attributes];
    Object.defineProperty(this, 'attributes', { get: () => new Map(attributes) });
  }

  usage() {
    return this.#fs.usage();
  }
  stat(path: string): Promise<InodeLike> {
    return this.#fs.stat(path);
  }
  statSync(path: string): InodeLike {
    return this.#fs.statSync(path);
  }
  exists(path: string): Promise<boolean> {
    return this.#fs.exists(path);
  }
  existsSync(path: string): boolean {
    return this.#fs.existsSync(path);
  }
  readdir(path: string): Promise<string[]> {
    return this.#fs.readdir(path);
  }
  readdirSync(path: string): string[] {
    return this.#fs.readdirSync(path);
  }
  read(path: string, buffer: Uint8Array, start: number, end: number): Promise<void> {
    return this.#fs.read(path, buffer, start, end);
  }
  readSync(path: string, buffer: Uint8Array, start: number, end: number): void {
    this.#fs.readSync(path, buffer, start, end);
  }
  streamRead(...args: Parameters<FileSystem['streamRead']>): ReadableStream {
    return this.#fs.streamRead(...args);
  }
}

// An app that replaced `read` here would change what everybody reads, the bundler too.
Object.freeze(ReadOnlyView.prototype);

const OWNER = { uid: 0, gid: 0 };

interface Mounted {
  readonly fs: FileSystem;
  /** Settles when the changes that were asked for so far are done. It never rejects. */
  done: Promise<unknown>;
}

export class ReadOnlyMounts {
  private readonly mounted = new Map<string, Mounted>();

  /** Mount `fs` so that only this object can change what is in it. */
  mount(mountPoint: string, fs: FileSystem): void {
    const view = new ReadOnlyView(fs);
    mount(mountPoint, view);
    Object.freeze(view); // only now, because ZenFS's `mount` notes the mount point on it
    this.mounted.set(mountPoint, { fs, done: Promise.resolve() });
  }

  umount(mountPoint: string): void {
    umount(mountPoint);
    this.mounted.delete(mountPoint);
  }

  /** The path behind the view that `path` is in, or `undefined` if it is in none. */
  behind(path: string): WritablePath | undefined {
    const full = resolve('/', path);
    const [mountPoint] = [...this.mounted.keys()]
      .filter((point) => full === point || full.startsWith(`${point}/`))
      .sort((a, b) => b.length - a.length);
    if (mountPoint === undefined) return undefined;
    return new WritablePath(this.mounted.get(mountPoint)!, full.slice(mountPoint.length) || '/');
  }
}

/** One path in a filesystem that isn't mounted, so ZenFS's `fs` can't reach it. */
class WritablePath {
  constructor(private readonly mounted: Mounted, private readonly path: string) {}

  writeFile(text: string): Promise<void> {
    const { path } = this;
    const data = new TextEncoder().encode(text);
    return this.inTurn(async (fs) => {
      await mkdirs(fs, dirname(path));
      // Not with `stat`: `RegistryFS` would fetch the text of a file for its size.
      if (fs.existsSync(path) && isDirectory(fs.statSync(path))) throw withErrno('EISDIR');
      // Not only if the file isn't there: this keeps the copy-on-write filesystem from fetching the
      // text that is about to be replaced.
      await unlessItExists(fs.createFile(path, { mode: 0o644, ...OWNER }));
      await fs.write(path, data, 0);
      const now = Date.now();
      await fs.touch(path, { size: data.byteLength, mtimeMs: now, ctimeMs: now });
    });
  }

  /** Make this folder and those above it, unless they exist. */
  mkdir(): Promise<void> {
    return this.inTurn((fs) => mkdirs(fs, this.path));
  }

  unlink(): Promise<void> {
    return this.inTurn((fs) => fs.unlink(this.path));
  }

  /**
   * The bundler asks for many changes at once, and ZenFS isn't safe for that. Of two files that are
   * made in one folder at the same time, the folder lists only one. So each waits for those before.
   */
  private inTurn(change: (fs: FileSystem) => Promise<void>): Promise<void> {
    const result = this.mounted.done.then(() => change(this.mounted.fs));
    this.mounted.done = result.catch(() => undefined);
    return result;
  }
}

async function mkdirs(fs: FileSystem, path: string): Promise<void> {
  if (await fs.exists(path)) return;
  await mkdirs(fs, dirname(path));
  await fs.mkdir(path, { mode: 0o755, ...OWNER });
}

const unlessItExists = (creation: Promise<unknown>) =>
  creation.catch((error: { code?: string }) => {
    if (error.code !== 'EEXIST') throw error;
  });
