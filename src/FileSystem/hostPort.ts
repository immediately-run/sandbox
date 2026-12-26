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
 */
import { resolveMountConfig, type Inode } from '@zenfs/core';
import { Port, PortFS } from '@zenfs/core/backends/port.js';

interface OpenFile {
  /** ZenFS's own. Its size counts the text of a write before that is sent, also if it is refused. */
  inode: Inode;
  /** The size when the date was last set. A file may grow before it is cut. */
  size: number;
  /** How long the file is, without the writes that are underway. */
  length: number;
  /** Whether it was cut, and the host doesn't have the length yet. */
  unsent: boolean;
  /** The writes that the host hasn't answered yet, by where their text ends. A new set each time the
   *  app sets the length, which the older ones no longer change. */
  underway: Set<{ end: number }>;
  /** Whether a write was refused, so that ZenFS's size may be too long. */
  refused: boolean;
}

/**
 * Knows how long each open file is, and which are shorter than the host thinks.
 *
 * ZenFS's `write` doesn't say which open file it is for. But every open file has a metadata object
 * of its own, which `stat` or `createFile` returned. ZenFS sets its date right before it calls
 * `write`, in the same step, and right after it cuts the file.
 */
class OpenFiles {
  private readonly files = new WeakMap<object, OpenFile>();
  /** The file whose date was set in this step, and what was known of it before. */
  private current: { file: OpenFile; before: OpenFile } | undefined;

  observe(inode: Inode): Inode {
    const { size } = inode;
    const file: OpenFile = { inode, size, length: size, unsent: false, underway: new Set(), refused: false };
    this.files.set(inode, file);
    const date = Object.getOwnPropertyDescriptor(inode, 'ctimeMs')!;
    Object.defineProperty(inode, 'ctimeMs', {
      ...date,
      set: (value: number) => {
        date.set!.call(inode, value);
        this.current = { file, before: { ...file } };
        // The app has set the length. If a write made the file grow, `writing` takes this back.
        if (inode.size !== file.size) {
          const unsent = file.unsent || inode.size < file.size;
          Object.assign(file, { size: inode.size, length: inode.size, unsent, underway: new Set(), refused: false });
        }
        // A later write that sets no date must not be taken for one of this file. A stream would
        // make such writes, though ZenFS refuses an app's streams today.
        queueMicrotask(() => (this.current = undefined));
      },
    });
    return inode;
  }

  /** For a write that ends at `end`: the length that the host doesn't have yet, if any, and what to
   *  call with its answer. */
  writing(end: number): { length?: number; stored: () => void; refused: () => void } | undefined {
    if (!this.current) return undefined;
    const { file, before } = this.current;
    this.current = undefined;
    Object.assign(file, before, { size: file.inode.size });
    const { underway } = file;
    const write = { end };
    underway.add(write);
    return {
      length: file.unsent ? lengthOf(file) : undefined,
      stored: () => {
        underway.delete(write);
        if (file.underway !== underway) return; // the length was set again meanwhile
        file.length = Math.max(file.length, end);
        file.unsent = false;
        correctSize(file);
      },
      refused: () => {
        underway.delete(write);
        if (file.underway === underway) file.refused = true;
      },
    };
  }

  /** For a `touch`: what to call once it has succeeded. */
  touching(metadata: object): () => void {
    const file = this.files.get(metadata);
    const underway = file?.underway;
    return () => {
      if (!file || file.underway !== underway) return;
      // After a refused write, the host takes the size for that of its text, and keeps the old one.
      // So a cut is still to be sent, and until then the size must stay as the host knows it.
      if (!file.refused) file.unsent = false;
      else if (!file.unsent) correctSize(file);
    };
  }
}

/** The other writes count too: a shorter length would cut their text. */
const lengthOf = ({ length, underway }: OpenFile) => Math.max(length, ...[...underway].map(({ end }) => end));

/** Take the text of a refused write out of ZenFS's size. Otherwise closing the file would send it. */
const correctSize = (file: OpenFile) => {
  if (file.refused) file.size = file.inode.size = lengthOf(file);
  file.refused = false;
};

class HostPortFS extends PortFS {
  private readonly files = new OpenFiles();

  async stat(path: string): Promise<Inode> {
    return this.files.observe(await super.stat(path));
  }

  async createFile(...args: Parameters<PortFS['createFile']>): Promise<Inode> {
    return this.files.observe(await super.createFile(...args));
  }

  async touch(...[path, metadata]: Parameters<PortFS['touch']>): Promise<void> {
    const stored = this.files.touching(metadata);
    await super.touch(path, metadata);
    stored();
  }

  /** The length goes along only until the host has stored it. Later it may be an old one, and would
   *  cut what others have added since. */
  async write(path: string, data: Uint8Array, offset: number): Promise<void> {
    const file = this.files.writing(offset + data.byteLength);
    const length = file?.length === undefined ? [] : [file.length];
    try {
      // ZenFS's own `write` passes three arguments on, whatever it is given.
      await this.rpc('write', ...([path, data, offset, ...length] as unknown as Parameters<PortFS['write']>));
    } catch (e) {
      file?.refused();
      throw e;
    }
    file?.stored();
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
