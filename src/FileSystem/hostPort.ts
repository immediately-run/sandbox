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
 * so unless the app has set it, that is at least the length that the host has (IR-374). It can be out
 * of date when it arrives, so a third argument says that it isn't one to set (IR-396):
 *
 *     touch(path, metadata, true)
 *
 * A host from before that ignores it, and sets the length. So this still asks for the length first.
 * ZenFS needs it too: it adds the app's next text at the end that it knows.
 */
import { Inode, resolveMountConfig, type InodeLike } from '@zenfs/core';
import { Port, PortFS } from '@zenfs/core/backends/port.js';

interface OpenFile {
  /** ZenFS's own. Its size counts the text of a write before that is sent, also if it is refused. */
  inode: Inode;
  /** The size when the date was last set. A file may grow before it is cut. */
  size: number;
  /** How long the app has made it, without the writes that are underway. */
  length: number;
  /** How long it is at the host, as far as this file knows. */
  atHost: number;
  /** Whether it was cut and the host has stored neither that nor a write since. The host then still
   *  has the old text whole, and keeps it if the next write is refused. */
  cut: boolean;
  /** Whether the app has made it longer, and the host has stored a write since. A length that comes
   *  with a write can only cut, so the host may not have this one yet. */
  isLonger: boolean;
  /** Where the text ends that was stored since the app last set the length. If the app has the file
   *  open twice, the other one may have cut that text since. */
  written: number;
  /** Whether a write since that cut was refused that reached the new end of the file. The host knows
   *  a refused write by its end, so after a shorter one it stores the cut. */
  refused: boolean;
  /** The writes that the host hasn't answered yet, by where their text ends. A new set each time the
   *  app sets the length, which the older ones no longer change. */
  underway: Set<{ end: number }>;
}

interface PendingWrite {
  length?: number;
  stored: () => boolean;
  hostHas: (size: number) => void;
  refused: () => void;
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
    const unchanged = { cut: false, isLonger: false, written: 0, refused: false, underway: new Set<never>() };
    const file = { inode, size, length: size, atHost: size, ...unchanged };
    this.files.set(inode, file);
    const date = Object.getOwnPropertyDescriptor(inode, 'ctimeMs')!;
    Object.defineProperty(inode, 'ctimeMs', {
      ...date,
      set: (value: number) => {
        date.set!.call(inode, value);
        this.current = { file, before: { ...file } };
        // The app has set the length. If a write follows, `writing` takes this back.
        const { size } = inode;
        const set = { length: size, cut: true, isLonger: false, written: 0, refused: false, underway: new Set() };
        Object.assign(file, { size, ...set });
        // A later write that sets no date must not be taken for one of this file.
        queueMicrotask(() => (this.current = undefined));
      },
    });
    return inode;
  }

  /** For a write that ends at `end`: the length that the host doesn't have yet, if any, and what to
   *  call with its answer. `stored` says whether to ask for the host's size and call `hostHas` too:
   *  another open file may have cut the file shorter than that length. */
  writing(end: number): PendingWrite | undefined {
    if (!this.current) return undefined;
    const { file, before } = this.current;
    this.current = undefined;
    Object.assign(file, before, { size: file.inode.size });
    const { underway } = file;
    const write = { end };
    underway.add(write);
    const length = file.cut || file.atHost > lengthOf(file) ? lengthOf(file) : undefined;
    return {
      length,
      stored: () => {
        underway.delete(write);
        file.atHost = Math.min(length ?? Infinity, Math.max(file.atHost, end));
        if (file.underway !== underway) return false; // the length was set again meanwhile
        file.length = Math.max(file.length, end);
        file.written = Math.max(file.written, end);
        file.cut = false;
        file.isLonger ||= length !== undefined && length > file.atHost;
        setSize(file, lengthOf(file)); // it may still count a refused write
        return length !== undefined && length > end && !file.isLonger;
      },
      hostHas: (size) => {
        if (size < length!) file.isLonger = true;
      },
      refused: () => {
        underway.delete(write);
        if (file.underway !== underway) return;
        // ZenFS sends its size when the file is closed. It must not count text that never arrived.
        // After a cut it has to: the host knows a refused save by that size, and any other would
        // cut the old text.
        if (file.cut) file.refused ||= end >= file.length;
        else setSize(file, lengthOf(file));
      },
    };
  }

  /** Whether the app has set no length that the host doesn't have. */
  isUncut(metadata: object): boolean {
    const file = this.files.get(metadata);
    return !!file && !file.cut && file.atHost <= lengthOf(file);
  }

  /** Whether the host, which has `size` bytes, still has to make the file longer. */
  isTooShort(metadata: object, size: number): boolean {
    const file = this.files.get(metadata)!;
    return size < file.written || (file.isLonger && size < file.length);
  }

  /** The host has `size` bytes, and maybe more soon: a write can still be on its way. */
  grow(metadata: object, size: number): void {
    const file = this.files.get(metadata)!;
    if (size <= file.inode.size) return;
    file.length = size;
    setSize(file, size);
  }

  /** For a `touch`: what to call once it has succeeded. */
  touching(metadata: Partial<InodeLike>): () => void {
    const file = this.files.get(metadata);
    const underway = file?.underway;
    const { size } = metadata;
    return () => {
      if (!file || size === undefined) return;
      const isNewest = file.underway === underway;
      if (isNewest && file.cut && file.refused) {
        // The host took that size for the refused write's, and kept its own. It does so only once.
        setSize(file, file.atHost);
        return;
      }
      file.atHost = size;
      if (isNewest) file.cut = file.isLonger = false;
    };
  }
}

