/**
 * An app's streams close the file that they opened, and its write streams write through their open file, as Node's do (IR-317).
 *
 * ZenFS's own go past it, straight to the filesystem. That goes wrong in several ways:
 *
 *  - The host's filesystems refuse them with `ENOTSUP`. If the file was opened with `w`, closing it
 *    then empties it.
 *  - On the other mounts, the end of a longer old text stays behind the new one. Only the open file
 *    knows that it was cut, and closing it stores its own length, not the stream's.
 *  - `createWriteStream(path, { flags })` ignores the flags and always empties the file, also with `a`.
 *  - Without a `start`, a stream begins at 0, also in a file that was opened to append.
 *
 * The file that `createWriteStream(path)` or `createReadStream(path)` opens is never closed either, and
 * nobody else can reach it (IR-352, IR-365).
 *
 * A read stream takes Node's `end`: the last byte to read, which may be after the end of the file (IR-374).
 *
 * One difference to Node is left. A stream with a `start` and no `flags` keeps the old text before the
 * start, where Node has zero bytes: a length can only cut the host's text at its end.
 */
import { constants, fs as zenFs } from '@zenfs/core';

import { wrapBoundFs, type FsMethod } from './boundFsProxy';

type FileHandle = Awaited<ReturnType<typeof zenFs.promises.open>>;
type WriteStream = InstanceType<typeof zenFs.WriteStream>;
type ReadStream = InstanceType<typeof zenFs.ReadStream>;
type Done = (error?: Error | null) => void;
type StreamOptions = {
  encoding?: BufferEncoding | null;
  flags?: string;
  mode?: number;
  destroy?: (error: Error | null, done: Done) => void;
};

/** ZenFS's `close` answers before the file is closed. And it destroys a write stream that still has text. */
function closeBy<S extends ReadStream | WriteStream>(stream: S, stop: () => void): S {
  stream.close = (done) => {
    if (done && stream.closed) queueMicrotask(() => done(null));
    else if (done) stream.once('close', () => done(null));
    stop();
  };
  return stream;
}

/**
 * Close the file without its size if its last change was a write that was refused. The size counts text
 * that never arrived, and storing it could cut the old text.
 */
function closeWithoutRefusedText(file: FileHandle): void {
  const openFile = file['vfs'];
  let lastChange = { isRefused: false };
  const noting =
    <A extends unknown[], R>(change: (...args: A) => Promise<R>, isWrite: boolean) =>
    async (...args: A): Promise<R> => {
      const mine = { isRefused: false };
      lastChange = mine;
      try {
        return await change.apply(openFile, args);
      } catch (error) {
        mine.isRefused = isWrite;
        throw error;
      }
    };
  openFile.write = noting(openFile.write, true);
  for (const name of ['truncate', 'chmod', 'chown', 'utimes'] as const) {
    openFile[name] = noting(openFile[name] as (...args: number[]) => Promise<void>, false);
  }
  const close = file.close.bind(file);
  file.close = () => {
    if (lastChange.isRefused) openFile['dirty'] = false;
    return close();
  };
}

/** `file` for a read stream of ZenFS, with Node's `end`. ZenFS leaves out the byte there, and has zero
 *  bytes for what is after the end of the file. */
const readAsNode = (file: FileHandle): FileHandle =>
  Object.create(file, {
    readableWebStream: {
      value: ({ start, end }: { start?: number; end?: number }) => {
        if (end === undefined) return file.readableWebStream({ start });
        const { fs, internalPath } = file['vfs'];
        let reader: ReadableStreamDefaultReader<Uint8Array>;
        return new ReadableStream<Uint8Array>({
          start: async () => {
            const { size } = await fs.stat(internalPath);
            reader = file.readableWebStream({ start, end: Math.min(end + 1, size) }).getReader();
          },
          pull: async (controller) => {
            const { done, value } = await reader.read();
            if (done) controller.close();
            else controller.enqueue(value);
          },
        });
      },
    },
  });

