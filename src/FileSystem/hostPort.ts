/**
 * A filesystem that the host serves over a port: the repository's, and that of every `mount-add`.
 *
 * It is ZenFS's port client, plus one thing (IR-312). When an app saves a shorter text, ZenFS cuts
 * the open file in this frame's memory only. It sends the text first, and the length when the file
 * is closed. If the host can store only the first, the end of the old text stays behind the new
 * one. The host takes the length along with the text, as a fourth argument (IR-305):
 *
 *     write(path, data, offset, length)
 *
 * and stores both in one step. So the first write after a cut names the file's length.
 *
 * A `touch` always names a length. Somebody else may have made the file longer since the app opened it,
 * so unless the app has set it, that is at least the length that the host has (IR-374).
 */
import { resolveMountConfig, type Inode } from '@zenfs/core';
import { Port, PortFS } from '@zenfs/core/backends/port.js';

/**
 * Knows which open files the app has cut, or given another length, without the host knowing it.
 *
 * ZenFS's `write` doesn't say which open file it is for. But every open file has a metadata object
 * of its own, which `stat` or `createFile` returned. ZenFS sets its date in two places: right before
 * it calls `write`, in the same step, and right after it has set the length.
 */
class CutFiles {
  /** Open file → what stands for its last cut, until the host has that length. */
  private readonly cuts = new WeakMap<object, symbol | undefined>();
  /** The file whose date was set in this step, and the cut that was known before. */
  private current: { file: Inode; before: symbol | undefined } | undefined;

  observe(file: Inode): Inode {
    this.cuts.set(file, undefined);
    const date = Object.getOwnPropertyDescriptor(file, 'ctimeMs')!;
    Object.defineProperty(file, 'ctimeMs', {
      ...date,
      set: (value: number) => {
        date.set!.call(file, value);
        this.current = { file, before: this.cuts.get(file) };
        // If a write follows, `writing` takes this back.
        this.cuts.set(file, Symbol('cut'));
        // A later write that sets no date must not be taken for one of this file.
        queueMicrotask(() => (this.current = undefined));
      },
    });
    return file;
  }

  /** Whether this is the metadata of an open file, so that a cut of it would be known. */
  knows(metadata: object): metadata is Inode {
    return this.cuts.has(metadata);
  }

  /** What `unsent` says of the file that is being written. */
  writing(): ReturnType<CutFiles['unsent']> {
    if (!this.current) return undefined;
    const { file, before } = this.current;
    this.cuts.set(file, before);
    return this.unsent(file);
  }

  /** The length that the host doesn't have yet, and what to call once it has stored it. */
  unsent(file: object): { length: number; stored: () => void } | undefined {
    const cut = this.cuts.get(file);
    if (!cut) return undefined;
    return {
      length: (file as Inode).size,
      // A file that was cut again meanwhile has a new length to send.
      stored: () => {
        if (this.cuts.get(file) === cut) this.cuts.set(file, undefined);
      },
    };
  }
}

class HostPortFS extends PortFS {
  private readonly files = new CutFiles();

  async stat(path: string): Promise<Inode> {
    return this.files.observe(await super.stat(path));
  }

  async createFile(...args: Parameters<PortFS['createFile']>): Promise<Inode> {
    return this.files.observe(await super.createFile(...args));
  }

  async touch(...[path, metadata]: Parameters<PortFS['touch']>): Promise<void> {
    if (this.files.knows(metadata) && !this.files.unsent(metadata)) {
      const { size } = await super.stat(path);
      // The app may have cut the file meanwhile. And the host's length may be too short: a write can
      // still be on its way, and `truncate` can make a file longer.
      if (!this.files.unsent(metadata)) metadata.size = Math.max(metadata.size, size);
    }
    const cut = this.files.unsent(metadata);
    await super.touch(path, metadata);
    cut?.stored();
  }

  /** Only until the host has stored the length. Later it may be an old one, and would cut what
   *  others have added since. */
  async write(path: string, data: Uint8Array, offset: number): Promise<void> {
    const cut = this.files.writing();
    if (!cut) return super.write(path, data, offset);
    // ZenFS's own `write` passes three arguments on, whatever it is given.
    const args = [path, data, offset, cut.length] as unknown as Parameters<PortFS['write']>;
    await this.rpc('write', ...args);
    cut.stored();
  }
}

const HostPort = {
  ...Port,
  create: ({ port, timeout }: Parameters<typeof Port.create>[0]) => new HostPortFS(port, timeout),
};

/**
 * Open the filesystem that the host serves over `port`.
 *
 * The timeout is generous, because the host answers each call on its main thread. During rapid
 * edits that is busy, so a tight timeout makes reads fail for no reason. The late answer then
 * throws "Invalid RPC id" and breaks the preview. 30 s is a safety net for a message that is really
 * lost.
 */
export async function openHostPort(port: MessagePort): Promise<PortFS> {
  const hostFs = await resolveMountConfig({
    backend: HostPort,
    // ZenFS accepts anything with the shape of a port, but its type names a union with `WebSocket`.
    port: port as any,
    disableAsyncCache: true,
    timeout: 30000,
  });
  hostFs.attributes.set('no_atime', true);
  return hostFs;
}
