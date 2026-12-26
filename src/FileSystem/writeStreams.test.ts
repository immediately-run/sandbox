/**
 * IR-317 — an app's write streams, on a mount in memory, because ZenFS's own go wrong on every mount.
 * `hostPort.test.ts` covers the mounts of the host.
 */
import { WritableStream } from 'stream/web';
import { bindContext, configure, InMemory } from '@zenfs/core';

import { withWriteStreams } from './writeStreams';

type Fs = ReturnType<typeof bindContext>['fs'];
let fs: Fs;

Object.assign(globalThis, { WritableStream }); // every browser has it, but Jest doesn't pass it on

beforeEach(async () => {
  await configure({ mounts: { '/': InMemory } });
  fs = withWriteStreams(bindContext({ root: '/', pwd: '/' }).fs);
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
  ['utf8', 'NEW'],
  [{ flags: 'a' }, 'the good textNEW'],
  // As in Node, a file opened to append is only written at its end.
  [{ flags: 'a', start: 4 }, 'the good textNEW'],
  [{ flags: 'r+' }, 'NEW good text'],
  [{ flags: 'r+', start: 4 }, 'the NEWd text'],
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
