/**
 * An app's write streams write through their open file, as Node's do (IR-317).
 *
 * ZenFS's own go past it, straight to the filesystem. That goes wrong in several ways:
 *
 *  - The host's filesystems refuse them with `ENOTSUP`. If the file was opened with `w`, closing it
 *    then empties it.
 *  - On the other mounts, the end of a longer old text stays behind the new one. Only the open file
 *    knows that it was cut, and closing it stores its own length, not the stream's.
 *  - `createWriteStream(path, { flags })` ignores the flags and always empties the file, also with `a`.
 *  - Without a `start`, a stream begins at 0, also in a file that was opened to append.
 *  - The file that `createWriteStream(path)` opens is never closed, and nobody else can reach it.
 *
 * One difference to Node is left. A stream with a `start` and no `flags` keeps the old text before the
 * start, where Node has zero bytes: a length can only cut the host's text at its end.
 */
import { constants, fs as zenFs } from '@zenfs/core';

import { wrapBoundFs, type FsMethod } from './boundFsProxy';

type FileHandle = Awaited<ReturnType<typeof zenFs.promises.open>>;
type Open = (...args: unknown[]) => Promise<FileHandle>;
type StreamOptions = ConstructorParameters<typeof zenFs.WriteStream>[0] & {
  flags?: string;
  mode?: number;
  autoDestroy?: boolean;
  destroy?: (error: Error | null, done: (error?: Error | null) => void) => void;
};

function streamThrough(file: FileHandle): FileHandle {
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
  return file;
}

const wrapPromises = (promises: Record<string, unknown>): Record<string, unknown> =>
  new Proxy(promises, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || typeof value !== 'function') return value;
      if (prop !== 'open') return (value as FsMethod).bind(target);
      return async (...args: unknown[]) => streamThrough(await (value as Open).apply(target, args));
    },
  });

/** Wrap the bound `fs` object handed to app code. */
export function withWriteStreams<T extends { promises: object }>(boundFs: T): T {
  return wrapBoundFs(boundFs, wrapPromises, (prop, fn, target) => {
    if (prop !== 'createWriteStream') return fn.bind(target);
    return (path: unknown, given?: BufferEncoding | StreamOptions | null) => {
      const options: StreamOptions = typeof given === 'string' ? { encoding: given } : given ?? {};
      const { open } = target.promises as { open: Open };
      const file = open(path, options.flags ?? 'w', options.mode);
      const letGo = (opened: FileHandle) => {
        // At the end of the text everything is stored. After a refused write the size counts text that
        // never arrived, and storing it could cut the old text.
        opened['vfs']['dirty'] = false;
        (target as unknown as typeof zenFs).closeSync(opened.fd);
      };
      const stream = new zenFs.WriteStream(
        {
          ...options,
          // The stream then destroys itself when it ends and when it fails, so this is always called.
          autoDestroy: true,
          destroy: (error, done) => {
            const finish = () => done(error);
            file.then(letGo).then(finish, finish);
          },
        } as StreamOptions,
        file.then(streamThrough),
      );
      // ZenFS's `close` destroys the stream, and the text that it still holds would be lost.
      stream.close = (done) => {
        if (done && stream.closed) queueMicrotask(() => done(null));
        else if (done) stream.once('close', () => done(null));
        stream.end();
      };
      return stream;
    };
  });
}
