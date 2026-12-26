/**
 * IR-317 — an app's write streams, on a mount in memory, because ZenFS's own go wrong on every mount.
 * IR-352 — they close the file that they opened.
 * `hostPort.test.ts` covers the mounts of the host.
 */
import { WritableStream } from 'stream/web';
import { bindContext, configure, InMemory } from '@zenfs/core';

import { withWriteStreams } from './writeStreams';

type Fs = ReturnType<typeof bindContext>['fs'];
let fs: Fs;
/** How many files the app has open. */
let openFiles: () => number;

Object.assign(globalThis, { WritableStream }); // every browser has it, but Jest doesn't pass it on

beforeEach(async () => {
  await configure({ mounts: { '/': InMemory } });
  const context = bindContext({ root: '/', pwd: '/' });
  openFiles = () => context.descriptors.size;
  fs = withWriteStreams(context.fs);
  await fs.promises.writeFile('/f.txt', 'the good text');
});

const end = (out: ReturnType<Fs['createWriteStream']>, text: string) =>
  new Promise<void>((resolve, reject) => {
    out.on('finish', () => resolve()).on('error', reject);
    out.end(Buffer.from(text));
  });
const text = () => fs.promises.readFile('/f.txt', 'utf8');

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
  type Stream = ReturnType<Fs['createWriteStream']>;
  const closed = (out: Stream) => new Promise<void>((resolve) => out.on('close', resolve));
  const NEW = Buffer.from('NEW');

  it.each<[string, object, (out: Stream) => unknown, string]>([
    ['ended', {}, (out) => out.end(NEW), 'NEW'],
    ['ended, and may not destroy itself', { autoDestroy: false }, (out) => out.end(NEW), 'NEW'],
    ['ended without a text', {}, (out) => out.end(), ''],
    ['failed', { flags: 'r' }, (out) => out.end(NEW), 'the good text'],
    ['was destroyed before the file was open', {}, (out) => out.destroy(), 'the good text'],
    ['was destroyed with a text on its way', {}, (out) => (out.write(NEW), out.destroy()), 'the good text'],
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
