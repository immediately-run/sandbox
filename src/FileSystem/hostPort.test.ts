/**
 * @jest-environment jsdom
 *
 * IR-312 — an app's shorter text and its length reach the host in one request. IR-317 — an app can
 * also write with a stream. IR-352 — the stream closes the file that it opened.
 * IR-365 — it keeps the text that was written before it was destroyed.
 * IR-374 — closing a file keeps the text that others have added since it was opened.
 * IR-396 — also the text that they add while the file is being closed.
 *
 * Also after a refused write (IR-321), which leaves ZenFS with a size that the file never had.
 *
 * This boots the real frame, mounts both of its filesystems over real ports, and saves through the
 * `fs` that app code gets. ZenFS decides what is sent. Only the bundler is a stand-in.
 */
import { WritableStream } from 'stream/web';
import { MessageChannel, type MessagePort as NodePort } from 'worker_threads';
import { InMemory, Inode, mounts, RPC, type FileSystem, type InodeLike } from '@zenfs/core';
import { Port, type PortFS } from '@zenfs/core/backends/port.js';
import { withErrno } from 'kerium';
import { isUnavailableAsset } from '../bundler/transforms/asset/unavailable';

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
const wholeFs = () => (globalThis as unknown as { __sandpackSharedFs: Fs }).__sandpackSharedFs;
const appFs = () => wholeFs().promises;

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
type Handle = Awaited<ReturnType<Fs['promises']['open']>>;
const fromParent = (data: Record<string, unknown>, port: NodePort) =>
  window.dispatchEvent(
    new MessageEvent('message', { data, ports: [port as unknown as MessagePort], source: window.parent as Window }),
  );

/** The host's end of a mount. As in site-main (`serializeCowWrites.ts`), it takes a length along with
 *  a text, and keeps the file's own when a `touch` says so. It also knows a refused save by the size that
 *  closes it, and keeps the file's length. */
function serve() {
  const { port1, port2 } = new MessageChannel();
  const store = InMemory.create({ label: 'host' }) as FileSystem;
  const read = store.read.bind(store);
  const write = store.write.bind(store);
  const touch = store.touch.bind(store);
  const host = {
    port: port2,
    /** What each `write` asked for: the text, where it goes, and the length if it names one. */
    writes: [] as unknown[][],
    /** Whether each `touch` said that the file keeps its length. */
    touches: [] as unknown[],
    /** Whether it is one from before IR-396, which doesn't look at that. */
    isOld: false,
    /** Called before each request is carried out. It may refuse it. */
    before: undefined as ((method: 'write' | 'touch', text?: string) => void | Promise<void>) | undefined,
    /** Called before each read. It may refuse it. */
    beforeRead: undefined as (() => void) | undefined,
    /** Called when it knows how long a file is, and hasn't said so yet. It may refuse it. */
    onStat: undefined as (() => void | Promise<void>) | undefined,
    text: async (path: string) => {
      const data = new Uint8Array((await store.stat(path)).size);
      await read(path, data, 0, data.length);
      return Buffer.from(data).toString();
    },
    append: async (path: string, text: string) => {
      const { size } = await store.stat(path);
      await write(path, Buffer.from(text), size);
      await touch(path, { size: size + text.length });
    },
    close: () => port1.close(),
  };
  /** Path → the writes that no `touch` has followed yet. */
  const answered = new Map<string, { end: number; ok: boolean }[]>();
  Object.assign(store, {
    read: async (...args: Parameters<FileSystem['read']>) => {
      host.beforeRead?.();
      await read(...args);
    },
    write: async (path: string, data: Uint8Array, offset: number, ...rest: number[]) => {
      host.writes.push([Buffer.from(data).toString(), offset, ...rest]);
      const end = offset + data.length;
      const answer = (ok: boolean) => answered.set(path, [...(answered.get(path) ?? []), { end, ok }]);
      try {
        await host.before?.('write', Buffer.from(data).toString());
      } catch (e) {
        answer(false);
        throw e;
      }
      await write(path, data, offset);
      const size = Math.max((await store.stat(path)).size, end);
      await touch(path, { size: Math.min(rest[0] ?? size, size) });
      answer(true);
    },
    touch: async (path: string, metadata: Partial<InodeLike>, keepsLength?: boolean) => {
      await host.before?.('touch');
      const writes = answered.get(path)?.filter(({ end }) => end === metadata.size) ?? [];
      answered.delete(path);
      const isRefusedSave = writes.length > 0 && !writes.some(({ ok }) => ok);
      if (!isRefusedSave) await touch(path, keepsLength ? { ...metadata, size: undefined } : metadata);
    },
  });
  const port = RPC.from(port1 as never);
  RPC.attach(port, (request) => {
    const { method, args } = request as unknown as { method: string; args: unknown[] };
    const stat = async (path: string) => {
      const inode = await store.stat(path);
      await host.onStat?.();
      return inode;
    };
    if (method === 'stat') return RPC.handleRequest(port, { stat } as never, request as never);
    if (method === 'touch') host.touches.push(args[2]);
    const keepsLength = method === 'touch' && !host.isOld && args[2] === true;
    // ZenFS passes two arguments of a `touch` on.
    const touch = store.touch as (...sent: unknown[]) => Promise<void>;
    const keeping = { touch: (path: string, metadata: InodeLike) => touch(path, metadata, true) };
    return RPC.handleRequest(port, keepsLength ? (keeping as never) : store, request as never);
  });
  return host;
}