function streamThrough(file: FileHandle): FileHandle {
  closeWithoutRefusedText(file);
  file.writableWebStream = ({ start } = {}) => {
    // Without a position, each write continues where the last one ended. In a file that was opened to
    // append that is always the end, and as in Node, a `start` doesn't change it.
    let position = file['vfs'].flag & constants.O_APPEND ? undefined : start;
    return new WritableStream<Uint8Array>({
      write: async (chunk) => {
        await file.write(chunk, 0, chunk.byteLength, position);
        if (position !== undefined) position += chunk.byteLength;
      },
      // The file may stay open for long. So this stores what closing it would: the dates, and the
      // length of a file that was emptied and got no text.
      close: () => file.sync(),
    });
  };
  const createWriteStream = file.createWriteStream.bind(file);
  file.createWriteStream = (options) => {
    // `close` is only answered once the stream destroys itself at its end. The file stays open.
    const stream = createWriteStream({ ...options, autoDestroy: true } as typeof options);
    return closeBy(stream, () => stream.end());
  };
  const createReadStream = file.createReadStream;
  file.createReadStream = (options) => {
    const stream = createReadStream.call(readAsNode(file), options);
    return closeBy(stream, () => stream.destroy());
  };
  return file;
}

async function closeFile(file: FileHandle): Promise<void> {
  try {
    await file.close();
  } catch (error) {
    // The size couldn't be stored. Without it, the file can be closed.
    file['vfs']['dirty'] = false;
    await file.close();
    throw error;
  }
}

/** Make a stream with a file of its own. The file is closed when the stream ends, fails or is destroyed. */
function withOwnFile<S extends ReadStream | WriteStream>(
  Stream: new (options: object, file: Promise<FileHandle>) => S,
  options: StreamOptions,
  open: () => Promise<FileHandle>,
  settled: () => Promise<void> | undefined,
): S {
  let resolveFile!: (file: Promise<FileHandle>) => void;
  const file = new Promise<FileHandle>((resolve) => (resolveFile = resolve));
  const stream = new Stream(
    {
      ...options,
      // The stream then destroys itself when it ends and when it fails, so `destroy` is always called.
      autoDestroy: true,
      destroy: (error: Error | null, done: Done) => {
        const letGo = async (opened: FileHandle) => {
          await settled();
          await closeFile(opened);
        };
        const finish = (reason: Error | null) =>
          options.destroy ? options.destroy.call(stream, reason, done) : done(reason);
        file
          .then(letGo)
          .then(
            () => finish(error),
            (failed) => finish(error ?? failed),
          )
          .catch(done);
      },
    },
    file,
  );
  // Only now, because opening can empty the file, and the stream throws on an option that it refuses.
  resolveFile(open());
  return stream;
}

const optionsOf = (given: unknown): StreamOptions =>
  typeof given === 'string' ? { encoding: given as BufferEncoding } : (given as StreamOptions | null) ?? {};

const wrapPromises = (promises: Record<string, unknown>): Record<string, unknown> =>
  new Proxy(promises, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || typeof value !== 'function') return value;
      if (prop !== 'open') return (value as FsMethod).bind(target);
      return async (...args: unknown[]) =>
        streamThrough(await (value as typeof zenFs.promises.open).apply(target as never, args as never));
    },
  });

/** Wrap the bound `fs` object handed to app code. */
export function withFileStreams<T extends { promises: object }>(boundFs: T): T {
  return wrapBoundFs(boundFs, wrapPromises, (prop, fn, target) => {
    const promises = () => target.promises as typeof zenFs.promises;
    if (prop === 'createReadStream') {
      return (path: string, given?: unknown) => {
        const options = optionsOf(given);
        const opened = () => promises().open(path, 'r').then(readAsNode);
        const stream = withOwnFile(zenFs.ReadStream, options, opened, () => undefined);
        return closeBy(stream, () => stream.destroy());
      };
    }
    if (prop !== 'createWriteStream') return fn.bind(target);
    return (path: string, given?: unknown) => {
      const options = optionsOf(given);
      let lastWrite: Promise<void> | undefined;
      const opened = async () => streamThrough(await promises().open(path, options.flags ?? 'w', options.mode));
      const stream = withOwnFile(zenFs.WriteStream, options, opened, () => lastWrite);
      // A write waits for the file to be open, so the file alone doesn't know of every one.
      const write = stream._write.bind(stream);
      stream._write = async (chunk, encoding, callback) => {
        lastWrite = new Promise((resolve) => {
          void write(chunk, encoding, (error) => {
            resolve();
            callback(error);
          });
        });
      };
      return closeBy(stream, () => stream.end());
    };
  });
}
