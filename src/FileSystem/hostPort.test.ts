/**
 * @jest-environment jsdom
 *
 * IR-312 — an app's shorter text and its length reach the host in one request.
 *
 * This boots the real frame, mounts both of its filesystems over real ports, and saves through the
 * `fs` that app code gets. ZenFS decides what is sent. Only the bundler is a stand-in.
 */
import { MessageChannel, type MessagePort as NodePort } from 'worker_threads';
import { InMemory, mounts, type FileSystem } from '@zenfs/core';
import { attachFS, Port } from '@zenfs/core/backends/port.js';

const mockBundler = {
  setupModuleMounts: jest.fn(async () => undefined),
  onStatusChange: jest.fn(),
  setSdkIntegrity: jest.fn(),
  setDirtyPaths: jest.fn(),
  setConfigPackageJSON: jest.fn(),
  runPostMount: jest.fn(async () => undefined),
  initPreset: jest.fn(() => new Promise<void>(() => undefined)),
};
jest.mock('../bundler/bundler', () => ({ Bundler: jest.fn(() => mockBundler) }));
jest.mock('../error-listener', () => ({ listenToRuntimeErrors: jest.fn() }));

type Fs = typeof import('@zenfs/core').fs;
const appFs = () => (globalThis as unknown as { __sandpackSharedFs: Fs }).__sandpackSharedFs.promises;

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const fromParent = (data: Record<string, unknown>, port: NodePort) =>
  window.dispatchEvent(
    new MessageEvent('message', { data, ports: [port as unknown as MessagePort], source: window.parent as Window }),
  );

/** The host's end of a mount. It takes a length along with a text, as site-main does. */
function serve() {
  const { port1, port2 } = new MessageChannel();
  const store = InMemory.create({ label: 'host' }) as FileSystem;
  const write = store.write.bind(store);
  const touch = store.touch.bind(store);
  const host = {
    port: port2,
    /** What each `write` asked for: the text, where it goes, and the length if it names one. */
    writes: [] as unknown[][],
    /** Called before each request is carried out. It may refuse it. */
    before: undefined as ((method: 'write' | 'touch') => void | Promise<void>) | undefined,
    text: async (path: string) => {
      const data = new Uint8Array((await store.stat(path)).size);
      await store.read(path, data, 0, data.length);
      return Buffer.from(data).toString();
    },
    append: async (path: string, text: string) => {
      const { size } = await store.stat(path);
      await write(path, Buffer.from(text), size);
      await touch(path, { size: size + text.length });
    },
    close: () => port1.close(),
  };
  Object.assign(store, {
    write: async (path: string, data: Uint8Array, offset: number, ...rest: number[]) => {
      host.writes.push([Buffer.from(data).toString(), offset, ...rest]);
      await host.before?.('write');
      await write(path, data, offset);
      const size = rest[0] ?? Math.max((await store.stat(path)).size, offset + data.length);
      await touch(path, { size });
    },
    touch: async (...args: Parameters<FileSystem['touch']>) => {
      await host.before?.('touch');
      await touch(...args);
    },
  });
  attachFS(port1 as never, store);
  return host;
}

const refusal = () => Object.assign(new Error('refused'), { code: 'EIO' });

const hosts = { '/app': serve(), '/mnt/abc': serve() };

beforeAll(async () => {
  // Jest's `EventTarget` is of another realm, so ZenFS doesn't see that it is a class, and calls it.
  Object.assign(Port.options.port, { type: 'object' });
  await import('../index');
  fromParent({ type: 'register-frame', id: 1, template: 'react', logLevel: 0 }, hosts['/app'].port);
  await settle();
  fromParent({ codesandbox: true, type: 'mount-add', mount: { id: 'm', path: '/mnt/abc' } }, hosts['/mnt/abc'].port);
  await settle();
});
afterAll(() => Object.values(hosts).forEach((host) => host.close()));