const refusal = () => Object.assign(new Error('refused'), { code: 'EIO' });

const refuseWrites = (method: 'write' | 'touch') => {
  if (method === 'write') throw refusal();
};

const hosts = { '/app': serve(), '/mnt/abc': serve() };

beforeAll(async () => {
  // Jest's `EventTarget` is of another realm, so ZenFS doesn't see that it is a class, and calls it.
  Object.assign(Port.options.port, { type: 'object' });
  Object.assign(globalThis, { WritableStream }); // every browser has it, but jsdom doesn't
  await import('../index');
  fromParent({ type: 'register-frame', id: 1, template: 'react', logLevel: 0 }, hosts['/app'].port);
  await settle();
  fromParent({ codesandbox: true, type: 'mount-add', mount: { id: 'm', path: '/mnt/abc' } }, hosts['/mnt/abc'].port);
  await settle();
});
afterAll(() => Object.values(hosts).forEach((host) => host.close()));

it('an unavailable asset is still told from other failed reads after the way from the host', async () => {
  const host = hosts['/app'];
  await appFs().writeFile('/app/logo.png', 'png-bytes');
  const failure = (code: 'ENOMEDIUM' | 'EIO') => {
    host.beforeRead = () => {
      throw withErrno(code, 'signed-out reader');
    };
    return appFs()
      .readFile('/app/logo.png')
      .catch((error: unknown) => error);
  };
  const unavailable = await failure('ENOMEDIUM');
  expect(isUnavailableAsset('/app/logo.png', unavailable)).toBe(true);
  expect(String(unavailable)).toContain('signed-out reader');
  expect(isUnavailableAsset('/app/logo.png', await failure('EIO'))).toBe(false);
  host.beforeRead = undefined;
});

