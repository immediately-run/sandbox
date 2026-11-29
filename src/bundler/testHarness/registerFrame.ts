import { IFrameParentMessageBus } from '../../protocol/iframe';
import type { IInitConfig } from '../../protocol/message-types';

/** A `register-frame` message as the real bus parses it, for suites in the node env
 *  (the bus only needs `window.parent` and one listener). */
export async function initConfigViaBus(message: Record<string, unknown>): Promise<IInitConfig> {
  const g = globalThis as Record<string, unknown>;
  const prev = g.window;
  const parent = {};
  let listener: ((e: unknown) => void) | undefined;
  g.window = { parent, addEventListener: (_: string, l: (e: unknown) => void) => (listener = l) };
  try {
    const bus = new IFrameParentMessageBus();
    listener?.({ data: { type: 'register-frame', id: 'f', ...message }, source: parent, ports: [] });
    return await bus.getInitConfig();
  } finally {
    g.window = prev;
  }
}
