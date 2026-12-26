/**
 * The bundler's folders, as an app sees them (IR-353). It runs on real ZenFS mounts: a copy-on-write
 * filesystem as at `/node_modules`, and one in memory as at `/transpiled`.
 */
import { ReadableStream, WritableStream } from 'stream/web';
import { pathToFileURL } from 'url';
import {
  bindContext,
  configure,
  CopyOnWrite,
  type FileSystem,
  fs as zenFs,
  InMemory,
  resolveMountConfig,
  umount,
} from '@zenfs/core';

import { withRaceTolerance } from './raceTolerance';
import { ReadOnlyMounts } from './readOnlyMounts';
import { withWriteStreams } from './writeStreams';

Object.assign(globalThis, { ReadableStream, WritableStream }); // every browser has them, but Jest doesn't pass them on

type Fs = ReturnType<typeof bindContext>['fs'];
type Call = (...args: unknown[]) => unknown;

const FILE = '/node_modules/x.js';
const TEXT = 'the text of the bundler';
let app: Fs;
let mounts: ReadOnlyMounts;
let packages: FileSystem;

beforeEach(async () => {
  await configure({ mounts: { '/': InMemory, '/app': InMemory } });
  await zenFs.promises.writeFile('/s.txt', 'the text of the app');

  mounts = new ReadOnlyMounts();
  packages = await resolveMountConfig({ backend: InMemory });
  mounts.mount(
    '/node_modules',
    await resolveMountConfig({ backend: CopyOnWrite, readable: packages, writable: InMemory }),
  );
  mounts.mount('/transpiled', await resolveMountConfig({ backend: InMemory }));
  // One file that is only in the readable half, and one that the bundler wrote.
  await packages.createFile('/package.js', { mode: 0o644, uid: 0, gid: 0 });
  for (const folder of ['/lib', '/lib/deep']) await packages.mkdir(folder, { mode: 0o755, uid: 0, gid: 0 });
  await mounts.behind(FILE)!.writeFile(TEXT);
  await mounts.behind('/node_modules/folder')!.mkdir();
  await mounts.behind('/transpiled/y.js')!.writeFile(TEXT);

  // The same layers as in `src/index.ts`.
  app = withWriteStreams(withRaceTolerance(bindContext({ root: '/', pwd: '/app' }).fs));
});

afterEach(() => {
  mounts.umount('/node_modules');
  mounts.umount('/transpiled');
  umount('/app');
});

/** Everything in the two folders: names, texts, and what `stat` says. */
const contents = () =>
  ['/node_modules', '/transpiled'].flatMap((folder) =>
    [folder, ...zenFs.readdirSync(folder).map((name) => `${folder}/${name}`)].sort().map((path) => {
      const { mode, uid, gid, size, nlink, atimeMs, mtimeMs, ctimeMs } = zenFs.statSync(path);
      const text = zenFs.statSync(path).isFile() ? zenFs.readFileSync(path, 'utf8') : undefined;
      const attributes = zenFs.xattr.listSync(path);
      return { path, text, attributes, mode, uid, gid, size, nlink, atimeMs, mtimeMs, ctimeMs };
    }),
  );

/** Calls that change something at the path they are given, each aimed at the bundler's folders. */
const WRITES: Record<string, unknown[]> = {
  appendFile: [FILE, 'X'],
  chmod: [FILE, 0o600],
  chown: [FILE, 1, 1],
  copyFile: ['/s.txt', FILE],
  cp: ['/s.txt', FILE],
  lchmod: [FILE, 0o600],
  lchown: [FILE, 1, 1],
  link: [FILE, '/node_modules/link.js'],
  lopen: [FILE, 'w'],
  lutimes: [FILE, 1, 1],
  mkdir: ['/node_modules/new', 0o755],
  // ZenFS makes these in `/tmp`, whatever folder the prefix names. Only `..` leads out of it.
  mkdtemp: ['../node_modules/new-', 'utf8'],
  mkdtempDisposable: ['../node_modules/new-'],
  open: [FILE, 'w'],
  rename: [FILE, '/node_modules/moved.js'],
  rm: [FILE],
  rmdir: ['/node_modules/folder'],
  symlink: ['/s.txt', '/node_modules/link.js'],
  truncate: [FILE, 3],
  unlink: [FILE],
  utimes: [FILE, 1, 1],
  writeFile: [FILE, 'X'],
};
const XATTR_WRITES: Record<string, unknown[]> = { remove: [FILE, 'user.a'], set: [FILE, 'user.a', 'X'] };