describe.each(['/app', '/mnt/abc'] as const)('a save to %s', (at) => {
  const host = hosts[at];
  const path = `${at}/f.txt`;

  beforeEach(async () => {
    host.before = host.onStat = undefined;
    host.isOld = false;
    await appFs().writeFile(path, 'the good text');
    host.writes.length = host.touches.length = 0;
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

  it.each([
    ['at once', async () => undefined],
    ['after a `sync`', (file: Handle) => file.sync()],
  ])('sends the length of what it writes %s after a refused longer text', async (_, meanwhile) => {
    const file = await appFs().open(path, 'w');
    host.before = () => {
      throw refusal();
    };
    await expect(file.write('a longer text that is refused', 0)).rejects.toMatchObject({ code: 'EIO' });
    host.before = undefined;
    await meanwhile(file);
    await file.write('NEW', 0);
    expect(host.writes.at(-1)).toEqual(['NEW', 0, 3]);
    expect(await host.text('/f.txt')).toBe('NEW');
    await file.write('!', 3);
    await file.close();
    expect(host.writes.at(-1)).toEqual(['!', 3]);
    expect(await host.text('/f.txt')).toBe('NEW!');
  });

  it.each(['sync', 'write'] as const)(
    'closes a file at its own length after a refused write and a %s',
    async (then) => {
      const file = await appFs().open(path, 'r+');
      host.before = () => {
        throw refusal();
      };
      await expect(file.write(', and more', 13)).rejects.toMatchObject({ code: 'EIO' });
      host.before = undefined;
      if (then === 'sync') await file.sync();
      else await file.write('THE', 0);
      await file.chmod(0o600);
      await file.close();
      expect(await host.text('/f.txt')).toBe(then === 'sync' ? 'the good text' : 'THE good text');
    },
  );

  describe('keeps the old text whole when every write after a cut is refused', () => {
    const refuse = async (file: Handle, text: string) => {
      host.before = refuseWrites;
      await expect(file.write(text, 0)).rejects.toMatchObject({ code: 'EIO' });
      host.before = undefined;
    };

    it.each<[string, (file: Handle) => Promise<unknown>]>([
      ['the file is closed', async () => undefined],
      ['a `sync`', (file) => file.sync()],
      [
        'a `sync` and a `chmod`',
        async (file) => {
          await file.sync();
          await file.chmod(0o600);
        },
      ],
      [
        'a `sync` and one more refused write',
        async (file) => {
          await file.sync();
          await refuse(file, 'NEW');
        },
      ],
    ])('and then %s', async (_, then) => {
      for (const text of ['NEW', 'a longer text that is refused']) {
        const file = await appFs().open(path, 'w');
        await refuse(file, text);
        await then(file);
        await file.close();
        expect(await host.text('/f.txt')).toBe('the good text');
      }
    });
  });

  it('keeps what an earlier write to the same open file has left, too', async () => {
    const file = await appFs().open(path, 'r+');
    await file.write('THE', 0);
    await file.truncate(0);
    host.before = refuseWrites;
    await expect(file.write('A NEW', 0)).rejects.toMatchObject({ code: 'EIO' });
    host.before = undefined;
    await file.sync();
    await file.chmod(0o600);
    await file.close();
    expect(await host.text('/f.txt')).toBe('THE good text');
  });

  it('cuts a file whose write from before the cut is refused', async () => {
    const file = await appFs().open(path, 'r+');
    host.before = refuseWrites;
    const refused = expect(file.write(', and more', 13)).rejects.toMatchObject({ code: 'EIO' });
    await file.truncate(3);
    await refused;
    host.before = undefined;
    await file.sync();
    await file.chmod(0o600);
    await file.close();
    expect(await host.text('/f.txt')).toBe('the');
  });

  it.each([
    ['ends where the cut was', ['NEW TEXT']],
    ['ends later, and one that ends before the cut', ['A NEW TEXT', 'ab']],
  ])('keeps the old text whole after a refused write that %s', async (_, texts) => {
    const file = await appFs().open(path, 'r+');
    await file.truncate(8);
    host.before = refuseWrites;
    for (const text of texts) await expect(file.write(text, 0)).rejects.toMatchObject({ code: 'EIO' });
    host.before = undefined;
    await file.sync();
    await file.chmod(0o600);
    await file.close();
    expect(await host.text('/f.txt')).toBe('the good text');
  });

  it.each<[string, (file: Handle) => Promise<unknown>]>([
    ['a `chmod`', (file) => file.chmod(0o600)],
    [
      'one more refused write',
      async (file) => {
        host.before = refuseWrites;
        await expect(file.write('ab', 0)).rejects.toMatchObject({ code: 'EIO' });
        host.before = undefined;
      },
    ],
  ])('leaves a file cut after a refused write that ends before the cut, a `sync` and %s', async (_, then) => {
    const file = await appFs().open(path, 'r+');
    await file.truncate(8);
    host.before = refuseWrites;
    await expect(file.write('ab', 0)).rejects.toMatchObject({ code: 'EIO' });
    host.before = undefined;
    await file.sync();
    expect(await host.text('/f.txt')).toBe('the good');
    await then(file);
    await file.close();
    expect(await host.text('/f.txt')).toBe('the good');
  });

  it('cuts a file again after a refused write', async () => {
    const file = await appFs().open(path, 'w');
    host.before = refuseWrites;
    await expect(file.write('NEW', 0)).rejects.toMatchObject({ code: 'EIO' });
    host.before = undefined;
    await file.truncate(0);
    await file.sync();
    await file.chmod(0o600);
    await file.close();
    expect(await host.text('/f.txt')).toBe('');
  });

  it('keeps the text whole when a cut was made during a `sync`, and the write after it is refused', async () => {
    const file = await appFs().open(path, 'r+');
    await file.truncate(8);
    const synced = file.sync();
    await file.truncate(0);
    await synced;
    host.before = refuseWrites;
    await expect(file.write('NEW', 0)).rejects.toMatchObject({ code: 'EIO' });
    host.before = undefined;
    await file.close();
    expect(await host.text('/f.txt')).toBe('the good');
  });

  it('appends right behind the text after a refused append', async () => {
    const file = await appFs().open(path, 'a');
    host.before = () => {
      throw refusal();
    };
    await expect(file.write(', and more')).rejects.toMatchObject({ code: 'EIO' });
    host.before = undefined;
    await file.write('!');
    await file.close();
    expect(await host.text('/f.txt')).toBe('the good text!');
  });

  it.each([
    ['first', ['a longer text', 'NEW']],
    ['last', ['NEW', 'a longer text']],
  ])('leaves no end of the old text when the longer of two writes is refused, sent %s', async (_, texts) => {
    for (const next of [undefined, 'YES']) {
      await appFs().writeFile(path, 'the good text');
      const file = await appFs().open(path, 'w');
      host.before = (_method, text) => {
        if (text === 'a longer text') throw refusal();
      };
      await Promise.allSettled(texts.map((text) => file.write(text, 0)));
      host.before = undefined;
      if (next) await file.write(next, 0);
      if (next) expect(await host.text('/f.txt')).toBe(next);
      await file.close();
      expect(await host.text('/f.txt')).toBe(next ?? 'NEW');
    }
  });

  it('keeps the whole of a long text when a short one is written at the same moment', async () => {
    const file = await appFs().open(path, 'w');
    await Promise.all([file.write('abcdef', 0), file.write('X', 0)]);
    expect(host.writes).toEqual([
      ['abcdef', 0, 6],
      ['X', 0, 6],
    ]);
    await file.close();
    expect(await host.text('/f.txt')).toBe('Xbcdef');
  });

  it('sends the length of a file that was cut and then made longer', async () => {
    const file = await appFs().open(path, 'r+');
    await file.truncate(3);
    await file.truncate(6);
    await file.write('T', 0);
    expect(host.writes).toEqual([['T', 0, 6]]);
    await file.close();
  });

  it('waits 30 seconds for an answer, and keeps no copy and no date of the last read', () => {
    const mounted = mounts.get(at)! as PortFS;
    expect(mounted.timeout).toBe(30000);
    expect([...mounted.attributes.keys()]).toEqual(expect.arrayContaining(['no_async_preload', 'no_atime']));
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

  describe('keeps the text that somebody else added', () => {
    const cutAndSynced = async (file: Handle) => {
      await file.truncate(8);
      await file.sync();
      await file.chmod(0o600);
    };
    const wroteAndCut = (file: Handle) => file.write('NEW', 10).then(() => cutAndSynced(file));

    it.each<[string, string, (file: Handle) => Promise<unknown>, string]>([
      ['adding to its end', 'a', (file) => file.write('NEW'), 'the good textNEW+OTHER'],
      ['emptying it', 'w', (file) => file.write('NEW'), 'NEW+OTHER'],
      ['cutting it', 'r+', (file) => file.truncate(8).then(() => file.sync()), 'the good+OTHER'],
    ])('after %s', async (_, flags, change, expected) => {
      const file = await appFs().open(path, flags);
      await change(file);
      await host.append('/f.txt', '+OTHER');
      await file.close();
      expect(await host.text('/f.txt')).toBe(expected);
    });

    it.each<[string, (file: Handle) => Promise<unknown>, string]>([
      ['a write into the middle', (file) => file.write('GOOD', 4), 'the GOOD text+OTHER'],
      ['a new mode', (file) => file.chmod(0o600), 'the good text+OTHER'],
    ])('before %s', async (_, change, expected) => {
      const file = await appFs().open(path, 'r+');
      await host.append('/f.txt', '+OTHER');
      await change(file);
      await file.close();
      expect(await host.text('/f.txt')).toBe(expected);
    });

    // The text arrives when the frame has the length already, and the host not yet the `touch`.
    it.each<[string, string, (file: Handle) => Promise<unknown>, string]>([
      ['closes', 'a', (file) => file.write('NEW'), 'the good textNEW+OTHER'],
      ['closes, after it emptied and wrote,', 'w', (file) => file.write('NEW'), 'NEW+OTHER'],
      ['closes, some time after it cut,', 'r+', cutAndSynced, 'the good+OTHER'],
      ['closes, some time after it wrote and cut,', 'r+', wroteAndCut, 'the good+OTHER'],
      ['syncs', 'r+', (file) => file.write('GOOD', 4).then(() => file.sync()), 'the GOOD text+OTHER'],
      ['closes after a new mode of', 'r+', (file) => file.chmod(0o600), 'the good text+OTHER'],
      ['closes after new dates of', 'r+', (file) => file.utimes(1, 2), 'the good text+OTHER'],
    ])('while the app %s the file', async (_, flags, change, expected) => {
      const file = await appFs().open(path, flags);
      let added = 0;
      host.before = async (method) => {
        if (method !== 'touch' || host.touches.at(-1) !== true || added++) return;
        await host.append('/f.txt', '+OTHER');
      };
      await change(file);
      await file.close();
      expect(added).toBeGreaterThan(0);
      expect(await host.text('/f.txt')).toBe(expected);
    });

    it('while the app changes the mode by its path', async () => {
      host.before = async (method) => {
        host.before = undefined;
        if (method === 'touch') await host.append('/f.txt', '+OTHER');
      };
      await appFs().chmod(path, 0o600);
      expect(await host.text('/f.txt')).toBe('the good text+OTHER');
      expect((await appFs().stat(path)).mode & 0o777).toBe(0o600);
    });

    it('from a host of before IR-396 too, if it is there when the app closes the file', async () => {
      host.isOld = true;
      const file = await appFs().open(path, 'a');
      await file.write('NEW');
      await host.append('/f.txt', '+OTHER');
      await file.chmod(0o600);
      await file.close();
      expect(host.touches).toContain(true);
      expect(await host.text('/f.txt')).toBe('the good textNEW+OTHER');
      expect((await appFs().stat(path)).mode & 0o777).toBe(0o600);
    });

    it('and stores the new mode', async () => {
      await appFs().chmod(path, 0o644);
      const file = await appFs().open(path, 'r+');
      await host.append('/f.txt', '+OTHER');
      await file.chmod(0o600);
      await file.close();
      expect((await appFs().stat(path)).mode & 0o777).toBe(0o600);
    });

    it('and adds the next text behind it, once the file was synced', async () => {
      const file = await appFs().open(path, 'a');
      await file.write('NEW');
      await host.append('/f.txt', '+OTHER');
      await file.sync();
      await file.write('!');
      await file.close();
      expect(await host.text('/f.txt')).toBe('the good textNEW+OTHER!');
    });

    it('and sends no length with a later write into the middle, once the file was synced', async () => {
      const file = await appFs().open(path, 'r+');
      await host.append('/f.txt', '+OTHER');
      await file.chmod(0o600);
      await file.sync();
      await file.write('GOOD', 4);
      expect(host.writes).toEqual([['GOOD', 4]]);
      await file.close();
      expect(await host.text('/f.txt')).toBe('the GOOD text+OTHER');
    });
  });

  it.each([13, 15])(
    'cuts a file to the %i bytes that the app asked for, also if it knew of no more',
    async (length) => {
      const file = await appFs().open(path, 'r+');
      await host.append('/f.txt', '+OTHER');
      await file.truncate(length);
      await file.close();
      expect(await host.text('/f.txt')).toBe('the good text+OTHER'.slice(0, length));
    },
  );

  it.each([new Inode({ size: 3 }), { size: 3 }])(
    'cuts a file by metadata that belongs to no open file',
    async (file) => {
      await mounts.get(at)!.touch('/f.txt', file);
      expect(host.touches).toEqual([undefined]);
      expect(await host.text('/f.txt')).toBe('the');
    },
  );

  it('makes a file longer that the app made longer', async () => {
    const file = await appFs().open(path, 'r+');
    await file.truncate(15);
    await file.close();
    expect(host.touches).toEqual([undefined]);
    expect(await host.text('/f.txt')).toHaveLength(15);
  });

  // A length that comes with a write can only cut, so the `touch` still has to make the file longer.
  // (This store may show text there that was cut before.)
  describe('makes a file as long as the app made it before a write', () => {
    const longer = async () => {
      const file = await appFs().open(path, 'r+');
      await file.truncate(20);
      await file.write('NEW', 0);
      return file;
    };

    it('when it is closed, and only once', async () => {
      const file = await longer();
      await file.sync();
      await host.append('/f.txt', '+OTHER');
      await file.chmod(0o600);
      await file.close();
      expect(host.touches).toEqual([undefined, true]);
      expect(await host.text('/f.txt')).toMatch(/^NEW good text[^]{7}\+OTHER$/);
    });

    it('also after a refused write', async () => {
      const file = await longer();
      host.before = (method) => {
        if (method === 'write') throw withErrno('EIO');
      };
      await expect(file.write('MORE', 20)).rejects.toThrow();
      await file.close();
      expect(await host.text('/f.txt')).toMatch(/^NEW good text[^]{7}$/);
    });

    it('also after a second write', async () => {
      const file = await longer();
      await file.write('MORE', 1);
      await file.close();
      expect(await host.text('/f.txt')).toMatch(/^NMOREood text[^]{7}$/);
    });

    it.each<[string, (file: Handle) => Promise<unknown>]>([
      ['it was synced', (file) => file.sync()],
      ['the app cut it again', (file) => file.truncate(5).then(() => file.write('NEW', 0))],
    ])('but not once more after %s', async (_, change) => {
      const file = await longer();
      await change(file);
      await appFs().truncate(path, 3);
      await file.chmod(0o600);
      await file.close();
      expect(await host.text('/f.txt')).toBe('NEW');
    });

    it('unless it is that long by now', async () => {
      const file = await longer();
      await host.append('/f.txt', '+MUCH+LONGER');
      await file.close();
      expect(host.touches).toEqual([true]);
      expect(await host.text('/f.txt')).toBe('NEW good text+MUCH+LONGER');
    });
  });

  // The host hears of a cut only when the file is written or closed. By then it may cut the text that
  // the app has stored through another open file. (This store shows the text again that was cut.)
  describe('has the file open twice', () => {
    const emptied = () => appFs().open(path, 'w');
    const cut = async () => {
      const file = await appFs().open(path, 'r+');
      await file.truncate(3);
      return file;
    };
    const wrote = async () => {
      const file = await appFs().open(path, 'r+');
      await file.write('NEW', 5);
      await file.write('THE', 0);
      return file;
    };

    it.each([
      ['emptied', emptied],
      ['cut', cut],
    ])('and keeps what one wrote if the other one %s it and is closed first', async (_, openShorter) => {
      const shorter = await openShorter();
      const file = await wrote();
      await shorter.close();
      await file.close();
      expect(await host.text('/f.txt')).toBe('THE gNEW text');
    });

    // The host has the cut, but hasn't made it yet when it is asked for the length.
    it.each<[string, (file: Handle) => Promise<unknown>]>([
      ['is synced', (file) => file.sync()],
      ['writes', (file) => file.write('A', 0)],
    ])(
      'and keeps what one wrote while the host still carries out the cut of the other one, which %s',
      async (_, send) => {
        const shorter = await cut();
        const file = await wrote();
        host.before = () => {
          host.before = undefined;
          return settle();
        };
        await Promise.all([send(shorter), file.close()]);
        await shorter.close();
        expect(await host.text('/f.txt')).toMatch(/^.HE gNEW text$/);
      },
    );

    it('and keeps what one wrote if the other one cuts it before the answer about the length', async () => {
      const shorter = await cut();
      const file = await wrote();
      let closed: Promise<void> | undefined;
      host.onStat = () => {
        closed ??= shorter.close();
        return settle();
      };
      await file.close();
      await closed;
      host.onStat = undefined;
      expect(closed).toBeDefined();
      expect(await host.text('/f.txt')).toBe('THE gNEW text');
    });

    it('and keeps what one wrote and synced before the other one cut it', async () => {
      const shorter = await cut();
      const file = await appFs().open(path, 'r+');
      await file.write('NEW', 5);
      await file.sync();
      await shorter.close();
      await file.chmod(0o600);
      await file.close();
      expect(await host.text('/f.txt')).toBe('the gNEW text');
    });

    it('and gets the length that one set, if the other one had cut it shorter', async () => {
      const file = await appFs().open(path, 'r+');
      await (await cut()).close();
      await file.truncate(10);
      await file.write('N', 0);
      await file.close();
      expect(await host.text('/f.txt')).toMatch(/^Nhe[^]{7}$/);
    });

    it('and a write that is stored succeeds, even if the host then fails to say how long the file is', async () => {
      const file = await appFs().open(path, 'r+');
      await file.truncate(10);
      host.onStat = () => {
        throw refusal();
      };
      await file.write('NEW', 0);
      host.onStat = undefined;
      await file.close();
      expect(await host.text('/f.txt')).toBe('NEW good t');
    });
  });

  // Each cut may make the answer about the length an old one, so the frame asks again.
  it.each<[string, (file: Handle) => Promise<unknown>]>([
    ['closed', (file) => file.write('A', 0).then(() => file.close())],
    ['synced', (file) => file.write('A', 0).then(() => file.sync())],
    ['cut and written', (file) => file.truncate(10).then(() => file.write('A', 0))],
  ])('ends when the file is %s while the app cuts it again and again through another open file', async (_, save) => {
    const file = await appFs().open(path, 'r+');
    const other = await appFs().open(path, 'r+');
    let isBusy = true;
    const cutting = (async () => {
      while (isBusy) {
        await other.truncate(3);
        await other.write('xyz', 0);
      }
    })();
    const saved = save(file).then(() => 'saved');
    const first = await Promise.race([saved, new Promise((resolve) => setTimeout(resolve, 2000, 'still waiting'))]);
    isBusy = false;
    await Promise.all([cutting, saved]);
    await Promise.all([file.close(), other.close()].map((closed) => closed.catch(() => undefined)));
    expect(first).toBe('saved');
  });

  it('asks for the length only when it closes the file, if the text ends there', async () => {
    const file = await appFs().open(path, 'w');
    host.onStat = jest.fn();
    await file.write('NEW');
    expect(host.onStat).not.toHaveBeenCalled();
    host.onStat = undefined;
    await file.close();
  });

  it('keeps a text that is on its way while the file is synced', async () => {
    const file = await appFs().open(path, 'a');
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // The host stores the text after it has told its length, and before it takes one.
    host.before = async (method) => {
      if (method === 'write') return held;
      release();
      await settle();
    };
    const written = file.write('NEW');
    await file.sync();
    await written;
    await file.close();
    expect(await host.text('/f.txt')).toBe('the good textNEW');
  });

  it('cuts a file that the app cut while it was being synced', async () => {
    const file = await appFs().open(path, 'r+');
    await file.chmod(0o600);
    const synced = file.sync();
    await file.truncate(3);
    await synced;
    await file.close();
    expect(await host.text('/f.txt')).toBe('the');
  });

  describe('after a refused write, closing the file', () => {
    const refusedWrite = async (file: Handle, meanwhile?: () => Promise<unknown>) => {
      host.before = (method) => {
        if (method === 'write') throw refusal();
      };
      const written = expect(file.write('NEW')).rejects.toMatchObject({ code: 'EIO' });
      await meanwhile?.();
      await written;
      host.before = undefined;
    };

    it.each(['w', 'a', 'r+'])('leaves the old text of one opened with `%s`', async (flags) => {
      const file = await appFs().open(path, flags);
      await refusedWrite(file);
      await file.close();
      expect(await host.text('/f.txt')).toBe('the good text');
    });

    it('cuts one that the app cut since', async () => {
      const file = await appFs().open(path, 'r+');
      await refusedWrite(file);
      await file.truncate(8);
      await file.close();
      expect(await host.text('/f.txt')).toBe('the good');
      const other = await appFs().open(path, 'r+');
      await refusedWrite(other, () => other.truncate(5));
      await other.close();
      expect(await host.text('/f.txt')).toBe('the g');
    });

    it.each<[string, (file: Handle) => Promise<unknown>, object]>([
      ['mode', (file) => file.chmod(0o606), { mode: 0o100606 }],
      ['owner', (file) => file.chown(5, 6), { uid: 5, gid: 6 }],
      ['date', (file) => file.utimes(1, 2000), { mtimeMs: 2000 }],
    ])('stores a %s that was set since', async (_, change, expected) => {
      const file = await appFs().open(`${at}/changed.txt`, 'w');
      await refusedWrite(file);
      await change(file);
      await file.close();
      expect(await appFs().stat(`${at}/changed.txt`)).toMatchObject(expected);
      await appFs().unlink(`${at}/changed.txt`);
    });

    it('stores a mode that was set before', async () => {
      const file = await appFs().open(`${at}/changed.txt`, 'w');
      await file.chmod(0o606);
      await refusedWrite(file);
      await file.close();
      expect((await appFs().stat(`${at}/changed.txt`)).mode & 0o777).toBe(0o606);
      await appFs().unlink(`${at}/changed.txt`);
    });

    it('cuts one whose last change was a `truncate` that was refused', async () => {
      const file = await appFs().open(path, 'r+');
      await file.truncate(8);
      await expect(file.truncate(-1)).rejects.toMatchObject({ code: 'EINVAL' });
      await file.close();
      expect(await host.text('/f.txt')).toBe('the good');
    });

    it('cuts one that was written again', async () => {
      const file = await appFs().open(path, 'w');
      await refusedWrite(file);
      await file.write('ABC', 0);
      await file.close();
      expect(await host.text('/f.txt')).toBe('ABC');
    });
  });

  it('does not take a write that set no date for the file that was cut before', async () => {
    const file = await appFs().open(path, 'r+');
    await file.truncate(3);
    await mounts.get(at)!.write('/f.txt', Buffer.from('!'), 13);
    await file.write('T', 0);
    expect(host.writes).toEqual([
      ['!', 13],
      ['T', 0, 3],
    ]);
    await file.close();
  });
});

/** Write the chunks one after another, and wait for the end. */
const stream = (out: NodeJS.WritableStream, ...chunks: string[]) =>
  new Promise<void>((resolve, reject) => {
    out.on('finish', () => resolve()).on('error', reject);
    chunks.forEach((chunk) => out.write(Buffer.from(chunk)));
    out.end();
  });

describe.each(['/app', '/mnt/abc'] as const)('a stream to %s', (at) => {
  const host = hosts[at];
  const path = `${at}/s.txt`;
  const text = () => host.text('/s.txt');
  const toPath = (options?: object) => wholeFs().createWriteStream(path, options as never) as never;
  const toFile = (file: Awaited<ReturnType<ReturnType<typeof appFs>['open']>>, options?: object) =>
    file.createWriteStream(options as never) as never;

  beforeEach(async () => {
    host.before = undefined;
    await appFs().writeFile(path, 'the good text');
    host.writes.length = 0;
  });

  it('leaves exactly the new text of a shorter one', async () => {
    await stream(toPath(), 'NE', 'W');
    expect(host.writes).toEqual([
      ['NE', 0, 2],
      ['W', 2],
    ]);
    expect(await text()).toBe('NEW');
  });

  it('leaves exactly the new text of a longer one', async () => {
    await stream(toPath(), 'the better text', ', and more');
    expect(await text()).toBe('the better text, and more');
  });

  it('makes a new file, and empties one when nothing is written', async () => {
    await stream(wholeFs().createWriteStream(`${at}/new-s.txt`) as never, 'new');
    expect(await host.text('/new-s.txt')).toBe('new');
    await stream(toPath());
    expect(await text()).toBe('');
  });

  it('leaves exactly the new text after `open` with `w` and a close', async () => {
    const file = await appFs().open(path, 'w');
    await stream(toFile(file), 'NE', 'W');
    expect(await text()).toBe('NEW');
    await file.close();
    expect(await text()).toBe('NEW');
  });

  it('changes only its part of the file from a `start`', async () => {
    const file = await appFs().open(path, 'r+');
    await stream(toFile(file, { start: 4 }), 'GO', 'OD');
    await file.close();
    expect(await text()).toBe('the GOOD text');
    await stream(toPath({ flags: 'r+', start: 0 }), 'THE');
    expect(await text()).toBe('THE GOOD text');
  });

  it('adds to the file with the flag `a`', async () => {
    await stream(toPath({ flags: 'a' }), ', and', ' more');
    expect(await text()).toBe('the good text, and more');
    const file = await appFs().open(path, 'a');
    await stream(toFile(file), '!');
    await file.close();
    expect(await text()).toBe('the good text, and more!');
  });

  it('keeps the mode of the file', async () => {
    await appFs().chmod(path, 0o600);
    const { mode } = await appFs().stat(path);
    await stream(toPath(), 'NEW');
    expect((await appFs().stat(path)).mode).toBe(mode);
    expect(mode & 0o777).toBe(0o600);
  });

  it.each([1, 2])('reports a refused chunk %i, and closing then sends no length of 0', async (refused) => {
    const file = await appFs().open(path, 'w');
    let calls = 0;
    host.before = (method) => {
      if (method === 'write' && ++calls === refused) throw refusal();
    };
    await expect(stream(toFile(file), 'NE', 'W')).rejects.toThrow('refused');
    await file.close();
    expect(await text()).not.toBe('');
  });

  it('leaves the old text when the first chunk is refused', async () => {
    host.before = () => {
      throw refusal();
    };
    await expect(stream(toPath(), 'NE', 'W')).rejects.toThrow('refused');
    expect(await text()).toBe('the good text');
  });

  it.each([
    ['ends', 'w', 'NEW'],
    ['is refused', 'w', 'the good text'],
    ['is refused', 'a', 'the good text'],
  ])('closes its file when it %s, opened with `%s`', async (how, flags, expected) => {
    // ZenFS numbers a file one higher than the highest that is open.
    const nextNumber = async () => {
      const file = await appFs().open(path);
      await file.close();
      return file.fd;
    };
    const before = await nextNumber();
    if (how === 'is refused') {
      host.before = (method) => {
        if (method === 'write') throw refusal();
      };
    }
    const out = toPath({ flags }) as NodeJS.WritableStream;
    const closed = new Promise((resolve) => out.on('close', resolve));
    await stream(out, 'NEW').catch(() => undefined);
    await closed;
    expect(await nextNumber()).toBe(before);
    expect(await text()).toBe(expected);
  });

  it.each([
    ['a', false, 'the good textNEW'],
    ['as', false, 'the good textNEW'],
    ['w', false, 'NEW'],
    ['a', true, 'the good text'],
    ['w', true, 'the good text'],
  ])('destroyed during a write, opened with `%s` and refused: %j, leaves "%s"', async (flags, isRefused, expected) => {
    host.before = (method) => {
      if (isRefused && method === 'write') throw refusal();
    };
    const out = wholeFs().createWriteStream(path, { flags } as never);
    out.on('error', () => undefined);
    const written = new Promise((resolve) => out.write(Buffer.from('NEW'), resolve));
    const closed = new Promise((resolve) => out.on('close', resolve));
    out.destroy();
    expect(Boolean(await written)).toBe(isRefused);
    await closed;
    expect(await text()).toBe(expected);
  });

  it.each<[string, (out: ReturnType<Fs['createWriteStream']>) => unknown]>([
    ['end', (out) => out.end()],
    ['destroy', (out) => out.destroy()],
  ])('keeps the text that somebody else added before `%s`', async (_, stop) => {
    const out = wholeFs().createWriteStream(path, { flags: 'a' } as never);
    const closed = new Promise((resolve) => out.on('close', resolve));
    await new Promise((resolve) => out.write(Buffer.from('NEW'), resolve));
    await host.append('/s.txt', '+OTHER');
    stop(out);
    await closed;
    expect(await text()).toBe('the good textNEW+OTHER');
  });

  it('writes to the open file that it was made for, when two of one path are open', async () => {
    const [cut, other] = [await appFs().open(path, 'r+'), await appFs().open(path, 'r+')];
    await cut.truncate(8);
    await Promise.all([stream(toFile(other, { start: 4 }), 'GOOD'), stream(toFile(cut), 'THE')]);
    expect(host.writes).toContainEqual(['GOOD', 4]);
    expect(host.writes).toContainEqual(['THE', 0, 8]);
    await Promise.all([cut.close(), other.close()]);
  });
});