describe.each(['/app', '/mnt/abc'] as const)('a save to %s', (at) => {
  const host = hosts[at];
  const path = `${at}/f.txt`;

  beforeEach(async () => {
    host.before = undefined;
    await appFs().writeFile(path, 'the good text');
    host.writes.length = 0;
  });

  it('sends the length of a shorter text along with it', async () => {
    await appFs().writeFile(path, 'NEW');
    expect(host.writes).toEqual([['NEW', 0, 3]]);
    expect(await host.text('/f.txt')).toBe('NEW');
  });

  it('leaves no end of the old text when only the length is refused', async () => {
    host.before = (method) => {
      if (method === 'touch') throw refusal();
    };
    await expect(appFs().writeFile(path, 'NEW')).rejects.toMatchObject({ code: 'EIO' });
    expect(await host.text('/f.txt')).toBe('NEW');
  });

  it('sends no length for a new file, an append, or a write into the middle', async () => {
    await appFs().writeFile(`${at}/new.txt`, 'new');
    await appFs().appendFile(path, '!');
    const file = await appFs().open(path, 'r+');
    await file.write('GOOD', 4);
    await file.close();
    expect(host.writes).toEqual([
      ['new', 0],
      ['!', 13],
      ['GOOD', 4],
    ]);
    expect(await host.text('/f.txt')).toBe('the GOOD text!');
  });

  it('sends the length of a file that grew before it was cut', async () => {
    const file = await appFs().open(path, 'r+');
    await file.write(', and more', 13);
    await file.truncate(13);
    await file.write('THE', 0);
    await file.close();
    expect(host.writes).toEqual([
      [', and more', 13],
      ['THE', 0, 13],
    ]);
    expect(await host.text('/f.txt')).toBe('THE good text');
  });

  it('sends the length of a file that was created and then cut', async () => {
    const file = await appFs().open(`${at}/created.txt`, 'w');
    await file.write('first text', 0);
    await file.truncate(5);
    await file.write('F', 0);
    await file.close();
    expect(host.writes).toEqual([
      ['first text', 0],
      ['F', 0, 5],
    ]);
  });

  it.each(['write', 'touch'])('sends it no more once a %s has stored it', async (method) => {
    const file = await appFs().open(path, 'w');
    if (method === 'write') await file.write('one', 0);
    else await file.sync();
    await host.append('/f.txt', '... and more from elsewhere');
    await file.write('ONE', 0);
    expect(host.writes.at(-1)).toEqual(['ONE', 0]);
    expect(await host.text('/f.txt')).toMatch(/^ONE.* and more from elsewhere$/);
    await file.close();
  });

  it.each(['write', 'touch'])('sends it again after a refused %s', async (method) => {
    const file = await appFs().open(path, 'w');
    host.before = () => {
      throw refusal();
    };
    await expect(method === 'write' ? file.write('NEW', 0) : file.sync()).rejects.toMatchObject({ code: 'EIO' });
    host.before = undefined;
    await file.write('NEW', 0);
    expect(host.writes.at(-1)).toEqual(['NEW', 0, 3]);
    await file.close();
  });

  it.each(['write', 'touch'] as const)('sends it again after a cut while a %s is on its way', async (method) => {
    const file = await appFs().open(path, 'r+');
    await file.truncate(8);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    host.before = (called) => (called === method ? held : undefined);
    const first = method === 'write' ? file.write('THE', 0) : file.sync();
    await file.truncate(2);
    release();
    await first;
    host.before = undefined;
    await file.write('ab', 0);
    expect(host.writes.at(-1)).toEqual(['ab', 0, 2]);
    expect(await host.text('/f.txt')).toBe('ab');
    await file.close();
  });

  it('sends each file its own length when two are saved at the same moment', async () => {
    await appFs().writeFile(`${at}/g.txt`, 'another good text');
    host.writes.length = 0;
    await Promise.all([appFs().writeFile(path, 'NEW'), appFs().writeFile(`${at}/g.txt`, 'NEWER')]);
    expect(host.writes).toEqual([
      ['NEW', 0, 3],
      ['NEWER', 0, 5],
    ]);
  });

  it('sends each open file of one path its own length', async () => {
    const files = await Promise.all([1, 2, 3].map(() => appFs().open(path, 'r+')));
    await files[0].truncate(8);
    await files[1].truncate(4);
    await Promise.all([files[0].write('A', 0), files[1].write('B', 1), files[2].write('C', 2)]);
    expect(host.writes).toEqual([
      ['A', 0, 8],
      ['B', 1, 4],
      ['C', 2],
    ]);
    await Promise.all(files.map((file) => file.close()));
  });

  it('does not take a write that set no date for the file that was cut before', async () => {
    const file = await appFs().open(path, 'r+');
    await file.truncate(3);
    await mounts.get(at)!.write('/f.txt', Buffer.from('!'), 13);
    expect(host.writes).toEqual([['!', 13]]);
    await file.close();
  });
});
