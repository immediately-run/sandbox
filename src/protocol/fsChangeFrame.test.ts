/**
 * @jest-environment jsdom
 *
 * The host's `fs-change` message, through the real frame, to `onFilesChanged` (R3-1395).
 *
 * This boots the real `SandpackInstance` on the real message bus, because the bug it guards
 * against was a message shape that only production sent: a working-tree batch with no `epoch`.
 * The bundler and the filesystem are stand-ins; nothing here compiles or reads a file.
 */
const mockBundler = {
  setupModuleMounts: jest.fn(async () => undefined),
  onStatusChange: jest.fn(),
  setSdkIntegrity: jest.fn(),
  setDirtyPaths: jest.fn(),
  setConfigPackageJSON: jest.fn(),
  // The debounced rebuild stops here, so it cannot outlive the test.
  initPreset: jest.fn(() => new Promise<void>(() => undefined)),
  markFilesChanged: jest.fn(),
};

jest.mock('../bundler/bundler', () => ({ Bundler: jest.fn(() => mockBundler) }));
jest.mock('../error-listener', () => ({ listenToRuntimeErrors: jest.fn() }));
jest.mock('@zenfs/core/backends/port.js', () => ({ Port: {} }));
jest.mock('@zenfs/core', () => ({
  bindContext: jest.fn(() => ({ fs: { promises: {} } })),
  configure: jest.fn(async () => undefined),
  resolveMountConfig: jest.fn(async () => ({ attributes: new Map() })),
  mount: jest.fn(),
  umount: jest.fn(),
  fs: { promises: { mkdir: jest.fn(async () => undefined) }, existsSync: () => true, mkdirSync: jest.fn() },
}));

type OnFilesChanged = (listener: (paths: string[]) => void) => () => void;

const fromParent = (data: Record<string, unknown>, ports: MessagePort[] = []) =>
  window.dispatchEvent(new MessageEvent('message', { data, ports, source: window.parent as Window }));
const fsChange = (fields: Record<string, unknown>) => fromParent({ codesandbox: true, type: 'fs-change', ...fields });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('a host fs-change reaches onFilesChanged through the real frame', () => {
  let onFilesChanged: OnFilesChanged;

  beforeAll(async () => {
    await import('../index');
    ({ onFilesChanged } = (
      globalThis as unknown as { __immediatelyRun__: { onFilesChanged: OnFilesChanged } }
    ).__immediatelyRun__);
    const port = { start: jest.fn(), close: jest.fn() } as unknown as MessagePort;
    fromParent({ type: 'register-frame', id: 1, template: 'react', logLevel: 0 }, [port]);
    await settle();
  });

  it('delivers a batch with no epoch, and not an empty one, until it is unsubscribed', async () => {
    const heard: string[][] = [];
    const stop = onFilesChanged((paths) => heard.push(paths));

    fsChange({ paths: ['/theme/tokens.json'] });
    await settle();
    expect(heard).toEqual([['/theme/tokens.json']]);
    expect(mockBundler.markFilesChanged).toHaveBeenCalledWith(['/app/theme/tokens.json']);

    fsChange({ paths: [] });
    await settle();
    expect(heard).toHaveLength(1);

    stop();
    fsChange({ paths: ['/theme/tokens.json'] });
    await settle();
    expect(heard).toHaveLength(1);
    expect(mockBundler.markFilesChanged).toHaveBeenCalledTimes(2);
  });
});
