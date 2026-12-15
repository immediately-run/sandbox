import { applyMountChange, mountRecompilePaths, type FsChangeMessage } from './fsChange';

describe('mount recompile admission', () => {
  const batch = (recompile?: true): NonNullable<FsChangeMessage['mount']> => ({
    path: '/mnt/corpus/',
    changes: ['home.mdx', 'missing.mdx', 'data.json'].map((path) => ({ path: `/${path}`, kind: 'change' })),
    ...(recompile ? { recompile } : {}),
  });
  const getModule = (path: string) =>
    path.endsWith('missing.mdx') ? undefined : { isHot: () => path.endsWith('.mdx') };

  it('joins paths and selects known hot modules, reporting non-hot modules', () => {
    expect(mountRecompilePaths(batch(true), getModule)).toEqual({
      paths: ['/mnt/corpus/home.mdx'],
      nonHot: ['/mnt/corpus/data.json'],
    });
  });

  it('does not inspect or compile modules for watch-only batches from older hosts or space relays', () => {
    const lookup = jest.fn(getModule);
    expect(mountRecompilePaths(batch(), lookup)).toEqual({ paths: [], nonHot: [] });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('watch-only delivery neither invalidates modules nor schedules a compile', () => {
    const deps = {
      emit: jest.fn(),
      getModule: jest.fn(getModule),
      markFilesChanged: jest.fn(),
      scheduleCompile: jest.fn(),
      warn: jest.fn(),
    };
    const mount = batch();
    applyMountChange(mount, deps);
    expect(deps.emit).toHaveBeenCalledWith(mount.path, mount.changes);
    expect(deps.markFilesChanged).not.toHaveBeenCalled();
    expect(deps.scheduleCompile).not.toHaveBeenCalled();
  });

  it('marks admitted paths before scheduling, and logs non-hot paths without marking them', () => {
    const calls: unknown[] = [];
    applyMountChange(batch(true), {
      emit: () => calls.push('watch'),
      getModule,
      markFilesChanged: (paths) => calls.push(paths),
      scheduleCompile: () => calls.push('compile'),
      warn: (message) => calls.push(message),
    });
    expect(calls).toEqual([
      'watch',
      'Corpus edit needs a reload: module is not hot (/mnt/corpus/data.json)',
      ['/mnt/corpus/home.mdx'],
      'compile',
    ]);
  });

  it('does not schedule an empty compile when every loaded module is non-hot', () => {
    const scheduleCompile = jest.fn();
    const markFilesChanged = jest.fn();
    const warn = jest.fn();
    applyMountChange(batch(true), {
      emit: jest.fn(),
      getModule: () => ({ isHot: () => false }),
      markFilesChanged,
      scheduleCompile,
      warn,
    });
    expect(warn).toHaveBeenCalledTimes(3);
    expect(markFilesChanged).not.toHaveBeenCalled();
    expect(scheduleCompile).not.toHaveBeenCalled();
  });
});
