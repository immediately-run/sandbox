/**
 * IR-317 — an app's write streams, on a mount in memory, because ZenFS's own go wrong on every mount.
 * IR-352 — they close the file that they opened. IR-365 — read streams do too, and a stream that is
 * destroyed keeps the text that was written. IR-374 — a read stream takes Node's `end`, and a file that
 * couldn't be opened is always reported.
 * `hostPort.test.ts` covers the mounts of the host.
 */
import * as nodeFs from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ReadableStream, WritableStream } from 'stream/web';
import { bindContext, configure, InMemory, mounts } from '@zenfs/core';

import { withFileStreams } from './fileStreams';

type Fs = ReturnType<typeof bindContext>['fs'];
type Stream = ReturnType<Fs['createWriteStream']>;
type Reader = ReturnType<Fs['createReadStream']>;
let fs: Fs;
/** How many files the app has open. */
let openFiles: () => number;

Object.assign(globalThis, { ReadableStream, WritableStream }); // every browser has them, but Jest doesn't pass them on

beforeEach(async () => {
  await configure({ mounts: { '/': InMemory } });
  const context = bindContext({ root: '/', pwd: '/' });
  openFiles = () => context.descriptors.size;
  fs = withFileStreams(context.fs);
  await fs.promises.writeFile('/f.txt', 'the good text');
});

const end = (out: ReturnType<Fs['createWriteStream']>, text: string) =>
  new Promise<void>((resolve, reject) => {
    out.on('finish', () => resolve()).on('error', reject);
    out.end(Buffer.from(text));
  });
const text = () => fs.promises.readFile('/f.txt', 'utf8');
const closed = (stream: Stream | Reader) => new Promise<void>((resolve) => stream.on('close', resolve));
const NEW = Buffer.from('NEW');

it.each([
  [undefined, 'NEW'],
  [null, 'NEW'],
  ['utf8', 'NEW'],
  [{ flags: 'a' }, 'the good textNEW'],
  // As in Node, a file opened to append is only written at its end.
  [{ flags: 'a', start: 4 }, 'the good textNEW'],
  [{ flags: 'r+' }, 'NEW good text'],
  [{ flags: 'r+', start: 4 }, 'the NEWd text'],
  // Not as in Node, where four zero bytes are in front.
  [{ start: 4 }, 'the NEW'],
])('createWriteStream with %j leaves "%s"', async (options, expected) => {
  await end(fs.createWriteStream('/f.txt', options as never), 'NEW');
  expect(await text()).toBe(expected);
});

it('refuses a file that exists with the flag `wx`, and leaves it alone', async () => {
  await expect(end(fs.createWriteStream('/f.txt', { flags: 'wx' } as never), 'NEW')).rejects.toMatchObject({
    code: 'EEXIST',
  });
  expect(await text()).toBe('the good text');
});

it('uses the `mode` for a new file', async () => {
  await end(fs.createWriteStream('/new.txt', { mode: 0o600 } as never), 'NEW');
  expect((await fs.promises.stat('/new.txt')).mode & 0o777).toBe(0o600);
});

it.each([
  ['a', undefined, 'the good text, NEW'],
  ['r+', undefined, ', NEWood text'],
  ['r+', 0, 'NEW good text'],
])(
  'a stream of a file opened with %s, after a write and with the start %s, leaves "%s"',
  async (flag, start, expected) => {
    const file = await fs.promises.open('/f.txt', flag);
    await file.write(', ');
    await end(file.createWriteStream({ start } as never), 'NEW');
    await file.close();
    expect(await text()).toBe(expected);
  },
);

it('leaves the text whole when a file that was emptied and streamed to is closed', async () => {
  const file = await fs.promises.open('/f.txt', 'w');
  await end(file.createWriteStream(), 'NEW');
  await file.write('ER');
  await file.close();
  expect(await text()).toBe('NEWER');
});

