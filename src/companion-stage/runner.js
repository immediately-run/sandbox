// Trusted outer page. The inner document is opaque and can
// execute only the hash of the script returned by the trusted compiler worker.
const hosts = new Map([
  ['https://sandbox.immediately.run', 'https://immediately.run'],
  ['https://sandbox.local.immediately.run', 'https://local.immediately.run'],
]);
const host = hosts.get(location.origin);
if (!host) throw new Error('Unconfigured companion runner origin');

function installTransport(parentOrigin, nonce) {
  const ready = new Promise((resolve) => {
    function receive(event) {
      if (
        event.source !== parent ||
        event.origin !== parentOrigin ||
        event.data?.type !== 'companion-runtime-port' ||
        event.ports.length !== 1
      )
        return;
      removeEventListener('message', receive);
      resolve(event.ports[0]);
    }
    addEventListener('message', receive);
    parent.postMessage({ type: 'companion-runtime-ready', nonce }, parentOrigin);
  });
  return ready.then((port) => {
    let next = 0;
    const pending = new Map();
    port.onmessage = ({ data }) => {
      const request = pending.get(data.id);
      if (!request) return;
      pending.delete(data.id);
      clearTimeout(request.timer);
      request.resolve(data.reply);
    };
    const transport = Object.freeze({
      protocolRequest(protocol, method, params) {
        return new Promise((resolve) => {
          const id = ++next;
          const timer = setTimeout(() => {
            pending.delete(id);
            resolve({ ok: false, code: 'timeout', message: 'The host did not answer the companion request.' });
          }, 182_000);
          pending.set(id, { resolve, timer });
          port.postMessage({ id, protocol, method, params });
        });
      },
    });
    Object.defineProperty(globalThis, '__immediatelyRun__', { value: Object.freeze({ transport }) });
  });
}

addEventListener('message', function initialize(event) {
  if (
    event.source !== parent ||
    event.origin !== host ||
    event.data?.type !== 'prepare-companion' ||
    event.ports.length !== 3
  )
    return;
  removeEventListener('message', initialize);
  const [control, sources, stagePort] = event.ports;
  const worker = new Worker(new URL(__COMPANION_COMPILER__, import.meta.url), { type: 'module' });
  const fail = () => control.postMessage({ type: 'companion-compile-failed' });
  worker.onerror = fail;
  worker.onmessage = ({ data }) => {
    worker.terminate();
    const compiled = data.compiled;
    if (!compiled || /<\/script/i.test(compiled.code)) {
      // Compiler diagnostics can contain source; keep them on the trusted local
      // runner and send only a fixed refusal to the host UI.
      fail();
      return;
    }
    control.postMessage({ type: 'companion-compiled' });
    control.onmessage = async ({ data }) => {
      if (data?.type !== 'start-companion') return;
      control.onmessage = null;
      const nonce = crypto.randomUUID();
      const source = `await (${installTransport.toString()})(${JSON.stringify(location.origin)},${JSON.stringify(
        nonce,
      )});\n${compiled.code}`;
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source)));
      const policy = `default-src 'none'; script-src 'sha256-${btoa(
        String.fromCharCode(...hash),
      )}'; base-uri 'none'; form-action 'none'`;
      const frame = document.createElement('iframe');
      frame.title = 'Local companion app';
      frame.sandbox = 'allow-scripts';
      let loads = 0;
      function onReady(ready) {
        if (
          ready.origin !== 'null' ||
          ready.source !== frame.contentWindow ||
          ready.data?.type !== 'companion-runtime-ready' ||
          ready.data.nonce !== nonce
        )
          return;
        removeEventListener('message', onReady);
        frame.contentWindow.postMessage({ type: 'companion-runtime-port' }, '*', [stagePort]);
      }
      addEventListener('message', onReady);
      frame.addEventListener('load', () => {
        if (++loads <= 1) return;
        removeEventListener('message', onReady);
        control.postMessage({ type: 'companion-stage-gone' });
      });
      frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><body><script type="module">${source}</script></body>`;
      document.body.append(frame);
    };
  };
  worker.postMessage(event.data.input, [sources]);
});

parent.postMessage({ type: 'companion-runner-ready' }, host);