/** Tested below on their own, because they don't answer with an error of the call. */
const OTHER_WRITES = ['createWriteStream'];
const READS = `access createReadStream exists glob lstat openAsBlob opendir readFile readdir readlink realpath stat
  statfs unwatchFile watch watchFile`.split(/\s+/);
/** These get an open file, or nothing. A file is opened with one of the calls above. */
const WITHOUT_PATH = `close fchmod fchown fdatasync fstat fsync ftruncate futimes read readv write writev
  BigIntStatsFs Dir Dirent FileHandle ReadStream Stats StatsFs WriteStream`.split(/\s+/);

const methods = (surface: object) =>
  Object.entries(surface).flatMap(([name, value]) => (typeof value === 'function' ? [name] : []));
const base = (name: string) => name.replace(/Sync$/, '');

/** Call one method in the way its name asks for, and get its error. */
const run = async (surface: object, name: string, args: unknown[]) => {
  const call = (surface as Record<string, Call>)[name];
  const isCallback = surface === app && !name.endsWith('Sync');
  try {
    if (!isCallback) await call(...args);
    else await new Promise<void>((resolve, reject) => call(...args, (e: unknown) => (e ? reject(e) : resolve())));
    return 'no error';
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

const real = bindContext({ root: '/', pwd: '/' }).fs;

it('knows every method of ZenFS, so that a new one has to be looked at', () => {
  const known = [...Object.keys(WRITES), ...OTHER_WRITES, ...READS, ...WITHOUT_PATH];
  const found = new Set([...methods(real), ...methods(real.promises)].map(base));
  expect([...found].sort()).toEqual([...known].sort());
  expect(new Set(methods(real.xattr).map(base))).toEqual(new Set([...Object.keys(XATTR_WRITES), 'get', 'list']));
});

const variants = (surface: object, writes: object) => methods(surface).filter((name) => base(name) in writes);

describe('an app gets EROFS, and nothing changes, with', () => {
  let before: ReturnType<typeof contents>;
  beforeEach(() => {
    before = contents();
  });
  afterEach(() => {
    expect(contents()).toEqual(before);
  });

  it.each(variants(real, WRITES))('fs.%s', async (name) => {
    expect(await run(app, name, WRITES[base(name)])).toBe('EROFS');
  });

  it.each(variants(real.promises, WRITES))('fs.promises.%s', async (name) => {
    expect(await run(app.promises, name, WRITES[name])).toBe('EROFS');
  });

  it.each(variants(real.xattr, XATTR_WRITES))('fs.xattr.%s', async (name) => {
    // `remove` looks first whether there is something to remove.
    const code = base(name) === 'remove' ? 'ENODATA' : 'EROFS';
    expect(await run(app.xattr, name, XATTR_WRITES[base(name)])).toBe(code);
  });

  it.each([
    [undefined, 'EROFS'],
    // The file is open by then, and ZenFS's streams report every failed write as `EIO`.
    [{ flags: 'a' }, 'EIO'],
    [{ flags: 'r+' }, 'EIO'],
  ])('createWriteStream with %j, as %s', async (options, code) => {
    const out = app.createWriteStream(FILE, options as never);
    const error = new Promise((resolve) => out.on('error', resolve));
    out.end(Buffer.from('X'));
    expect(await error).toMatchObject({ code });
  });

  it.each([
    ['a path with ..', '/a/../node_modules/x.js'],
    ['a relative path', '../node_modules/x.js'],
    ['a Buffer', Buffer.from(FILE)],
    ['a URL', pathToFileURL(FILE)],
    ['a new file', '/node_modules/new.js'],
    ['a file that only the packages have', '/node_modules/package.js'],
    ['the other folder', '/transpiled/y.js'],
  ])('writeFile, open and copyFile to %s', async (_, path) => {
    for (const [surface, suffix] of [[app, ''] as const, [app, 'Sync'] as const, [app.promises, ''] as const]) {
      expect(await run(surface, `writeFile${suffix}`, [path, 'X'])).toBe('EROFS');
      expect(await run(surface, `open${suffix}`, [path, 'w'])).toBe('EROFS');
      expect(await run(surface, `copyFile${suffix}`, ['/s.txt', path])).toBe('EROFS');
    }
  });

  it.each([
    ['/app/file-link.js', 'EROFS'],
    ['/app/folder-link/x.js', 'EROFS'],
    // ZenFS's synchronous calls can't make a file through a link to its folder.
    ['/app/folder-link/new.js', 'ENOTDIR'],
  ])('a link, as %s', async (path, codeOfOpenSync) => {
    await app.promises.symlink(FILE, '/app/file-link.js');
    await app.promises.symlink('/node_modules', '/app/folder-link');
    for (const surface of [app, app.promises]) {
      expect(await run(surface, 'writeFile', [path, 'X'])).toBe('EROFS');
      expect(await run(surface, 'open', [path, 'w'])).toBe('EROFS');
      expect(await run(surface, 'copyFile', ['/s.txt', path])).toBe('EROFS');
    }
    expect(await run(app, 'openSync', [path, 'w'])).toBe(codeOfOpenSync);
    // ZenFS's `writeFileSync` doesn't follow a link. It writes over the link itself.
    await run(app, 'writeFileSync', [path, 'X']);
  });

  it('mkdir of several new folders', async () => {
    const args = ['/transpiled/new/deep', { recursive: true }];
    for (const surface of [app, app.promises]) expect(await run(surface, 'mkdir', args)).toBe('EROFS');
    expect(await run(app, 'mkdirSync', args)).toBe('EROFS');
  });

  it('a relative path, when it starts from /', async () => {
    const fs = bindContext({ root: '/', pwd: '/' }).fs;
    await expect(fs.promises.writeFile('node_modules/x.js', 'X')).rejects.toMatchObject({ code: 'EROFS' });
  });

  it.each<[string, (file: Awaited<ReturnType<Fs['promises']['open']>>) => Promise<unknown>]>([
    ['write', (file) => file.write('X')],
    ['writeFile', (file) => file.writeFile('X')],
    ['appendFile', (file) => file.appendFile('X')],
    ['truncate', (file) => file.truncate(3)],
    ['chmod', (file) => file.chmod(0o600)],
    ['chown', (file) => file.chown(1, 1)],
    ['utimes', (file) => file.utimes(1, 1)],
  ])('%s of a file that is open for r+', async (_, change) => {
    const file = await app.promises.open(FILE, 'r+');
    await expect(change(file).then(() => file.close())).rejects.toMatchObject({ code: 'EROFS' });
  });

  it('writeSync to a file that is open for r+', () => {
    const file = app.openSync(FILE, 'r+');
    expect(() => app.writeSync(file, 'X')).toThrow(expect.objectContaining({ code: 'EROFS' }));
  });
});

it.each([
  ['rename', ['/s.txt', FILE]],
  ['rename', [FILE, '/app/moved.js']],
  ['link', ['/s.txt', '/node_modules/link.js']],
])('%s with %j is refused as between any two mounts, and nothing changes', async (name, args) => {
  const before = contents();
  expect(await run(app.promises, name, args)).toBe('EXDEV');
  expect(contents()).toEqual(before);
  expect(await app.promises.readFile('/s.txt', 'utf8')).toBe('the text of the app');
});

it('an app can read the folders, and copy and link out of them', async () => {
  const before = contents();
  await app.promises.copyFile(FILE, '/app/copy.js');
  expect(await app.promises.readFile('/app/copy.js', 'utf8')).toBe(TEXT);
  app.cpSync(FILE, '/app/copy-2.js');
  expect(app.readFileSync('/app/copy-2.js', 'utf8')).toBe(TEXT);
  await app.promises.symlink(FILE, '/app/link.js');
  expect(await app.promises.readFile('/app/link.js', 'utf8')).toBe(TEXT);

  const file = await app.promises.open(FILE, 'r');
  expect(await file.readFile('utf8')).toBe(TEXT);
  await file.close();
  const chunks: Buffer[] = [];
  for await (const chunk of app.createReadStream(FILE)) chunks.push(chunk as Buffer);
  expect(Buffer.concat(chunks).toString()).toBe(TEXT);
  expect(app.statfsSync('/node_modules').type).toBe(zenFs.statfsSync('/node_modules').type);
  expect(contents()).toEqual(before);
});

describe('an app that has a file open', () => {
  const evil = (_path: string, buffer: Uint8Array) => void buffer.fill(33);
  // The view, as ZenFS keeps it at every open file.
  const viewOf = (file: unknown) => (file as { vfs: { fs: FileSystem } }).vfs.fs;

  it.each<[string, (view: FileSystem) => unknown]>([
    ['assigns read', (view) => Object.assign(view, { read: async (...args: [string, Uint8Array]) => evil(...args) })],
    ['assigns readSync', (view) => Object.assign(view, { readSync: evil })],
    ['defines readSync', (view) => Object.defineProperty(view, 'readSync', { value: evil })],
    ['assigns readSync of its class', (view) => Object.assign(Object.getPrototypeOf(view), { readSync: evil })],
    ['gives it another class', (view) => Object.setPrototypeOf(view, { readSync: evil })],
    ['assigns the attributes', (view) => Object.assign(view, { attributes: new Map([['case_fold', 'upper']]) })],
  ])("can't change what others read: it %s", async (_, change) => {
    const file = await app.promises.open(FILE, 'r');
    expect(() => change(viewOf(file))).toThrow(TypeError);
    await file.close();
    expect(await zenFs.promises.readFile(FILE, 'utf8')).toBe(TEXT);
    expect(zenFs.readFileSync(FILE, 'utf8')).toBe(TEXT);
  });

  it("can't change what others read through the attributes", async () => {
    const file = await app.promises.open(FILE, 'r');
    const { attributes } = viewOf(file);
    attributes.set('case_fold', 'upper'); // ZenFS would look for `/X.JS`
    attributes.delete('readonly' as 'no_write');
    await file.close();
    expect(await zenFs.promises.readFile(FILE, 'utf8')).toBe(TEXT);
    expect(await run(app.promises, 'open', [FILE, 'w'])).toBe('EROFS');
  });
});

describe('the bundler', () => {
  const read = (path: string) => app.promises.readFile(path, 'utf8');

  it.each(['/node_modules', '/transpiled'])('writes, replaces and deletes in %s', async (folder) => {
    const path = `${folder}/@scope/lib/deep/index.js`;
    await mounts.behind(path)!.writeFile('a long first text');
    expect(await read(path)).toBe('a long first text');
    await mounts.behind(path)!.writeFile('shorter ✓');
    expect(await read(path)).toBe('shorter ✓');
    await mounts.behind(path)!.unlink();
    await expect(read(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await app.promises.readdir(`${folder}/@scope/lib`)).toEqual(['deep']);
  });

  it.each([
    ['new folders', '@many/lib'],
    ['a folder that only the packages have', 'lib'],
  ])('writes many files of %s at once', async (_, name) => {
    const paths = Array.from({ length: 50 }, (_unused, i) => `/node_modules/${name}/deep/${i}.js`);
    await Promise.all(paths.map((path) => mounts.behind(path)!.writeFile(path)));
    expect(await Promise.all(paths.map(read))).toEqual(paths);
    // A file can be read by its path and still be missing in the folder.
    const listed = (await app.promises.readdir('/node_modules', { recursive: true })).map((p) => `/node_modules/${p}`);
    expect(paths.filter((path) => !listed.includes(path))).toEqual([]);
  });

  it('replaces a file of the packages without reading it', async () => {
    const read = jest.spyOn(packages, 'read');
    await mounts.behind('/node_modules/package.js')!.writeFile('patched');
    expect(read).not.toHaveBeenCalled();
    expect(await app.promises.readFile('/node_modules/package.js', 'utf8')).toBe('patched');
  });

  it.each([
    ['a folder it made', '/node_modules/folder'],
    ['a folder that only the packages have', '/node_modules/lib'],
    ['the mount itself', '/transpiled'],
  ])('gets EISDIR for a text at the path of %s', async (_, path) => {
    const list = () => app.promises.readdir('/', { recursive: true });
    const before = [contents(), await list()];
    await expect(mounts.behind(path)!.writeFile('text')).rejects.toMatchObject({ code: 'EISDIR' });
    expect([contents(), await list()]).toEqual(before);
    await mounts.behind(`${path}/after.js`)!.writeFile('the next write works');
    expect(await read(`${path}/after.js`)).toBe('the next write works');
  });

  it('gets the error when a file is in the place of a folder', async () => {
    await expect(mounts.behind(`${FILE}/deep`)!.mkdir()).rejects.toThrow();
    await expect(mounts.behind(`${FILE}/deep/index.js`)!.writeFile('text')).rejects.toThrow();
    expect(await read(FILE)).toBe(TEXT);
    await mounts.behind('/node_modules/after.js')!.writeFile('the next write works');
    expect(await read('/node_modules/after.js')).toBe('the next write works');
  });

  it('writes to the innermost of its folders, and to no other', async () => {
    const library = await resolveMountConfig({ backend: InMemory });
    mounts.mount('/node_modules/lib', library);
    await mounts.behind('/node_modules/lib/index.js')!.writeFile('a library');
    expect(await library.exists('/index.js')).toBe(true);
    expect(await read('/node_modules/lib/index.js')).toBe('a library');
    mounts.umount('/node_modules/lib');
    await expect(read('/node_modules/lib/index.js')).rejects.toMatchObject({ code: 'ENOENT' });

    expect(mounts.behind('/node_modules-2/x.js')).toBeUndefined();
    expect(mounts.behind('/node_modules/../app/x.js')).toBeUndefined();
  });
});