describe('the file that `createWriteStream` opened', () => {
  it.each<[string, object, (out: Stream) => unknown, string]>([
    ['ended', {}, (out) => out.end(NEW), 'NEW'],
    ['ended, and may not destroy itself', { autoDestroy: false }, (out) => out.end(NEW), 'NEW'],
    ['ended without a text', {}, (out) => out.end(), ''],
    ['failed', { flags: 'r' }, (out) => out.end(NEW), 'the good text'],
    // As in Node, opening a file to replace it already empties it.
    ['was destroyed before the file was open', {}, (out) => out.destroy(), ''],
    ['was destroyed after a text', { flags: 'r+' }, (out) => out.write(NEW, () => out.destroy()), 'NEW good text'],
  ])('is closed after the stream %s', async (_, options, run, expected) => {
    const out = fs.createWriteStream('/f.txt', options as never);
    out.on('error', () => undefined);
    run(out);
    await closed(out);
    expect(openFiles()).toBe(0);
    expect(await text()).toBe(expected);
  });

  it('is closed by `close`, after all of the text is stored', async () => {
    const out = fs.createWriteStream('/f.txt');
    out.write(Buffer.from('N'));
    out.write(Buffer.from('EW'));
    await new Promise((resolve) => out.close(resolve));
    expect(openFiles()).toBe(0);
    expect(await text()).toBe('NEW');
    await new Promise((resolve) => out.close(resolve)); // as in Node, a second time does no harm
  });

  it.each<[string, (out: Stream, done: (error?: Error | null) => void) => void]>([
    ['on its way', (out, done) => (out.write(NEW, done), out.destroy())],
    ['stored', (out, done) => out.write(NEW, (error) => (done(error), out.destroy()))],
  ])('keeps a text that is %s when the stream is destroyed', async (_, run) => {
    for (const flags of ['a', 'as']) {
      await fs.promises.writeFile('/f.txt', 'old');
      const out = fs.createWriteStream('/f.txt', { flags } as never);
      const error = await new Promise((resolve) => run(out, resolve));
      if (!out.closed) await closed(out);
      expect(error ?? null).toBeNull();
      expect(await text()).toBe('oldNEW');
      expect(openFiles()).toBe(0);
    }
  });

  it('is closed before the `destroy` that the app gave is called', async () => {
    const destroy = jest.fn((error: Error | null, done: (error: Error | null) => void) => {
      expect(openFiles()).toBe(0);
      done(error);
    });
    await end(fs.createWriteStream('/f.txt', { destroy } as never), 'NEW');
    const reader = fs.createReadStream('/f.txt', { destroy } as never);
    reader.resume();
    await closed(reader);
    expect(destroy).toHaveBeenCalledTimes(2);
  });

  it('is not opened, and keeps its text, when an option is refused', async () => {
    const options = { highWaterMark: -1 } as never;
    expect(() => fs.createWriteStream('/f.txt', options)).toThrow(/highWaterMark/);
    expect(() => fs.createReadStream('/f.txt', options)).toThrow(/highWaterMark/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(openFiles()).toBe(0);
    expect(await text()).toBe('the good text');
  });

  it('is closed, and the failure reported, when the size of the text cannot be stored', async () => {
    const touch = jest.spyOn(mounts.get('/')!, 'touch').mockRejectedValue(new Error('no room'));
    const out = fs.createWriteStream('/f.txt', { flags: 'a' } as never);
    const failed = new Promise((resolve) => out.on('error', resolve));
    out.write(NEW, () => out.destroy());
    await expect(failed).resolves.toMatchObject({ message: 'no room' });
    expect(openFiles()).toBe(0);
    touch.mockRestore();
  });
});

describe('the file that `createReadStream` opened', () => {
  it.each<[string, (reader: Reader) => unknown]>([
    ['ended', (reader) => reader.resume()],
    ['was destroyed before the file was open', (reader) => reader.destroy()],
    ['was destroyed at the first text', (reader) => reader.on('data', () => reader.destroy())],
    ['was closed', (reader) => reader.close()],
  ])('is closed after the stream %s', async (_, run) => {
    const reader = fs.createReadStream('/f.txt');
    run(reader);
    await closed(reader);
    expect(openFiles()).toBe(0);
    expect(await text()).toBe('the good text');
  });

  it('is closed after the stream failed', async () => {
    const reader = fs.createReadStream('/f.txt');
    jest.spyOn(mounts.get('/')!, 'streamRead').mockReturnValueOnce(
      new ReadableStream({
        pull: (controller) => controller.error(new Error('refused')),
      }) as never,
    );
    const failed = new Promise((resolve) => reader.on('error', resolve));
    reader.resume();
    await expect(failed).resolves.toMatchObject({ message: expect.stringContaining('refused') });
    expect(openFiles()).toBe(0);
  });

  it('is closed when `close` answers', async () => {
    const reader = fs.createReadStream('/f.txt', 'utf8');
    for await (const chunk of reader) expect(chunk).toBe('the good text');
    const other = fs.createReadStream('/f.txt');
    await new Promise((resolve) => other.once('data', resolve));
    await new Promise((resolve) => other.close(resolve));
    expect(openFiles()).toBe(0);
  });

  it('reports a file that does not exist', async () => {
    const reader = fs.createReadStream('/none.txt');
    const error = await new Promise((resolve) => reader.on('error', resolve));
    expect(error).toMatchObject({ code: 'ENOENT' });
  });
});

/** What the stream reports until it is closed. */
const reported = async (stream: Stream | Reader) => {
  const errors: unknown[] = [];
  stream.on('error', (error) => errors.push(error));
  await closed(stream);
  return errors;
};

it.each<[string, () => Stream | Reader, string]>([
  ['createReadStream of a missing file', () => fs.createReadStream('/none.txt'), 'ENOENT'],
  [
    'createWriteStream of an existing one with `wx`',
    () => fs.createWriteStream('/f.txt', { flags: 'wx' } as never),
    'EEXIST',
  ],
])('%s reports the failure once, also if the stream was destroyed first', async (_, create, code) => {
  for (const isDestroyed of [false, true]) {
    const stream = create();
    if (isDestroyed) stream.destroy();
    await expect(reported(stream)).resolves.toEqual([expect.objectContaining({ code })]);
  }
});

it('reports the error that the stream was destroyed with, not that of closing the file', async () => {
  const touch = jest.spyOn(mounts.get('/')!, 'touch').mockRejectedValue(new Error('no room'));
  const out = fs.createWriteStream('/f.txt', { flags: 'a' } as never);
  out.write(NEW, () => out.destroy(new Error('first')));
  await expect(reported(out)).resolves.toEqual([expect.objectContaining({ message: 'first' })]);
  touch.mockRestore();
});

it('reports what the `destroy` that the app gave throws', async () => {
  const destroy = () => {
    throw new Error('from the app');
  };
  const reader = fs.createReadStream('/f.txt', { destroy } as never);
  reader.destroy();
  await expect(reported(reader)).resolves.toEqual([expect.objectContaining({ message: 'from the app' })]);
});

describe('a read stream returns the same bytes as that of Node', () => {
  const folder = nodeFs.mkdtempSync(join(tmpdir(), 'file-streams-'));
  const onDisk = join(folder, 'f.txt');
  beforeAll(() => nodeFs.writeFileSync(onDisk, 'the good text'));
  afterAll(() => nodeFs.rmSync(folder, { recursive: true }));

  const read = async (reader: AsyncIterable<unknown>) => {
    const chunks: Buffer[] = [];
    for await (const chunk of reader) chunks.push(Buffer.from(chunk as Buffer));
    return Buffer.concat(chunks).toString();
  };

  it.each([
    {},
    { start: 4 },
    { end: 0 },
    { end: 5 },
    { start: 2, end: 5 },
    { start: 5, end: 5 },
    { end: 12 },
    { end: 13 },
    { end: 100 },
    { end: Infinity },
    { start: 9, end: 100 },
    { start: 13 },
    { start: 50, end: 100 },
  ])('with %j', async (range) => {
    const expected = await read(nodeFs.createReadStream(onDisk, range));
    expect(await read(fs.createReadStream('/f.txt', range as never))).toBe(expected);
    const file = await fs.promises.open('/f.txt', 'r');
    expect(await read(file.createReadStream(range as never))).toBe(expected);
    await file.close();
  });

  it('up to the end that the file has when the stream begins', async () => {
    const file = await fs.promises.open('/f.txt', 'r');
    await fs.promises.appendFile('/f.txt', ', and more');
    expect(await read(file.createReadStream({ start: 13, end: 100 } as never))).toBe(', and more');
    await file.close();
  });
});

it('leaves a file from `promises.open` open after its stream has ended', async () => {
  const file = await fs.promises.open('/f.txt', 'r+');
  await end(file.createWriteStream(), 'NEW');
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(openFiles()).toBe(1);
  await file.write('!');
  await file.close();
  expect(await text()).toBe('NEW!good text');
});

it('leaves a file from `promises.open` open after its read stream has ended', async () => {
  const file = await fs.promises.open('/f.txt', 'r');
  for await (const chunk of file.createReadStream()) expect(String(chunk)).toBe('the good text');
  expect(openFiles()).toBe(1);
  await file.close();
});

it.each([undefined, { autoDestroy: false }])(
  '`close` on a stream of a file from `promises.open`, with %j, stores the text that waits',
  async (options) => {
    const file = await fs.promises.open('/f.txt', 'w');
    const out = file.createWriteStream(options as never);
    out.write(Buffer.from('N'));
    out.write(Buffer.from('EW'));
    await new Promise((resolve) => out.close(resolve));
    expect(await text()).toBe('NEW');
    await file.close();
    expect(await text()).toBe('NEW');
  },
);

it('`close` on a read stream of a file from `promises.open` closes the stream once, and leaves the file open', async () => {
  const file = await fs.promises.open('/f.txt', 'r');
  const reader = file.createReadStream();
  const onClose = jest.fn();
  reader.on('close', onClose);
  await new Promise((resolve) => reader.close(resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(openFiles()).toBe(1);
  await file.close();
});

it('refuses a read stream of a file that was opened only to write', async () => {
  const file = await fs.promises.open('/f.txt', 'a');
  expect(() => file.createReadStream({ end: 3 } as never)).toThrow(expect.objectContaining({ code: 'EBADF' }));
  await file.close();
});
