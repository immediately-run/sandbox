/**
 * @jest-environment jsdom
 *
 * Every field `IInitConfig` declares must survive the `register-frame` handshake.
 *
 * The bus copies the message field by field, so a field added to the type, the host and
 * the bundler but not to that copy is dropped without an error, as `packageJSON` once was. The sample map is typed over every key, so
 * adding a field to `IInitConfig` without a case here is a type error.
 */
import { SandpackLogLevel } from '../utils/logger';
import { IFrameParentMessageBus } from './iframe';
import type { IInitConfig } from './message-types';

const SAMPLES: Required<IInitConfig> = {
  template: 'create-react-app',
  logLevel: SandpackLogLevel.Warning,
  sdkIntegrity: {
    '@immediately-run/sdk': { '0.96.0': { 'index.js': 'sha384-abc' } },
  } as unknown as Required<IInitConfig>['sdkIntegrity'],
  dirtyPaths: ['/src/App.tsx'],
  distrustArtifacts: true,
  fsSnapshot: [{ path: '/app/README.md', content: '# hi' }],
  region: 'panel.agent',
  packageJSON: {
    name: 'delivered',
    main: '/index.tsx',
    dependencies: { react: '^19.0.0' },
  } as Required<IInitConfig>['packageJSON'],
};

const FIELDS = Object.keys(SAMPLES) as Array<keyof IInitConfig>;

async function deliver(message: Record<string, unknown>): Promise<IInitConfig> {
  const bus = new IFrameParentMessageBus();
  window.dispatchEvent(
    new MessageEvent('message', {
      data: { type: 'register-frame', id: 'frame-1', ...message },
      source: window.parent as Window,
    }),
  );
  return bus.getInitConfig();
}

describe('register-frame delivers every declared IInitConfig field', () => {
  it.each(FIELDS)('%s', async (field) => {
    const config = await deliver({ [field]: SAMPLES[field] });
    expect(config[field]).toEqual(SAMPLES[field]);
  });

  it.each(FIELDS)('%s stays undefined when the host omits it, so the bundler uses its own default', async (field) => {
    const config = await deliver({});
    expect(config[field]).toBeUndefined();
  });

  it('takes nothing from the message that IInitConfig does not declare', async () => {
    const config = await deliver({ ...SAMPLES, notAField: 'x' });
    expect(Object.keys(config).filter((k) => !FIELDS.includes(k as keyof IInitConfig))).toEqual([]);
  });
});
