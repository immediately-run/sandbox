/**
 * The folders that belong to the bundler, `/node_modules` and `/transpiled`. An app can read them,
 * and can't change them in any way (PRETRANSPILED_ARTIFACTS_SPEC §5.7).
 *
 * What is mounted there is a view that refuses every change with `EROFS`. ZenFS has many calls that
 * write, and a path can be relative, a `Buffer` or a link. But all of them end at the mounted
 * filesystem, so none has to be known here. The bundler writes past the view, through this class.
 */
import { FileSystem, mount, Readonly, umount, type InodeLike } from '@zenfs/core';
import { dirname, resolve } from '@zenfs/core/path';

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

const OWNER = { uid: 0, gid: 0 };

export class ReadOnlyMounts {
  private readonly mounted = new Map<string, FileSystem>();

  /** Mount `fs` so that only this object can change what is in it. */
  mount(mountPoint: string, fs: FileSystem): void {
    mount(mountPoint, new ReadOnlyView(fs));
    this.mounted.set(mountPoint, fs);
  }

  umount(mountPoint: string): void {
    umount(mountPoint);
    this.mounted.delete(mountPoint);
  }

  /** The filesystem behind the view that `path` is in, or `undefined` if it is in none. */
  behind(path: string): WritableFolder | undefined {
    const full = resolve('/', path);
    const [mountPoint] = [...this.mounted.keys()]
      .filter((point) => full === point || full.startsWith(`${point}/`))
      .sort((a, b) => b.length - a.length);
    if (mountPoint === undefined) return undefined;
    return new WritableFolder(this.mounted.get(mountPoint)!, full.slice(mountPoint.length) || '/');
  }
}

/** One path in a filesystem that isn't mounted, so ZenFS's `fs` can't reach it. */
class WritableFolder {
  constructor(private readonly fs: FileSystem, private readonly path: string) {}

  async writeFile(text: string): Promise<void> {
    const { fs, path } = this;
    const data = new TextEncoder().encode(text);
    await this.mkdir(dirname(path));
    await this.create(path, () => fs.createFile(path, { mode: 0o644, ...OWNER }));
    await fs.write(path, data, 0);
    const now = Date.now();
    await fs.touch(path, { size: data.byteLength, mtimeMs: now, ctimeMs: now });
  }

  /** Make this folder and those above it, unless they exist. */
  async mkdir(path = this.path): Promise<void> {
    if (await this.fs.exists(path)) return;
    await this.mkdir(dirname(path));
    await this.create(path, () => this.fs.mkdir(path, { mode: 0o755, ...OWNER }));
  }

  /**
   * The copy-on-write filesystem makes the folders above `path` too. If another write is making one
   * of them at the same time, it fails with `EEXIST` and `path` isn't there yet. So it is tried
   * again, at most once for each folder above.
   */
  private async create(path: string, make: () => Promise<unknown>): Promise<void> {
    for (let left = path.split('/').length; left > 0 && !(await this.fs.exists(path)); left--) {
      await make().catch((error: { code?: string }) => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
  }

  unlink(): Promise<void> {
    return this.fs.unlink(this.path);
  }
}
