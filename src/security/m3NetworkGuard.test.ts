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

/** The methods of Chromium 159 that parse markup, which jsdom lacks, and one on an interface that
 *  no browser has yet. */
const markupMethods = (window: any): [object, string[]][] => {
  const withForms = (names: string[]) =>
    names.flatMap((name) => [name, `stream${name[0].toUpperCase()}${name.slice(1)}`].flatMap((n) => [n, `${n}Unsafe`]));
  const inside = [
    ...withForms(['appendHTML', 'prependHTML']),
    'setHTML',
    'setHTMLUnsafe',
    'streamHTML',
    'streamHTMLUnsafe',
  ];
  const beside = withForms(['beforeHTML', 'afterHTML', 'replaceWithHTML']);
  return [
    [window.Element.prototype, [...inside, ...beside]],
    [window.ShadowRoot.prototype, inside],
    [window.CharacterData.prototype, beside],
    [window.Document, ['parseHTML', 'parseHTMLUnsafe']],
    [window.LaterInterface.prototype, ['appendHTML']],
  ];
};

/** The hardened document as the browser parses it, with the page scripts jsdom lacks. */
const load = (query: string): JobWindow => {
  const dom = new JSDOM(html, {
    url: `https://sandbox-m3.example/m3.html${query}`,
    runScripts: 'dangerously',
    beforeParse: (window: any) => {
      for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceTransport']) {
        Object.defineProperty(window, name, { value: class {}, writable: true, configurable: true });
      }
      window.LaterInterface = class {};
      for (const [target, names] of markupMethods(window)) {
        for (const name of names) {
          Object.defineProperty(target, name, { value: () => {}, writable: true, configurable: true });
        }
      }
    },
  });
  return dom.window as unknown as JobWindow;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the script of m3.html (ASYNC_EXECUTION_SPEC R-AX-41): network the policy cannot govern', () => {
  it('runs before every other script but the WebRTC stub', () => {
    const scripts = [...html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<script[^>]*>/g)].map((tag) => tag[0]);
    expect(scripts.slice(0, 2)).toEqual(['<script data-m3-webrtc-stub>', '<script>']);
    expect(html.indexOf('/^(webkit|moz)?RTC/')).toBeLessThan(html.indexOf('<script type="module"'));
  });

  it.each(['?href=x', '?unattended=1&href=x'])(
    'leaves no WebRTC constructor that works, and no way to put one back (%s)',
    (query) => {
      const window = load(query);
      // The stub of m3.html (`m3Csp.test.ts`) has these two, and this script leaves them to it.
      for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
        expect(() => new window[name]()).toThrow(/^WebRTC is not available to this app\./);
      }
      for (const name of ['RTCDataChannel', 'RTCIceTransport']) expect(window[name]).toBeUndefined();
      for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceTransport']) {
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

      expect(document.write).toBeUndefined();
      expect(document.writeln).toBeUndefined();
    });

    it('takes every method that can write a shadow tree as markup, and no other', () => {
      const window = load('?unattended=1');
      for (const [target, names] of markupMethods(window)) {
        for (const name of names) {
          expect([name, Object.getOwnPropertyDescriptor(target, name)]).toEqual([
            name,
            { value: undefined, writable: false, configurable: false, enumerable: false },
          ]);
        }
      }
      const element = window.document.createElement('div');
      element.innerHTML = '<b></b>';
      element.insertAdjacentHTML('beforeend', '<i></i>');
      expect(element.outerHTML).toBe('<div><b></b><i></i></div>');
      expect(window.document.implementation.createHTMLDocument('').body).not.toBeNull();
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