/** The other writes count too: a shorter length would cut their text. */
const lengthOf = ({ length, underway }: OpenFile) => Math.max(length, ...[...underway].map(({ end }) => end));

const setSize = (file: OpenFile, size: number) => {
  file.size = file.inode.size = size;
};

class HostPortFS extends PortFS {
  private readonly files = new OpenFiles();
  /** Path → the last request that named a length, which may have cut the file. It never fails. */
  private readonly lastLength = new Map<string, Promise<unknown>>();

  async stat(path: string): Promise<Inode> {
    return this.files.observe(await super.stat(path));
  }

  async createFile(...args: Parameters<PortFS['createFile']>): Promise<Inode> {
    return this.files.observe(await super.createFile(...args));
  }

  async touch(...[path, metadata]: Parameters<PortFS['touch']>): Promise<void> {
    const keepsLength: true[] = [];
    if (this.files.isUncut(metadata)) {
      const size = await this.sizeAtHost(path);
      // The app may have cut the file meanwhile.
      if (this.files.isUncut(metadata)) {
        if (!this.files.isTooShort(metadata, size)) keepsLength.push(true);
        this.files.grow(metadata, size);
      }
    }
    const stored = this.files.touching(metadata);
    // As ZenFS's own `touch`, which passes two arguments on.
    const { buffer, byteOffset, byteLength } = metadata instanceof Inode ? metadata : new Inode(metadata);
    const bytes = new Uint8Array(buffer, byteOffset, byteLength);
    const sent = this.rpc('touch', ...([path, bytes, ...keepsLength] as unknown as [string, Uint8Array]));
    if (!keepsLength.length) this.namesLength(path, sent);
    await sent;
    stored();
  }

  private namesLength(path: string, sent: Promise<unknown>): void {
    this.lastLength.set(
      path,
      sent.catch(() => undefined),
    );
  }

  /** The file's length, after every cut that this frame has sent. If the app cuts it again and again
   *  through another open file, there is always a newer cut. So the fifth answer is taken as it is. */
  private async sizeAtHost(path: string): Promise<number> {
    for (let tries = 1; ; tries++) {
      const last = this.lastLength.get(path);
      await last;
      const { size } = await super.stat(path);
      if (this.lastLength.get(path) === last || tries === 5) return size;
    }
  }

  /** The length goes along only until the host has stored it. Later it may be an old one, and would
   *  cut what others have added since. */
  async write(path: string, data: Uint8Array, offset: number): Promise<void> {
    const file = this.files.writing(offset + data.byteLength);
    const length = file?.length === undefined ? [] : [file.length];
    try {
      // ZenFS's own `write` passes three arguments on, whatever it is given.
      const sent = this.rpc('write', ...([path, data, offset, ...length] as unknown as Parameters<PortFS['write']>));
      if (length.length) this.namesLength(path, sent);
      await sent;
    } catch (e) {
      file?.refused();
      throw e;
    }
    if (!file?.stored()) return;
    // The text is stored, so a failure here must not look like a refused write.
    const size = await this.sizeAtHost(path).catch(() => undefined);
    if (size !== undefined) file.hostHas(size);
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
