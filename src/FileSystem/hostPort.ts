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
 * Otherwise an open file doesn't know how long the host's is: someone else may have added text since
 * it was opened. So only a cut sends the app's length, and only until the host has it (IR-374).
 */
import { Inode, resolveMountConfig } from '@zenfs/core';
import { Port, PortFS } from '@zenfs/core/backends/port.js';

/**
 * Knows which open files are shorter than the host thinks.
 *
 * ZenFS's `write` doesn't say which open file it is for. But every open file has a metadata object
 * of its own, which `stat` or `createFile` returned. ZenFS sets its date right before it calls
 * `write`, in the same step, and right after it cuts the file.
 */
class CutFiles {
  private readonly cuts = new WeakMap<object, symbol>();
  /** The file whose date was set in this step. */
  private current: Inode | undefined;

  observe(file: Inode): Inode {
    // Compared with the size at the last date, because a file may grow before it is cut.
    let { size } = file;
    const date = Object.getOwnPropertyDescriptor(file, 'ctimeMs')!;
    Object.defineProperty(file, 'ctimeMs', {
      ...date,
      set: (value: number) => {
        date.set!.call(file, value);
        if (file.size < size) this.cuts.set(file, Symbol('cut'));
        size = file.size;
        this.current = file;
        // A later write that sets no date must not be taken for one of this file.
        queueMicrotask(() => (this.current = undefined));
      },
    });
    return file;
  }

  /** The length that the host doesn't have yet, and what to call once it has stored it. */
  unsent(file: object | undefined = this.current): { length: number; stored: () => void } | undefined {
    const cut = file && this.cuts.get(file);
    if (!cut) return undefined;
    return {
      length: (file as Inode).size,
      // A file that was cut again meanwhile has a new length to send.
      stored: () => {
        if (this.cuts.get(file) === cut) this.cuts.delete(file);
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
    const cut = this.files.unsent(metadata);
    if (cut) {
      await super.touch(path, metadata);
      cut.stored();
      return;
    }
    // A `touch` always names a length, so it names the one that the host has.
    const { size } = await super.stat(path);
    await super.touch(path, { ...(metadata instanceof Inode ? metadata.toJSON() : metadata), size });
  }

  /** Only until the host has stored the length. Later it may be an old one, and would cut what
   *  others have added since. */
  async write(path: string, data: Uint8Array, offset: number): Promise<void> {
    const cut = this.files.unsent();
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
