import { readFileSync } from 'fs';
import { join } from 'path';

// Jest's own copy. The repository has no types for it.
const { JSDOM } = jest.requireActual('jsdom');

const html = readFileSync(join(__dirname, '..', 'm3.html'), 'utf8');

/** What the job can use when its own script runs. */
interface JobWindow {
  document: Document;
  Element: typeof Element;
  MutationObserver: typeof MutationObserver;
  [name: string]: any;
}

/** The hardened document as the browser parses it, with the page scripts jsdom lacks. */
const load = (query: string): JobWindow => {
  const dom = new JSDOM(html, {
    url: `https://sandbox-m3.example/m3.html${query}`,
    runScripts: 'dangerously',
    beforeParse: (window: any) => {
      for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceTransport']) {
        Object.defineProperty(window, name, { value: class {}, writable: true, configurable: true });
      }
      for (const target of [window.Element.prototype, window.ShadowRoot.prototype]) target.setHTMLUnsafe = () => {};
      window.Document.parseHTMLUnsafe = () => {};
    },
  });
  return dom.window as unknown as JobWindow;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the script of m3.html (ASYNC_EXECUTION_SPEC R-AX-41): network the policy cannot govern', () => {
  it('runs before every other script', () => {
    const first = /<script[^>]*>/.exec(html.replace(/<!--[\s\S]*?-->/g, ''));
    expect(first?.[0]).toBe('<script>');
    expect(html.indexOf('/^(webkit|moz)?RTC/')).toBeLessThan(html.indexOf('<script type="module"'));
  });

  it.each(['?href=x', '?unattended=1&href=x'])(
    'leaves no WebRTC constructor, and no way to put one back (%s)',
    (query) => {
      const window = load(query);
      for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceTransport']) {
        expect(window[name]).toBeUndefined();
        expect(Object.getOwnPropertyDescriptor(window, name)).toMatchObject({ writable: false, configurable: false });
      }
    },
  );

  describe('in an unattended run', () => {
    const frameIn = (window: JobWindow, parent: Node, tag = 'iframe') =>
      parent.appendChild(window.document.createElement(tag));

    it.each(['iframe', 'frame', 'object', 'embed'])('removes a nested %s before a later task', async (tag) => {
      const window = load('?unattended=1');
      const outer = window.document.createElement('div');
      const frame = frameIn(window, outer, tag);
      window.document.body.appendChild(outer);
      await settle();
      expect(outer.isConnected).toBe(true);
      expect(frame.parentNode).toBeNull();
    });

    it('removes one from a closed shadow tree, and refuses a tree that would escape the watch', async () => {
      const window = load('?unattended=1');
      const { document } = window;
      const host = document.body.appendChild(document.createElement('div'));
      const root = host.attachShadow({ mode: 'closed', clonable: true } as ShadowRootInit);
      const frame = frameIn(window, root);
      await settle();
      expect(frame.parentNode).toBeNull();
      expect((root as { clonable?: boolean }).clonable).not.toBe(true);

      expect((host as any).setHTMLUnsafe).toBeUndefined();
      expect((root as any).setHTMLUnsafe).toBeUndefined();
      expect(window.Document.parseHTMLUnsafe).toBeUndefined();
      expect(document.write).toBeUndefined();
      expect(document.writeln).toBeUndefined();
    });

    it('still removes one after the job replaces what the script uses', async () => {
      const window = load('?unattended=1');
      window.Element.prototype.remove = () => {};
      window.Document.prototype.querySelectorAll = () => [];
      window.MutationObserver.prototype.observe = () => {};
      window.Function.prototype.call = () => {};
      Object.defineProperty(window.NodeList.prototype, 'length', { get: () => 0 });
      const frame = frameIn(window, window.document.body);
      await settle();
      expect(frame.parentNode).toBeNull();
    });
  });

  describe('in an unattended run, against a job that steers what the script does later', () => {
    const nested = async (tamper: (window: JobWindow) => void) => {
      const window = load('?unattended=1');
      const { document } = window;
      const host = document.body.appendChild(document.createElement('div'));
      tamper(window);
      let root: ShadowRoot | null = null;
      try {
        root = host.attachShadow({ mode: 'open' });
      } catch {
        root = host.shadowRoot;
      }
      const frame = root?.appendChild(document.createElement('iframe'));
      await settle();
      return { root, frame };
    };

    it('watches a shadow tree with its own observer after `MutationObserver` is replaced', async () => {
      const { root, frame } = await nested((window) => {
        window.MutationObserver = class {
          observe() {}
        } as unknown as typeof MutationObserver;
      });
      expect(root).not.toBeNull();
      expect(frame!.parentNode).toBeNull();
    });

    it('takes no option from a polluted `Object.prototype`', async () => {
      const { root, frame } = await nested((window) => {
        Object.assign(window.Object.prototype, { attributes: false, attributeOldValue: true, characterData: false });
        Object.assign(window.Object.prototype, { characterDataOldValue: true, clonable: true });
      });
      expect(root).not.toBeNull();
      expect(frame!.parentNode).toBeNull();
    });
  });

  it('leaves the frames of an attended app alone', async () => {
    const window = load('?href=x');
    const frame = window.document.body.appendChild(window.document.createElement('iframe'));
    await settle();
    expect(frame.isConnected).toBe(true);
    expect(typeof window.document.write).toBe('function');
  });
});
